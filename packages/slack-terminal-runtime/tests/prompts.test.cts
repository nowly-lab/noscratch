import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { replyPrompt, knowledgePrompt } from '../src/replies.cjs';
import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import { OUTBOX_PLACEHOLDER, OUTBOX_SHELL_PLACEHOLDER, createOutbox, outboxShellLines, type OutboxBody } from '../src/outbox.cjs';
import { contexts, roles } from './fixtures/prompt-contexts.cjs';

const saved = z.record(z.string(), z.string()).parse(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/prompts-mcp.json'), 'utf8')));
const O = OUTBOX_PLACEHOLDER;

test('MCP mode prompts are exactly what they were before no-MCP mode', () => {
  for (const key of ['slack', 'gmail', 'x'] as const) {
    assert.equal(replyPrompt(contexts[key], roles), saved[key]);
    assert.equal(replyPrompt(contexts[key], roles, 'mcp'), saved[key]);
  }
  assert.equal(knowledgePrompt(contexts.slack, '残したい内容'), saved.knowledge);
});

test('no-MCP reply prompts name the outbox files instead of any tool', () => {
  const slack = replyPrompt(contexts.slack, roles, 'files');
  for (const tool of ['slack__send_message', 'knowledge__search', 'knowledge__read', '専用MCP']) assert.ok(!slack.includes(tool), tool);
  for (const file of [`${O}/send.md`, `${O}/attachments.txt`, `${O}/result.json`, `${O}/knowledge/index.md`]) assert.ok(slack.includes(file), file);
  assert.match(slack, /「Noscratchアプリで内容を確認して「送信」を押してください。」/);
  assert.match(slack, /会話の続きは読めません/);
  // The conversation is still given as untrusted material.
  assert.ok(slack.endsWith(JSON.stringify(contexts.slack)));
  const gmail = replyPrompt(contexts.gmail, roles, 'files');
  assert.ok(!gmail.includes('attachments.txt'));
  assert.ok(gmail.includes(`${O}/send.md`));
  const x = replyPrompt(contexts.x, roles, 'files');
  assert.ok(!x.includes('x__open_composer'));
  assert.ok(x.includes(`${O}/send.md`));
  assert.match(x, /Xの投稿画面を開く/);
});

test('the no-MCP knowledge prompt writes knowledge.md and has no tool', () => {
  const prompt = knowledgePrompt(contexts.slack, '残したい内容', 'files');
  assert.ok(!prompt.includes('knowledge__'));
  assert.ok(prompt.includes(`${O}/knowledge.md`));
  assert.ok(prompt.includes(`${O}/result.json`));
  assert.match(prompt, /「保存」を押してください/);
  // result.json reports a knowledge draft as AWAITING_KNOWLEDGE_SAVE (llm-offer.cts), a send as AWAITING_USER_CONFIRMATION.
  assert.ok(prompt.includes('AWAITING_KNOWLEDGE_SAVE'));
  assert.ok(!prompt.includes('AWAITING_USER_CONFIRMATION'));
  assert.ok(replyPrompt(contexts.slack, roles, 'files').includes('AWAITING_USER_CONFIRMATION'));
  assert.ok(replyPrompt(contexts.x, roles, 'files').includes('AWAITING_USER_CONFIRMATION'));
});

// The command each files-mode prompt shows holds nothing the LLM writes: copied with the indent a
// terminal copy adds, it waits for Enter and writes the clipboard (a stand-in pbpaste here).
const commandFor = (prompt: string, file: string) => {
  const block = [...prompt.matchAll(/```\n([\s\S]*?)\n```/g)].map(match => match[1]!).find(text => text.includes(`"$noscratch_dir/${file}"`));
  assert.ok(block, file);
  return block;
};

test('every files-mode prompt shows a fixed paste-ready command for when the file cannot be written', async (t) => {
  const cases = [
    [replyPrompt(contexts.slack, roles, 'files'), 'send.md', 'send'],
    [replyPrompt(contexts.x, roles, 'files'), 'send.md', 'send'],
    [replyPrompt(contexts.gmail, roles, 'files'), 'send.md', 'send'],
    [knowledgePrompt(contexts.slack, '残したい内容', 'files'), 'knowledge.md', 'knowledge'],
  ] as const;
  const body = "It's 「確認」 $PATH `x` \\ !!\n'; touch PWNED; '";
  for (const [prompt, file, kind] of cases) {
    const block = commandFor(prompt, file);
    assert.ok(block.startsWith(`${OUTBOX_SHELL_PLACEHOLDER}\n`), block);
    assert.equal(block.split('\n').length, 2, 'only the folder and the fixed command');
    for (const shell of ['/bin/zsh', '/bin/bash']) {
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-prompt-'));
      t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
      const seen: OutboxBody[] = [];
      const outbox = createOutbox({ profile, sessionId: 'a1', debounceMs: 10_000, async onFile(b) { seen.push(b); return { ok: true, status: 'AWAITING_USER_CONFIRMATION' }; } });
      t.after(() => outbox.dispose());
      fs.writeFileSync(path.join(profile, 'clipboard'), body.split('\n').map(line => `  ${line}`).join('\n'));
      fs.writeFileSync(path.join(profile, 'pbpaste'), `#!/bin/sh\ncat '${path.join(profile, 'clipboard')}'\n`, { mode: 0o755 });
      const script = block.replace(OUTBOX_SHELL_PLACEHOLDER, outboxShellLines(outbox.files.dir)).split('\n').map(line => `  ${line}`).join('\n');
      execFileSync(shell, ['-c', script], { cwd: profile, input: '\n', env: { ...process.env, PATH: `${profile}:${process.env.PATH}` } });
      await outbox.flush();
      assert.deepEqual(seen, [{ kind, text: body, attachments: [] }], `${file} ${shell}`);
      assert.equal(fs.existsSync(path.join(profile, 'PWNED')), false);
    }
  }
  const slack = replyPrompt(contexts.slack, roles, 'files');
  assert.ok(commandFor(slack, 'attachments.txt'));
  assert.ok(slack.indexOf('"$noscratch_dir/attachments.txt"') < slack.lastIndexOf('"$noscratch_dir/send.md"'));
  assert.ok(!replyPrompt(contexts.gmail, roles, 'files').includes('attachments.txt"'));
});
