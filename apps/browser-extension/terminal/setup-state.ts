import {z} from 'zod';
import {EXTENSION_NOT_ALLOWED_MESSAGE} from './connection-errors.js';
import {Provider,Preferences,type ReplyPreferences} from '@slack-terminal/runtime/reply-preferences';
export const ReplyReadiness=z.strictObject({provider:Provider,preferences:Preferences,engine:z.strictObject({llm:z.enum(['claude','codex']),state:z.enum(['ready','app_required','install_required','login_required','update_required']),code:z.string().nullable()})});
export const setupInstructions:Record<string,string>={
 EXTENSION_NOT_ALLOWED:EXTENSION_NOT_ALLOWED_MESSAGE,
 APP_REQUIRED:'Macの「アプリケーション」からNoscratchを起動してください。未インストールの場合はMacアプリをダウンロードし、起動してから再確認してください。',
 SETUP_REQUIRED:'初期設定がまだ完了していません。開いた設定画面で続きを設定し、元のメッセージの「自分のLLMで安全に送信」をもう一度押してください。',
 CLAUDE_UNAVAILABLE:'Claude Codeが見つかりません。インストール後に再確認するか、Codexを選択してください。',
 CODEX_UNAVAILABLE:'Codexが見つかりません。インストール後に再確認するか、Claude Codeを選択してください。',
 CLAUDE_LOGIN_REQUIRED:'Macのターミナルで claude auth login を実行し、ログインしてから再確認してください。',
 CODEX_LOGIN_REQUIRED:'Macのターミナルで codex login を実行し、ログインしてから再確認してください。',
 UPGRADE_REQUIRED:'NoscratchアプリとChrome拡張を最新版に更新してから再確認してください。',
 LLM_UPDATE_REQUIRED:'選択したLLMのCLIを更新してから再確認してください。',
 AUTH_FAILED:'Noscratchと拡張の接続を確認し、Macアプリから接続し直してください。',
 UPDATE_PREPARING:'Noscratchの更新を準備しています。完了してから再確認してください。',
 UPDATE_PENDING:'Noscratchの更新が完了してから再確認してください。',
};
export function setupInstruction(code:string){return setupInstructions[code]||setupInstructions.LLM_UPDATE_REQUIRED;}

export function replySetupComplete(preferences:ReplyPreferences){return preferences.completed.llm&&preferences.completed.roles&&(preferences.cwd===null||preferences.completed.cwd);}
