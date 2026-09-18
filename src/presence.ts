import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  ComposerEvidence,
  MachineStatus,
  SessionInfo,
  WindowPresence,
  WorkspaceInfo
} from './model';
import { catalogSchemaVersion } from './model';
import {
  atomicWriteJson,
  readJsonFile
} from './util';

const heartbeatMilliseconds = 4_000;
const scanMilliseconds = 2_000;
const staleMilliseconds = 15_000;

export interface InstanceFocusControl {
  pipeName: string;
  token: string;
}

export class InstanceRegistry {
  private readonly instancesPath: string;
  private readonly ownPath: string;
  private readonly startedAt = Date.now();
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private scanTimer: NodeJS.Timeout | undefined;
  private currentComposerId: string | undefined;
  private composerEvidence: ComposerEvidence | undefined;
  private composerObservedAt: number | undefined;
  private composerDetectionAvailable = false;
  private lastFocusedAt: number | undefined;
  private instances: WindowPresence[] = [];
  private lastSignature = '';
  private disposed = false;
  private writeChain: Promise<void> = Promise.resolve();

  public constructor(
    globalStoragePath: string,
    public readonly instanceId: string,
    private readonly cursorVersion: string,
    public readonly extensionVersion: string,
    private readonly currentWorkspace: () => WorkspaceInfo | undefined,
    private readonly isFocused: () => boolean,
    private readonly focusControl: InstanceFocusControl | undefined,
    private readonly changed: (instances: readonly WindowPresence[]) => void,
    public readonly catalogVersion: number = catalogSchemaVersion
  ) {
    this.instancesPath = path.join(globalStoragePath, 'instances');
    this.ownPath = path.join(
      this.instancesPath,
      `${instanceId}.json`
    );
  }

  public async start(): Promise<void> {
    if (this.isFocused()) {
      this.lastFocusedAt = Date.now();
    }
    await this.writeHeartbeat();
    await this.scan();
    this.heartbeatTimer = setInterval(() => {
      void this.writeHeartbeat();
    }, heartbeatMilliseconds);
    this.scanTimer = setInterval(() => {
      void this.scan();
    }, scanMilliseconds);
  }

  public updateComposer(
    composerId: string | undefined,
    evidence: ComposerEvidence | undefined,
    detectionAvailable: boolean
  ): void {
    this.currentComposerId = composerId;
    this.composerEvidence = evidence;
    this.composerObservedAt = Date.now();
    this.composerDetectionAvailable = detectionAvailable;
    void this.writeHeartbeat();
  }

  public requestImmediateHeartbeat(): void {
    void this.writeHeartbeat();
  }

  public updateFocus(focused: boolean): void {
    if (focused) {
      this.lastFocusedAt = Date.now();
    }
    void this.writeHeartbeat();
  }

  public get liveInstances(): readonly WindowPresence[] {
    return this.instances;
  }

  public get isLeader(): boolean {
    const leader = electCatalogLeader(
      this.instances,
      this.catalogVersion
    );
    return leader?.instanceId === this.instanceId;
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.scanTimer !== undefined) {
      clearInterval(this.scanTimer);
      this.scanTimer = undefined;
    }
    await this.writeChain;
    await rm(this.ownPath, { force: true }).catch(() => undefined);
  }

  private writeHeartbeat(): Promise<void> {
    if (this.disposed) {
      return this.writeChain;
    }
    const presence: WindowPresence = {
      schemaVersion: 1,
      instanceId: this.instanceId,
      extensionHostPid: process.pid,
      startedAt: this.startedAt,
      extensionVersion: this.extensionVersion,
      catalogSchemaVersion: this.catalogVersion,
      workspace: this.currentWorkspace(),
      focused: this.isFocused(),
      lastFocusedAt: this.lastFocusedAt,
      focusPipeName: this.focusControl?.pipeName,
      focusToken: this.focusControl?.token,
      currentComposerId: this.currentComposerId,
      composerEvidence: this.composerEvidence,
      composerObservedAt: this.composerObservedAt,
      composerDetectionAvailable: this.composerDetectionAvailable,
      cursorVersion: this.cursorVersion,
      updatedAt: Date.now()
    };
    this.writeChain = this.writeChain
      .then(() => atomicWriteJson(this.ownPath, presence))
      .catch(() => undefined);
    return this.writeChain;
  }

  private async scan(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.instancesPath);
    } catch {
      names = [];
    }
    const cutoff = Date.now() - staleMilliseconds;
    const live: WindowPresence[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) {
        continue;
      }
      const candidate = path.join(this.instancesPath, name);
      const presence = await readJsonFile<WindowPresence>(candidate);
      if (
        presence?.schemaVersion === 1 &&
        presence.updatedAt >= cutoff &&
        typeof presence.instanceId === 'string'
      ) {
        live.push(presence);
      } else {
        await rm(candidate, { force: true }).catch(() => undefined);
      }
    }
    if (!live.some(item => item.instanceId === this.instanceId)) {
      await this.writeHeartbeat();
      const own = await readJsonFile<WindowPresence>(this.ownPath);
      if (own !== undefined) {
        live.push(own);
      }
    }
    live.sort((left, right) =>
      left.instanceId.localeCompare(right.instanceId)
    );
    const signature = JSON.stringify(
      live.map(item => [
        item.instanceId,
        item.extensionVersion,
        item.catalogSchemaVersion,
        item.workspace?.key,
        item.focused,
        item.lastFocusedAt,
        item.focusPipeName,
        item.currentComposerId,
        item.composerDetectionAvailable,
        item.composerObservedAt === undefined
          ? false
          : item.composerObservedAt >= Date.now() - 30_000
      ])
    );
    this.instances = live;
    if (signature !== this.lastSignature) {
      this.lastSignature = signature;
      this.changed(live);
    }
  }
}

export function electCatalogLeader(
  instances: readonly WindowPresence[],
  requiredCatalogVersion: number
): WindowPresence | undefined {
  return instances
    .filter(
      instance =>
        (instance.catalogSchemaVersion ?? 1) === requiredCatalogVersion
    )
    .sort(
      (left, right) =>
        compareVersions(
          right.extensionVersion,
          left.extensionVersion
        ) ||
        left.startedAt - right.startedAt ||
        left.instanceId.localeCompare(right.instanceId)
    )[0];
}

function compareVersions(
  left: string | undefined,
  right: string | undefined
): number {
  const leftParts = numericVersion(left);
  const rightParts = numericVersion(right);
  if (leftParts !== undefined && rightParts !== undefined) {
    const length = Math.max(leftParts.length, rightParts.length);
    for (let index = 0; index < length; index++) {
      const difference =
        (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
      if (difference !== 0) {
        return difference;
      }
    }
    return 0;
  }
  return (left ?? '').localeCompare(right ?? '', undefined, {
    numeric: true,
    sensitivity: 'base'
  });
}

function numericVersion(value: string | undefined): number[] | undefined {
  if (value === undefined || !/^\d+(?:\.\d+)*$/.test(value)) {
    return undefined;
  }
  return value.split('.').map(Number);
}

export interface WorkspaceLocation {
  kind: 'current' | 'other' | 'closed';
  otherWindowCount: number;
}

export interface SessionStatus {
  lifecycle: 'live' | 'closed' | 'unknown';
  location: 'current' | 'other' | 'selected' | 'none';
  evidence: string;
}

export function resolveWorkspaceLocation(
  workspace: WorkspaceInfo,
  instances: readonly WindowPresence[],
  currentInstanceId: string
): WorkspaceLocation {
  const matches = instances.filter(
    instance => instance.workspace?.key === workspace.key
  );
  const current = matches.some(
    instance => instance.instanceId === currentInstanceId
  );
  const otherWindowCount = matches.filter(
    instance => instance.instanceId !== currentInstanceId
  ).length;
  return {
    kind: current ? 'current' : otherWindowCount > 0 ? 'other' : 'closed',
    otherWindowCount
  };
}

export function resolveSessionStatus(
  session: SessionInfo,
  instances: readonly WindowPresence[],
  currentInstanceId: string,
  machineStatus: MachineStatus | undefined
): SessionStatus {
  const live = instances.filter(
    instance =>
      instance.composerObservedAt !== undefined &&
      instance.composerObservedAt >= Date.now() - 30_000 &&
      instance.currentComposerId?.localeCompare(
        session.nativeId,
        undefined,
        { sensitivity: 'base' }
      ) === 0
  );
  const current = live.find(
    instance => instance.instanceId === currentInstanceId
  );
  if (current !== undefined) {
    return {
      lifecycle: 'live',
      location: 'current',
      evidence: current.composerEvidence ?? 'extension heartbeat'
    };
  }
  const other = live[0];
  if (other !== undefined) {
    return {
      lifecycle: 'live',
      location: 'other',
      evidence: other.composerEvidence ?? 'extension heartbeat'
    };
  }

  if (session.selectedInStore) {
    return {
      lifecycle: 'unknown',
      location: 'selected',
      evidence: 'Cursor SQLite selected-composer hint'
    };
  }

  const trackedCount = instances.length;
  const reportedCount = machineStatus?.reportedWindowCount;
  const hasUntracked =
    reportedCount !== undefined && reportedCount > trackedCount;
  const workspaceInstances = instances.filter(
    instance => instance.workspace?.key === session.workspace.key
  );
  const detectionCompleted = workspaceInstances.some(
    instance => instance.composerDetectionAvailable
  );
  const exactMachineCount =
    machineStatus?.probe === 'native-window-list' &&
    machineStatus.reportedWindowCount !== undefined &&
    Date.now() - machineStatus.observedAt <= 90_000;
  const everyWorkspaceWindowDetectable =
    workspaceInstances.length === 0 ||
    workspaceInstances.every(
      instance => instance.composerDetectionAvailable
    );

  if (
    hasUntracked ||
    !exactMachineCount ||
    !everyWorkspaceWindowDetectable ||
    (workspaceInstances.length > 0 && !detectionCompleted)
  ) {
    return {
      lifecycle: 'unknown',
      location: 'none',
      evidence: hasUntracked
        ? 'one or more Cursor windows are not tracked'
        : 'session detection unavailable'
    };
  }

  return {
    lifecycle: 'closed',
    location: 'none',
    evidence: 'no live session evidence'
  };
}
