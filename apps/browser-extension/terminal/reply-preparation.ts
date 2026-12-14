// Read-only message preparation. The only retryable result is NOT_READY;
// a silent request remains in flight so late success cannot be duplicated.
import type { ExtensionMessage, PreparedReply, PrepareReplyInput } from './content-script-globals.js';
(() => {
  const has = <K extends string>(value: unknown, key: K): value is Record<K, unknown> => typeof value === 'object' && value !== null && key in value;
  const prop = (value: unknown, key: string): unknown => has(value, key) ? value[key] : undefined;
  const lookup = (messages: Readonly<Record<string, string>>, key: unknown): string | undefined => typeof key === 'string' && Object.hasOwn(messages, key) ? messages[key] : undefined;
  type Outcome = { status: 'settled'; result: unknown } | { status: 'rejected'; error: unknown };
  async function prepareReply({adapter,row,current,send,onState,requestId,issuedAt,mode}: PrepareReplyInput): Promise<PreparedReply> {
    const assertCurrent=()=>{if(!current())throw Error('対象の表示またはメッセージが変更されました。返信したいメッセージから再開してください。');};
    const pendingState=()=>onState({status:'capturing',id:requestId,issuedAt,message:'LLMを起動しています…'});
    const read=async (message: ExtensionMessage): Promise<unknown>=>{
      const deadline=Date.now()+60000;
      while(true){
        assertCurrent();
        const pending=Promise.resolve().then(()=>send(message)).then((result): Outcome=>({status:'settled',result}),(error: unknown): Outcome=>({status:'rejected',error}));
        let outcome: Outcome | null = null;
        while(!outcome){
          let timer: ReturnType<typeof setTimeout> | undefined;
          try{outcome=await Promise.race([pending,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),500);})]);}finally{clearTimeout(timer);}
          assertCurrent();if(!outcome)pendingState();
        }
        if(outcome.status==='rejected')throw outcome.error;
        const result=outcome.result,code=prop(result,'code'),failure=prop(result,'error');
        if(code!=='NOT_READY'){
          if(failure)throw Error(lookup({APPROVAL_EXPIRED:'実行の確認が時間切れになりました。拡張アイコンで確認画面を開き、もう一度「自分のLLMで安全に送信」を押して許可してください。',PERMISSION_CANCELLED:'実行の確認が取り消されました。対象のメッセージから開き直してください。',PERMISSION_CHANGED:'実行許可の設定が変わりました。対象のメッセージから開き直してください。',PERMISSION_BUSY:'別の実行確認が進んでいます。拡張アイコンで確認してから再度実行してください。',STOPPED:'Noscratchのサーバーは停止しています。サーバーを起動してから再度実行してください。',PERMISSION_OFF:'必要なツールがOffです。拡張アイコンから実行許可を確認してください。',PERMISSION_DENIED:'ツールが許可されませんでした。拡張アイコンから実行許可を確認してください。',AUTH_FAILED:'接続の認証を確認できません。NoscratchとChrome拡張の接続設定を確認してください。',UPGRADE_REQUIRED:'NoscratchとChrome拡張を更新してから再度実行してください。'},code)||lookup({PERMISSION_OFF:'必要なツールがOffです。拡張アイコンから実行許可を確認してください。'},failure)||String(failure));
          return result;
        }
        if(Date.now()>=deadline)throw Error('LLMを起動できませんでした。NoscratchとChrome拡張の接続を確認し、メッセージから再度実行してください。');
        pendingState();await new Promise(resolve=>setTimeout(resolve,500));
      }
    };
    pendingState();
    const context=await adapter.capture(row,current,target=>read({type:'thread:read',target}),mode);assertCurrent();
    const captured=await read({type:'reply:capture',context}),captureId=prop(captured,'captureId');
    if(typeof captureId!=='string'||!captureId)throw Error('認証済み返信キャプチャを確認できません。Noscratchとの接続を確認してください。');
    assertCurrent();return {status:'ready',id:requestId,issuedAt,captureId,context};
  }
  globalThis.noscratchReplyPreparation={prepareReply};
})();
