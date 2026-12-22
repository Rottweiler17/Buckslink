/**
 * Keeps one Telegram connection from outliving its owner or blocking it forever.
 *
 * GramJS has three behaviours this works around (found in the live run of 2026-12-22):
 *   - a request made while the network is down never settles, which froze the worker's tick loop;
 *   - disconnect() leaves the ping loop running, printing TIMEOUT for ever on a dead client;
 *   - a reconnect already scheduled when the client is stopped still opens a new socket.
 */
import { clearTimeout, setTimeout } from 'node:timers';
import { PromisedNetSockets } from 'telegram/extensions/PromisedNetSockets.js';

export type SocketClass = typeof PromisedNetSockets;

/** Network failure texts used by GramJS and its sockets (none carries a Telegram error code). */
const CONNECTION_MESSAGES = /^(TIMEOUT|Not connected|NetSocket was closed|Maximum reconnection retries reached)/;

/**
 * A safe code when the error is a connection failure, otherwise undefined.
 * Node errors keep their own code (ENETUNREACH, ECONNRESET, ...); no addresses or text are exposed.
 */
export function connectionErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && /^E[A-Z_]+$/.test(code)) return code;
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (text === 'CONNECT_TIMEOUT') return text;
  return CONNECTION_MESSAGES.test(text) ? 'CONNECTION_LOST' : undefined;
}

export class ConnectionGuard {
  private closedCode?: string;
  private rejectClosed!: (error: Error) => void;
  private readonly closing: Promise<never>;
  private readonly sockets = new Set<PromisedNetSockets>();

  constructor() {
    this.closing = new Promise<never>((_, reject) => { this.rejectClosed = reject; });
    this.closing.catch(() => {}); // may be closed with nothing waiting
  }

  get closed(): boolean {
    return this.closedCode !== undefined;
  }

  /** Settles with the work, or rejects at the deadline or as soon as the connection is closed. */
  async run<T>(work: Promise<T>, ms: number, timeoutCode: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutCode)), ms);
    });
    try {
      return await Promise.race([work, deadline, this.closing]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Fails everything in progress, closes every socket and refuses new ones. */
  close(code = 'CONNECTION_LOST'): void {
    if (this.closed) return;
    this.closedCode = code;
    this.rejectClosed(new Error(code));
    for (const socket of this.sockets) void socket.close().catch(() => {});
    this.sockets.clear();
  }

  /** A socket class tied to this guard, with a connect deadline (the operating system's is far longer). */
  socketClass(Base: SocketClass, connectTimeoutMs: number): SocketClass {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const guard = this;
    return class GuardedSocket extends Base {
      override async connect(port: number, ip: string): Promise<unknown> {
        if (guard.closed) throw new Error('Not connected');
        guard.sockets.add(this);
        try {
          return await guard.run(super.connect(port, ip), connectTimeoutMs, 'CONNECT_TIMEOUT');
        } catch (error) {
          await this.close();
          throw error;
        }
      }
      override async close(): Promise<void> {
        guard.sockets.delete(this);
        await super.close();
      }
    };
  }
}
