import {
  createConnection,
  createServer,
  type Server,
  type Socket
} from 'node:net';
import type {
  WindowFocusOutcome,
  WindowPresence
} from './model';
import {
  asString,
  createId,
  isRecord,
  stableHash
} from './util';

const focusCommand = 'focus';
const maximumMessageBytes = 16 * 1024;
const requestLifetimeMilliseconds = 5_000;
const requestTimeoutMilliseconds = 12_000;

interface FocusRequest {
  schemaVersion: 1;
  action: typeof focusCommand;
  requestId: string;
  requesterInstanceId: string;
  targetInstanceId: string;
  token: string;
  createdAt: number;
  expiresAt: number;
}

interface FocusResponse extends WindowFocusOutcome {
  schemaVersion: 1;
  requestId: string;
  targetInstanceId: string;
  completedAt: number;
}

export class WindowFocusCoordinator {
  public readonly pipeName: string;
  public readonly token = createId();

  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly seenRequests = new Map<string, number>();
  private disposed = false;

  public constructor(
    globalStoragePath: string,
    public readonly instanceId: string,
    private readonly focusOwnWindow: () => Promise<WindowFocusOutcome>,
    private readonly log: (message: string) => void = () => undefined
  ) {
    const storageScope = stableHash(globalStoragePath, 16);
    const instanceScope = stableHash(instanceId, 32);
    this.pipeName =
      `\\\\.\\pipe\\cursor-session-explorer-${storageScope}-${instanceScope}`;
  }

  public get listening(): boolean {
    return this.server?.listening === true;
  }

  public async start(): Promise<void> {
    if (this.disposed) {
      throw new Error('The window focus coordinator has been disposed.');
    }
    if (this.listening) {
      return;
    }

    const server = createServer(socket => {
      this.accept(socket);
    });
    this.server = server;
    let starting = true;
    const listening = new Promise<void>((resolve, reject) => {
      server.on('error', error => {
        if (starting) {
          starting = false;
          reject(error);
        } else {
          this.log(`Window focus pipe failed: ${errorMessage(error)}`);
        }
      });
      server.listen(this.pipeName, () => {
        if (starting) {
          starting = false;
          resolve();
        }
      });
    });

    try {
      await listening;
      server.unref();
    } catch (error) {
      this.server = undefined;
      server.close();
      throw error;
    }
  }

  public async requestFocus(
    target: WindowPresence,
    timeoutMilliseconds = requestTimeoutMilliseconds
  ): Promise<WindowFocusOutcome> {
    if (this.disposed) {
      return {
        kind: 'failed',
        message: 'The window focus coordinator has been disposed.'
      };
    }
    if (
      target.focusPipeName === undefined ||
      target.focusToken === undefined
    ) {
      return {
        kind: 'unsupported',
        message:
          'The target window does not expose a focus endpoint. Reload that Cursor window after updating the extension.'
      };
    }
    if (
      !validPipeName(target.focusPipeName) ||
      !validToken(target.focusToken)
    ) {
      return {
        kind: 'failed',
        message: 'The target window published invalid focus metadata.'
      };
    }

    const now = Date.now();
    const request: FocusRequest = {
      schemaVersion: 1,
      action: focusCommand,
      requestId: createId(),
      requesterInstanceId: this.instanceId,
      targetInstanceId: target.instanceId,
      token: target.focusToken,
      createdAt: now,
      expiresAt: now + requestLifetimeMilliseconds
    };
    return this.exchange(
      target.focusPipeName,
      request,
      timeoutMilliseconds
    );
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    const server = this.server;
    this.server = undefined;
    if (server === undefined || !server.listening) {
      return;
    }
    await new Promise<void>(resolve => {
      server.close(() => resolve());
    });
  }

  private accept(socket: Socket): void {
    this.track(socket);
    socket.setEncoding('utf8');
    socket.setTimeout(requestTimeoutMilliseconds, () => {
      socket.destroy();
    });

    let contents = '';
    let bytes = 0;
    let handled = false;
    socket.on('data', (chunk: string) => {
      if (handled) {
        return;
      }
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > maximumMessageBytes) {
        handled = true;
        this.send(
          socket,
          this.response(
            'invalid',
            {
              kind: 'failed',
              message: 'The window focus request was too large.'
            }
          )
        );
        return;
      }

      contents += chunk;
      const newline = contents.indexOf('\n');
      if (newline < 0) {
        return;
      }
      handled = true;
      const line = contents.slice(0, newline);
      void this.handleRequest(line)
        .then(response => this.send(socket, response))
        .catch(error => {
          this.send(
            socket,
            this.response('invalid', {
              kind: 'failed',
              message: errorMessage(error)
            })
          );
        });
    });
  }

  private async handleRequest(line: string): Promise<FocusResponse> {
    const request = parseRequest(line);
    if (request === undefined) {
      return this.response('invalid', {
        kind: 'failed',
        message: 'The window focus request was invalid.'
      });
    }

    const now = Date.now();
    if (
      request.action !== focusCommand ||
      request.targetInstanceId !== this.instanceId ||
      request.token !== this.token ||
      request.createdAt > now + 1_000 ||
      request.expiresAt < now ||
      request.expiresAt - request.createdAt >
        requestLifetimeMilliseconds + 1_000
    ) {
      return this.response(request.requestId, {
        kind: 'failed',
        message: 'The window focus request was rejected.'
      });
    }

    this.removeExpiredRequests(now);
    if (this.seenRequests.has(request.requestId)) {
      return this.response(request.requestId, {
        kind: 'failed',
        message: 'The window focus request was already handled.'
      });
    }
    this.seenRequests.set(request.requestId, request.expiresAt);

    let outcome: WindowFocusOutcome;
    try {
      outcome = await this.focusOwnWindow();
    } catch (error) {
      outcome = {
        kind: 'failed',
        message: errorMessage(error)
      };
    }
    return this.response(request.requestId, outcome);
  }

  private exchange(
    pipeName: string,
    request: FocusRequest,
    timeoutMilliseconds: number
  ): Promise<WindowFocusOutcome> {
    return new Promise(resolve => {
      const socket = createConnection(pipeName);
      this.track(socket);
      socket.setEncoding('utf8');

      let settled = false;
      let contents = '';
      let bytes = 0;
      const finish = (outcome: WindowFocusOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.sockets.delete(socket);
        socket.destroy();
        resolve(outcome);
      };
      const timer = setTimeout(() => {
        finish({
          kind: 'failed',
          message: 'Timed out waiting for the target Cursor window.'
        });
      }, Math.max(1, timeoutMilliseconds));

      socket.once('connect', () => {
        socket.write(`${JSON.stringify(request)}\n`);
      });
      socket.on('data', (chunk: string) => {
        bytes += Buffer.byteLength(chunk, 'utf8');
        if (bytes > maximumMessageBytes) {
          finish({
            kind: 'failed',
            message: 'The target Cursor window returned too much data.'
          });
          return;
        }
        contents += chunk;
        const newline = contents.indexOf('\n');
        if (newline < 0) {
          return;
        }
        const response = parseResponse(
          contents.slice(0, newline),
          request
        );
        finish(
          response ?? {
            kind: 'failed',
            message:
              'The target Cursor window returned an invalid response.'
          }
        );
      });
      socket.once('error', error => {
        finish({
          kind: 'failed',
          message: `Could not contact the target Cursor window: ${errorMessage(error)}`
        });
      });
      socket.once('end', () => {
        finish({
          kind: 'failed',
          message:
            'The target Cursor window closed the focus connection unexpectedly.'
        });
      });
    });
  }

  private response(
    requestId: string,
    outcome: WindowFocusOutcome
  ): FocusResponse {
    return {
      schemaVersion: 1,
      requestId,
      targetInstanceId: this.instanceId,
      completedAt: Date.now(),
      ...outcome
    };
  }

  private send(socket: Socket, response: FocusResponse): void {
    if (!socket.destroyed) {
      socket.end(`${JSON.stringify(response)}\n`);
    }
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.once('close', () => {
      this.sockets.delete(socket);
    });
    socket.on('error', () => {
      // Request-side errors are converted into results; peer failures are benign.
    });
  }

  private removeExpiredRequests(now: number): void {
    for (const [requestId, expiresAt] of this.seenRequests) {
      if (expiresAt < now) {
        this.seenRequests.delete(requestId);
      }
    }
  }
}

function parseRequest(line: string): FocusRequest | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }

  const requestId = asString(value['requestId']);
  const requesterInstanceId = asString(value['requesterInstanceId']);
  const targetInstanceId = asString(value['targetInstanceId']);
  const token = asString(value['token']);
  const createdAt = value['createdAt'];
  const expiresAt = value['expiresAt'];
  if (
    value['schemaVersion'] !== 1 ||
    value['action'] !== focusCommand ||
    requestId === undefined ||
    requesterInstanceId === undefined ||
    targetInstanceId === undefined ||
    token === undefined ||
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt) ||
    typeof expiresAt !== 'number' ||
    !Number.isFinite(expiresAt)
  ) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    action: focusCommand,
    requestId,
    requesterInstanceId,
    targetInstanceId,
    token,
    createdAt,
    expiresAt
  };
}

function parseResponse(
  line: string,
  request: FocusRequest
): WindowFocusOutcome | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  const kind = isRecord(value) ? value['kind'] : undefined;
  if (
    !isRecord(value) ||
    value['schemaVersion'] !== 1 ||
    value['requestId'] !== request.requestId ||
    value['targetInstanceId'] !== request.targetInstanceId ||
    typeof value['completedAt'] !== 'number' ||
    (kind !== 'focused' &&
      kind !== 'unsupported' &&
      kind !== 'failed')
  ) {
    return undefined;
  }
  const message = asString(value['message']);
  return {
    kind,
    ...(message === undefined ? {} : { message })
  };
}

function validPipeName(value: string): boolean {
  return /^\\\\\.\\pipe\\cursor-session-explorer-[a-f0-9]{16}-[a-f0-9]{32}$/i.test(
    value
  );
}

function validToken(value: string): boolean {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
    value
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
