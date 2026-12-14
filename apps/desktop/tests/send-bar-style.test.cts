import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
const css=fs.readFileSync(path.resolve(__dirname,'../terminal/styles.css'),'utf8');
const rules=(selector:string)=>{const found:string[]=[];let at=css.indexOf('\n'+selector+' {');while(at>=0){found.push(css.slice(at,css.indexOf('}',at)));at=css.indexOf('\n'+selector+' {',at+1);}assert.equal(found.length,1,`exactly one ${selector} rule`);return found[0]!;};
test('the confirmation fills the terminal area and the message fills the panel',()=>{
 const bar=rules('.send-bar');
 assert.match(bar,/position:\s*absolute/);
 assert.match(bar,/inset:\s*0/);
 const field=rules('.send-body textarea');
 assert.match(field,/flex:\s*1/);
 assert.match(field,/resize:\s*none/);
 assert.match(rules('.send-footer'),/flex-shrink:\s*0/);
 assert.match(bar,/overflow-y:\s*auto/,'a squeezed panel scrolls so the buttons stay reachable');
 assert.match(rules('.send-body'),/min-height:\s*102px/,'the message never collapses; a short panel scrolls instead');
 assert.match(rules('.terminal-pane'),/isolation:\s*isolate/,'xterm layers stay under the panel');
});

test('the send result keeps the centred column instead of resetting the side margins', () => {
  const rule = /\.send-result\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.doesNotMatch(rule, /(^|;)\s*margin\s*:/, 'a margin shorthand would undo margin-left/right:auto from .send-bar > *');
});
