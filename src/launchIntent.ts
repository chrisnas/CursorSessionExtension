import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  LaunchIntent,
  LaunchResult,
  SessionInfo,
  WorkspaceInfo
} from './model';
import {
  atomicWriteJson,
  createId,
  delay,
  readJsonFile,
  stableHash,
  tryClaim
} from './util';

export class LaunchIntentCoordinator {
  private readonly intentsPath: string;

  public constructor(
    globalStoragePath: string,
    private readonly instanceId: string
  ) {
    this.intentsPath = path.join(globalStoragePath, 'launch-intents');
  }

  public async create(session: SessionInfo): Promise<LaunchIntent> {
    await mkdir(this.intentsPath, { recursive: true });
    await this.cleanup();
    const now = Date.now();
    const intent: LaunchIntent = {
      schemaVersion: 1,
      requestId: createId(),
      requesterInstanceId: this.instanceId,
      workspace: session.workspace,
      nativeSessionId: session.nativeId,
      sessionTitle: session.title,
      createdAt: now,
      expiresAt: now + 90_000
    };
    const workspaceLock = this.workspaceLockPath(session.workspace.key);
    const locked = await tryClaim(
      workspaceLock,
      JSON.stringify({
        requestId: intent.requestId,
        expiresAt: intent.expiresAt
      })
    );
    if (!locked) {
      throw new Error(
        'Another session resume is already opening this workspace.'
      );
    }
    try {
      await atomicWriteJson(this.intentPath(intent.requestId), intent);
    } catch (error) {
      await rm(workspaceLock, { force: true });
      throw error;
    }
    return intent;
  }

  public async waitForResult(
    requestId: string,
    timeoutMilliseconds = 90_000
  ): Promise<LaunchResult | undefined> {
    const deadline = Date.now() + timeoutMilliseconds;
    while (Date.now() < deadline) {
      const result = await readJsonFile<LaunchResult>(
        this.resultPath(requestId)
      );
      if (result?.schemaVersion === 1) {
        return result;
      }
      await delay(350);
    }
    return undefined;
  }

  public async cancel(intent: LaunchIntent): Promise<void> {
    await Promise.allSettled([
      rm(this.intentPath(intent.requestId), { force: true }),
      rm(this.claimPath(intent.requestId), { force: true }),
      rm(this.resultPath(intent.requestId), { force: true }),
      rm(this.workspaceLockPath(intent.workspace.key), {
        force: true
      })
    ]);
  }

  public async claimForWorkspace(
    workspace: WorkspaceInfo,
    targetInstanceId: string,
    openComposer: (
      intent: LaunchIntent
    ) => Promise<Omit<LaunchResult, 'schemaVersion' | 'requestId' | 'targetInstanceId' | 'completedAt'>>
  ): Promise<LaunchIntent | undefined> {
    let names: string[];
    try {
      names = await readdir(this.intentsPath);
    } catch {
      return undefined;
    }
    const now = Date.now();
    const intents = (
      await Promise.all(
        names
          .filter(name => name.endsWith('.intent.json'))
          .map(name =>
            readJsonFile<LaunchIntent>(
              path.join(this.intentsPath, name)
            )
          )
      )
    )
      .filter(
        (item): item is LaunchIntent =>
          item?.schemaVersion === 1
      )
      .sort(
        (left, right) =>
          left.createdAt - right.createdAt ||
          left.requestId.localeCompare(right.requestId)
      );
    for (const intent of intents) {
      if (
        intent.expiresAt < now ||
        intent.workspace.key !== workspace.key ||
        intent.requesterInstanceId === targetInstanceId
      ) {
        continue;
      }
      const claimed = await tryClaim(
        this.claimPath(intent.requestId),
        targetInstanceId
      );
      if (!claimed) {
        continue;
      }

      let outcome: Omit<
        LaunchResult,
        'schemaVersion' | 'requestId' | 'targetInstanceId' | 'completedAt'
      >;
      try {
        outcome = await openComposer(intent);
      } catch (error) {
        outcome = {
          kind: 'failed',
          message: error instanceof Error ? error.message : String(error)
        };
      }
      const result: LaunchResult = {
        schemaVersion: 1,
        requestId: intent.requestId,
        targetInstanceId,
        completedAt: Date.now(),
        ...outcome
      };
      await atomicWriteJson(this.resultPath(intent.requestId), result);
      await rm(this.workspaceLockPath(intent.workspace.key), {
        force: true
      }).catch(() => undefined);
      return intent;
    }
    return undefined;
  }

  public async cleanup(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.intentsPath);
    } catch {
      return;
    }
    const cutoff = Date.now() - 120_000;
    await Promise.allSettled(
      names.map(async name => {
        const candidate = path.join(this.intentsPath, name);
        if (name.endsWith('.workspace.lock')) {
          const lock = await readJsonFile<{
            expiresAt: number;
          }>(candidate);
          if (
            lock === undefined ||
            typeof lock.expiresAt !== 'number' ||
            lock.expiresAt < Date.now()
          ) {
            await rm(candidate, { force: true });
          }
          return;
        }
        if (name.endsWith('.intent.json')) {
          const intent = await readJsonFile<LaunchIntent>(candidate);
          if (intent === undefined || intent.expiresAt < cutoff) {
            await rm(candidate, { force: true });
          }
          return;
        }
        const requestId = name.split('.')[0];
        if (requestId === undefined) {
          return;
        }
        const intent = await readJsonFile<LaunchIntent>(
          this.intentPath(requestId)
        );
        if (intent === undefined || intent.expiresAt < cutoff) {
          await rm(candidate, { force: true });
        }
      })
    );
  }

  private intentPath(requestId: string): string {
    return path.join(this.intentsPath, `${requestId}.intent.json`);
  }

  private claimPath(requestId: string): string {
    return path.join(this.intentsPath, `${requestId}.claim`);
  }

  private resultPath(requestId: string): string {
    return path.join(this.intentsPath, `${requestId}.result.json`);
  }

  private workspaceLockPath(workspaceKey: string): string {
    return path.join(
      this.intentsPath,
      `${stableHash(workspaceKey, 24)}.workspace.lock`
    );
  }
}
