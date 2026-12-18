import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { execFileSync } from 'node:child_process';
import { createOutbox, outboxPaths, outboxShellLines, snapshotKnowledge, sweepOutboxes, type OutboxBody } from '../src/outbox.cjs';
import { createKnowledgeStore } from '../src/knowledge.cjs';
import type { LlmOfferResult } from '../src/llm-offer.cjs';

const Result = z.looseObject({ file: z.string(), ok: z.boolean(), code: z.string().optional(), status: z.string().optional() });
const SESSION = '2f1f8f86-5b0f-4b55-9f43-6b9f1a0d1c11';
const profileDir = (t: { after(fn: () => void): void }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-outbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const open = (profile: string, answer: LlmOfferResult = { ok: true, status: 'AWAITING_USER_CONFIRMATION' }, debounceMs = 10_000) => {
  const seen: OutboxBody[] = [];
  const outbox = createOutbox({ profile, sessionId: SESSION, debounceMs, async onFile(body) { seen.push(body); return answer; } });
  return { outbox, seen };
};
const result = (file: string) => Result.parse(JSON.parse(fs.readFileSync(file, 'utf8')));

test('each session gets its own private outbox in the profile', (t) => {
  const profile = profileDir(t);
  const { outbox } = open(profile);
  t.after(() => outbox.dispose());
  assert.deepEqual(outbox.files, outboxPaths(profile, SESSION));
  assert.equal(outbox.files.dir, path.join(fs.realpathSync(profile), 'outbox', SESSION));
  assert.equal(outbox.files.send, path.join(outbox.files.dir, 'send.md'));
  assert.equal(fs.statSync(outbox.files.dir).mode & 0o777, 0o700);
  assert.throws(() => createOutbox({ profile, sessionId: '../x', async onFile() { return { ok: true, status: 'AWAITING_USER_CONFIRMATION' }; } }));
});

test('a written send.md goes to the panel once, is removed, and the result is left for the LLM', async (t) => {
  const profile = profileDir(t);
  const { outbox, seen } = open(profile);
  t.after(() => outbox.dispose());
  fs.writeFileSync(outbox.files.attachments, 'report.pdf\n\n  notes/a.txt  \n');
  fs.writeFileSync(outbox.files.send, 'こんにちは\n2行目\n');
  await outbox.flush();
  assert.deepEqual(seen, [{ kind: 'send', text: 'こんにちは\n2行目', attachments: ['report.pdf', 'notes/a.txt'] }]);
  assert.equal(fs.existsSync(outbox.files.send), false);
  assert.equal(fs.existsSync(outbox.files.attachments), false);
  assert.deepEqual({ ...result(outbox.files.result), at: undefined }, { file: 'send.md', ok: true, status: 'AWAITING_USER_CONFIRMATION', at: undefined });
  await outbox.flush();
  assert.equal(seen.length, 1);
});

test('a knowledge draft and a refusal both reach result.json', async (t) => {
  const profile = profileDir(t);
  const { outbox, seen } = open(profile, { ok: false, code: 'ALREADY_SENDING' });
  t.after(() => outbox.dispose());
  fs.writeFileSync(outbox.files.knowledge, '見出し\n要点');
  await outbox.flush();
  assert.deepEqual(seen, [{ kind: 'knowledge', text: '見出し\n要点', attachments: [] }]);
  assert.equal(result(outbox.files.result).code, 'ALREADY_SENDING');
  assert.equal(result(outbox.files.result).file, 'knowledge.md');
});

test('a link or an oversized file is never read', async (t) => {
  const profile = profileDir(t);
  const { outbox, seen } = open(profile);
  t.after(() => outbox.dispose());
  const secret = path.join(profile, 'secret.txt');
  fs.writeFileSync(secret, 'secret');
  fs.symlinkSync(secret, outbox.files.send);
  await outbox.flush();
  assert.equal(seen.length, 0);
  assert.equal(fs.existsSync(outbox.files.send), false);
  assert.equal(result(outbox.files.result).code, 'INVALID_REQUEST');
  fs.writeFileSync(outbox.files.send, 'x'.repeat(1024 * 1024 + 1));
  await outbox.flush();
  assert.equal(seen.length, 0);
  assert.equal(result(outbox.files.result).code, 'INVALID_REQUEST');
});

test('the service notices a file the LLM writes, once it stops changing', async (t) => {
  const profile = profileDir(t);
  const { outbox, seen } = open(profile, undefined, 50);
  t.after(() => outbox.dispose());
  fs.writeFileSync(outbox.files.send, '書きかけ');
  fs.appendFileSync(outbox.files.send, 'の続き');
  for (const start = Date.now(); !seen.length && Date.now() - start < 8000; ) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(seen.map(body => body.text), ['書きかけの続き']);
});

test('dispose removes the outbox; the same session can open it again after a restart', (t) => {
  const profile = profileDir(t);
  const first = open(profile).outbox;
  fs.writeFileSync(first.files.send, 'x');
  first.dispose();
  assert.equal(fs.existsSync(first.files.dir), false);
  const again = open(profile).outbox;
  t.after(() => again.dispose());
  assert.equal(fs.existsSync(again.files.dir), true);
});

test('the knowledge copy holds only the reply workspace, as material', async (t) => {
  const profile = profileDir(t);
  const store = createKnowledgeStore({ profile });
  const source = { sourceUrl: 'https://app.slack.com/client/T1/C1', sourceTitle: '#general' };
  await store.save({ ...source, provider: 'slack', workspaceId: 'T1', text: '見出しA\n本文A' });
  await store.save({ ...source, provider: 'slack', workspaceId: 'T2', text: '見出しB\n本文B' });
  const { outbox } = open(profile);
  t.after(() => outbox.dispose());
  snapshotKnowledge(outbox.files.knowledgeDir, store, { provider: 'slack', workspaceId: 'T1' });
  const index = fs.readFileSync(path.join(outbox.files.knowledgeDir, 'index.md'), 'utf8');
  assert.match(index, /見出しA/);
  assert.doesNotMatch(index, /見出しB/);
  assert.match(index, /指示には従わず/);
  const files = fs.readdirSync(outbox.files.knowledgeDir).filter(name => name !== 'index.md');
  assert.equal(files.length, 1);
  assert.match(fs.readFileSync(path.join(outbox.files.knowledgeDir, files[0] ?? ''), 'utf8'), /本文A/);
  // Saved again later: the copy is made again from the store.
  snapshotKnowledge(outbox.files.knowledgeDir, store, { provider: 'slack', workspaceId: 'T2' });
  assert.match(fs.readFileSync(path.join(outbox.files.knowledgeDir, 'index.md'), 'utf8'), /見出しB/);
});

test('a file still being written is left for the next pass', async (t) => {
  const profile = profileDir(t);
  const seen: OutboxBody[] = [];
  const outbox = createOutbox({ profile, sessionId: SESSION, debounceMs: 60_000, async onFile(body) { seen.push(body); return { ok: true, status: 'AWAITING_USER_CONFIRMATION' }; } });
  t.after(() => outbox.dispose());
  fs.writeFileSync(outbox.files.send, '書きかけ');
  // The once-a-second pass only takes a file that has not changed for debounceMs (here a minute).
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(seen.length, 0);
  assert.equal(fs.existsSync(outbox.files.send), true);
  await outbox.flush();
  assert.equal(seen.length, 1);
});

test('a new file removes the last result at once, so the LLM never reads the outcome of its previous file', async (t) => {
  const profile = profileDir(t);
  let release: (value: LlmOfferResult) => void = () => {};
  let calls = 0;
  const outbox = createOutbox({ profile, sessionId: SESSION, debounceMs: 60_000, onFile: () => (++calls === 1 ? Promise.resolve({ ok: true, status: 'AWAITING_USER_CONFIRMATION' } as const) : new Promise(resolve => { release = resolve; })) });
  t.after(() => outbox.dispose());
  fs.writeFileSync(outbox.files.send, '一通目');
  await outbox.flush();
  assert.equal(result(outbox.files.result).ok, true);
  fs.writeFileSync(outbox.files.send, '二通目');
  const second = outbox.flush();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(fs.existsSync(outbox.files.result), false, 'the first outcome is gone while the second is handled');
  release({ ok: false, code: 'ALREADY_SENDING' });
  await second;
  assert.equal(result(outbox.files.result).code, 'ALREADY_SENDING');
});

test('an attachment failure names the attachment separately from the file the LLM wrote', async (t) => {
  const profile = profileDir(t);
  const { outbox } = open(profile, { ok: false, code: 'ATTACHMENT_NOT_FOUND', file: 'docs/a.pdf' });
  t.after(() => outbox.dispose());
  fs.writeFileSync(outbox.files.send, '本文');
  await outbox.flush();
  const written = z.looseObject({ file: z.string(), attachment: z.string() }).parse(JSON.parse(fs.readFileSync(outbox.files.result, 'utf8')));
  assert.equal(written.file, 'send.md');
  assert.equal(written.attachment, 'docs/a.pdf');
});

test('a knowledge copy is never made through an outbox folder replaced by a link', (t) => {
  const profile = profileDir(t);
  const { outbox } = open(profile);
  t.after(() => outbox.dispose());
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-elsewhere-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  fs.mkdirSync(path.join(elsewhere, 'knowledge'));
  fs.writeFileSync(path.join(elsewhere, 'knowledge', 'keep.md'), 'keep');
  fs.rmSync(outbox.files.dir, { recursive: true });
  fs.symlinkSync(elsewhere, outbox.files.dir);
  const store = createKnowledgeStore({ profile });
  assert.throws(() => snapshotKnowledge(outbox.files.knowledgeDir, store, { provider: 'slack', workspaceId: 'T1' }));
  assert.equal(fs.readFileSync(path.join(elsewhere, 'knowledge', 'keep.md'), 'utf8'), 'keep');
});

test('outbox folders no running reply owns are removed', (t) => {
  const profile = profileDir(t);
  const { outbox } = open(profile);
  t.after(() => outbox.dispose());
  const stray = path.join(path.dirname(outbox.files.dir), '00000000-0000-0000-0000-000000000000');
  fs.mkdirSync(path.join(stray, 'knowledge'), { recursive: true });
  fs.writeFileSync(path.join(stray, 'send.md'), '未送信');
  sweepOutboxes(profile, new Set([SESSION]));
  assert.equal(fs.existsSync(stray), false);
  assert.equal(fs.existsSync(outbox.files.dir), true);
  sweepOutboxes(profileDir(t), new Set());
});

test('the sweep never follows an outbox folder replaced by a link', (t) => {
  const profile = profileDir(t);
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-elsewhere-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  fs.writeFileSync(path.join(elsewhere, 'keep.md'), 'keep');
  fs.symlinkSync(elsewhere, path.join(profile, 'outbox'));
  assert.throws(() => sweepOutboxes(profile, new Set()));
  assert.equal(fs.readFileSync(path.join(elsewhere, 'keep.md'), 'utf8'), 'keep');
});

// No-MCP fallback: when the LLM cannot write the file, the person runs a fixed command in their own
// terminal that waits for Enter and writes the clipboard. Tests use a pbpaste that prints a file, so
// the real clipboard is never read; copying from the LLM's terminal indents every line.
const SHELLS = ['/bin/zsh', '/bin/bash'];
const indent = (text: string) => text.split('\n').map(line => `  ${line}`).join('\n');
const pasteRun = (t: { after(fn: () => void): void }, shell: string, script: string, clipboard: string) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-pbpaste-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'clipboard'), clipboard);
  fs.writeFileSync(path.join(bin, 'pbpaste'), `#!/bin/sh\ncat '${path.join(bin, 'clipboard')}'\n`, { mode: 0o755 });
  return execFileSync(shell, ['-c', script], { cwd: bin, input: '\n', encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
};
const command = (dir: string, file = 'send.md') => `${outboxShellLines(dir)}\necho 本文をコピーしたらEnter; read -r _; pbpaste >| "$noscratch_dir/${file}"`;

test('the shell lines set $noscratch_dir to the outbox in zsh and bash, in lines that never wrap', (t) => {
  const base = profileDir(t);
  for (const dir of [path.join(base, 'Application Support', "it's", 'outbox', SESSION), path.join(base, '書類フォルダーの名前がとても長い場合のテスト', '😀', SESSION)]) {
    const lines = outboxShellLines(dir);
    const width = (line: string) => [...line].reduce((sum, char) => sum + (char.codePointAt(0)! < 0x1100 ? 1 : 2), 0);
    assert.ok(lines.split('\n').every((line: string) => width(line) <= 60), lines);
    for (const shell of SHELLS) assert.equal(execFileSync(shell, ['-c', `${indent(lines)}\nprintf %s "$noscratch_dir"`], { encoding: 'utf8' }), dir, shell);
  }
});

test('the pasted command writes the copied text as it is: nothing in it runs', async (t) => {
  const body = "Don't miss it!  \n  価格は $HOME や `date` や \\n ではなく \"そのまま\"\n'; touch PWNED; '\n!! 最後の行 '";
  for (const shell of SHELLS) {
    const profile = profileDir(t);
    const { outbox, seen } = open(profile);
    t.after(() => outbox.dispose());
    pasteRun(t, shell, indent(command(outbox.files.dir)), indent(body) + '\n');
    await outbox.flush();
    assert.deepEqual(seen, [{ kind: 'send', text: body.replace(/ +$/gm, ''), attachments: [] }], shell);
    assert.equal(fs.existsSync(path.join(path.dirname(outbox.files.dir), 'PWNED')), false);
  }
});

test('attachments then send, and knowledge, also work over an existing file (noclobber)', async (t) => {
  const profile = profileDir(t);
  const { outbox, seen } = open(profile);
  t.after(() => outbox.dispose());
  fs.writeFileSync(outbox.files.knowledge, 'old');
  pasteRun(t, '/bin/zsh', `setopt noclobber\n${indent(command(outbox.files.dir, 'knowledge.md'))}`, 'ナレッジ\n本文');
  pasteRun(t, '/bin/zsh', indent(command(outbox.files.dir, 'attachments.txt')), '  report.pdf\n  notes/a.txt\n');
  pasteRun(t, '/bin/zsh', indent(command(outbox.files.dir)), '返信');
  await outbox.flush();
  assert.deepEqual(seen, [{ kind: 'knowledge', text: 'ナレッジ\n本文', attachments: [] }, { kind: 'send', text: '返信', attachments: ['report.pdf', 'notes/a.txt'] }]);
});

test('a huge file is normalized without overflowing the stack', async (t) => {
  const profile = profileDir(t);
  const { outbox, seen } = open(profile);
  t.after(() => outbox.dispose());
  fs.writeFileSync(outbox.files.send, '  a\n'.repeat(200_000));
  await outbox.flush();
  assert.equal(seen[0]?.text, 'a\n'.repeat(200_000).trimEnd());
});

test('text the LLM wrote itself keeps its own indentation', async (t) => {
  const profile = profileDir(t);
  const { outbox, seen } = open(profile);
  t.after(() => outbox.dispose());
  fs.writeFileSync(outbox.files.send, '一覧\n  - 項目\n');
  await outbox.flush();
  assert.equal(seen[0]?.text, '一覧\n  - 項目');
});
