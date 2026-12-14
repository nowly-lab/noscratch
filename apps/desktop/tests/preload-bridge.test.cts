import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
// The preload must stay self-contained, so its bridge signatures are checked from source:
// focusTab matches LocalBridge.focusTab in terminal/types.ts (string in, protocol Response out).
test('preload exposes focusTab as (sessionId: string) => Promise<Response>', () => {
  const file = path.resolve(__dirname, '../preload.cts');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  let signature: { params: string[]; returns: string | undefined } | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'focusTab' && ts.isArrowFunction(node.initializer))
      signature = { params: node.initializer.parameters.map(p => p.getText(source)), returns: node.initializer.type?.getText(source) };
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.deepEqual(signature, { params: ['sessionId: string'], returns: 'Promise<Response>' });
  assert.match(source.text, /^import type \{ Response \} from '@slack-terminal\/runtime\/types';$/m);
});
