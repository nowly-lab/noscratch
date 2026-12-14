import {z} from 'zod';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {privateProfile,readPrivate,atomicWrite} from './descriptor.cjs';
import {Provider,Role,Roles,Preferences,defaultPreferences,type ReplyPreferences,type ReplyProvider} from './reply-preferences-contracts.cjs';
export {Provider,Role,Roles,Preferences,defaultPreferences};
export type {ReplyPreferences,ReplyProvider,ReplyRole} from './reply-preferences-contracts.cjs';
export type ReplyPreferencesStore={read(provider:ReplyProvider):ReplyPreferences;save(provider:ReplyProvider,raw:unknown):ReplyPreferences};
export function createReplyPreferences({profile}:{profile:string}):ReplyPreferencesStore{
 privateProfile(profile);const file=path.join(profile,'reply-preferences.json');
 const Saved=z.strictObject({version:z.literal(1),sites:z.partialRecord(Provider,Preferences)});
 // One authenticated runtime is the writer. Synchronous read/merge/atomic rename
 // has no await boundary, so saves for separate sites cannot lose each other.
 function readAll():z.infer<typeof Saved>{const raw=readPrivate(file);if(raw===null)return {version:1,sites:{}};try{return Saved.parse(JSON.parse(raw));}catch{throw Error('返信設定を読み込めません。保存ファイルを確認してください。');}}
 return {read(provider){Provider.parse(provider);return structuredClone(readAll().sites[provider]||defaultPreferences());},save(provider,raw){Provider.parse(provider);const value=Preferences.parse(raw);if(value.cwd!==null){if(!path.isAbsolute(value.cwd)||!fs.statSync(value.cwd).isDirectory())throw Error('既存フォルダーの絶対パスを入力してください。');fs.accessSync(value.cwd,fs.constants.R_OK|fs.constants.X_OK);value.cwd=fs.realpathSync(value.cwd);}const stored=readAll();stored.sites[provider]=value;atomicWrite(file,stored);return structuredClone(value);}};
}
