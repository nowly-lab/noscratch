import { z } from "zod";
export const PermissionMode = z.enum(["off", "ask", "auto"]);
export const ToolNames = ["slack__inspect_context","slack__read_thread","slack__send_message","slack__files_ready","slack__send_files","chatwork__inspect_context","chatwork__read_messages","chatwork__send_message","gmail__inspect_context","gmail__read_messages","gmail__send_message","x__inspect_context","x__read_posts","x__open_composer","teams__inspect_context","teams__read_messages","teams__send_message"] as const;
const Provider = z.enum(["slack","chatwork","gmail","x","teams"]);
const Tool = z.enum(ToolNames);
export type SettingsValue = {providers: Partial<Record<z.infer<typeof Provider>, z.infer<typeof PermissionMode>>>;tools: Partial<Record<z.infer<typeof Tool>, z.infer<typeof PermissionMode>>>};
const Saved = z.strictObject({providers:z.record(z.string(),PermissionMode).default({}),tools:z.record(z.string(),PermissionMode).default({})});
const Input = z.object({id:z.string().uuid(),provider:Provider,tool:Tool,tabId:z.number().int().positive(),arguments:z.record(z.string(),z.json()),expiresAt:z.number().int().positive()});
type InputValue=z.infer<typeof Input>;
// The approval card shows which files would be sent, not their base64 contents.
const FileList=z.array(z.looseObject({name:z.string(),size:z.number()}));
function shown(args:InputValue["arguments"]):InputValue["arguments"]{
  const files=FileList.safeParse(args.files);
  return files.success?{...args,files:files.data.map(({name,size})=>({name,size}))}:args;
}
type Sender={id?:string;url?:string;tab?:{id?:number}};
type Target={url:string;documentId:string};
type Pending={id:string;request:InputValue;target?:Target;expiresAt:number;decide:(allow:boolean,code?:string)=>void};
export type PermissionState={settings:SettingsValue;pending:{id:string;tool:string;provider:string;tabId:number;arguments:InputValue["arguments"];targetUrl?:string;expiresAt:number}[]};
type Dependencies={extensionId:string;popupUrl:string;read:()=>Promise<object>;write:(settings:SettingsValue)=>Promise<void>;now:()=>number;changed:(pending:number)=>void};
export function createPermissions(deps:Dependencies){
  let settings:SettingsValue={providers:{},tools:{}},revision=0,cancellationEpoch=0,storageFailed=false;
  const cancelled=new Map<string,number>();
  let persistence=Promise.resolve();
  const waiting=new Map<string,Pending>(),active=new Map<string,{cancelled:boolean}>();
  const loaded=deps.read().then(raw=>{
    const saved=Saved.parse(raw);
    // Reject unknown keys rather than enabling capabilities accidentally.
    for(const key of Object.keys(saved.providers))Provider.parse(key);
    for(const key of Object.keys(saved.tools))Tool.parse(key);
    settings=saved as SettingsValue;
  });
  const notify=()=>deps.changed(waiting.size);
  const effective=(input:InputValue)=>settings.tools[input.tool]??settings.providers[input.provider]??"auto";
  const revoke=(code:string)=>{for(const entry of waiting.values())entry.decide(false,code);};
  function cancel(id?:string){
    if(!id)cancellationEpoch++;
    if(id){for(const [key,expiry] of cancelled)if(expiry<=deps.now())cancelled.delete(key);if(cancelled.size>=1000)cancelled.delete(cancelled.keys().next().value!);cancelled.set(id,deps.now()+30000);}
    for(const [key,value] of active)if(!id||key===id)value.cancelled=true;
    for(const [key,value] of waiting)if(!id||value.request.id===id)value.decide(false,"PERMISSION_CANCELLED");
  }
  async function status():Promise<PermissionState>{
    await loaded;await persistence;
    for(const entry of waiting.values())if(deps.now()>=entry.expiresAt)entry.decide(false,"APPROVAL_EXPIRED");
    return {settings:structuredClone(settings),pending:[...waiting.values()].map(p=>({id:p.id,tool:p.request.tool,provider:p.request.provider,tabId:p.request.tabId,arguments:shown(p.request.arguments),targetUrl:p.target?.url,expiresAt:p.expiresAt}))};
  }
  return {cancel,status,async run<T>(raw:object,work:(check:()=>void,target?:Target)=>Promise<T>,prepare?:()=>Promise<Target>):Promise<T>{
    if(!("expiresAt" in raw)||typeof raw.expiresAt!=="number")throw Error("UPGRADE_REQUIRED");
    const admissionEpoch=cancellationEpoch;
    const input=Input.parse(structuredClone(raw));
    if(!input.tool.startsWith(input.provider+"__"))throw Error("CAPABILITY_UNAVAILABLE");
    await loaded;await persistence;
    if(admissionEpoch!==cancellationEpoch)throw Error("PERMISSION_CANCELLED");
    if(storageFailed)throw Error("PERMISSION_STORAGE_UNAVAILABLE");
    if(cancelled.has(input.id))throw Error("PERMISSION_CANCELLED");
    if(active.has(input.id)||active.size>=20)throw Error("PERMISSION_BUSY");
    if(input.expiresAt<=deps.now())throw Error("APPROVAL_EXPIRED");
    const mode=effective(input);if(mode==="off")throw Error("PERMISSION_OFF");
    const current=revision,record={cancelled:false};active.set(input.id,record);
    // Keep a margin before the native dispatch deadline.
    const expiresAt=Math.min(input.expiresAt-250, deps.now()+20000);
    const check=()=>{
      if(record.cancelled)throw Error("PERMISSION_CANCELLED");
      if(revision!==current)throw Error("PERMISSION_CHANGED");
      if(deps.now()>=expiresAt)throw Error("APPROVAL_EXPIRED");
      if(effective(input)!==mode)throw Error("PERMISSION_CHANGED");
    };
    try{
      check();const target=await prepare?.();check();
      if(mode==="ask"){
        await new Promise<void>((resolve,reject)=>{
          const id=crypto.randomUUID();
          const timer=setTimeout(()=>waiting.get(id)?.decide(false,"APPROVAL_EXPIRED"),Math.max(1,expiresAt-deps.now()));
          waiting.set(id,{id,request:input,target,expiresAt,decide(allow,code){
            clearTimeout(timer);waiting.delete(id);notify();
            if(code)return reject(Error(code));
            try{check();if(!allow)throw Error("PERMISSION_DENIED");resolve();}catch(error){reject(error);}
          }});notify();
        });
      }
      check();return await work(check,target);
    }finally{active.delete(input.id);}
  },async handle(raw:object,sender:Sender):Promise<PermissionState|undefined>{
    if(sender.id!==deps.extensionId||sender.url!==deps.popupUrl||sender.tab)return;
    const message=z.discriminatedUnion("type",[
      z.strictObject({type:z.literal("permissions:status")}),
      z.strictObject({type:z.literal("permissions:all-auto")}),
      z.strictObject({type:z.literal("permissions:set"),scope:z.union([Provider,Tool]),mode:z.union([PermissionMode,z.literal("inherit")])}),
      z.strictObject({type:z.literal("permissions:decide"),id:z.string().uuid(),allow:z.boolean()}),
    ]).parse(raw);
    await loaded;await persistence;
    if(message.type==="permissions:set"||message.type==="permissions:all-auto"){
      const next=persistence.then(async()=>{
        const updated:SettingsValue=message.type==="permissions:all-auto"?{providers:{slack:"auto",chatwork:"auto",gmail:"auto",x:"auto",teams:"auto"},tools:{}}:structuredClone(settings);
        if(message.type==="permissions:set"){
        const tool=Tool.safeParse(message.scope);
        if(tool.success){if(message.mode==="inherit")delete updated.tools[tool.data];else updated.tools[tool.data]=message.mode;}
        else{const provider=Provider.parse(message.scope);if(message.mode==="inherit")throw Error("INVALID_PERMISSION");updated.providers[provider]=message.mode;}
        }
        // Invalidate current grants before asynchronous persistence, including failed writes.
        revision++;revoke("PERMISSION_CHANGED");
        try{await deps.write(updated);settings=updated;storageFailed=false;}catch(error){storageFailed=true;throw error;}
      });
      persistence=next.catch(()=>{});await next;
    }
    if(message.type==="permissions:decide"){
      const pending=waiting.get(message.id);if(!pending)throw Error("APPROVAL_NOT_FOUND");
      pending.decide(message.allow);
    }
    return status();
  }};
}
