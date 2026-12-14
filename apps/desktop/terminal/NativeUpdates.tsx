import {useEffect,useState} from 'react';
import type {LocalBridge,NativeUpdateState} from './types';
const labels:Record<NativeUpdateState['state'],string>={unavailable:'ローカル開発版です。自動更新は署名済みの配布版で利用できます。',unchecked:'更新はまだ確認していません。',checking:'更新を確認しています…',current:'最新のバージョンです。',available:'新しいバージョンがあります。',downloading:'更新をダウンロードしています…',downloaded:'更新の準備ができました。',deferred:'端末が使用中のため更新を延期しています。作業を保存してセッションを終了後、再試行してください。',installing:'安全を確認して更新しています…',error:'更新できませんでした。接続を確認して再試行してください。'};
export function NativeUpdates({bridge}:{bridge:LocalBridge}){
 const [state,setState]=useState<NativeUpdateState|null>(null),[error,setError]=useState('');
 useEffect(()=>{if(!bridge.updateStatus)return;let stopped=false;const receive=(s:NativeUpdateState)=>{if(!stopped)setState(s);};const off=bridge.onUpdateState?.(receive);void bridge.updateStatus().then(receive).catch(()=>{if(!stopped)setError('更新情報を取得できませんでした。');});return()=>{stopped=true;off?.();};},[bridge]);
 if(!bridge.updateStatus)return null;
 const act=(action:'check'|'download'|'install')=>{setError('');void bridge.updateAction?.(action).catch(()=>setError('操作を完了できませんでした。再試行してください。'));};
 return <details className="native-updates"><summary>アプリと更新{state?' · '+state.appVersion:''}</summary><section>
  <p role="status">{error||(!state?'更新情報を確認中…':state.code==='MOVE_TO_APPLICATIONS'?'アプリを「アプリケーション」フォルダーへ移動して開き直してください。移動後に自動更新を利用できます。':state.code==='UNSUPPORTED'?'現在のランタイムでは安全に自動更新できません。作業を保存してアプリを入れ直してください。':state.code==='RELEASE_CONFIG_INVALID'?'更新設定を読み込めませんでした。配布元からアプリを入れ直してください。':state.code==='RELEASE_UPDATER_UNAVAILABLE'?'自動更新を準備できませんでした。配布元からアプリを入れ直してください。':labels[state.state])}</p>
  {state&&<p>エラー収集：{state.errorReportingConfigured?"PostHog設定済み":"PostHog未設定"}</p>}
  {state?.version&&<p>更新バージョン：{state.version}{state.state==='downloading'?' · '+state.percent+'%':''}</p>}
  {state?.pendingRuntimeVersion&&<p>切り替え待ちのローカルサービス：{state.pendingRuntimeVersion}</p>}
  {state?.runtimeVersion&&<p>ローカルサービス：{state.runtimeVersion}</p>}
  {state?.runtimeCode==='RECOVERY_REQUIRED'&&<p>前回の更新を復元できませんでした。端末での作業を保存して終了後、アプリを開き直してください。解消しない場合はサポートへお問い合わせください。</p>}
  {state?.runtimeState==='deferred'&&state.runtimeCode!=='RECOVERY_REQUIRED'&&<p>ローカルサービスの切り替えを延期しています。端末での作業を保存して終了後、アプリを開き直してください。</p>}
  {state?.runtimeState==='error'&&<p>ローカルサービスを準備できませんでした。アプリを開き直して再試行してください。</p>}
  {state&&state.state!=='unavailable'&&<button onClick={()=>act('check')} disabled={state.canInstall||['checking','downloading','downloaded','deferred','installing'].includes(state.state)}>更新を確認</button>}
  {state&&['available','error'].includes(state.state)&&state.version&&!state.canInstall&&<button onClick={()=>act('download')}>ダウンロード</button>}
  {state?.canInstall&&<button onClick={()=>act('install')}>{state.state==='error'?'更新の適用を再試行':'更新して再起動'}</button>}
  <p>Chrome拡張はChromeが更新します。拡張アイコンからバージョンと更新状態を確認できます。</p>
  {state?.storeUrl?<button onClick={()=>void bridge.installExtension?.()}>Chrome拡張を追加</button>:<p>Chrome拡張のストア配布は準備中です。</p>}
 </section></details>;
}
