import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8');
const layout = readFileSync(new URL('../app/layout.tsx', import.meta.url), 'utf8');

test('landing page names every supported site, including X', () => {
  assert.match(page, /Slack・Chatwork・Gmail・X・Teamsで話して/);
  assert.match(layout, /Slack・Chatwork・Gmail・X・Teams/);
});

test('landing page explains the X buttons and that the user presses ポストする', () => {
  assert.match(page, /LLMでリプライ/);
  assert.match(page, /LLMで引用/);
  assert.match(page, /LLMでポスト/);
  assert.match(page, /Xに自動で投稿されますか？/);
  assert.match(page, /「ポストする」/);
});

test('independence note covers X', () => {
  assert.match(page, /Slack・Chatwork・Google・Xの公式製品ではなく/);
});

test('landing page no longer offers the retired npx / curl launcher', () => {
  assert.doesNotMatch(page, /noscratch\.tgz|run\.sh|npx /);
});
