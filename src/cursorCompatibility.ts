import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import type {
  ComposerEvidence,
  HookObservation,
  WindowFocusOutcome,
  WorkspaceInfo
} from './model';
import {
  delay,
  ensureTextFile,
  isRecord,
  readJsonFile
} from './util';
import { workspaceFromRoots } from './workspace';

interface CursorPluginApi {
  addPlugin?: (config: { path: string }) => Thenable<void>;
  removePlugin?: (config: { path: string }) => Thenable<void>;
  registerPath?: (pluginPath: string) => Thenable<void> | vscode.Disposable;
  unregisterPath?: (pluginPath: string) => Thenable<void>;
}

interface CursorApiHost {
  cursor?: {
    plugins?: CursorPluginApi;
  };
}

export interface CurrentComposer {
  id?: string;
  available: boolean;
}

export interface OpenComposerResult {
  kind: 'resumed' | 'unsupported' | 'failed';
  message?: string;
}

export class CursorCompatibility {
  public async focusCurrentWindow(): Promise<WindowFocusOutcome> {
    if (vscode.window.state.focused) {
      return { kind: 'focused' };
    }

    const commands = new Set(await vscode.commands.getCommands(true));
    if (!commands.has('workbench.action.focusWindow')) {
      return {
        kind: 'unsupported',
        message:
          'Cursor does not expose workbench.action.focusWindow in this build.'
      };
    }
    try {
      await vscode.commands.executeCommand(
        'workbench.action.focusWindow'
      );
      for (let attempt = 0; attempt < 20; attempt++) {
        if (vscode.window.state.focused) {
          return { kind: 'focused' };
        }
        await delay(100);
      }
      return {
        kind: 'failed',
        message:
          'Cursor accepted the focus command but the target window did not report focus.'
      };
    } catch (error) {
      return {
        kind: 'failed',
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  public async currentComposer(): Promise<CurrentComposer> {
    const commands = new Set(await vscode.commands.getCommands(true));
    if (!commands.has('composer.getOrderedSelectedComposerIds')) {
      return { available: false };
    }
    try {
      const value = await vscode.commands.executeCommand<unknown>(
        'composer.getOrderedSelectedComposerIds'
      );
      const parsed = parseComposerResult(value);
      return {
        available: parsed.recognized,
        id: parsed.id
      };
    } catch {
      return { available: false };
    }
  }

  public async openComposer(
    nativeComposerId: string,
    enabled: boolean
  ): Promise<OpenComposerResult> {
    if (!enabled) {
      return {
        kind: 'unsupported',
        message: 'Experimental IDE session resume is disabled.'
      };
    }
    const commands = new Set(await vscode.commands.getCommands(true));
    if (!commands.has('composer.openComposer')) {
      return {
        kind: 'unsupported',
        message: 'Cursor does not expose composer.openComposer in this build.'
      };
    }
    try {
      await vscode.commands.executeCommand(
        'composer.openComposer',
        nativeComposerId,
        { view: 'pane' }
      );
      let selected: CurrentComposer = { available: false };
      for (let attempt = 0; attempt < 6; attempt++) {
        await delay(250);
        selected = await this.currentComposer();
        if (
          selected.available &&
          selected.id === nativeComposerId
        ) {
          return { kind: 'resumed' };
        }
      }
      if (selected.available) {
        return {
          kind: 'failed',
          message:
            'Cursor accepted composer.openComposer but did not select the requested Composer.'
        };
      }
      return {
        kind: 'resumed',
        message:
          'Cursor accepted the command, but selection could not be verified.'
      };
    } catch (error) {
      return {
        kind: 'failed',
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }
}

export class CursorHookBridge implements vscode.Disposable {
  public readonly inboxPath: string;
  private readonly pluginPath: string;
  private registrationKind:
    | 'addPlugin'
    | 'registerPath'
    | undefined;
  private registered = false;

  public constructor(
    private readonly globalStoragePath: string,
    instanceId: string
  ) {
    this.pluginPath = path.join(
      globalStoragePath,
      'session-observer-plugins',
      instanceId
    );
    this.inboxPath = path.join(
      globalStoragePath,
      'hook-inbox',
      instanceId
    );
  }

  public async start(): Promise<string | undefined> {
    const scriptPath = path.join(
      this.pluginPath,
      'scripts',
      'capture-session.ps1'
    );
    const manifestPath = path.join(
      this.pluginPath,
      '.cursor-plugin',
      'plugin.json'
    );
    const hooksPath = path.join(
      this.pluginPath,
      'hooks',
      'hooks.json'
    );
    await ensureTextFile(
      manifestPath,
      `${JSON.stringify(
        {
          name: 'cursor-session-explorer-observer',
          version: '1.0.0',
          description:
            'Reports local Composer identity to Cursor Session Explorer.'
        },
        undefined,
        2
      )}\n`
    );
    await ensureTextFile(scriptPath, hookScript);
    const command = [
      'powershell.exe',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      quoteCommandArgument(scriptPath),
      '-Inbox',
      quoteCommandArgument(this.inboxPath)
    ].join(' ');
    const hook = { command, timeout: 3, failClosed: false };
    await ensureTextFile(
      hooksPath,
      `${JSON.stringify(
        {
          version: 1,
          hooks: {
            sessionStart: [hook],
            beforeSubmitPrompt: [hook],
            sessionEnd: [hook]
          }
        },
        undefined,
        2
      )}\n`
    );

    const plugins = cursorPlugins();
    if (plugins?.addPlugin !== undefined) {
      await plugins.addPlugin({ path: this.pluginPath });
      this.registrationKind = 'addPlugin';
      this.registered = true;
      return undefined;
    }
    if (plugins?.registerPath !== undefined) {
      await Promise.resolve(plugins.registerPath(this.pluginPath));
      this.registrationKind = 'registerPath';
      this.registered = true;
      return undefined;
    }
    return 'Cursor plugin registration API is unavailable; hook-based session detection is disabled.';
  }

  public dispose(): void {
    if (!this.registered) {
      return;
    }
    const plugins = cursorPlugins();
    if (
      this.registrationKind === 'addPlugin' &&
      plugins?.removePlugin !== undefined
    ) {
      void plugins.removePlugin({ path: this.pluginPath });
    } else if (
      this.registrationKind === 'registerPath' &&
      plugins?.unregisterPath !== undefined
    ) {
      void plugins.unregisterPath(this.pluginPath);
    }
    this.registered = false;
  }
}

export class CurrentSessionDetector implements vscode.Disposable {
  private readonly seenHooks = new Set<string>();
  private readonly disposables: vscode.Disposable[] = [];
  private pollTimer: NodeJS.Timeout | undefined;
  private hookTimer: NodeJS.Timeout | undefined;
  private currentId: string | undefined;
  private evidence: ComposerEvidence | undefined;
  private detectionAvailable = false;

  public constructor(
    private readonly compatibility: CursorCompatibility,
    private readonly hookInboxPath: string,
    private readonly currentWorkspace: () => WorkspaceInfo | undefined,
    private readonly changed: (
      composerId: string | undefined,
      evidence: ComposerEvidence | undefined,
      detectionAvailable: boolean
    ) => void
  ) {}

  public start(): void {
    this.disposables.push(
      vscode.window.onDidChangeWindowState(state => {
        if (state.focused) {
          void this.pollInternalCommand();
          void this.readHooks();
        }
      })
    );
    this.pollTimer = setInterval(() => {
      if (vscode.window.state.focused) {
        void this.pollInternalCommand();
      }
    }, 3_000);
    this.hookTimer = setInterval(() => {
      void this.readHooks();
    }, 2_000);
    void this.pollInternalCommand();
    void this.readHooks();
  }

  public setKnownComposer(
    composerId: string,
    evidence: ComposerEvidence
  ): void {
    this.update(composerId, evidence, true);
  }

  public get value(): {
    composerId?: string;
    evidence?: ComposerEvidence;
    detectionAvailable: boolean;
  } {
    return {
      composerId: this.currentId,
      evidence: this.evidence,
      detectionAvailable: this.detectionAvailable
    };
  }

  public dispose(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.hookTimer !== undefined) {
      clearInterval(this.hookTimer);
      this.hookTimer = undefined;
    }
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  private async pollInternalCommand(): Promise<void> {
    const current = await this.compatibility.currentComposer();
    if (!current.available) {
      return;
    }
    this.update(
      current.id,
      current.id === undefined ? undefined : 'internal-command',
      true
    );
  }

  private async readHooks(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.hookInboxPath);
    } catch {
      return;
    }
    const workspace = this.currentWorkspace();
    if (workspace === undefined) {
      return;
    }

    for (const name of names) {
      if (!name.endsWith('.json') || this.seenHooks.has(name)) {
        continue;
      }
      this.seenHooks.add(name);
      const candidate = path.join(this.hookInboxPath, name);
      try {
        const observation = await readJsonFile<HookObservation>(
          candidate
        );
        if (
          observation?.schemaVersion !== 1 ||
          Date.now() - observation.observedAt > 60_000 ||
          observation.isBackgroundAgent === true
        ) {
          continue;
        }
        const observedWorkspace = workspaceFromRoots(
          observation.workspaceRoots
        );
        if (observedWorkspace.key !== workspace.key) {
          continue;
        }
        if (
          observation.eventName === 'sessionEnd' &&
          observation.conversationId === this.currentId
        ) {
          this.update(undefined, undefined, true);
        } else if (observation.conversationId !== undefined) {
          this.update(observation.conversationId, 'hook', true);
        }
      } finally {
        await rm(candidate, { force: true }).catch(() => undefined);
      }
    }

    if (this.seenHooks.size > 2_000) {
      const excess = this.seenHooks.size - 2_000;
      let removed = 0;
      for (const name of this.seenHooks) {
        this.seenHooks.delete(name);
        removed++;
        if (removed >= excess) {
          break;
        }
      }
    }
  }

  private update(
    composerId: string | undefined,
    evidence: ComposerEvidence | undefined,
    detectionAvailable: boolean
  ): void {
    const stateChanged =
      composerId === this.currentId &&
      evidence === this.evidence &&
      detectionAvailable === this.detectionAvailable
        ? false
        : true;
    if (!stateChanged && !detectionAvailable) {
      return;
    }
    this.currentId = composerId;
    this.evidence = evidence;
    this.detectionAvailable = detectionAvailable;
    this.changed(composerId, evidence, detectionAvailable);
  }
}

export async function cleanOldHookObservations(
  inboxPath: string,
  maximumAgeMilliseconds = 120_000
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(inboxPath);
  } catch {
    return;
  }
  const cutoff = Date.now() - maximumAgeMilliseconds;
  await Promise.allSettled(
    names
      .filter(name => name.endsWith('.json'))
      .map(async name => {
        const candidate = path.join(inboxPath, name);
        const observation = await readJsonFile<HookObservation>(candidate);
        if (
          observation === undefined ||
          observation.observedAt < cutoff
        ) {
          await rm(candidate, { force: true });
        }
      })
  );
}

function cursorPlugins(): CursorPluginApi | undefined {
  return (vscode as unknown as CursorApiHost).cursor?.plugins;
}

function parseComposerResult(value: unknown): {
  recognized: boolean;
  id?: string;
} {
  if (Array.isArray(value)) {
    return {
      recognized: value.length === 0 || value.some(isComposerShape),
      id: firstComposerId(value)
    };
  }
  if (typeof value === 'string') {
    return {
      recognized: validComposerId(value),
      id: validComposerId(value) ? value : undefined
    };
  }
  if (isRecord(value)) {
    const recognized = [
      'composerId',
      'id',
      'selectedComposerId',
      'selectedComposerIds',
      'orderedSelectedComposerIds'
    ].some(name => Object.prototype.hasOwnProperty.call(value, name));
    return { recognized, id: firstComposerId(value) };
  }
  return { recognized: false };
}

function firstComposerId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return validComposerId(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const id = firstComposerId(item);
      if (id !== undefined) {
        return id;
      }
    }
    return undefined;
  }
  if (isRecord(value)) {
    for (const name of [
      'composerId',
      'id',
      'selectedComposerId',
      'selectedComposerIds',
      'orderedSelectedComposerIds'
    ]) {
      const id = firstComposerId(value[name]);
      if (id !== undefined) {
        return id;
      }
    }
  }
  return undefined;
}

function isComposerShape(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    (isRecord(value) &&
      ['composerId', 'id', 'selectedComposerId'].some(name =>
        Object.prototype.hasOwnProperty.call(value, name)
      ))
  );
}

function validComposerId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,512}$/.test(value);
}

function quoteCommandArgument(value: string): string {
  return `"${value.replace(/"/g, '')}"`;
}

const hookScript = String.raw`param(
    [Parameter(Mandatory = $true)]
    [string]$Inbox
)

$ErrorActionPreference = "Stop"
try {
    $raw = [Console]::In.ReadToEnd()
    $payload = ConvertFrom-Json -InputObject $raw
    $conversationId = $payload.conversation_id
    if ([string]::IsNullOrWhiteSpace($conversationId)) {
        $conversationId = $payload.session_id
    }
    $roots = @()
    if ($null -ne $payload.workspace_roots) {
        $roots = @($payload.workspace_roots | ForEach-Object { [string]$_ })
    }
    $event = [ordered]@{
        schemaVersion = 1
        eventId = [Guid]::NewGuid().ToString("N")
        eventName = [string]$payload.hook_event_name
        conversationId = if ([string]::IsNullOrWhiteSpace($conversationId)) { $null } else { [string]$conversationId }
        workspaceRoots = $roots
        isBackgroundAgent = if ($null -eq $payload.is_background_agent) { $false } else { [bool]$payload.is_background_agent }
        observedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    [IO.Directory]::CreateDirectory($Inbox) | Out-Null
    $name = "$($event.observedAt)-$($event.eventId)"
    $temporary = [IO.Path]::Combine($Inbox, "$name.tmp")
    $destination = [IO.Path]::Combine($Inbox, "$name.json")
    [IO.File]::WriteAllText($temporary, ($event | ConvertTo-Json -Compress))
    Move-Item -LiteralPath $temporary -Destination $destination -Force
} catch {
    # Session detection must always fail open.
}
[Console]::Out.WriteLine("{}")
exit 0
`;
