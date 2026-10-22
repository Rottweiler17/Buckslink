import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfiguration } from '../services/api/src/config.js';

test('defaults to safe localhost fixture mode', () => {
  const configuration = parseConfiguration({});
  assert.equal(configuration.PIPSYNC_MODE, 'fixture');
  assert.equal(configuration.API_HOST, '127.0.0.1');
});
test('rejects postgres mode without a database URL', () => {
  assert.throws(() => parseConfiguration({ PIPSYNC_MODE: 'postgres' }));
});
