import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestTimeout } from '../src/bridge-client.cjs';
test('a confirmed send waits longer than a file upload may take; other requests keep their timeout', () => {
  assert.equal(requestTimeout({ op: 'pending-send-confirm' }, 15000), 130000);
  assert.equal(requestTimeout({ op: 'pending-send-confirm' }, 45000), 130000);
  assert.equal(requestTimeout({ op: 'reply-list' }, 15000), 15000);
});
