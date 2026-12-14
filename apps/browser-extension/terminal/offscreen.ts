import {createWorkGate,createReceiptGuard,ReceiptIds} from './update.js';
const gate=createWorkGate();
let preparing=false;
const receipts=createReceiptGuard({read:async()=>ReceiptIds.parse((await chrome.runtime.sendMessage({type:'receipt:read'})).ids),write:async ids=>{const result=await chrome.runtime.sendMessage({type:'receipt:write',ids});if(!result?.ok)throw Error('RECEIPT_STORAGE_UNAVAILABLE');}});
import { z } from 'zod';
const bootstrap=z.strictObject({url:z.string().url(),secret:z.string().regex(/^[a-f0-9]{64}$/),connectionId:z.string().uuid(),generation:z.string().min(1)});
let socket:WebSocket|undefined, retry=0;
async function connect(){
  if(preparing)return;
  try{
    const b=bootstrap.parse(await chrome.runtime.sendMessage({type:'offscreen:getUrl'}));
    const url=new URL(b.url);
    if(url.protocol!=='ws:'||url.hostname!=='127.0.0.1'||!url.port||url.pathname!=='/ws'||url.username||url.password||url.search||url.hash) throw Error('INVALID_ENDPOINT');
    const ws=new WebSocket(b.url,['noscratch',b.secret,b.connectionId,b.generation]);socket=ws;
    ws.onopen=()=>{retry=0;};
    ws.onmessage=event=>{
      // A file send carries up to 25 MB as base64 (about 34 MB of JSON); the runtime caps a call at 40 MB.
      if(socket!==ws || typeof event.data!=='string' || event.data.length>40*1024*1024) return;
      try{
        const input=z.record(z.string(),z.json()).parse(JSON.parse(event.data));
        if(input.type==='cancel'&&typeof input.id==='string'){void chrome.runtime.sendMessage({type:'bridge:cancel',id:input.id});return;}
        // Bringing a tab forward changes nothing on the page, so it needs no receipt.
        if(input.type==='focus-tab'&&typeof input.id==='string'){
          const id=input.id;
          void chrome.runtime.sendMessage({type:'reply-focus-tab',tabId:input.tabId}).then(result=>({id,...result}),()=>({id,error:'NOT_READY'})).then(reply=>{if(socket===ws&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(reply));});
          return;
        }
        if(preparing){if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({id:input.id,error:'UPDATE_PREPARING'}));return;}
        let admitted=false;
        void gate.run(()=>receipts.run(input,async()=>{
          admitted=true;
          // Receipt persistence may outlive its originating socket. No dispatch means
          // the receipt can safely clear; a dispatched lost result stays uncertain.
          if(socket!==ws||ws.readyState!==WebSocket.OPEN)return;
          const result=await chrome.runtime.sendMessage({type:'bridge:execute',request:input});
          if(socket!==ws||ws.readyState!==WebSocket.OPEN)throw Error('OUTCOME_UNKNOWN');
          ws.send(JSON.stringify(result));
        })).catch(error=>{if(!admitted&&error?.message==='RECEIPT_STORAGE_UNAVAILABLE'&&socket===ws&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({id:input.id,error:'RECEIPT_STORAGE_UNAVAILABLE'}));});
      }catch{/* unactionable message */}
    };
    ws.onerror=()=>ws.close();
    ws.onclose=()=>{if(socket===ws){socket=undefined;void chrome.runtime.sendMessage({type:'bridge:cancel'});schedule();}};
  }catch{schedule();}
}
function schedule(){setTimeout(()=>void connect(),Math.min(1000*2**Math.min(retry++,4),15000));}
void connect();

chrome.runtime.onMessage.addListener((message,sender,respond)=>{
 if(sender.id!==chrome.runtime.id||sender.url!==chrome.runtime.getURL('background.js')||sender.tab)return;
 if(message?.type==='update:prepare-offscreen'){preparing=true;const idle=gate.prepare();void receipts.count().then(count=>respond({safe:idle&&count===0}),()=>respond({safe:false}));return true;}
 if(message?.type==='update:acknowledge-offscreen'){const idle=gate.prepare();if(!idle){gate.resume();respond({ok:false});return;}void receipts.acknowledgeVerified().then(()=>respond({ok:true}),()=>respond({ok:false})).finally(()=>gate.resume());return true;}
 if(message?.type==='update:resume-offscreen'){preparing=false;gate.resume();if(!socket)void connect();respond({ok:true});return;}
 if(sender.id===chrome.runtime.id && sender.url===chrome.runtime.getURL('background.js') && !sender.tab && message?.type==='catalog:socket-status')respond({connected:socket?.readyState===WebSocket.OPEN});
});
