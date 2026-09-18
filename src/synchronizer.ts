import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CursorPaths } from './cursorPaths';
import type {
  CatalogSnapshot,
  DiscoveryLimits,
  MachineStatus
} from './model';
import { CursorCatalogService } from './catalog';
import {
  CatalogWatcher,
  type CatalogWatcherOptions
} from './catalogWatcher';
import type { InstanceRegistry } from './presence';
import {
  createId,
  readJsonFile,
  atomicWriteJson
} from './util';
import { probeCursorWindows } from './windowsProbe';

export interface SynchronizerOptions extends CatalogWatcherOptions {
  diagnosticProbeSeconds: number;
}

export interface SharedCatalogPaths {
  snapshot: string;
  machineStatus: string;
  refreshRequests: string;
}

export function sharedCatalogPaths(
  globalStoragePath: string,
  catalogVersion: number
): SharedCatalogPaths {
  const storageVersion = `v${catalogVersion}`;
  return {
    snapshot: path.join(
      globalStoragePath,
      `catalog-${storageVersion}.json`
    ),
    machineStatus: path.join(
      globalStoragePath,
      `machine-status-${storageVersion}.json`
    ),
    refreshRequests: path.join(
      globalStoragePath,
      `refresh-requests-${storageVersion}`
    )
  };
}

export class MachineCatalogSynchronizer {
  private readonly snapshotPath: string;
  private readonly machineStatusPath: string;
  private readonly refreshRequestsPath: string;
  private readonly catalog: CursorCatalogService;
  private watcher: CatalogWatcher | undefined;
  private tickTimer: NodeJS.Timeout | undefined;
  private probeTimer: NodeJS.Timeout | undefined;
  private becomingLeader = false;
  private disposed = false;
  private leadershipEpoch = 0;
  private probeInFlight = false;
  private snapshot: CatalogSnapshot | undefined;
  private machineStatus: MachineStatus | undefined;
  private lastEmittedLeader: boolean | undefined;

  public constructor(
    private readonly globalStoragePath: string,
    private readonly paths: CursorPaths,
    limits: DiscoveryLimits,
    private readonly registry: InstanceRegistry,
    private readonly options: SynchronizerOptions,
    private readonly changed: (
      snapshot: CatalogSnapshot | undefined,
      machineStatus: MachineStatus | undefined,
      isLeader: boolean
    ) => void,
    private readonly log: (message: string) => void
  ) {
    const sharedPaths = sharedCatalogPaths(
      globalStoragePath,
      registry.catalogVersion
    );
    this.snapshotPath = sharedPaths.snapshot;
    this.machineStatusPath = sharedPaths.machineStatus;
    this.refreshRequestsPath = sharedPaths.refreshRequests;
    this.catalog = new CursorCatalogService(paths, limits);
  }

  public async start(): Promise<void> {
    await mkdir(this.globalStoragePath, { recursive: true });
    await this.loadSharedState();
    await this.tick();
    if (this.disposed) {
      return;
    }
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, 2_000);
  }

  public async requestRefresh(): Promise<void> {
    if (this.registry.isLeader && this.watcher !== undefined) {
      this.watcher.requestRefresh('manual');
      return;
    }
    await mkdir(this.refreshRequestsPath, { recursive: true });
    const requestPath = path.join(
      this.refreshRequestsPath,
      `${Date.now()}-${createId()}.request`
    );
    await writeFile(
      requestPath,
      `${this.registry.instanceId}\n`,
      'utf8'
    );
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    if (this.tickTimer !== undefined) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
    await this.stopLeaderServices();
  }

  private async tick(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.registry.isLeader) {
      await this.ensureLeaderServices();
      await this.consumeRefreshRequests();
    } else {
      await this.stopLeaderServices();
    }
    await this.loadSharedState();
    if (this.lastEmittedLeader !== this.registry.isLeader) {
      this.emit();
    }
  }

  private async ensureLeaderServices(): Promise<void> {
    if (this.watcher !== undefined || this.becomingLeader) {
      return;
    }
    this.becomingLeader = true;
    const epoch = ++this.leadershipEpoch;
    try {
      this.log(
        `Instance ${this.registry.instanceId} became catalog v${this.registry.catalogVersion} leader ` +
          `(extension ${this.registry.extensionVersion}).`
      );
      const watcher = new CatalogWatcher(
        this.paths,
        this.options,
        async reason => {
          this.log(`Refreshing Cursor catalog (${reason}).`);
          const snapshot = await this.catalog.scan(
            this.registry.instanceId,
            this.registry.extensionVersion
          );
          if (
            this.disposed ||
            !this.registry.isLeader ||
            epoch !== this.leadershipEpoch ||
            this.watcher !== watcher
          ) {
            this.log(
              `Discarded catalog revision from stale leadership epoch ${epoch}.`
            );
            return;
          }
          await atomicWriteJson(this.snapshotPath, snapshot);
          this.acceptSnapshot(snapshot);
          this.log(
            `Catalog revision ${snapshot.revision.slice(0, 10)} contains ` +
              `${snapshot.sessions.length} sessions and ${snapshot.plans.length} plans.`
          );
        },
        error => {
          this.log(`Catalog refresh failed: ${errorMessage(error)}`);
        }
      );
      this.watcher = watcher;
      await watcher.start();
      if (
        this.disposed ||
        !this.registry.isLeader ||
        epoch !== this.leadershipEpoch ||
        this.watcher !== watcher
      ) {
        await this.stopLeaderServices();
        return;
      }
      void this.runDiagnosticProbe(epoch);
      const seconds = Math.max(
        15,
        Math.min(600, this.options.diagnosticProbeSeconds)
      );
      this.probeTimer = setInterval(() => {
        void this.runDiagnosticProbe(epoch);
      }, seconds * 1_000);
    } catch (error) {
      this.log(
        `Could not start catalog leader services: ${errorMessage(error)}`
      );
      await this.stopLeaderServices();
    } finally {
      this.becomingLeader = false;
    }
  }

  private async stopLeaderServices(): Promise<void> {
    this.leadershipEpoch++;
    if (this.probeTimer !== undefined) {
      clearInterval(this.probeTimer);
      this.probeTimer = undefined;
    }
    const watcher = this.watcher;
    this.watcher = undefined;
    if (watcher !== undefined) {
      await watcher.dispose();
      this.log(
        `Instance ${this.registry.instanceId} stopped catalog leader services.`
      );
    }
  }

  private async runDiagnosticProbe(epoch: number): Promise<void> {
    if (this.probeInFlight) {
      return;
    }
    this.probeInFlight = true;
    try {
      const status = await probeCursorWindows();
      if (
        !this.registry.isLeader ||
        this.disposed ||
        epoch !== this.leadershipEpoch
      ) {
        return;
      }
      await atomicWriteJson(this.machineStatusPath, status);
      this.acceptMachineStatus(status);
    } finally {
      this.probeInFlight = false;
    }
  }

  private async consumeRefreshRequests(): Promise<void> {
    if (this.watcher === undefined) {
      return;
    }
    let names: string[];
    try {
      names = await readdir(this.refreshRequestsPath);
    } catch {
      return;
    }
    if (names.length === 0) {
      return;
    }
    await Promise.allSettled(
      names.map(name =>
        rm(path.join(this.refreshRequestsPath, name), { force: true })
      )
    );
    this.watcher.requestRefresh('cross-window-manual');
  }

  private async loadSharedState(): Promise<void> {
    const [snapshot, status] = await Promise.all([
      readJsonFile<CatalogSnapshot>(this.snapshotPath),
      readJsonFile<MachineStatus>(this.machineStatusPath)
    ]);
    if (
      snapshot?.schemaVersion === this.registry.catalogVersion &&
      typeof snapshot.writerExtensionVersion === 'string'
    ) {
      this.acceptSnapshot(snapshot);
    }
    if (status?.schemaVersion === 1) {
      this.acceptMachineStatus(status);
    }
  }

  private acceptSnapshot(snapshot: CatalogSnapshot): void {
    if (
      this.snapshot !== undefined &&
      snapshot.generatedAt < this.snapshot.generatedAt
    ) {
      return;
    }
    if (
      this.snapshot?.revision === snapshot.revision &&
      this.snapshot.writerInstanceId === snapshot.writerInstanceId
    ) {
      return;
    }
    this.snapshot = snapshot;
    this.emit();
  }

  private acceptMachineStatus(status: MachineStatus): void {
    if (
      this.machineStatus !== undefined &&
      status.observedAt < this.machineStatus.observedAt
    ) {
      return;
    }
    if (
      this.machineStatus?.observedAt === status.observedAt &&
      this.machineStatus.probe === status.probe
    ) {
      return;
    }
    this.machineStatus = status;
    this.emit();
  }

  private emit(): void {
    const leader = this.registry.isLeader;
    this.lastEmittedLeader = leader;
    this.changed(
      this.snapshot,
      this.machineStatus,
      leader
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
