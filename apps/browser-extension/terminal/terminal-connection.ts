import nacl from 'tweetnacl';
import {z} from 'zod';
import {Response as ResponseSchema,Event as EventSchema} from '@slack-terminal/runtime/contracts';
import type {Command,Response,TerminalEvent} from '@slack-terminal/runtime/types';
export type TerminalBootstrap={endpoint:string;publicKey:string;deviceToken:string;instanceId:string};
export type TerminalConnection={
 identity:{appId:string;clientId:string;cwd:string}; readonly closed:boolean;
 request:(command:Command)=>Promise<Response>;
 subscribe:(listener:(event:TerminalEvent)=>void)=>()=>void;
 onClose:(listener:()=>void)=>()=>void;
 close:()=>void;
};
const b64=(value:Uint8Array)=>btoa(Array.from(value,n=>String.fromCharCode(n)).join(''));
const bytes=(value:string)=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
const Packet=z.discriminatedUnion('type',[
 z.object({type:z.literal('challenge'),challenge:z.string()}),
 z.object({type:z.literal('ready'),n:z.number().int(),appId:z.string(),clientId:z.string(),cwd:z.string().default('')}),
 z.object({type:z.literal('response'),n:z.number().int(),id:z.string(),response:ResponseSchema}),
 z.object({type:z.literal('event'),n:z.number().int(),event:EventSchema}),
]);
// This transport lives only in the trusted background. Inline frames never
// receive its device credential or unfiltered events. No input is retried.
export function connectTerminal(bootstrap:TerminalBootstrap,{webSocket=(url:string)=>new WebSocket(url),offer,timeoutMs=15000}:{webSocket?:(url:string)=>WebSocket;offer?:string;timeoutMs?:number}={}):Promise<TerminalConnection>{
 const url=new URL(bootstrap.endpoint);
 if(url.protocol!=='ws:'||url.hostname!=='127.0.0.1'||url.pathname!=='/terminal'||!url.port||url.username||url.password||url.search||url.hash)return Promise.reject(Error('INVALID_ENDPOINT'));
 return new Promise((resolve,reject)=>{
  const socket=webSocket(bootstrap.endpoint),keys=nacl.box.keyPair(),key=nacl.box.before(bytes(bootstrap.publicKey),keys.secretKey);
  let closed=false,ready=false,sent=0,received=0;
  const identity={appId:'',clientId:'',cwd:''};
  const listeners=new Set<(event:TerminalEvent)=>void>();
  const closeListeners=new Set<()=>void>();
  const pending=new Map<string,{resolve:(response:Response)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const finish=(error:Error)=>{
   if(closed)return;closed=true;clearTimeout(handshake);
   for(const p of pending.values()){clearTimeout(p.timer);p.reject(error);}pending.clear();listeners.clear();
   for(const fn of closeListeners)fn();closeListeners.clear();
   socket.close();if(!ready)reject(error);
  };
  const handshake=setTimeout(()=>finish(Error('CAPTURE_TIMEOUT')),timeoutMs);
  const send=(value:object)=>{
   if(closed||socket.readyState!==1)throw Error('DISCONNECTED');
   const nonce=nacl.randomBytes(24),body=nacl.box.after(new TextEncoder().encode(JSON.stringify(value)),nonce,key),bundle=new Uint8Array(24+body.length);
   bundle.set(nonce);bundle.set(body,24);socket.send(b64(bundle));
  };
  const connection:TerminalConnection={
   identity,get closed(){return closed;},
   request(command){
    if(closed||!ready)return Promise.reject(Error('DISCONNECTED'));
    return new Promise((resolve,reject)=>{
     const id=crypto.randomUUID(),timer=setTimeout(()=>{pending.delete(id);reject(Error('OUTCOME_UNKNOWN'));},command.op==='reply-start'?180000:command.op==='reply-readiness'?30000:12000);
     pending.set(id,{resolve,reject,timer});
     try{send({type:'request',n:++sent,id,command});}catch(error){clearTimeout(timer);pending.delete(id);reject(error);}
    });
   },
   subscribe(listener){listeners.add(listener);return()=>{listeners.delete(listener);};},
   onClose(listener){if(closed){listener();return()=>{};}closeListeners.add(listener);return()=>{closeListeners.delete(listener);};},
   close(){finish(Error('DISCONNECTED'));},
  };
  socket.onopen=()=>socket.send(JSON.stringify({type:'hello',publicKey:b64(keys.publicKey)}));
  socket.onmessage=event=>{
   try{
    if(typeof event.data!=='string')throw Error('INVALID_FRAME');
    const bundle=bytes(event.data),plain=nacl.box.open.after(bundle.slice(24),bundle.slice(0,24),key);
    if(!plain)throw Error('INVALID_FRAME');
    const packet=Packet.parse(JSON.parse(new TextDecoder().decode(plain)));
    if(packet.type==='challenge'&&!ready){send({type:'auth',challenge:packet.challenge,...(offer?{offer}:{deviceToken:bootstrap.deviceToken}),label:'Noscratch inline broker'});return;}
    if(packet.type==='challenge'||packet.n!==++received)throw Error('SEQUENCE');
    if(packet.type==='ready'&&!ready){
     if(packet.appId!==bootstrap.instanceId)throw Error('STALE_APP');
     Object.assign(identity,{appId:packet.appId,clientId:packet.clientId,cwd:packet.cwd});ready=true;clearTimeout(handshake);resolve(connection);return;
    }
    if(!ready)throw Error('INVALID_FRAME');
    if(packet.type==='response'){const p=pending.get(packet.id);if(p){clearTimeout(p.timer);pending.delete(packet.id);p.resolve(packet.response);}}
    else if(packet.type==='event')for(const fn of listeners)fn(packet.event);
    else throw Error('INVALID_FRAME');
   }catch(error){finish(error instanceof Error?error:Error('INVALID_FRAME'));}
  };
  socket.onerror=()=>finish(Error('CAPTURE_UNAVAILABLE'));
  socket.onclose=event=>finish(Error(event.code===1008?'AUTH_FAILED':'DISCONNECTED'));
 });
}
