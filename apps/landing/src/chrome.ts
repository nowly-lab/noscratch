import {z} from "zod";
import {createHash,randomUUID} from "node:crypto";
import type {RemoteStore} from "./promotion.ts";
import type {ReleaseBucket} from "./releases.ts";
const schema=z.strictObject({
 version:z.string().regex(/^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/).refine(v=>v.split(".").every(n=>Number(n)<=65535)&&v!=="0.0.0"),
 publishedAt:z.iso.datetime(),
 // Only keyed manual ZIPs up to 0.5.19 had a fixed ID; keyless ZIPs derive it from the install folder and omit it.
 extensionId:z.literal("pjkdpflanamfnnagnjidmjgnlmflhpgn").optional(),
 assets:z.array(z.strictObject({name:z.string(),size:z.number().int().positive(),sha512:z.string().regex(/^[A-Za-z0-9+/]{86}==$/),kind:z.literal("zip")})).length(1),
}).refine(r=>r.assets[0].name===`Noscratch-Chrome-${r.version}.zip`);
export type ChromeRelease=z.infer<typeof schema>;
export function parseChromeRelease(value:object):ChromeRelease|null {const r=schema.safeParse(value);return r.success?r.data:null;}
export async function readChromeRelease(bucket:ReleaseBucket,key="stable/chrome/release.json"):Promise<ChromeRelease|null>{
 try{const object=await bucket.get(key);if(!object||object.size>16000)return null;return parseChromeRelease(JSON.parse(await object.text()));}catch{return null;}
}
export async function promoteChromeRelease(store:RemoteStore,value:ChromeRelease,body:Buffer):Promise<void>{
 const release=schema.parse(value),file=release.assets[0];
 if(body.length!==file.size||createHash("sha512").update(body).digest("base64")!==file.sha512)throw Error("CHROME_CHECKSUM_MISMATCH");
 const lockKey="control/chrome-publish-lock",token=Buffer.from(randomUUID());
 if(!await store.put(lockKey,token,"absent"))throw Error("PUBLICATION_IN_PROGRESS");
 const lock=await store.read(lockKey);if(!lock?.body.equals(token))throw Error("PUBLICATION_LOCK_CHANGED");
 try{
  const stableKey="stable/chrome/release.json",prior=await store.read(stableKey);
  if(prior){
   const previous=parseChromeRelease(JSON.parse(prior.body.toString()));if(!previous)throw Error("INVALID_CURRENT_CHROME_RELEASE");
   const a=previous.version.split(".").map(Number),b=release.version.split(".").map(Number);
   const index=a.findIndex((v,i)=>v!==b[i]);if(index>=0&&a[index]>b[index])throw Error("CHROME_RELEASE_DOWNGRADE");
  }
  const descriptor=Buffer.from(JSON.stringify(release));
  const files=[{key:`versions/chrome/${release.version}/${file.name}`,body},{key:`versions/chrome/${release.version}/release.json`,body:descriptor}];
  for(const f of files){const old=await store.read(f.key);if(old&&!old.body.equals(f.body))throw Error("IMMUTABLE_CHROME_RELEASE_CONFLICT");}
  for(const f of files){
   if(!await store.put(f.key,f.body,"absent")){const old=await store.read(f.key);if(!old?.body.equals(f.body))throw Error("IMMUTABLE_CHROME_RELEASE_CONFLICT");}
   if(!(await store.read(f.key))?.body.equals(f.body))throw Error("CHROME_UPLOAD_VERIFICATION_FAILED");
  }
  if(!await store.put(stableKey,descriptor,prior?.etag??"absent"))throw Error("CHROME_PROMOTION_CHANGED");
  if(!(await store.read(stableKey))?.body.equals(descriptor))throw Error("CHROME_PROMOTION_VERIFICATION_FAILED");
 }finally{await store.remove(lockKey,lock.etag);}
}
