// Preserve actionable causes across the native/extension boundary. A permission
// decision is definitive: callers must not turn it into a reconnect or replay.
// Chrome rejects native messaging with this exact text when the caller's extension ID is not in
// the host's allowed_origins. A manual ZIP build's ID comes from the folder it was loaded from; the
// running app adds it after Chrome records the extension (up to about 10 seconds), so ask to retry.
const NATIVE_HOST_FORBIDDEN='Access to the specified native messaging host is forbidden.';
export const EXTENSION_NOT_ALLOWED_MESSAGE='Noscratchアプリがこの拡張をまだ許可していません。Noscratchアプリが起動していることを確かめ、10秒ほど待ってから「接続を再確認」を押すか、拡張アイコンからサイドパネルを開き直してください。';
export function nativeMessagingCode(message:string){return message===NATIVE_HOST_FORBIDDEN?'EXTENSION_NOT_ALLOWED':message;}
const messages:Record<string,string>={
 EXTENSION_NOT_ALLOWED:EXTENSION_NOT_ALLOWED_MESSAGE,
 CANCELLED:'作業場所を選べませんでした。拡張の返信セットアップで利用可能な作業場所を指定してください。',
 DIRECTORY:"作業場所にアクセスできません。拡張の返信セットアップで作業場所を確認してください。",
 CLAUDE_UNAVAILABLE:"Claude Codeが見つかりません。Macにインストールしてログインするか、返信設定でCodexを選んでください。",
 APPROVAL_EXPIRED:'実行の確認が時間切れになりました。拡張アイコンで確認画面を開き、もう一度「自分のLLMで安全に送信」を押して許可してください。',
 PERMISSION_OFF:'必要なツールがOffです。拡張アイコンのツール一覧で実行許可を確認してください。',
 PERMISSION_DENIED:'実行が許可されませんでした。再開する場合は「自分のLLMで安全に送信」を押して許可してください。',
 PERMISSION_CANCELLED:'実行の確認が取り消されました。対象のメッセージから開き直してください。',
 PERMISSION_CHANGED:'実行許可の設定が変わりました。対象のメッセージから開き直してください。',
 PERMISSION_BUSY:'別の実行確認が進んでいます。拡張アイコンで確認してから再度実行してください。',
 PERMISSION_STORAGE_UNAVAILABLE:'実行許可の設定を読み込めません。拡張の設定を確認して再度実行してください。',
 STOPPED:'MacのアプリケーションからNoscratchを起動してください。起動したら拡張の初期設定で再確認してください。',
 CODEX_UNAVAILABLE:'Codexが見つかりません。初期設定からインストール・ログインを確認してください。',
 CLAUDE_LOGIN_REQUIRED:'Claude Codeにログインしてください。初期設定を開いて手順を確認できます。',
 CODEX_LOGIN_REQUIRED:'Codexにログインしてください。初期設定を開いて手順を確認できます。',
 LLM_UPDATE_REQUIRED:'選択したLLMを更新し、初期設定から再確認してください。',
 SPAWN_FAILED:'LLMを起動できませんでした。初期設定でCLI・ログイン・作業場所を確認してください。',
 AUTH_FAILED:'Noscratchとの認証を確認できません。Macアプリと拡張の接続設定を確認してください。',
 UPGRADE_REQUIRED:'NoscratchアプリとChrome拡張を更新してから再度実行してください。',
 TARGET_MISMATCH:'対象の会話またはアカウントが変わりました。返信したいメッセージから開き直してください。',
 PROVIDER_READ_FAILED:'このページの会話情報を読み取れませんでした。ページを再読み込みし、表示中のメッセージから実行してください。',
 NOT_READY:'Noscratchとの接続を準備しています。',
 CAPTURE_TIMEOUT:'接続の応答が時間内に届きませんでした。拡張アイコンで接続状態と実行確認を確認してください。',
 UPDATE_PENDING:'アプリの更新を適用しています。完了してから再度実行してください。',
 UPDATE_PREPARING:'アプリの更新を準備しています。完了してから再度実行してください。',
};
export function terminalConnectionFailure(raw:string){
 const candidate=raw.replace(/^Tool dispatch error: /,''),code=Object.hasOwn(messages,candidate)?candidate:'CAPTURE_UNAVAILABLE';
 return {code,error:messages[code]||'MacのアプリケーションからNoscratchを起動してください。起動後、拡張アイコンから接続を再確認してください。'};
}
