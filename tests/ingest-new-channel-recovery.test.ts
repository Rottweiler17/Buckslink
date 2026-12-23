/**
 * Missed messages of a channel that has never posted while the listener ran, so it has no saved
 * position. Synthetic data only; the Telegram client is a fake that behaves like the documented server.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Api, helpers } from 'telegram';
import { ConnectionGuard } from '../services/telegram-listener/src/connection-guard.js';
import { GramJsUpdateSource } from '../services/telegram-listener/src/telegram-update-source.js';
import type { MissedUpdatesRequest } from '../services/telegram-listener/src/ingest-catchup.js';

const CHANNEL_ID = '9990000001';
const CHANNEL = `-100${CHANNEL_ID}`;
const NOW = 1_800_000_000;
const SINCE = NOW - 9 * 3600; // the listener stopped hearing here

interface Post { pts: number; id: number; date: number }

/** `posts` is the channel's real history; `current` its latest position. */
function setup(posts: Post[], current: number, options: { fail?: string; reportPts?: boolean } = {}) {
  const asked: number[] = [];
  const peerId = new Api.PeerChannel({ channelId: helpers.returnBigInt(CHANNEL_ID) });
  const channel = new Api.Channel({ id: helpers.returnBigInt(CHANNEL_ID), accessHash: helpers.returnBigInt('77'), title: 'Synthetic', photo: new Api.ChatPhotoEmpty(), date: 1 } as never);
  const client = {
    async invoke(request: unknown) {
      if (request instanceof Api.updates.GetDifference) {
        return new Api.updates.Difference({
          newMessages: [], newEncryptedMessages: [], users: [], chats: [channel],
          otherUpdates: [new Api.UpdateChannelTooLong({ channelId: helpers.returnBigInt(CHANNEL_ID), ...(options.reportPts === false ? {} : { pts: current }) })],
          state: new Api.updates.State({ pts: 20, qts: 0, date: NOW, seq: 2, unreadCount: 0 }),
        });
      }
      assert.ok(request instanceof Api.updates.GetChannelDifference, 'no other Telegram request is made');
      asked.push(request.pts);
      if (options.fail) throw Object.assign(new Error('synthetic'), { errorMessage: options.fail });
      const rest = posts.filter((p) => p.pts > request.pts);
      if (rest.length === 0) return new Api.updates.ChannelDifferenceEmpty({ final: true, pts: current });
      const page = rest.slice(0, 100);
      const final = page.length === rest.length;
      return new Api.updates.ChannelDifference({
        final, pts: final ? current : page.at(-1)!.pts, otherUpdates: [], chats: [], users: [],
        newMessages: page.map((p) => new Api.Message({ id: p.id, peerId, date: p.date, message: `synthetic ${p.id}` } as never)),
      });
    },
  };
  const source = new GramJsUpdateSource(1, 'synthetic');
  Object.assign(source, { client, guard: new ConnectionGuard() });
  const request: MissedUpdatesRequest = {
    account: { pts: 10, qts: 0, date: SINCE, seq: 1 }, channelPts: new Map(), allowlistedChannelIds: new Set([CHANNEL]),
    recoverSince: new Map([[CHANNEL, SINCE]]),
  };
  const run = async (extra: Partial<MissedUpdatesRequest> = {}) => {
    const result = await source.fetchMissedUpdates({ ...request, ...extra });
    return { ids: result.updates.map((u) => ('messageId' in u ? u.messageId : 0)), lost: result.lost, pts: result.channelPts.get(CHANNEL) };
  };
  return { run, asked };
}

test('new channel: posts missed while the PC slept are recovered, and older posts are not', async () => {
  const h = setup([
    { pts: 5001, id: 1, date: SINCE - 7200 }, { pts: 5002, id: 2, date: SINCE - 60 },
    { pts: 5003, id: 3, date: SINCE + 60 }, { pts: 5004, id: 4, date: NOW - 600 },
  ], 5004);
  assert.deepEqual(await h.run(), { ids: [3, 4], lost: [], pts: 5004 });
  assert.ok(h.asked[0] < 5001, 'asked from before the current position');
});

test('new channel: a young channel is read from its beginning without a gap', async () => {
  const h = setup([{ pts: 2, id: 1, date: SINCE + 60 }], 2);
  assert.deepEqual(await h.run(), { ids: [1], lost: [], pts: 2 });
  assert.deepEqual(h.asked, [1]);
});

test('new channel: when the look-back does not reach far enough, what was found is kept and a gap is recorded', async () => {
  const posts = Array.from({ length: 600 }, (_, i) => ({ pts: 5001 + i, id: i + 1, date: SINCE + 10 + i }));
  const result = await setup(posts, 5600).run();
  assert.equal(result.ids.length, 400);
  assert.equal(result.ids.at(-1), 600);
  assert.deepEqual(result.lost, [{ chatId: CHANNEL, reason: 'UPDATE_STATE_LOST' }]);
  assert.equal(result.pts, 5600);
});

test('new channel: if Telegram refuses or gives no position, a gap is recorded instead of silence', async () => {
  const refused = await setup([], 5004, { fail: 'PERSISTENT_TIMESTAMP_INVALID' }).run();
  assert.deepEqual(refused, { ids: [], lost: [{ chatId: CHANNEL, reason: 'UPDATE_STATE_LOST' }], pts: 5004 });
  const none = await setup([], 5004, { reportPts: false }).run();
  assert.deepEqual(none, { ids: [], lost: [{ chatId: CHANNEL, reason: 'UPDATE_STATE_LOST' }], pts: undefined });
  // Rate limits still go to the worker, which waits and tries again from the same place.
  await assert.rejects(setup([], 5004, { fail: 'FLOOD_WAIT_90' }).run(), { errorMessage: 'FLOOD_WAIT_90' });
});

test('known channel: a saved position is used as before, and a disabled channel is never asked for', async () => {
  const h = setup([{ pts: 5003, id: 3, date: NOW - 60 }], 5003);
  assert.deepEqual(await h.run({ channelPts: new Map([[CHANNEL, 5002]]), recoverSince: new Map() }), { ids: [3], lost: [], pts: 5003 });
  assert.deepEqual(h.asked, [5002]);
  const off = setup([{ pts: 5003, id: 3, date: NOW - 60 }], 5003);
  assert.deepEqual((await off.run({ allowlistedChannelIds: new Set(), recoverSince: new Map() })).ids, []);
  assert.deepEqual(off.asked, []);
});
