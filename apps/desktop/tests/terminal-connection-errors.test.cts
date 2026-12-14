import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { z } from 'zod';
import { loadModule, member, shape } from './helpers/typed-loaders-a.cjs';
const file=path.resolve(__dirname,'../../browser-extension/terminal/connection-errors.ts'),failure=member(loadModule(file),'terminalConnectionFailure');
const Failure=z.object({code:z.string(),error:z.string()});
const terminalConnectionFailure=(message:string)=>shape(Failure,failure(message));
test('definitive permission failure keeps its code and instructs a new explicit confirmation',()=>{
 const failed=terminalConnectionFailure('Tool dispatch error: APPROVAL_EXPIRED');assert.equal(failed.code,'APPROVAL_EXPIRED');assert.match(failed.error,/確認.*時間切れ/);assert.doesNotMatch(failed.error,/Local connection unavailable/);
 assert.equal(terminalConnectionFailure('NOT_READY').code,'NOT_READY');assert.equal(terminalConnectionFailure('PERMISSION_OFF').code,'PERMISSION_OFF');
});
test('provider failure stays distinct from disconnected service and arbitrary text never leaks',()=>{
 assert.equal(terminalConnectionFailure('PROVIDER_READ_FAILED').code,'PROVIDER_READ_FAILED');assert.match(terminalConnectionFailure('PROVIDER_READ_FAILED').error,/ページ/);
 const value=terminalConnectionFailure('private-token-must-not-appear');assert.equal(value.code,'CAPTURE_UNAVAILABLE');assert.doesNotMatch(value.error,/private-token/);
});
test('cancelled folder selection is reported as a folder problem, not a disconnected app',()=>{
 const result=terminalConnectionFailure('CANCELLED');
 assert.equal(result.code,'CANCELLED');
 assert.match(result.error,/作業場所/);
 assert.doesNotMatch(result.error,/アプリケーションからNoscratchを起動/);
});
test('Chrome refusing native messaging asks to wait and retry instead of asking to start the app',()=>{
 const code=(message:string)=>z.string().parse(member(loadModule(file),'nativeMessagingCode')(message));
 assert.equal(code('Access to the specified native messaging host is forbidden.'),'EXTENSION_NOT_ALLOWED');
 assert.equal(code('Specified native messaging host not found.'),'Specified native messaging host not found.');
 assert.equal(code('Native host has exited.'),'Native host has exited.');
 const result=terminalConnectionFailure('EXTENSION_NOT_ALLOWED');
 assert.equal(result.code,'EXTENSION_NOT_ALLOWED');
 assert.match(result.error,/10秒ほど待って/);
 assert.match(result.error,/Noscratchアプリが起動していることを確かめ/);
 assert.doesNotMatch(result.error,/アプリケーションからNoscratchを起動/);
});
