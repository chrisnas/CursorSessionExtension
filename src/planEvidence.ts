import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  PlanActivityKind,
  PlanInfo,
  SessionInfo,
  WorkspaceInfo
} from './model';
import { firstString, isRecord } from './util';

export function pathKey(value: string): string {
  return path
    .resolve(value.replace(/[\\/]/g, path.sep))
    .replace(/[\\/]+$/, '')
    .toLocaleUpperCase();
}

interface ToolPath {
  planPath: string;
  kind: PlanActivityKind;
}

export class PlanEvidenceExtractor {
  public references(text: string): string[] {
    if (!/\.plan\.md/i.test(text)) {
      return [];
    }

    const paths = new Map<string, string>();
    const unescaped = text.replace(/\\\//g, '/');
    const pattern =
      /(?<![\w:/\\])(?:file:\/\/\/[^\s"'`<>]*?|(?:[a-z]:[\\/]|\\\\|\/(?!\/))[^:"'`<>\r\n]*?)\.plan\.md(?![\w\\/])/gi;
    for (const match of unescaped.matchAll(pattern)) {
      const candidate = this.localPath(match[0]);
      if (candidate && /\.plan\.md$/i.test(candidate)) {
        paths.set(pathKey(candidate), candidate);
      }
    }
    return [...paths.values()];
  }

  public toolPaths(tool: string, input: unknown): ToolPath[] {
    const paths = new Map<string, ToolPath>();
    this.collectReferences(input, 0, planPath => {
      paths.set(pathKey(planPath), { planPath, kind: 'referenced' });
    });

    // A mention in replacement text or a diff body is not an edit target.
    const addTarget = (value: string | undefined) => {
      const planPath = value && this.localPath(value);
      if (planPath && /\.plan\.md$/i.test(planPath)) {
        paths.set(pathKey(planPath), { planPath, kind: 'updated' });
      }
    };
    const directEdit = /^(?:(?:write|edit)(?:file)?|strreplace|searchreplace)(?:v?\d+)?$/;
    if (tool === 'applypatch') {
      const patch = isRecord(input)
        ? firstString(input, 'patch', 'input', 'patchText', 'patch_text', 'text')
        : input;
      if (typeof patch === 'string') {
        const header = /^\*\*\* (?:Update File|Add File|Move to):[ \t]*(.+)$/gim;
        for (const match of patch.matchAll(header)) {
          addTarget(match[1]);
        }
      }
    } else if (directEdit.test(tool)) {
      if (isRecord(input)) {
        addTarget(
          firstString(
            input,
            'path', 'filePath', 'file_path', 'targetFile', 'target_file',
            'absolutePath', 'absolute_path'
          )
        );
      } else if (typeof input === 'string') {
        addTarget(input);
      }
    }
    return [...paths.values()];
  }

  public leadingSessionId(markdown: string): string | undefined {
    const leadingId =
      /^\uFEFF?<!--\s*([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\s*-->/i;
    return leadingId.exec(markdown)?.[1];
  }

  public *workspacePaths(markdown: string): Iterable<string> {
    const hints = /\]\(([^)\]\r\n]+)\)|`([^`\r\n]+)`|file:\/\/\/[^\s"'<>`)]+/gi;
    for (const match of markdown.matchAll(hints)) {
      const candidate = this.localPath(match[1] ?? match[2] ?? match[0]);
      if (candidate) {
        yield candidate;
      }
    }
  }

  private localPath(value: string): string | undefined {
    const candidate = value.trim().replace(/^["'<]|["'>]$/g, '');
    if (/^file:\/\/\//i.test(candidate)) {
      try {
        return fileURLToPath(candidate, {
          windows: /^file:\/\/\/[a-z](?:%3a|:)\//i.test(candidate)
        });
      } catch {
        return undefined;
      }
    }
    if (/^(?:[a-z]:[\\/]|\\\\|\/(?!\/))/i.test(candidate)) {
      return candidate.replace(/(?<=.)\\\\/g, '\\');
    }
    return undefined;
  }

  private collectReferences(
    input: unknown,
    depth: number,
    accept: (planPath: string) => void
  ): void {
    if (depth > 8) {
      return;
    }
    if (typeof input === 'string') {
      this.references(input).forEach(accept);
    } else if (Array.isArray(input) || isRecord(input)) {
      for (const child of Object.values(input)) {
        this.collectReferences(child, depth + 1, accept);
      }
    }
  }
}

export class PlanWorkspaceInferrer {
  private readonly _extractor = new PlanEvidenceExtractor();
  private readonly _roots = new Map<string, WorkspaceInfo[]>();
  private readonly _byNativeId = new Map<string, WorkspaceInfo[]>();

  public constructor(sessions: readonly SessionInfo[]) {
    const workspaces = new Map<string, WorkspaceInfo>();
    for (const { workspace, nativeId } of sessions) {
      if (workspace.kind !== 'normal') {
        continue;
      }
      const id = nativeId.toLowerCase();
      const matches = this._byNativeId.get(id) ?? [];
      matches.push(workspace);
      this._byNativeId.set(id, matches);
      workspaces.set(workspace.key.toLowerCase(), workspace);
    }
    for (const workspace of workspaces.values()) {
      for (const root of workspace.roots) {
        const key = pathKey(root);
        const matches = this._roots.get(key) ?? [];
        matches.push(workspace);
        this._roots.set(key, matches);
      }
    }
  }

  public infer(
    plan: PlanInfo,
    references: Iterable<SessionInfo>
  ): PlanInfo['workspaceInference'] {
    if (plan.workspace.kind === 'normal') {
      return undefined;
    }

    const candidates = new Map<string, WorkspaceInfo>();
    const evidence = new Set<string>();
    const add = (workspace: WorkspaceInfo, reason: string) => {
      if (workspace.kind === 'normal') {
        candidates.set(workspace.key.toLowerCase(), workspace);
        if (evidence.size < 16) {
          evidence.add(reason);
        }
      }
    };
    const nativeId = this._extractor.leadingSessionId(plan.markdown);
    if (nativeId) {
      for (const workspace of this._byNativeId.get(nativeId.toLowerCase()) ?? []) {
        add(workspace, `Leading session ID: ${nativeId}`);
      }
    }
    for (const session of references) {
      add(session.workspace, `User prompt in session: ${session.nativeId}`);
    }
    for (const hint of this._extractor.workspacePaths(plan.markdown)) {
      // Walk up to the nearest root. A tie across workspaces is ambiguous.
      let key = pathKey(hint);
      while (true) {
        const matches = this._roots.get(key);
        if (matches) {
          for (const workspace of matches) {
            add(workspace, `Plan content path: ${hint}`);
          }
          break;
        }
        const separator = key.lastIndexOf(path.sep);
        if (separator < 0) {
          break;
        }
        key = key.slice(0, separator);
      }
    }
    return candidates.size === 1
      ? { workspace: [...candidates.values()][0]!, evidence: [...evidence] }
      : undefined;
  }
}
