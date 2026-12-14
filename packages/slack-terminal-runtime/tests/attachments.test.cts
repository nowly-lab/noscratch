import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_FILES, createAttachments } from '../src/attachments.cjs';

function folder() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-attach-')));
  const reply = path.join(root, 'reply');
  fs.mkdirSync(reply);
  return { root, reply };
}
const ids = () => {
  let n = 0;
  return createAttachments({ newId: () => 'a' + ++n });
};
const refused = async (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof Error && error.message === code);

test('a regular file inside the reply folder is accepted for the LLM with its size and sha256', async () => {
  const { reply } = folder();
  fs.writeFileSync(path.join(reply, '報告 1.pdf'), 'hello');
  const item = await ids().inspect('報告 1.pdf', 'llm', reply);
  assert.deepEqual(item, {
    attachmentId: 'a1', name: '報告 1.pdf', path: path.join(reply, '報告 1.pdf'), size: 5,
    sha256: createHash('sha256').update('hello').digest('hex'), source: 'llm',
  });
});

test('the LLM cannot name files outside the reply folder, hidden paths, folders or empty files', async () => {
  const { root, reply } = folder();
  fs.writeFileSync(path.join(root, 'secret.txt'), 'x');
  fs.symlinkSync(path.join(root, 'secret.txt'), path.join(reply, 'link.txt'));
  fs.writeFileSync(path.join(reply, '.env'), 'TOKEN=1');
  fs.mkdirSync(path.join(reply, '.git'));
  fs.writeFileSync(path.join(reply, '.git', 'config'), 'x');
  fs.mkdirSync(path.join(reply, 'dir'));
  fs.writeFileSync(path.join(reply, 'empty.txt'), '');
  const a = ids();
  await refused(a.inspect('../secret.txt', 'llm', reply), 'OUTSIDE_REPLY_FOLDER');
  await refused(a.inspect(path.join(root, 'secret.txt'), 'llm', reply), 'OUTSIDE_REPLY_FOLDER');
  await refused(a.inspect('link.txt', 'llm', reply), 'OUTSIDE_REPLY_FOLDER');
  await refused(a.inspect('.env', 'llm', reply), 'HIDDEN_PATH');
  await refused(a.inspect('.git/config', 'llm', reply), 'HIDDEN_PATH');
  await refused(a.inspect('dir', 'llm', reply), 'NOT_A_FILE');
  await refused(a.inspect('missing.txt', 'llm', reply), 'NOT_FOUND');
  await refused(a.inspect('empty.txt', 'llm', reply), 'EMPTY_FILE');
  await refused(a.inspect('secret.txt', 'llm', null), 'OUTSIDE_REPLY_FOLDER');
});

test('a file the user chose may be anywhere, hidden included, but must be an absolute regular file', async () => {
  const { root, reply } = folder();
  fs.writeFileSync(path.join(root, '.env'), 'x');
  const a = ids();
  assert.equal((await a.inspect(path.join(root, '.env'), 'user', reply)).source, 'user');
  await refused(a.inspect('.env', 'user', reply), 'NOT_FOUND');
  await refused(a.inspect(root, 'user', reply), 'NOT_A_FILE');
});

test('one file over the total limit is too large', async () => {
  const { reply } = folder();
  const file = path.join(reply, 'big.bin');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, ATTACHMENT_MAX_BYTES + 1);
  await refused(ids().inspect(file, 'user', null), 'TOO_LARGE');
});

test('limits: at most 10 files and 25 MB in total', () => {
  const a = ids();
  assert.equal(ATTACHMENT_MAX_FILES, 10);
  assert.equal(ATTACHMENT_MAX_BYTES, 25 * 1024 * 1024);
  assert.equal(a.checkLimits(Array.from({ length: 10 }, () => ({ size: 1 }))), null);
  assert.equal(a.checkLimits(Array.from({ length: 11 }, () => ({ size: 1 }))), 'TOO_MANY');
  assert.equal(a.checkLimits([{ size: ATTACHMENT_MAX_BYTES }, { size: 1 }]), 'TOO_LARGE');
});

test('readVerified returns the bytes that were inspected and refuses a changed or missing file', async () => {
  const { reply } = folder();
  const file = path.join(reply, 'log.txt');
  fs.writeFileSync(file, 'one');
  const a = ids();
  const item = await a.inspect(file, 'user', null);
  assert.equal((await a.readVerified(item)).toString(), 'one');
  fs.writeFileSync(file, 'two');
  await refused(a.readVerified(item), 'ATTACHMENT_CHANGED');
  fs.rmSync(file);
  await refused(a.readVerified(item), 'ATTACHMENT_CHANGED');
});
