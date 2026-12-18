import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolModeFromEnv } from '../src/tool-mode.cjs';

test('only NOSCRATCH_NO_MCP=1 starts the reply LLMs without MCP', () => {
  assert.equal(toolModeFromEnv({ NOSCRATCH_NO_MCP: '1' }), 'files');
  assert.equal(toolModeFromEnv({}), 'mcp');
  assert.equal(toolModeFromEnv({ NOSCRATCH_NO_MCP: '0' }), 'mcp');
  assert.equal(toolModeFromEnv({ NOSCRATCH_NO_MCP: 'true' }), 'mcp');
});
