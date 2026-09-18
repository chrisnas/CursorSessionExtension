import path from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import type { CursorPaths } from './cursorPaths';

export interface CatalogWatcherOptions {
  watchEnabled: boolean;
  recoveryScanSeconds: number;
  debounceMilliseconds?: number;
  maximumDebounceMilliseconds?: number;
}

export class CatalogWatcher {
  private readonly watchers: FSWatcher[] = [];
  private recoveryTimer: NodeJS.Timeout | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private firstDirtyAt: number | undefined;
  private running = false;
  private pending = false;
  private disposed = false;
  private activeRefresh: Promise<void> | undefined;

  public constructor(
    private readonly paths: CursorPaths,
    private readonly options: CatalogWatcherOptions,
    private readonly refresh: (reason: string) => Promise<void>,
    private readonly onError: (error: unknown) => void = () => undefined
  ) {}

  public async start(): Promise<void> {
    if (this.options.watchEnabled) {
      this.watchers.push(
        this.createWatcher(this.paths.projectsRoot, 6),
        this.createWatcher(this.paths.plansRoot, 0),
        this.createWatcher(this.paths.globalStorageRoot, 0),
        this.createWatcher(this.paths.workspaceStorageRoot, 2)
      );
      await Promise.all(this.watchers.map(waitForReady));
    }

    await this.runRefresh('initial');
    if (this.disposed) {
      return;
    }

    const seconds = Math.max(
      10,
      Math.min(3_600, this.options.recoveryScanSeconds)
    );
    this.recoveryTimer = setInterval(() => {
      void this.runRefresh('recovery');
    }, seconds * 1_000);
  }

  public requestRefresh(reason = 'manual'): void {
    if (this.disposed) {
      return;
    }
    this.pending = true;
    const now = Date.now();
    this.firstDirtyAt ??= now;
    const debounce = this.options.debounceMilliseconds ?? 400;
    const maximum = this.options.maximumDebounceMilliseconds ?? 2_000;
    const elapsed = now - this.firstDirtyAt;
    const delay = elapsed >= maximum ? 0 : Math.min(debounce, maximum - elapsed);
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.firstDirtyAt = undefined;
      void this.runRefresh(reason);
    }, delay);
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.recoveryTimer !== undefined) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
    await Promise.allSettled(
      this.watchers.splice(0).map(item => item.close())
    );
    await this.activeRefresh;
  }

  private createWatcher(root: string, depth: number): FSWatcher {
    const watcher = watch(root, {
      depth,
      ignoreInitial: true,
      persistent: false,
      awaitWriteFinish: false
    });
    watcher.on('all', (_eventName, changedPath) => {
      if (isInteresting(changedPath)) {
        this.requestRefresh(`filesystem:${path.basename(changedPath)}`);
      }
    });
    watcher.on('error', () => {
      this.onError(
        new Error(`A catalog watcher failed for '${root}'.`)
      );
      this.requestRefresh('watcher-error');
    });
    return watcher;
  }

  private async runRefresh(reason: string): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.running) {
      this.pending = true;
      return;
    }
    this.running = true;
    this.pending = false;
    const operation = this.refresh(reason).catch(error => {
      this.onError(error);
    });
    this.activeRefresh = operation;
    try {
      await operation;
    } finally {
      if (this.activeRefresh === operation) {
        this.activeRefresh = undefined;
      }
      this.running = false;
      if (this.pending && !this.disposed) {
        this.pending = false;
        this.requestRefresh('coalesced');
      }
    }
  }
}

function waitForReady(watcher: FSWatcher): Promise<void> {
  return new Promise(resolve => {
    watcher.once('ready', resolve);
  });
}

function isInteresting(changedPath: string): boolean {
  const lower = changedPath.toLocaleLowerCase();
  if (lower.endsWith('.jsonl') || lower.endsWith('.plan.md')) {
    return true;
  }
  const name = path.basename(lower);
  return (
    name === 'state.vscdb' ||
    name === 'state.vscdb-wal' ||
    name === 'state.vscdb-shm' ||
    name === 'workspace.json'
  );
}
