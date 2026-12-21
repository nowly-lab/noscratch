// Provider-neutral status chip under a message. The terminal itself lives in the
// Mac app; the page shows only the reply's state with 「アプリで開く」 and 「終了」.
// Each message gets an icon reply button and a bookmark that starts a knowledge LLM
// (the user adds notes there and saves with 「保存」 in the Mac app).
// Host nodes and public IDs are selectors only.
import type { CaptureState, Cta, InlinePanelController, InlinePanelDependencies, InlineReplyAdapter } from './content-script-globals.js';
(() => {
  type TargetLike={provider:unknown;workspaceId:unknown;channelId:unknown;threadTs:unknown;messageTs:unknown};
  type Purpose='knowledge'|undefined;
  type Descriptor=TargetLike&{key:string;sessionId:unknown;generation:unknown;state:unknown;purpose:Purpose};
  type View='starting'|'running'|'error'|'ended';
  type Card={logical:string;purpose:Purpose;target:TargetLike;cta:Cta|undefined;panelId:string;row:Element;host:HTMLDivElement;status:HTMLElement;actions:HTMLElement;reveal:HTMLButtonElement;end:HTMLButtonElement;notice:HTMLElement;key:string;sessionId:unknown;generation:unknown;displayError:string;version:number;nav:string;fingerprint:string;attached:boolean;view:View;sessionState:unknown;capture:CaptureState};
  const has=<K extends string>(value:unknown,key:K):value is Record<K,unknown>=>typeof value==='object'&&value!==null&&key in value;
  const prop=(value:unknown,key:string):unknown=>has(value,key)?value[key]:undefined;
  const isList=(value:unknown):value is readonly unknown[]=>Array.isArray(value);
  const failure=(message:unknown)=>message===undefined?Error():Error(String(message));
  const logical=(target:TargetLike,purpose?:Purpose)=>JSON.stringify([target.provider,target.workspaceId,target.channelId,target.threadTs,target.messageTs,...(purpose?[purpose]:[])]);
  const logicalOf=(target:TargetLike|null|undefined,purpose?:Purpose)=>target?logical(target,purpose):target;
  const REPLY_LABEL='自分のLLMで安全に送信',EXPLORE_LABEL='ナレッジを探して自分のLLMで返信',KNOWLEDGE_LABEL='Noscratchのナレッジに保存（LLM と補足）';
  const KNOWLEDGE_TEXT_LIMIT=32000;
  // Icons are built as DOM nodes: pages with Trusted Types refuse innerHTML.
  const SVG='http://www.w3.org/2000/svg';
  function icon(paths:readonly string[]){
    const svg=document.createElementNS(SVG,'svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('width','16');svg.setAttribute('height','16');svg.setAttribute('aria-hidden','true');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','1.8');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');
    for(const d of paths){const path=document.createElementNS(SVG,'path');path.setAttribute('d',d);svg.append(path);}
    return svg;
  }
  // A terminal window with a prompt, and a small sparkle for the LLM.
  const REPLY_ICON=['M3 6.5A2.5 2.5 0 0 1 5.5 4h8M21 12v5.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11','M7 10l3 2.5L7 15','M12 15h4','M18.5 3v5M16 5.5h5'];
  const BOOKMARK_ICON=['M6.5 3.5h11v17l-5.5-4-5.5 4z'];
  // A magnifier over lines of text: the reply that reads the knowledge folders and the code first.
  const EXPLORE_ICON=['M10.5 4a6.5 6.5 0 1 0 0 13a6.5 6.5 0 0 0 0-13z','M15.5 15.5L20 20','M8 9h5M8 12h3.5'];
  const BUTTON_STYLE='display:inline-flex;align-items:center;gap:4px;font:12px system-ui;padding:3px 6px;margin:2px 4px;border:1px solid currentColor;border-radius:5px;background:transparent;color:inherit;cursor:pointer;white-space:nowrap;flex:none;align-self:flex-start';
  const pageKey=()=>location.pathname+location.hash;
  const UPGRADE='アプリで開くには、Noscratch アプリの更新が必要です。';
  const STYLE=`
:host{all:initial;display:block;min-width:0;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:12px;color:inherit}
.chip{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;max-width:100%;box-sizing:border-box;padding:3px 9px;border:1px solid #8e8e9466;border-radius:6px;line-height:1.5}
.dot{width:8px;height:8px;border-radius:50%;background:#2bac76;flex:none}
:host([data-state=starting]) .dot{background:#d8a33a}:host([data-state=error]) .dot{background:#d0614f}:host([data-state=ended]) .dot{background:#8e8e94}
.sep{opacity:.6}.actions{display:inline-flex;align-items:center;gap:6px}.actions[hidden],.notice[hidden],button[hidden]{display:none}
button{all:unset;cursor:pointer;color:#1d9bd1;text-decoration:underline;text-underline-offset:2px;font:inherit}
button:focus-visible{outline:2px solid #1d9bd1;outline-offset:2px;border-radius:2px}button:disabled{opacity:.5;cursor:default}
.notice{margin-top:4px;font-size:11px;line-height:1.6;color:#c4703a;overflow-wrap:anywhere}
`;
  function create({adapter,send}:InlinePanelDependencies):InlinePanelController {
    const cards=new Map<string,Card>(),directory=new Map<string,Descriptor>();
    let unsubscribeAdapter=()=>{},disposed=false,observer:MutationObserver|undefined,timer:ReturnType<typeof setTimeout>|undefined,lastCard:Card|undefined,directoryNav='',directoryPending:{nav:string;promise:Promise<void>}|undefined;
    const need=():InlineReplyAdapter=>{const a=adapter();if(!a)throw TypeError('Noscratch message adapter is unavailable.');return a;};
    const current=(card:Card):boolean=>{
      const a=adapter();
      return !!a&&card.row?.isConnected&&card.nav===pageKey()&&logicalOf(a.identity(card.row,card.cta?.mode),card.purpose)===card.logical&&JSON.stringify(a.read(card.row))===card.fingerprint;
    };
    const signal=(message:Parameters<typeof send>[0])=>Promise.resolve().then(()=>send(message));
    // 起動中 / 起動できませんでした / 終了済み / Noscratch で対話中 · アプリで開く · 終了
    function renderStatusChip(card:Card){
      const starting=card.capture.status==='capturing'||card.view==='starting',ended=card.view==='ended'||card.sessionState==='exited',running=!starting&&!ended&&card.view!=='error'&&!!card.key;
      card.status.textContent=starting?'LLMを起動中…':card.view==='error'?'起動できませんでした':ended?'終了済み':card.purpose?'ナレッジを作成中':'Noscratch で対話中';
      card.host.dataset.state=starting?'starting':card.view==='error'?'error':ended?'ended':'running';
      card.actions.hidden=!running;card.reveal.hidden=card.end.hidden=!running;
      card.notice.textContent=card.capture.status==='error'?card.capture.message:card.displayError;card.notice.hidden=!card.notice.textContent;
    }
    function error(card:Card,value:unknown){card.capture={status:'error',id:card.panelId,message:value instanceof Error?value.message:String(value)};card.view='error';renderStatusChip(card);}
    // A message that left the page takes its chip along; an unstarted chip is forgotten.
    function detach(card:Card){
      if(card.view==='starting'||card.capture.status==='capturing'){card.version++;card.capture={status:'idle'};}
      card.attached=false;card.host.remove();if(!card.key)cards.delete(card.logical);
    }
    function mount(card:Card,row:Element){
      const anchor=adapter()?.anchor(row);if(!anchor||!row.contains(anchor))return false;
      card.row=row;card.attached=true;
      if(card.host.parentElement!==anchor)anchor.append(card.host);
      return true;
    }
    async function revealInApp(card:Card){
      if(disposed||!current(card)||!card.key)return;
      card.reveal.disabled=true;
      try{
        const result=await signal({type:'inline:reveal',key:card.key}),status=prop(result,'status');
        if(status==='error')throw failure(prop(result,'message'));
        if(status==='ended'){card.view='ended';card.displayError='';}
        else card.displayError=status==='upgrade-required'?UPGRADE:'';
      }catch(e){card.displayError=e instanceof Error?e.message:String(e);}
      finally{card.reveal.disabled=false;renderStatusChip(card);}
    }
    function makeCard(row:Element,target:TargetLike,descriptor?:Descriptor,cta?:Cta,purpose?:Purpose){
      const id=logical(target,purpose),host=document.createElement('div');host.setAttribute('data-noscratch-inline','');host.setAttribute('role','status');host.setAttribute('aria-label',purpose?'このメッセージのナレッジ作成':'このメッセージのLLM');host.style.cssText='display:block;max-width:100%;min-width:0;box-sizing:border-box;margin:6px 0;flex-basis:100%;grid-column:1/-1';
      const shadow=host.attachShadow({mode:'closed'}),style=document.createElement('style');style.textContent=STYLE;
      const chip=document.createElement('div'),dot=document.createElement('span'),status=document.createElement('span'),actions=document.createElement('span'),reveal=document.createElement('button'),end=document.createElement('button'),notice=document.createElement('div');
      const sep=()=>{const s=document.createElement('span');s.className='sep';s.textContent='·';s.setAttribute('aria-hidden','true');return s;};
      chip.className='chip';dot.className='dot';dot.setAttribute('aria-hidden','true');actions.className='actions';notice.className='notice';notice.setAttribute('role','alert');
      reveal.type=end.type='button';reveal.textContent='アプリで開く';end.textContent='終了';reveal.title='Noscratch アプリでこの会話を開きます';end.title='このメッセージのLLMを終了します';
      actions.append(sep(),reveal,sep(),end);chip.append(dot,status,actions);shadow.append(style,chip,notice);
      const card:Card={logical:id,purpose,target,cta,panelId:crypto.randomUUID(),row,host,status,actions,reveal,end,notice,key:descriptor?.key||'',sessionId:descriptor?.sessionId,generation:descriptor?.generation,displayError:'',version:0,nav:pageKey(),fingerprint:JSON.stringify(need().read(row)),attached:false,view:descriptor?'running':'starting',sessionState:descriptor?.state||'unknown',capture:{status:'idle'}};
      reveal.addEventListener('click',async event=>{if(!event.isTrusted)return;event.stopPropagation();await revealInApp(card);});
      end.addEventListener('click',async event=>{if(!event.isTrusted||!current(card)||!card.key)return;event.stopPropagation();end.disabled=true;card.version++;try{const result=await signal({type:'inline:end',key:card.key});if(prop(result,'status')==='error')throw failure(prop(result,'message'));card.view='ended';card.displayError='';renderStatusChip(card);}catch(e){error(card,e);}finally{end.disabled=false;}});
      cards.set(id,card);mount(card,row);renderStatusChip(card);return card;
    }
    // The bookmark's material: what the user selected inside this message, else the whole message.
    function excerptOf(a:InlineReplyAdapter,row:Element):string{
      const selection=globalThis.getSelection?.(),anchor=selection?.anchorNode,focus=selection?.focusNode;
      const selected=selection&&!selection.isCollapsed&&anchor&&focus&&row.contains(anchor)&&row.contains(focus)?selection.toString().trim():'';
      // The runtime counts UTF-16 units; a cut never leaves half of an emoji behind.
      const text=(selected||a.read(row)?.text||'').slice(0,KNOWLEDGE_TEXT_LIMIT);
      return /[\uD800-\uDBFF]$/.test(text)?text.slice(0,-1):text;
    }
    // explore: the magnifier button. It is the message's reply (same slot), started with explore.
    async function open(row:Element,cta?:Cta,purpose?:Purpose,explore=false){
      const a=adapter(),target=a?.identity(row,cta?.mode);if(!a||!target||!a.read(row))return;
      const excerpt=purpose?excerptOf(a,row):'';if(purpose&&!excerpt.trim())return;
      let card=cards.get(logical(target,purpose));
      if(card?.capture.status==='capturing')return;
      if(card){card.row=row;card.nav=pageKey();card.fingerprint=JSON.stringify(a.read(row));mount(card,row);}
      // A running reply is already in the Mac app: bring it forward instead of starting another.
      if(card&&card.key&&card.view==='running'&&card.sessionState!=='exited'){await revealInApp(card);return;}
      if(!card)card=makeCard(row,target,undefined,cta,purpose);
      lastCard=card;const version=++card.version,url=location.href,fingerprint=JSON.stringify(a.read(row)),selection=JSON.stringify(a.selection?.(row)),requestId=crypto.randomUUID(),issuedAt=Date.now();
      const stillCurrent=()=>!disposed&&card.version===version&&card.row===row&&row.isConnected&&location.href===url&&JSON.stringify(a.read(row))===fingerprint&&JSON.stringify(a.selection?.(row))===selection;
      card.key='';card.sessionId=undefined;card.generation=undefined;card.sessionState='unknown';card.displayError='';
      card.capture={status:'capturing',id:requestId,issuedAt,message:'LLMを起動しています…'};card.view='starting';renderStatusChip(card);
      try{
        const setup=await signal({type:'setup:reply'});if(!stillCurrent())return;
        if(prop(setup,'status')!=='ready')throw Error(String(prop(setup,'error')||'Macアプリを起動し、拡張の初期設定を完了してください。'));
        const preparation=globalThis.noscratchReplyPreparation;if(!preparation)throw TypeError('Noscratchの表示部品が見つかりません。拡張を更新してページを再読み込みしてください。');
        const captured=await preparation.prepareReply({adapter:a,row,current:stillCurrent,send:signal,onState:value=>{if(stillCurrent()){card.capture=value;renderStatusChip(card);}},requestId,issuedAt,mode:cta?.mode});
        if(!stillCurrent())return;card.capture=captured;
        const result=await signal({type:'inline:open',panelId:card.panelId,requestId:captured.id,issuedAt:captured.issuedAt,captureId:captured.captureId,context:captured.context,...(purpose?{knowledge:{excerpt}}:{}),...(explore&&!purpose?{explore:true}:{})});
        const key=prop(result,'key');
        if(prop(result,'status')!=='ready'||typeof key!=='string')throw Error(String(prop(result,'message')||'LLMへの接続を確認できませんでした。Noscratchと拡張を更新して再度実行してください。'));
        // A late acknowledgement still records the started reply so its chip can come back.
        card.key=key;card.sessionId=prop(result,'sessionId');card.generation=prop(result,'generation');card.sessionState='running';card.view='running';
        if(card.version!==version)return;
        renderStatusChip(card);card.host.scrollIntoView?.({block:'nearest',behavior:'smooth'});
      }catch(e){if(card.version===version)error(card,e);}
    }
    // A row offers one button per mode when its adapter declares ctas, else the single reply button.
    const modes=(row:Element):readonly (Cta|undefined)[]=>adapter()?.ctas?.(row)??[undefined];
    const find=(id:string,purpose:Purpose)=>{for(const row of rows())for(const cta of modes(row))if(logicalOf(need().identity(row,cta?.mode),purpose)===id)return {row,cta};return undefined;};
    function rows():Element[]{const a=adapter();a?.prepareRows?.();return a?[...document.querySelectorAll(a.rows)].filter(row=>a.read(row)&&![...row.querySelectorAll(a.rows)].some(child=>a.read(child))):[];}
    function decorate(){for(const row of rows()){
      const ctas=modes(row);
      if(row.querySelector('[data-slack-codex-reply]')||ctas.some(cta=>!need().identity(row,cta?.mode)))continue;
      const host=need().ctaHost?.(row)??row;
      for(const cta of ctas)host.append(replyButton(row,cta));
      host.append(exploreButton(row,ctas[0]),knowledgeButton(row,ctas[0]));
    }}
    // An icon; its name is for screen readers and the tooltip. X names each mode with a short word.
    function replyButton(row:Element,cta:Cta|undefined){
      const button=document.createElement('button'),label=cta?.label??REPLY_LABEL;button.type='button';button.setAttribute('data-slack-codex-reply','');button.setAttribute('aria-label',label);button.title=label;button.style.cssText=BUTTON_STYLE;button.append(icon(REPLY_ICON));
      if(cta){const word=document.createElement('span');word.textContent=cta.badge;button.append(word);}
      button.addEventListener('click',async event=>{if(!event.isTrusted)return;event.stopPropagation();await open(row,cta);});
      return button;
    }
    // One per message (on X, the reply mode).
    function exploreButton(row:Element,cta:Cta|undefined){
      const button=document.createElement('button');button.type='button';button.setAttribute('data-noscratch-explore','');button.setAttribute('aria-label',EXPLORE_LABEL);button.title=EXPLORE_LABEL;button.style.cssText=BUTTON_STYLE;button.append(icon(EXPLORE_ICON));
      button.addEventListener('click',async event=>{if(!event.isTrusted)return;event.stopPropagation();await open(row,cta,undefined,true);});
      return button;
    }
    // One per message. Pressing it must not clear the user's selection in the message.
    function knowledgeButton(row:Element,cta:Cta|undefined){
      const button=document.createElement('button');button.type='button';button.setAttribute('data-noscratch-knowledge','');button.setAttribute('aria-label',KNOWLEDGE_LABEL);button.title=KNOWLEDGE_LABEL;button.style.cssText=BUTTON_STYLE;button.append(icon(BOOKMARK_ICON));
      button.addEventListener('mousedown',event=>event.preventDefault());
      button.addEventListener('click',async event=>{if(!event.isTrusted)return;event.stopPropagation();await open(row,cta,'knowledge');});
      return button;
    }
    async function refreshDirectory(){
      const nav=pageKey();if(directoryPending?.nav===nav)return directoryPending.promise;if(directoryNav===nav)return;
      directoryNav=nav;
      const promise=signal({type:'inline:list'}).then(value=>{
        if(disposed||nav!==pageKey()||!isList(value))return;
        for(const entry of value){const key=prop(entry,'key'),descriptor:Descriptor={key:'',purpose:prop(entry,'purpose')==='knowledge'?'knowledge':undefined,provider:prop(entry,'provider'),workspaceId:prop(entry,'workspaceId'),channelId:prop(entry,'channelId'),threadTs:prop(entry,'threadTs'),messageTs:prop(entry,'messageTs'),sessionId:prop(entry,'sessionId'),generation:prop(entry,'generation'),state:prop(entry,'state')};if(typeof key==='string'&&descriptor.provider&&descriptor.workspaceId&&descriptor.channelId&&descriptor.threadTs&&descriptor.messageTs){descriptor.key=key;directory.set(logical(descriptor,descriptor.purpose),descriptor);}}
        while(directory.size>128){const oldest=directory.keys().next();if(oldest.done)break;directory.delete(oldest.value);}
      }).catch(()=>{});
      directoryPending={nav,promise};try{await promise;}finally{if(directoryPending?.promise===promise)directoryPending=undefined;}
    }
    async function reconcile(){
      if(disposed)return;await refreshDirectory();if(disposed)return;const available=rows();
      for(const descriptor of directory.values()){const id=logical(descriptor,descriptor.purpose);if(!cards.has(id)){const found=find(id,descriptor.purpose);if(found)makeCard(found.row,descriptor,descriptor,found.cta,descriptor.purpose);}}
      for(const card of cards.values()){
        if(current(card))continue;
        if(card.attached)detach(card);
        const match=available.find(row=>logicalOf(need().identity(row,card.cta?.mode),card.purpose)===card.logical&&card.nav===pageKey()&&JSON.stringify(need().read(row))===card.fingerprint);
        if(match&&mount(card,match))renderStatusChip(card);
      }
      decorate();
    }
    return {
      async start(){
        unsubscribeAdapter=adapter()?.subscribe?.(()=>{if(!disposed)void reconcile();})??unsubscribeAdapter;
        document.addEventListener('visibilitychange',visibility);window.addEventListener('popstate',visibility);window.addEventListener('hashchange',visibility);
        decorate();observer=new MutationObserver(()=>{if(disposed)return;void reconcile();clearTimeout(timer);timer=setTimeout(()=>{if(!disposed)decorate();},200);});observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['data-message-id','data-ts','data-item-key','data-mid','data-rid','data-legacy-message-id'],characterData:true});
        await refreshDirectory();await reconcile();
      },
      reconcile,
      handleMessage(message){
        const type=prop(message,'type');
        // The background rebound a reply to this tab: ask for this page's replies again.
        if(type==='inline:refresh'){directoryNav='';void reconcile();return {ok:true};}
        const state=prop(message,'state'),key=prop(message,'key'),sessionId=prop(message,'sessionId'),generation=prop(message,'generation');
        if(type==='inline:session-status'&&state==='stopped')for(const [id,descriptor]of directory)if(descriptor.key===key&&descriptor.sessionId===sessionId&&descriptor.generation===generation)directory.delete(id);
        if(type==='inline:session-status')for(const card of cards.values())if(card.key===key&&card.sessionId===sessionId&&card.generation===generation){if(state==='stopped')card.view='ended';else if(state==='exited')card.sessionState='exited';renderStatusChip(card);}
        return {ok:true};
      },
      captureState():CaptureState{const card=lastCard;if(!card)return {status:'idle'};return current(card)?card.capture:{status:'error',id:card.panelId,message:'対象の表示またはメッセージが変更されました。返信したいメッセージから再開してください。'};},
      cardStates(){return [...cards.values()].map(c=>({panelId:c.panelId,key:c.key,view:c.attached?c.view:'detached',capture:c.capture.status}));},
      dispose(){disposed=true;unsubscribeAdapter();observer?.disconnect();clearTimeout(timer);document.removeEventListener('visibilitychange',visibility);window.removeEventListener('popstate',visibility);window.removeEventListener('hashchange',visibility);for(const card of cards.values())card.host.remove();cards.clear();},
    };
    function visibility(){void reconcile();}
  }
  globalThis.noscratchInlinePanels={create};
})();
