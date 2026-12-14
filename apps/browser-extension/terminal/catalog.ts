import { z } from 'zod';
export const Catalog = z.object({tools:z.array(z.object({name:z.string(),description:z.string(),inputSchema:z.record(z.string(),z.json())}))});
export const CatalogStatus = z.object({state:z.enum(['ready','connecting','unavailable','STOPPED','AUTH_FAILED','UPGRADE_REQUIRED','UPDATE_PENDING','EXTENSION_NOT_ALLOWED']),appVersion:z.string().optional(),runtimeVersion:z.string().optional()});
type Sender={id?:string;url?:string;tab?:{id?:number}};
export function createCatalogStatus(deps:{extensionId:string;popupUrl:string;bootstrap:()=>Promise<object>;socketStatus:()=>Promise<boolean>}) {
  return async(raw:object,sender:Sender):Promise<z.infer<typeof CatalogStatus>|undefined>=>{
    if(sender.id!==deps.extensionId || sender.url!==deps.popupUrl || sender.tab || !z.object({type:z.literal('catalog:status')}).safeParse(raw).success)return;
    try{
      const versions=z.object({appVersion:z.string().optional(),runtimeVersion:z.string().optional()}).parse(await deps.bootstrap());
      return {...versions,state:await deps.socketStatus()?'ready':'connecting'};
    }catch(error){
      const code=error instanceof Error?error.message:'';
      return {state:code==='STOPPED'||code==='AUTH_FAILED'||code==='UPGRADE_REQUIRED'||code==='UPDATE_PENDING'||code==='EXTENSION_NOT_ALLOWED'?code:'unavailable'};
    }
  };
}
const labels:Record<string,string>={slack:'Slack',chatwork:'Chatwork',gmail:'Gmail',x:'X',teams:'Teams'};
const descriptions:Record<string,string>={
 inspect_context:'ログイン中のアカウントと、選択した会話・メッセージを照合します。',
 read_thread:'選択したスレッドのメッセージと返信を読み取ります。',
 read_messages:'選択した会話やメールスレッドのメッセージを読み取ります。',
 send_message:'選択した会話へ、指定した内容の返信を送信します。',
 read_posts:'選択したポストと、画面に表示されているポストを読み取ります。',
 open_composer:'Xの公式投稿画面を本文入りで新しいタブに開きます。投稿は自分で押します。',
};
const operations:Record<string,string>={inspect_context:'アカウントと対象を確認',read_thread:'スレッドを読む',read_messages:'メッセージを読む',send_message:'返信を送信',read_posts:'ポストを読む',open_composer:'投稿画面を開く'};
export function renderCatalog(root:HTMLElement,raw:z.input<typeof Catalog>,permissionSelect?:(scope:string,inherit:boolean)=>HTMLElement){

  const catalog=Catalog.parse(raw);
  root.replaceChildren();
  for(const provider of ['slack','chatwork','gmail','x','teams']){
    const tools=catalog.tools.filter(tool=>tool.name.startsWith(provider+'__'));
    if(!tools.length)continue;
    const section=document.createElement('section'),heading=document.createElement('h2');
    heading.textContent=labels[provider];
    const head=document.createElement('div');head.className='service-head';
    const name=document.createElement('div'),meta=document.createElement('small');
    meta.textContent=tools.length+'個のツール · サービスの既定値';name.append(heading,meta);head.append(name);
    if(permissionSelect)head.append(permissionSelect(provider,false));section.append(head);
    for(const tool of tools){
      const operation=tool.name.split('__')[1],details=document.createElement('details'),summary=document.createElement('summary'),badge=document.createElement('span');
      const mutation=operation==='send_message'||operation==='open_composer';badge.className=mutation?'mutation':'read';badge.textContent=mutation?'書き込み':'読み取り';
      const explanation=document.createElement('span');explanation.className='tool-description';
      explanation.textContent=descriptions[operation]||tool.description;
      explanation.title=explanation.textContent;
      summary.append(document.createTextNode(operations[operation]||operation),badge,explanation);
      const code=document.createElement('code'),description=document.createElement('p'),schema=document.createElement('pre');
      code.textContent=tool.name;description.textContent=tool.description;schema.textContent=JSON.stringify(tool.inputSchema,null,2);
      details.append(summary,code,description,schema);
      const row=document.createElement('div');row.className='tool-row';row.append(details);
      if(permissionSelect)row.append(permissionSelect(tool.name,true));section.append(row);
    }
    root.append(section);
  }
}
