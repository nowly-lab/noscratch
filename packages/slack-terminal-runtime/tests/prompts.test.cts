import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { replyPrompt, knowledgePrompt } from '../src/replies.cjs';
import { OUTBOX_PLACEHOLDER } from '../src/outbox.cjs';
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
