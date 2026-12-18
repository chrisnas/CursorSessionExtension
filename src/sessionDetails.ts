import * as vscode from 'vscode';
import type {
  CatalogSnapshot,
  MachineStatus,
  SessionInfo,
  WindowPresence
} from './model';
import {
  resolveSessionStatus,
  type SessionStatus
} from './presence';

const detailsScheme = 'cursor-session-details';

interface SessionDetailsState {
  snapshot: CatalogSnapshot | undefined;
  instances: readonly WindowPresence[];
  machineStatus: MachineStatus | undefined;
}

export class SessionDetailsProvider
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly changedEmitter = new vscode.EventEmitter<vscode.Uri>();
  private readonly opened = new Map<string, vscode.Uri>();

  public readonly onDidChange = this.changedEmitter.event;

  public constructor(
    private readonly currentInstanceId: string,
    private readonly getState: () => SessionDetailsState
  ) {}

  public register(
    context: vscode.ExtensionContext
  ): vscode.Disposable {
    const registration =
      vscode.workspace.registerTextDocumentContentProvider(
        detailsScheme,
        this
      );
    context.subscriptions.push(registration, this);
    return registration;
  }

  public async open(session: SessionInfo): Promise<void> {
    const uri = sessionDetailsUri(session);
    this.opened.set(session.catalogId, uri);
    const document = await vscode.workspace.openTextDocument(uri);
    try {
      await vscode.commands.executeCommand(
        'markdown.showPreview',
        document.uri
      );
    } catch {
      await vscode.window.showTextDocument(document, {
        preview: false,
        preserveFocus: false
      });
    }
  }

  public refresh(): void {
    for (const uri of this.opened.values()) {
      this.changedEmitter.fire(uri);
    }
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    const catalogId = new URLSearchParams(uri.query).get('id');
    const state = this.getState();
    const session = state.snapshot?.sessions.find(
      candidate => candidate.catalogId === catalogId
    );
    if (session === undefined) {
      return [
        '# Cursor session unavailable',
        '',
        'This session is no longer present in the current catalog.'
      ].join('\n');
    }

    const parent =
      session.parentSessionId === undefined
        ? undefined
        : state.snapshot?.sessions.find(
            candidate => candidate.catalogId === session.parentSessionId
          );
    const subagents =
      state.snapshot?.sessions.filter(
        candidate => candidate.parentSessionId === session.catalogId
      ) ?? [];
    const status = resolveSessionStatus(
      session,
      state.instances,
      this.currentInstanceId,
      state.machineStatus
    );
    return renderSessionDetails(session, parent, subagents, status);
  }

  public dispose(): void {
    this.opened.clear();
    this.changedEmitter.dispose();
  }
}

export function renderSessionDetails(
  session: SessionInfo,
  parent: SessionInfo | undefined,
  subagents: readonly SessionInfo[],
  status: SessionStatus
): string {
  const lines = [
    `# ${markdownText(session.title)}`,
    '',
    detail(
      'Type',
      session.sessionKind === 'subagent'
        ? session.subagentType === undefined
          ? 'Subagent'
          : `Subagent (${session.subagentType})`
        : session.subagentType?.toLowerCase() === 'side-chat' ? 'Side chat' : 'Main session'
    ),
    detail('Session ID', session.nativeId),
    detail('Lifecycle', status.lifecycle),
    detail('Lifecycle evidence', status.evidence)
  ];

  if (parent !== undefined) {
    lines.push(
      detail('Parent session', `${parent.title} (${parent.nativeId})`)
    );
  }
  if (session.model !== undefined) {
    lines.push(detail('Model', session.model));
  }
  if (session.mode !== undefined) {
    lines.push(detail('Mode', session.mode));
  }
  if (session.workspace.roots.length > 0) {
    lines.push(detail('Workspace', session.workspace.roots.join(', ')));
  }
  if (session.workspaceInference) {
    lines.push(
      detail('Inferred workspace (display only)', session.workspaceInference.workspace.roots.join(', ')),
      detail('Workspace evidence', session.workspaceInference.evidence.join(', '))
    );
  }
  if (session.metadata['cursor.isArchived'] !== undefined) {
    lines.push(detail('Archived', session.metadata['cursor.isArchived'] === 'true' ? 'Yes' : 'No'));
  }
  if (session.startedAt !== undefined) {
    lines.push(detail('Created', formatTimestamp(session.startedAt)));
  }
  if (session.lastActivity !== undefined) {
    lines.push(
      detail('Last activity', formatTimestamp(session.lastActivity))
    );
    const origin = session.metadata['cursor.timestampProvenance'];
    if (origin) {
      lines.push(detail('Last activity estimate', origin === 'database-mtime'
        ? 'Database modification time' : 'Transcript modification time'));
    }
  }
  lines.push(
    detail(
      'Cursor store selection',
      session.selectedInStore
        ? 'selected (not proof that the session is open)'
        : 'not selected'
    )
  );

  if (subagents.length > 0) {
    lines.push('', '## Subagents', '');
    for (const subagent of subagents) {
      const attributes = [
        subagent.subagentType,
        subagent.model,
        subagent.mode
      ].filter((value): value is string => value !== undefined);
      lines.push(
        `- ${markdownText(subagent.title)}${
          attributes.length === 0
            ? ''
            : ` — ${markdownText(attributes.join(' · '))}`
        }`
      );
    }
  }

  if (session.transcriptPaths.length > 0) {
    lines.push('', '## Transcript files', '');
    for (const transcriptPath of session.transcriptPaths) {
      lines.push(`- ${codeSpan(transcriptPath)}`);
    }
  }

  if (session.planActivities.length > 0) {
    lines.push('', '## Plan activity', '');
    for (const activity of session.planActivities) {
      const attributes = [
        activity.kind,
        activity.timestamp === undefined
          ? undefined
          : formatTimestamp(activity.timestamp),
        activity.successful ? 'successful' : 'failed'
      ].filter((value): value is string => value !== undefined);
      lines.push(
        `- ${markdownText(attributes.join(' · '))}${
          activity.planPath === undefined
            ? ''
            : ` — ${codeSpan(activity.planPath)}`
        }`
      );
    }
  }

  const metadata = Object.entries(session.metadata)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  if (metadata.length > 0) {
    lines.push('', '## Catalog provenance', '');
    for (const [name, value] of metadata) {
      lines.push(`- **${markdownText(name)}:** ${codeSpan(value)}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

function sessionDetailsUri(session: SessionInfo): vscode.Uri {
  return vscode.Uri.from({
    scheme: detailsScheme,
    path: `/${safeFileName(session.title)}.md`,
    query: `id=${encodeURIComponent(session.catalogId)}`
  });
}

function safeFileName(value: string): string {
  const result = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return result.length === 0 ? 'Cursor session details' : result;
}

function detail(name: string, value: string): string {
  return `- **${markdownText(name)}:** ${markdownText(value)}`;
}

function formatTimestamp(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}

function markdownText(value: string): string {
  return value.replace(/[\\`*_{}[\]<>()#+\-.!|]/g, '\\$&');
}

function codeSpan(value: string): string {
  return `\`${value.replace(/`/g, '\\`')}\``;
}
