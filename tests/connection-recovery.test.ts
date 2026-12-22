import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Api, TelegramClient } from 'telegram';
import { AuthKey } from 'telegram/crypto/AuthKey.js';
import { PromisedNetSockets } from 'telegram/extensions/PromisedNetSockets.js';
import { MTProtoSender } from 'telegram/network/MTProtoSender.js';
import { StringSession } from 'telegram/sessions/index.js';
import { ConnectionGuard, connectionErrorCode } from '../services/telegram-listener/src/connection-guard.js';
import { TelegramSessionCrypto } from '../services/telegram-listener/src/crypto-session.js';
import { FixtureObservatoryRepository } from '../services/telegram-listener/src/fixture-repository.js';
import { IngestionWorker, STABLE_CONNECTION_MS } from '../services/telegram-listener/src/ingest-worker.js';
import { GramJsUpdateSource, type ITelegramUpdateSource, type UpdateSourceHandlers } from '../services/telegram-listener/src/telegram-update-source.js';

// Nothing here reaches Telegram: sockets fail, hang, or connect to a server on 127.0.0.1.
const WS = '00000000-0000-0000-0000-000000000001';
const quiet = { onUpdate() {}, onError() {} };

class OfflineSocket extends PromisedNetSockets {
  override async connect(): Promise<unknown> { throw Object.assign(new Error('connect ENETUNREACH 203.0.113.1:80'), { code: 'ENETUNREACH' }); }
}
class HangingSocket extends PromisedNetSockets {
  override connect(): Promise<unknown> { return new Promise(() => {}); }
}

test('connection errors become safe codes; other errors are not treated as a lost connection', () => {
  assert.equal(connectionErrorCode(Object.assign(new Error('connect ENETUNREACH 203.0.113.1:80'), { code: 'ENETUNREACH' })), 'ENETUNREACH');
  assert.equal(connectionErrorCode(new Error('TIMEOUT')), 'CONNECTION_LOST');
  assert.equal(connectionErrorCode(new Error('Not connected')), 'CONNECTION_LOST');
  assert.equal(connectionErrorCode(new Error('some message text')), undefined);
});

test('guard: a request that never settles is ended by its deadline, or at once by close()', async () => {
  const guard = new ConnectionGuard();
  await assert.rejects(guard.run(new Promise(() => {}), 10, 'REQUEST_TIMEOUT'), /REQUEST_TIMEOUT/);
  const waiting = guard.run(new Promise(() => {}), 60_000, 'REQUEST_TIMEOUT');
  guard.close();
  await assert.rejects(waiting, /CONNECTION_LOST/);
  assert.equal(await new ConnectionGuard().run(Promise.resolve('ok'), 1_000, 'X'), 'ok');
});

test('source: start() while offline fails with the network code instead of hanging', async () => {
  const source = new GramJsUpdateSource(1, 'synthetic', { socket: OfflineSocket, startTimeoutMs: 20_000 });
  await assert.rejects(source.start('', quiet), /^Error: ENETUNREACH$/);
  const client = (source as unknown as { client: { _destroyed: boolean } }).client;
  await source.stop();
  assert.equal(client._destroyed, true, 'the GramJS ping loop is told to end');
  assert.equal(source.isConnected(), false);
});

test('source: start() has a deadline, and stop() releases a start that is still waiting', async () => {
  const slow = new GramJsUpdateSource(1, 'synthetic', { socket: HangingSocket, startTimeoutMs: 50 });
  await assert.rejects(slow.start('', quiet), /START_TIMEOUT/);
  await slow.stop();

  const stopped = new GramJsUpdateSource(1, 'synthetic', { socket: HangingSocket });
  const starting = stopped.start('', quiet);
  const failed = assert.rejects(starting, /CONNECTION_LOST/);
  await sleep(20);
  await stopped.stop();
  await failed;
});

test('source: a dropped live connection is reported once, and nothing reconnects after stop()', async (t) => {
  const accepted: Socket[] = [];
  const server = createServer((socket) => { socket.on('error', () => {}); accepted.push(socket); });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  const port = (server.address() as AddressInfo).port;
  class LoopbackSocket extends PromisedNetSockets {
    override connect(): Promise<unknown> { return super.connect(port, '127.0.0.1'); }
  }
  // Real GramJS connection handling; only the replies to its first two requests are faked.
  t.mock.method(TelegramClient.prototype, 'getMe', async () => ({}));
  const realSend = MTProtoSender.prototype.send;
  t.mock.method(MTProtoSender.prototype, 'send', function (this: MTProtoSender, request: Api.AnyRequest) {
    return request instanceof Api.InvokeWithLayer ? Promise.resolve({}) : realSend.call(this, request);
  });
  const session = new StringSession('');
  session.setDC(2, '127.0.0.1', 80); // LoopbackSocket supplies the real port
  const key = new AuthKey();
  await key.setKey(randomBytes(256));
  session.setAuthKey(key);

  const errors: string[] = [];
  const source = new GramJsUpdateSource(1, 'synthetic', { socket: LoopbackSocket });
  try {
    await source.start(session.save(), { onUpdate() {}, onError: (error) => { errors.push((error as Error).message); void source.stop(); } });
    assert.equal(source.isConnected(), true);
    assert.equal(accepted.length, 1);
    accepted[0].destroy(); // the network drops
    for (let i = 0; i < 100 && errors.length === 0; i += 1) await sleep(50);
    assert.deepEqual(errors, ['CONNECTION_LOST']);
    const connections = accepted.length;
    await sleep(1_500); // GramJS waits 1 s before reconnecting
    assert.equal(accepted.length, connections);
    assert.ok(accepted.every((socket) => socket.destroyed || socket.readableEnded), 'no socket is left open');
    assert.deepEqual(errors, ['CONNECTION_LOST']);
  } finally {
    await source.stop();
    for (const socket of accepted) socket.destroy();
    server.close();
  }
});

// ------------------------------ worker ------------------------------

class ControlledSource implements ITelegramUpdateSource {
  handlers?: UpdateSourceHandlers;
  connected = false;
  stops = 0;
  hangRecovery = false;
  recoveries = 0;
  private fail?: (error: Error) => void;
  async start(_: string, handlers: UpdateSourceHandlers): Promise<void> { this.handlers = handlers; this.connected = true; }
  isConnected(): boolean { return this.connected; }
  async stop(): Promise<void> { this.stops += 1; this.connected = false; this.fail?.(new Error('CONNECTION_LOST')); }
  async getUpdateState() { return { pts: 10, qts: 0, date: 1_797_000_000, seq: 1 }; }
  async fetchMissedUpdates(request: Parameters<NonNullable<ITelegramUpdateSource['fetchMissedUpdates']>>[0]) {
    this.recoveries += 1;
    if (this.hangRecovery) await new Promise((_, reject) => { this.fail = reject; });
    return { updates: [], account: request.account, channelPts: new Map(request.channelPts), lost: [], requests: 1 };
  }
}

async function setup(configure: (source: ControlledSource, index: number) => void = () => {}) {
  const repository = new FixtureObservatoryRepository();
  const crypto = new TelegramSessionCrypto('0123456789abcdef'.repeat(4));
  await repository.upsertConnection({ workspaceId: WS, phoneNumber: '+12025550100', status: 'CONNECTED', sessionEncrypted: crypto.encrypt('synthetic-session', WS) });
  const sources: ControlledSource[] = [];
  const logs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const clock = { now: Date.now() };
  const worker = new IngestionWorker({
    repository, sessionCrypto: crypto, now: () => clock.now, random: () => 1,
    createUpdateSource: () => { const source = new ControlledSource(); configure(source, sources.length); sources.push(source); return source; },
    log: (event, fields) => logs.push({ event, fields }),
  });
  return { worker, sources, logs, clock, backoffs: () => logs.filter((l) => l.event === 'ingest.backoff') };
}

test('worker: a dropped connection backs off, reconnects by itself and recovers missed messages', async () => {
  const h = await setup();
  await h.worker.reconcile();
  h.sources[0].handlers!.onError(new Error('ENETUNREACH'));
  await sleep(5);
  assert.equal(h.worker.status(WS)?.status, 'BACKOFF');
  assert.equal(h.worker.status(WS)?.errorCode, 'ENETUNREACH');
  h.clock.now += 1_000;
  await h.worker.reconcile();
  assert.equal(h.worker.status(WS)?.status, 'RUNNING');
  assert.equal(h.sources.length, 2);
  assert.equal(h.sources[1].recoveries, 1, 'missed updates are requested after the reconnect');
  h.sources[0].handlers!.onError(new Error('CONNECTION_LOST')); // late error from the old connection
  await sleep(5);
  assert.equal(h.worker.status(WS)?.status, 'RUNNING');
  await h.worker.stop();
});

test('worker: a drop during recovery is handled once and does not freeze the worker', async () => {
  const h = await setup((source, index) => { source.hangRecovery = index === 1; });
  await h.worker.reconcile();
  h.sources[0].handlers!.onError(new Error('CONNECTION_LOST'));
  await sleep(5);
  h.clock.now += 1_000;
  const tick = h.worker.reconcile(); // reconnects; recovery hangs
  await sleep(5);
  h.sources[1].handlers!.onError(new Error('ECONNRESET'));
  await tick;
  assert.equal(h.worker.status(WS)?.status, 'BACKOFF');
  assert.equal(h.backoffs().length, 2, 'one backoff per drop');
  h.clock.now += 2_000;
  await h.worker.reconcile();
  assert.equal(h.worker.status(WS)?.status, 'RUNNING');
  await h.worker.stop();
});

test('worker: backoff keeps growing while the connection flaps and starts over once it is stable', async () => {
  const h = await setup();
  await h.worker.reconcile();
  const drop = async () => { h.sources.at(-1)!.handlers!.onError(new Error('CONNECTION_LOST')); await sleep(5); };
  await drop();
  h.clock.now += 1_000; await h.worker.reconcile(); await drop();
  h.clock.now += 2_000; await h.worker.reconcile(); await drop();
  assert.deepEqual(h.backoffs().map((l) => l.fields?.delayMs), [1_000, 2_000, 4_000]);
  h.clock.now += 4_000; await h.worker.reconcile();
  h.clock.now += STABLE_CONNECTION_MS; await h.worker.reconcile(); await drop();
  assert.equal(h.backoffs().at(-1)?.fields?.delayMs, 1_000);
  await h.worker.stop();
});
