import {z} from 'zod';
const Version=z.string().regex(/^\d+(?:\.\d+){0,3}$/);
const Saved=z.object({pendingVersion:Version.optional(),lastCheck:z.number().optional()});
export const UpdateStatus=z.object({installedVersion:z.string(),pendingVersion:z.string().optional(),unresolvedMutations:z.number().optional(),state:z.enum(['development','current','available','throttled','deferred','installing','error']),message:z.string()});
type Status=z.infer<typeof UpdateStatus>;
type Sender={id?:string;url?:string;tab?:{id?:number}};
type Dependencies={extensionId:string;popupUrl:string;installedVersion:string;storeManaged:boolean|(()=>Promise<boolean>);read:()=>Promise<object>;write:(value:z.infer<typeof Saved>)=>Promise<void>;check:()=>Promise<{status:string;version?:string}>;prepare:()=>Promise<boolean>;resume:()=>Promise<void>;panelsSafe:()=>Promise<boolean>;unresolved?:()=>Promise<number>;acknowledgeVerified?:()=>Promise<boolean>;reload:()=>void;now:()=>number};
export function createWorkGate(){let active=0,preparing=false;return {async run<T>(work:()=>Promise<T>):Promise<T>{if(preparing)throw Error('UPDATE_PREPARING');active++;try{return await work();}finally{active--;}},prepare(){preparing=true;return active===0;},resume(){preparing=false;}};}
export function createExtensionUpdater(deps:Dependencies){
 let applying=false,checking=false;
 let persistence=Promise.resolve();
 const updateSaved=(change:(saved:z.infer<typeof Saved>)=>z.infer<typeof Saved>)=>{const next=persistence.then(async()=>{await deps.write(change(Saved.parse(await deps.read())));});persistence=next.catch(()=>{});return next;};
 const read=async()=>{await persistence;const saved=Saved.parse(await deps.read());return saved.pendingVersion===deps.installedVersion?{...saved,pendingVersion:undefined}:saved;};
 const storeManaged=()=>typeof deps.storeManaged==='boolean'?Promise.resolve(deps.storeManaged):deps.storeManaged();
 const status=async(state?:Status['state'],message?:string):Promise<Status>=>{const saved=await read(),managed=await storeManaged(),unresolvedMutations=await deps.unresolved?.()??0;return {unresolvedMutations,installedVersion:deps.installedVersion,pendingVersion:saved.pendingVersion,state:state??(!managed?'development':saved.pendingVersion?'available':'current'),message:message??(!managed?'ZIPでインストールした拡張です。更新は新しいZIPを展開し、拡張を再読み込みしてください。':saved.pendingVersion?'更新を適用できます。':'Chromeが拡張の更新を管理します。')};};
 const available=async(version:string)=>{const parsed=Version.safeParse(version);if(parsed.success)await updateSaved(saved=>({...saved,pendingVersion:parsed.data}));};
 return {available,async handle(raw:object,sender:Sender):Promise<Status|undefined>{
  if(sender.id!==deps.extensionId||sender.url!==deps.popupUrl||sender.tab)return;
  const parsed=z.strictObject({type:z.enum(['update:status','update:check','update:apply','update:acknowledge-outcomes'])}).safeParse(raw);if(!parsed.success)return;
  if(parsed.data.type==='update:status')return status();
  if(parsed.data.type==='update:acknowledge-outcomes'){
   const acknowledged=await deps.acknowledgeVerified?.();return status(acknowledged?undefined:'deferred',acknowledged?'確認済みとして記録しました。更新を再試行できます。':'処理中のため確認を記録できません。処理が終わってから再試行してください。');
  }
  if(!await storeManaged())return status('development');
  if(parsed.data.type==='update:check'){
   const saved=await read();if(checking||(saved.lastCheck!==undefined&&deps.now()-saved.lastCheck<60000))return status('throttled','更新確認は1分後に再試行してください。');
   checking=true;try{await updateSaved(current=>({...current,lastCheck:deps.now()}));const result=await deps.check();if(result.status==='update_available'&&result.version)await available(result.version);return status(result.status==='throttled'?'throttled':undefined);}catch{return status('error','更新確認に失敗しました。もう一度お試しください。');}finally{checking=false;}
  }
  if(applying)return status('deferred','更新の準備中です。');
  applying=true;let reloading=false;
  try{
   if(!(await read()).pendingVersion)return status();
   if(!await deps.prepare())return status('deferred',(await deps.unresolved?.()??0)>0?'送信結果が不明です。Slack / Chatworkの送信履歴を確認し、「送信履歴を確認済みにする」を押してください。自動再送は行いません。':'処理中のツールと送信結果の確認を待って、再試行してください。');
   if(!await deps.panelsSafe())return status('deferred','Terminalの入力を保存し、Terminalを開いたタブを閉じてから再試行してください。');
   reloading=true;deps.reload();return status('installing','拡張を更新しています。');
  }catch{reloading=false;return status('error','安全な更新を確認できません。再試行してください。');}
  finally{if(!reloading){await deps.resume();applying=false;}}
 }};
}

export const ReceiptIds=z.array(z.string());
// A mutation is recorded before dispatch and removed only after its result was
// handed back to the runtime. Reconnection cannot establish a lost outcome.
export function createReceiptGuard(deps:{read:()=>Promise<string[]>;write:(ids:string[])=>Promise<void>}){
 let persistence=Promise.resolve();
 const change=(update:(ids:string[])=>string[])=>{const next=persistence.then(async()=>deps.write(update(await deps.read())));persistence=next.catch(()=>{});return next;};
 return {
  async run<T>(raw:object,work:()=>Promise<T>):Promise<T>{
   const input=z.object({id:z.string(),tool:z.string()}).safeParse(raw);
   const id=input.success&&['slack__send_message','slack__send_files','chatwork__send_message','gmail__send_message','x__open_composer','teams__send_message'].includes(input.data.tool)?input.data.id+':'+crypto.randomUUID():undefined;
   if(id)try{await change(ids=>Array.from(new Set([...ids,id])));}catch{throw Error('RECEIPT_STORAGE_UNAVAILABLE');}
   const result=await work();
   if(id)await change(ids=>ids.filter(value=>value!==id));
   return result;
  },
  async count(){await persistence;return (await deps.read()).length;},
  acknowledgeVerified:()=>change(()=>[]),
 };
}
