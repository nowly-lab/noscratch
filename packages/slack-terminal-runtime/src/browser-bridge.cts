// Product-owned loopback transport. Provider credentials stay in the page.
import * as http from 'node:http';
import * as fs from 'node:fs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';
import manifest from '@slack-terminal/providers/manifest';
import { isAllowedExtensionOrigin } from './extension-origins.cjs';
const { tools } = manifest;
type BridgeResult = { isError?: true; content: { type: 'text'; text: string }[] };
type Pending = { socket: WebSocket; connectionId: string; finish(result: BridgeResult): void };
const id = z.string().regex(/^[A-Za-z0-9-]{1,128}$/);
const routeSchema = z.strictObject({ connectionId: id, tabId: z.number().int().positive(), generation: id });
const registrationSchema = z.strictObject({ connectionId: id, generation: id, secret: z.string().regex(/^[a-f0-9]{64}$/) });
const callSchema = z.strictObject({ name: z.string(), arguments: z.record(z.string(), z.json()) });
const equal = (a: unknown, b: unknown): boolean => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));
// A file send carries up to 25 MB as base64 in one call (about 34 MB of JSON).
export const MAX_CALL_BYTES = 40 * 1024 * 1024;
const errorResult = (code: string): BridgeResult => ({ isError: true, content: [{ type: 'text', text: code }] });
const success = (value: unknown): BridgeResult => ({ content: [{ type:'text', text: JSON.stringify(value) }] });
const codes = new Set(['TAB_CLOSED','NOT_READY','TARGET_MISMATCH','CAPTURE_TIMEOUT','CAPABILITY_UNAVAILABLE','PROVIDER_READ_FAILED','OUTCOME_UNKNOWN','UPLOAD_FAILED','PERMISSION_OFF','PERMISSION_DENIED','PERMISSION_CANCELLED','PERMISSION_CHANGED','PERMISSION_BUSY','APPROVAL_EXPIRED','UPGRADE_REQUIRED','PERMISSION_STORAGE_UNAVAILABLE','RECEIPT_STORAGE_UNAVAILABLE']);
// extensionIds: allowed Chrome extension IDs computed by the service from the real
// user home. The owned child runs with HOME set to its private config folder, so it
// must not derive the canonical unpacked-folder ID itself. A function is read again for
// each connection, so IDs the service adds later (Chrome discovery) are accepted.
export type BrowserBridgeOptions = { instanceId: string; generation: string; secret: string; dispatchTimeoutMs?: number; extensionIds?: readonly string[] | (() => readonly string[]) };
export type BrowserBridge = { origin: string; close(): Promise<void> };
export async function createBrowserBridge({ instanceId, generation, secret, dispatchTimeoutMs = 25000, extensionIds }: BrowserBridgeOptions): Promise<BrowserBridge> {
  const allowedOrigin = (origin: string) => extensionIds ? (typeof extensionIds === 'function' ? extensionIds() : extensionIds).includes(/^chrome-extension:\/\/([a-p]{32})$/.exec(origin)?.[1] ?? '') : isAllowedExtensionOrigin(origin);
  const registrations = new Map<string, string>(), sockets = new Map<string, WebSocket>(), pending = new Map<string, Pending>();
  const retire = (socket: WebSocket) => {
    for (const entry of pending.values()) if (entry.socket === socket) entry.finish(errorResult('NOT_READY'));
  };
  function dispatch(raw: unknown, signal?: AbortSignal): Promise<BridgeResult> {
    const parsed = callSchema.safeParse(raw);
    if (!parsed.success) return Promise.resolve(errorResult('CAPABILITY_UNAVAILABLE'));
    const { name, arguments: args } = parsed.data;
    if (name === 'product_register_connection') {
      const registration = registrationSchema.safeParse(args);
      if (!registration.success || registration.data.generation !== generation) return Promise.resolve(errorResult('REGISTRATION_REFUSED'));
      const r = registration.data, previous = registrations.get(r.connectionId);
      if (previous && !equal(previous,r.secret)) return Promise.resolve(errorResult('REGISTRATION_CONFLICT'));
      registrations.set(r.connectionId,r.secret);
      return Promise.resolve(success({connectionId:r.connectionId,generation}));
    }
    // focus-tab is a product message (bring the reply tab forward), not a provider tool.
    const focus = name === 'product_focus_tab';
    const tool = tools.find(t => t.toolName === name);
    if (!tool && !focus) return Promise.resolve(errorResult('CAPABILITY_UNAVAILABLE'));
    const parsedRoute = routeSchema.safeParse(args.__slackTerminal);
    if (!parsedRoute.success || parsedRoute.data.generation !== generation || !registrations.has(parsedRoute.data.connectionId))
      return Promise.resolve(errorResult('TARGET_MISMATCH'));
    const route = parsedRoute.data, socket = sockets.get(route.connectionId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.resolve(errorResult('NOT_READY'));
    const {__slackTerminal, ...input} = args;
    return new Promise<BridgeResult>(resolve => {
      const requestId = randomUUID();
      const finish = (result: BridgeResult) => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort',cancel);
        resolve(result);
      };
      const cancel = (code: string | Event = 'NOT_READY') => { if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:'cancel',id:requestId}));finish(errorResult(typeof code==='string'?code:'NOT_READY')); };
      // A file send uploads up to 25 MB from the page; give it the dispatcher's longer limit.
      const limit = name.endsWith('__send_files') ? Math.max(dispatchTimeoutMs, 115000) : dispatchTimeoutMs;
      const timer = setTimeout(() => cancel('CAPTURE_TIMEOUT'), limit);
      pending.set(requestId,{socket,connectionId:route.connectionId,finish});
      signal?.addEventListener('abort',cancel,{once:true});
      if (signal?.aborted) return cancel();
      const message = tool
        ? {id:requestId, type:'execute', provider:tool.provider, tool:name, tabId:route.tabId, expiresAt:Date.now()+limit, arguments:input}
        : {id:requestId, type:'focus-tab', tabId:route.tabId};
      socket.send(JSON.stringify(message), error => {
        if (error) finish(errorResult('NOT_READY'));
      });
    });
  }
  let origin = '';
  const server = http.createServer(async (req,res) => {
    const write = (status: number, value: object) => { if (!res.destroyed) {res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));} };
    if (req.headers.host !== new URL(origin).host || req.headers.origin || !equal(req.headers.authorization,'Bearer '+secret)) return write(401,{error:'AUTH_FAILED'});
    if (req.method === 'GET' && req.url === '/health') return write(200,{productId:'noscratch',protocolVersion:2,instanceId,generation,pid:process.pid,extensionConnected:sockets.size>0});
    if (req.method === 'GET' && req.url === '/tools') return write(200,{tools:tools.map(t=>({name:t.toolName})).concat([{name:'product_register_connection'}])});
    if (req.method !== 'POST' || req.url !== '/tools/call') return write(404,{error:'NOT_FOUND'});
    const controller = new AbortController();
    res.on('close',()=>controller.abort());
    try {
      // Join the bytes before decoding, so a character split across chunks stays whole.
      const chunks: Buffer[] = []; let size=0;
      for await (const chunk of req) {const piece: unknown = chunk;const data=Buffer.isBuffer(piece)?piece:Buffer.from(String(piece));size+=data.length;if(size>MAX_CALL_BYTES)return write(413,{error:'TOO_LARGE'});chunks.push(data);}
      write(200,await dispatch(JSON.parse(Buffer.concat(chunks).toString('utf8')),controller.signal));
    } catch { write(400,{error:'INVALID_REQUEST'}); }
  });
  const wss = new WebSocketServer({noServer:true,maxPayload:2*1024*1024,handleProtocols:protocols=>protocols.has('noscratch')?'noscratch':'slack-terminal'});
  server.on('upgrade',(req,socket,head)=>{
    const parts=(req.headers['sec-websocket-protocol']||'').split(',').map(v=>v.trim());
    const [protocol,credential,connectionId,currentGeneration]=parts;
    if (req.url!=='/ws' || req.headers.host!==new URL(origin).host || !(req.headers.origin && !req.headers.origin.endsWith('/') && allowedOrigin(req.headers.origin)) || parts.length!==4 || !['noscratch','slack-terminal'].includes(protocol) || currentGeneration!==generation || !equal(credential,registrations.get(connectionId))) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');return;
    }
    wss.handleUpgrade(req,socket,head,ws=>{
      const old=sockets.get(connectionId);if(old){retire(old);old.close(1000,'replaced');}
      sockets.set(connectionId,ws);
      ws.on('error',()=>retire(ws));
      ws.on('close',()=>{retire(ws);if(sockets.get(connectionId)===ws)sockets.delete(connectionId);});
      ws.on('message',bytes=>{
        try {
          const result=z.strictObject({id:z.string().uuid(),result:z.json().optional(),error:z.string().optional()}).parse(JSON.parse(bytes.toString()));
          const entry=pending.get(result.id);
          if (!entry || entry.socket!==ws || sockets.get(connectionId)!==ws) return;
          entry.finish(result.error ? errorResult(codes.has(result.error)?result.error:'PROVIDER_READ_FAILED') : success(result.result??null));
        } catch { /* malformed or unsolicited frames cannot complete work */ }
      });
    });
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const address=server.address();
  if(!address||typeof address==='string')throw Error('Browser bridge listener unavailable');
  origin='http://127.0.0.1:'+address.port;
  return {origin,async close(){for(const ws of wss.clients){retire(ws);ws.terminate();}wss.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}};
}
if(require.main===module){
  const file=process.env.SLACK_TERMINAL_BRIDGE_DESCRIPTOR;
  if(!file || fs.statSync(file).mode&0o077)throw Error('PRIVATE_DESCRIPTOR_REQUIRED');
  const descriptor=z.object({productId:z.enum(['noscratch','slack-terminal']),protocolVersion:z.literal(2),instanceId:id,generation:id,secret:z.string().regex(/^[a-f0-9]{64}$/),extensionIds:z.array(z.string().regex(/^[a-p]{32}$/)).min(1)}).parse(JSON.parse(fs.readFileSync(file,'utf8')));
  if(process.env.SLACK_TERMINAL_READY_FD!=='3'||process.env.SLACK_TERMINAL_CONTROL_FD!=='4')throw Error('OWNED_PIPES_REQUIRED');
  // The service rewrites extensionIds in this private descriptor when Chrome discovery changes.
  let ids:readonly string[]=descriptor.extensionIds;
  const currentIds=()=>{try{const value=z.object({extensionIds:z.array(z.string().regex(/^[a-p]{32}$/)).min(1)}).parse(JSON.parse(fs.readFileSync(file,'utf8')));ids=value.extensionIds;}catch{/* keep the last valid list */}return ids;};
  createBrowserBridge({...descriptor,extensionIds:currentIds}).then(service=>{
    fs.writeSync(3,JSON.stringify({type:'noscratch-ready',productId:'noscratch',protocolVersion:2,instanceId:descriptor.instanceId,generation:descriptor.generation,pid:process.pid,origin:service.origin})+'\n');
    const shutdown=()=>void service.close().then(()=>process.exit(0));
    const control=fs.createReadStream('',{fd:4});control.on('end',shutdown);control.on('error',shutdown);control.resume();
    process.on('SIGTERM',shutdown);
  }).catch(()=>{process.exitCode=1;});
}
