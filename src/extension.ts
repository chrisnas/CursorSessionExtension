import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { defaultCursorPaths, discoveryLimitsFromConfiguration } from './cursorPaths';
import {
  CurrentSessionDetector,
  CursorCompatibility,
  CursorHookBridge,
  cleanOldHookObservations
} from './cursorCompatibility';
import { LaunchIntentCoordinator } from './launchIntent';
import type {
  CatalogSnapshot,
  LaunchIntent,
  MachineStatus,
  SessionInfo,
  WindowPresence,
  WorkspaceInfo
} from './model';
import { InstanceRegistry } from './presence';
import { MachineCatalogSynchronizer, type DiscoveryStatus } from './synchronizer';
import { SessionDetailsProvider } from './sessionDetails';
import {
  SessionTreeNode,
  SessionTreeProvider
} from './tree';
import {
  atomicWriteJson,
  createId,
  errorMessage,
  stableHash
} from './util';
import { WindowFocusCoordinator } from './windowFocus';
import { WindowsNativeFocus } from './windowsNativeFocus';
import { probeCursorWindows } from './windowsProbe';
import { workspaceFromRoots } from './workspace';

interface Runtime {
  dispose(): Promise<void>;
}

let runtime: Runtime | undefined;

export async function activate(
  context: vscode.ExtensionContext
): Promise<void> {
  const output = vscode.window.createOutputChannel(
    'Cursor Session Explorer',
    { log: true }
  );
  context.subscriptions.push(output);
  const extensionVersion = String(
    context.extension.packageJSON['version'] ?? 'unknown'
  );
  output.info(
    `Activating Cursor Session Explorer ${extensionVersion}.`
  );
  const log = (message: string): void => output.info(message);
  const globalStoragePath = context.globalStorageUri.fsPath;
  await mkdir(globalStoragePath, { recursive: true });

  const instanceId = createId();
  const compatibility = new CursorCompatibility();

  // Declared before any consumer (e.g. the native focus helper below) so the
  // closure is never invoked while `currentWorkspace` is still in its temporal
  // dead zone during activation.
  const currentWorkspace = (): WorkspaceInfo | undefined => {
    const roots = (vscode.workspace.workspaceFolders ?? [])
      .filter(folder => folder.uri.scheme === 'file')
      .map(folder => folder.uri.fsPath);
    return roots.length === 0
      ? undefined
      : workspaceFromRoots(roots);
  };

  // Long-lived services register their teardown here as soon as they are
  // created. A failure part way through activation (or a normal deactivate)
  // then disposes every one of them—timers, the focus pipe server, plugin
  // registrations—instead of orphaning them.
  const disposers: Array<() => Promise<void> | void> = [];
  const disposeAll = async (): Promise<void> => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        await dispose();
      } catch (error) {
        output.warn(`Error during shutdown: ${errorMessage(error)}`);
      }
    }
  };

  try {
    const windowsNativeFocus = new WindowsNativeFocus(
      context.extensionUri.fsPath,
      () => vscode.window.state.focused,
      message => output.info(message),
      undefined,
      () => currentWorkspace()
    );
    await windowsNativeFocus.captureForegroundWindow();
    void windowsNativeFocus.ensureHandle();
    const windowFocus = new WindowFocusCoordinator(
      globalStoragePath,
      instanceId,
      async () => {
        const compatibilityResult =
          await compatibility.focusCurrentWindow();
        if (compatibilityResult.kind === 'focused') {
          return compatibilityResult;
        }
        const nativeResult =
          await windowsNativeFocus.focusCapturedWindow();
        if (
          nativeResult.kind === 'unsupported' &&
          compatibilityResult.kind === 'failed'
        ) {
          return compatibilityResult;
        }
        return nativeResult;
      },
      message => output.warn(message)
    );
    disposers.push(() => windowFocus.dispose());
    let focusControl:
      | { pipeName: string; token: string }
      | undefined;
    try {
      await windowFocus.start();
      focusControl = {
        pipeName: windowFocus.pipeName,
        token: windowFocus.token
      };
    } catch (error) {
      output.warn(
        `Could not start cross-window focus control: ${errorMessage(error)}`
      );
    }
    const hookBridge = new CursorHookBridge(
      globalStoragePath,
      instanceId
    );
    disposers.push(() => hookBridge.dispose());
    const launchIntents = new LaunchIntentCoordinator(
      globalStoragePath,
      instanceId
    );
    const liveProvider = new SessionTreeProvider(instanceId, 'live');
    const otherProvider = new SessionTreeProvider(instanceId, 'other');
    const liveTreeView = vscode.window.createTreeView(
      'cursorSessions.liveWorkspaces',
      {
        treeDataProvider: liveProvider,
        showCollapseAll: true
      }
    );
    const otherTreeView = vscode.window.createTreeView(
      'cursorSessions.otherWorkspaces',
      {
        treeDataProvider: otherProvider,
        showCollapseAll: true
      }
    );
    context.subscriptions.push(
      liveTreeView,
      otherTreeView,
      liveProvider,
      otherProvider
    );

    let snapshot: CatalogSnapshot | undefined;
    let machineStatus: MachineStatus | undefined;
    let instances: readonly WindowPresence[] = [];
    let isLeader = false;
    let discovery: DiscoveryStatus | undefined;
    const sessionDetails = new SessionDetailsProvider(
      instanceId,
      () => ({ snapshot, instances, machineStatus })
    );
    sessionDetails.register(context);
    const updateViewMessage = (): void => {
      const progress = discovery === 'scanning'
        ? snapshot?.provisional ? 'Discovering (preliminary)' : 'Scanning…'
        : discovery === 'timed-out' ? 'Scan timed out'
        : discovery === 'cancelled' ? 'Scan cancelled'
        : discovery === 'failed' ? 'Scan failed' : undefined;
      if (snapshot === undefined) {
        const discovering = progress && discovery !== 'scanning'
          ? `${progress}. Use Refresh to retry.`
          : 'Discovering local Cursor sessions…';
        liveTreeView.message = discovering;
        otherTreeView.message = discovering;
        return;
      }
      const reported = machineStatus?.reportedWindowCount;
      const additional =
        reported === undefined ? 0 : Math.max(0, reported - instances.length);
      const parts = [
        `${snapshot.sessions.length} sessions`,
        `${snapshot.plans.length} plans`,
        `${instances.length} tracked window${
          instances.length === 1 ? '' : 's'
        }`,
        `catalog v${snapshot.schemaVersion} by ${snapshot.writerExtensionVersion}`
      ];
      if (progress) {
        parts.unshift(progress);
      }
      if (additional > 0) {
        parts.push(`${additional} untracked`);
      }
      if (snapshot.warnings.length > 0) {
        parts.push(`${snapshot.warnings.length} warning${
          snapshot.warnings.length === 1 ? '' : 's'
        }`);
      }
      if (isLeader) {
        parts.push('catalog leader');
      }
      const message = parts.join(' · ');
      liveTreeView.message = message;
      otherTreeView.message = message;
    };

    const registry = new InstanceRegistry(
      globalStoragePath,
      instanceId,
      `${vscode.env.appName} ${vscode.version}`,
      extensionVersion,
      currentWorkspace,
      () => vscode.window.state.focused,
      focusControl,
      nextInstances => {
        instances = nextInstances;
        liveProvider.updateInstances(nextInstances);
        otherProvider.updateInstances(nextInstances);
        sessionDetails.refresh();
        updateViewMessage();
      }
    );
    disposers.push(() => registry.dispose());

    const detector = new CurrentSessionDetector(
      compatibility,
      hookBridge.inboxPath,
      currentWorkspace,
      (composerId, evidence, detectionAvailable) => {
        registry.updateComposer(
          composerId,
          evidence,
          detectionAvailable
        );
      }
    );
    disposers.push(() => detector.dispose());

    const configuration = vscode.workspace.getConfiguration(
      'cursorSessions'
    );
    const cursorPaths = defaultCursorPaths();
    const limits = discoveryLimitsFromConfiguration((name, fallback) =>
      configuration.get<number>(name, fallback)
    );
    const synchronizer = new MachineCatalogSynchronizer(
      globalStoragePath,
      cursorPaths,
      limits,
      registry,
      {
        watchEnabled: configuration.get<boolean>('watchEnabled', true),
        discoveryTimeoutSeconds: configuration.get<number>('discoveryTimeoutSeconds', 120),
        recoveryScanSeconds: configuration.get<number>(
          'recoveryScanSeconds',
          60
        ),
        diagnosticProbeSeconds: configuration.get<number>(
          'diagnosticProbeSeconds',
          30
        )
      },
      (nextSnapshot, nextMachineStatus, nextIsLeader, nextDiscovery) => {
        isLeader = nextIsLeader;
        if (discovery !== nextDiscovery) {
          discovery = nextDiscovery;
          void vscode.commands.executeCommand('setContext', 'cursorSessions.scanning', discovery === 'scanning');
        }
        if (snapshot !== nextSnapshot || machineStatus !== nextMachineStatus) {
          snapshot = nextSnapshot;
          machineStatus = nextMachineStatus;
          liveProvider.updateCatalog(nextSnapshot, nextMachineStatus);
          otherProvider.updateCatalog(nextSnapshot, nextMachineStatus);
          sessionDetails.refresh();
        }
        updateViewMessage();
      },
      log,
      () => probeCursorWindows(() => windowsNativeFocus.listCursorWindows())
    );
    disposers.push(() => synchronizer.dispose());

    const workspaceChanged = vscode.workspace.onDidChangeWorkspaceFolders(
      () => {
        registry.requestImmediateHeartbeat();
        liveProvider.refresh();
        otherProvider.refresh();
      }
    );
    const windowChanged = vscode.window.onDidChangeWindowState(event => {
      registry.updateFocus(event.focused);
      if (event.focused) {
        void windowsNativeFocus.captureForegroundWindow();
      }
      liveProvider.refresh();
      otherProvider.refresh();
      sessionDetails.refresh();
    });
    const configurationChanged =
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('cursorSessions')) {
          void synchronizer.requestRefresh();
        }
      });
    context.subscriptions.push(
      workspaceChanged,
      windowChanged,
      configurationChanged
    );

    registerCommands(
      context,
      synchronizer,
      launchIntents,
      windowFocus,
      windowsNativeFocus,
      sessionDetails,
      instanceId,
      globalStoragePath,
      () => instances,
      () => snapshot,
      log,
      message => output.warn(message)
    );

    await registry.start();
    void windowsNativeFocus.captureForegroundWindow();
    detector.start();
    try {
      await claimPendingResume(
        launchIntents,
        compatibility,
        detector,
        registry,
        currentWorkspace
      );
    } catch (error) {
      output.error(
        `Could not claim pending resume request: ${errorMessage(error)}`
      );
    }
    try {
      const warning = await hookBridge.start();
      if (warning !== undefined) {
        output.warn(warning);
      }
    } catch (error) {
      output.warn(
        `Could not register Cursor session hooks: ${errorMessage(error)}`
      );
    }
    void synchronizer.start().catch(error => {
      output.error(`Catalog synchronization failed: ${errorMessage(error)}`);
    });
    void cleanOldHookObservations(hookBridge.inboxPath);
    void launchIntents.cleanup();

    runtime = {
      dispose: disposeAll
    };
  } catch (error) {
    await disposeAll();
    throw error;
  }
}

export async function deactivate(): Promise<void> {
  const active = runtime;
  runtime = undefined;
  await active?.dispose();
}

function registerCommands(
  context: vscode.ExtensionContext,
  synchronizer: MachineCatalogSynchronizer,
  launchIntents: LaunchIntentCoordinator,
  windowFocus: WindowFocusCoordinator,
  windowsNativeFocus: WindowsNativeFocus,
  sessionDetails: SessionDetailsProvider,
  currentInstanceId: string,
  globalStoragePath: string,
  getInstances: () => readonly WindowPresence[],
  getSnapshot: () => CatalogSnapshot | undefined,
  log: (message: string) => void,
  warn: (message: string) => void
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('cursorSessions.refresh', async () => {
      await synchronizer.requestRefresh();
    }),
    vscode.commands.registerCommand('cursorSessions.cancelDiscovery', () => {
      synchronizer.cancelDiscovery();
    }),
    vscode.commands.registerCommand(
      'cursorSessions.openWorkspace',
      async (node: SessionTreeNode) => {
        if (node?.kind !== 'workspace' || node.workspace === undefined) {
          return;
        }
        await openWorkspaceInNewWindow(
          node.workspace,
          globalStoragePath
        );
      }
    ),
    vscode.commands.registerCommand(
      'cursorSessions.switchToWorkspace',
      async (node: SessionTreeNode) => {
        if (node?.kind !== 'workspace' || node.workspace === undefined) {
          return;
        }
        await switchToWorkspaceWindow(
          node.workspace,
          currentInstanceId,
          getInstances(),
          getSnapshot(),
          windowFocus,
          windowsNativeFocus,
          globalStoragePath,
          log,
          warn
        );
      }
    ),
    vscode.commands.registerCommand(
      'cursorSessions.showSessionDetails',
      async (node: SessionTreeNode) => {
        if (node?.kind !== 'session' || node.session === undefined) {
          return;
        }
        await sessionDetails.open(node.session);
      }
    ),
    vscode.commands.registerCommand(
      'cursorSessions.resumeSession',
      async (node: SessionTreeNode) => {
        if (node?.kind !== 'session' || node.session === undefined) {
          return;
        }
        const catalog = getSnapshot();
        if (catalog?.provisional) {
          void vscode.window.showInformationMessage('Wait for session discovery to finish before resuming.');
          return;
        }
        const session = catalog?.sessions.find(item => item.catalogId === node.session?.catalogId);
        if (!session) {
          return;
        }
        await resumeSessionInNewWindow(
          session,
          launchIntents,
          globalStoragePath
        );
      }
    ),
    vscode.commands.registerCommand(
      'cursorSessions.openPlan',
      async (node: SessionTreeNode) => {
        if (node?.kind !== 'plan' || node.plan === undefined) {
          return;
        }
        const uri = vscode.Uri.file(node.plan.path);
        try {
          await vscode.workspace.fs.stat(uri);
          await vscode.window.showTextDocument(uri, {
            preview: false,
            preserveFocus: false
          });
        } catch {
          void vscode.window.showWarningMessage(
            `The plan file no longer exists: ${node.plan.path}`
          );
        }
      }
    )
  );
}

interface CursorWindowPick extends vscode.QuickPickItem {
  presence: WindowPresence;
}

async function switchToWorkspaceWindow(
  workspace: WorkspaceInfo,
  currentInstanceId: string,
  instances: readonly WindowPresence[],
  snapshot: CatalogSnapshot | undefined,
  windowFocus: WindowFocusCoordinator,
  windowsNativeFocus: WindowsNativeFocus,
  globalStoragePath: string,
  log: (message: string) => void,
  warn: (message: string) => void
): Promise<void> {
  const candidates = instances
    .filter(
      instance =>
        instance.instanceId !== currentInstanceId &&
        instance.workspace?.key === workspace.key
    )
    .sort(compareWindowPresence);

  if (candidates.length === 0) {
    await offerWindowFallback(
      workspace,
      'No other tracked Cursor window currently has this workspace open.',
      globalStoragePath
    );
    return;
  }

  let target = candidates[0];
  if (candidates.length > 1) {
    const picks = candidates.map(candidate =>
      windowPick(candidate, snapshot)
    );
    const selected = await vscode.window.showQuickPick(picks, {
      placeHolder: `Select the Cursor window for ${workspace.label}`,
      matchOnDescription: true,
      matchOnDetail: true
    });
    target = selected?.presence;
  }
  if (target === undefined) {
    return;
  }

  const pipeResult = await windowFocus.requestFocus(target);
  if (pipeResult.kind === 'focused') {
    return;
  }

  log(
    `Cross-window pipe focus returned ${pipeResult.kind}${
      pipeResult.message === undefined ? '' : `: ${pipeResult.message}`
    }. Trying requester-side EnumWindows → match workspace title → SetForegroundWindow for "${workspace.label}".`
  );
  const nativeResult = await windowsNativeFocus.focusExternalWorkspace(
    target.workspace ?? workspace
  );
  if (nativeResult.kind === 'focused') {
    return;
  }

  const detailParts: string[] = [
    pipeResult.message === undefined
      ? `Cross-window pipe returned ${pipeResult.kind}.`
      : `Cross-window pipe: ${pipeResult.message}`
  ];
  if (
    nativeResult.message !== undefined &&
    nativeResult.message.length > 0 &&
    nativeResult.message !== pipeResult.message
  ) {
    detailParts.push(nativeResult.message);
  }
  const userDetail =
    detailParts.length > 0
      ? detailParts.join(' ')
      : 'Window focus failed without a detailed reason.';
  warn(
    `Window focus for instance ${target.instanceId} failed: ${userDetail}`
  );
  await offerWindowFallback(
    workspace,
    userDetail,
    globalStoragePath
  );
}

function compareWindowPresence(
  left: WindowPresence,
  right: WindowPresence
): number {
  return (
    Number(right.focused) - Number(left.focused) ||
    (right.lastFocusedAt ?? right.startedAt) -
      (left.lastFocusedAt ?? left.startedAt) ||
    right.startedAt - left.startedAt ||
    left.instanceId.localeCompare(right.instanceId)
  );
}

function windowPick(
  presence: WindowPresence,
  snapshot: CatalogSnapshot | undefined
): CursorWindowPick {
  const currentComposerId = presence.currentComposerId;
  const activeSession =
    currentComposerId === undefined
      ? undefined
      : snapshot?.sessions.find(
          session =>
            session.nativeId.localeCompare(
              currentComposerId,
              undefined,
              { sensitivity: 'base' }
            ) === 0
        );
  const label =
    activeSession === undefined
      ? '$(multiple-windows) Cursor window'
      : `$(comment-discussion) ${activeSession.title}`;
  const focusDescription = presence.focused
    ? 'focused now'
    : presence.lastFocusedAt === undefined
      ? `tracked since ${formatClockTime(presence.startedAt)}`
      : `last focused ${formatClockTime(presence.lastFocusedAt)}`;
  const focusAvailable =
    presence.focusPipeName !== undefined &&
    presence.focusToken !== undefined;
  return {
    label,
    description: focusDescription,
    detail: `Extension ${presence.extensionVersion ?? 'legacy'} · catalog v${
      presence.catalogSchemaVersion ?? 1
    } · extension host PID ${presence.extensionHostPid} · instance ${presence.instanceId.slice(0, 8)}${
      focusAvailable ? '' : ' · reload required for automatic focus'
    }`,
    presence
  };
}

function formatClockTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

async function offerWindowFallback(
  workspace: WorkspaceInfo,
  message: string,
  globalStoragePath: string
): Promise<void> {
  const selected = await vscode.window.showWarningMessage(
    message,
    'Choose Cursor Window…',
    'Open New Cursor Window'
  );
  if (selected === 'Choose Cursor Window…') {
    try {
      await vscode.commands.executeCommand(
        'workbench.action.switchWindow'
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not open Cursor's window picker: ${errorMessage(error)}`
      );
    }
  } else if (selected === 'Open New Cursor Window') {
    await openWorkspaceInNewWindow(workspace, globalStoragePath);
  }
}

async function resumeSessionInNewWindow(
  session: SessionInfo,
  launchIntents: LaunchIntentCoordinator,
  globalStoragePath: string
): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(session.nativeId)) {
    void vscode.window.showErrorMessage(
      'This Cursor session has an invalid native Composer ID.'
    );
    return;
  }
  if (session.workspace.roots.length === 0) {
    void vscode.window.showErrorMessage(
      'This Cursor session has no workspace folder to open.'
    );
    return;
  }

  let intent: LaunchIntent;
  try {
    intent = await launchIntents.create(session);
  } catch (error) {
    void vscode.window.showWarningMessage(errorMessage(error));
    return;
  }
  try {
    await openWorkspaceInNewWindow(
      session.workspace,
      globalStoragePath
    );
  } catch (error) {
    await launchIntents.cancel(intent);
    void vscode.window.showErrorMessage(
      `Could not open the workspace: ${errorMessage(error)}`
    );
    return;
  }
  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Resuming “${session.title}” in a new Cursor window`,
      cancellable: false
    },
    () => launchIntents.waitForResult(intent.requestId)
  );
  if (result?.kind === 'resumed') {
    return;
  }
  const suffix =
    result?.message === undefined ? '' : ` ${result.message}`;
  void vscode.window.showWarningMessage(
    `The workspace opened, but Cursor could not automatically resume the IDE session.${suffix}`
  );
}

async function openWorkspaceInNewWindow(
  workspace: WorkspaceInfo,
  globalStoragePath: string
): Promise<void> {
  if (workspace.roots.length === 0) {
    void vscode.window.showErrorMessage(
      'This workspace has no local folder to open.'
    );
    return;
  }
  let uri: vscode.Uri;
  if (workspace.roots.length === 1) {
    uri = vscode.Uri.file(workspace.roots[0]!);
  } else {
    const generatedPath = path.join(
      globalStoragePath,
      'generated-workspaces',
      `${stableHash(workspace.key, 20)}.code-workspace`
    );
    await atomicWriteJson(generatedPath, {
      folders: workspace.roots.map(root => ({ path: root }))
    });
    uri = vscode.Uri.file(generatedPath);
  }
  await vscode.commands.executeCommand(
    'vscode.openFolder',
    uri,
    { forceNewWindow: true }
  );
}

async function claimPendingResume(
  launchIntents: LaunchIntentCoordinator,
  compatibility: CursorCompatibility,
  detector: CurrentSessionDetector,
  registry: InstanceRegistry,
  currentWorkspace: () => WorkspaceInfo | undefined
): Promise<void> {
  const workspace = currentWorkspace();
  if (workspace === undefined) {
    return;
  }
  await launchIntents.claimForWorkspace(
    workspace,
    registry.instanceId,
    async intent => {
      const enabled = vscode.workspace
        .getConfiguration('cursorSessions')
        .get<boolean>('experimentalIdeResume', true);
      const result = await compatibility.openComposer(
        intent.nativeSessionId,
        enabled
      );
      if (result.kind === 'resumed') {
        detector.setKnownComposer(
          intent.nativeSessionId,
          'launch-intent'
        );
      }
      return result;
    }
  );
}
