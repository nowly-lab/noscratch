import {z} from 'zod';
export type ReplyProvider='slack'|'chatwork'|'gmail'|'x'|'teams';
export type ReplyRole={id:string;title:string;description:string;selected:boolean;custom:boolean};
export type ReplyPreferences={llm:'claude'|'codex';cwd:string|null;roles:ReplyRole[];completed:{llm:boolean;cwd:boolean;roles:boolean}};
export const Provider:z.ZodType<ReplyProvider>=z.enum(['slack','chatwork','gmail','x','teams']);
const builtins=[
 {id:'peer',title:'同期',description:'気心の知れた同期へ。堅すぎない自然な言葉で、共感や率直さを大切にし、親しみを込めて簡潔に伝える。'},
 {id:'colleague',title:'同僚',description:'一緒に仕事をする同僚へ。親しみを保ちつつ丁寧な言葉を使い、状況と次の行動が伝わる協力的な返信にする。'},
 {id:'manager',title:'上司・雇用主',description:'上司や雇用主へ。敬意を持ち、結論・現状・次の対応を端的に伝える。依頼や相談では判断してほしい点を明確にする。'},
 {id:'customer',title:'お客様',description:'お客様へ。相手の立場や困りごとに配慮し、感謝と誠実さを込めて分かりやすく案内する。確約できないことは約束しない。'},
 {id:'engineer',title:'シニアエンジニア',description:'技術と実現性を踏まえて返信する。事実と仮説を分け、制約・影響・選択肢を整理し、具体的な次の一手を短く示す。'},
 {id:'marketer',title:'シニアマーケッター',description:'相手の目的と顧客の視点を踏まえて返信する。価値や伝わり方、期待される行動を考え、根拠のない効果を断定せず提案する。'},
 {id:'designer',title:'シニアデザイナー',description:'使う人の体験を踏まえて返信する。目的・分かりやすさ・一貫性を大切にし、見た目だけでなく迷いを減らす具体案を伝える。'},
];
export const Role:z.ZodType<ReplyRole>=z.strictObject({id:z.string().regex(/^(peer|colleague|manager|customer|engineer|marketer|designer|custom_[a-f0-9-]+)$/),title:z.string().trim().min(1).max(60),description:z.string().trim().min(1).max(1200),selected:z.boolean(),custom:z.boolean()});
export const Roles:z.ZodType<ReplyRole[]>=z.array(Role).min(7).max(20).superRefine((roles,ctx)=>{
 if(new Set(roles.map(r=>r.id)).size!==roles.length||new Set(roles.map(r=>r.title)).size!==roles.length)ctx.addIssue({code:'custom',message:'ロールの名前とIDは重複できません。'});
 if(!roles.some(r=>r.selected))ctx.addIssue({code:'custom',message:'ロールを1つ以上選んでください。'});
 for(const expected of builtins){const role=roles.find(r=>r.id===expected.id);if(!role||role.custom||role.title!==expected.title||role.description!==expected.description)ctx.addIssue({code:'custom',message:'標準ロールを変更できません。'});}
 for(const role of roles)if(role.custom!==role.id.startsWith('custom_'))ctx.addIssue({code:'custom',message:'ロールIDが一致しません。'});
});
export const Preferences:z.ZodType<ReplyPreferences>=z.strictObject({llm:z.enum(['claude','codex']),cwd:z.string().min(1).max(4096).nullable(),roles:Roles,completed:z.strictObject({llm:z.boolean(),cwd:z.boolean(),roles:z.boolean()})});
export function defaultPreferences():ReplyPreferences{return {llm:'claude',cwd:null,roles:builtins.map((r,i)=>({...r,selected:i<3,custom:false})),completed:{llm:false,cwd:false,roles:false}};}
