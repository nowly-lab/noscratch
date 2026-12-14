import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {parseChromeRelease, promoteChromeRelease} from "./chrome.ts";
import {serveRelease} from "./releases.ts";
const release={version:"0.5.1",publishedAt:"2026-10-25T00:00:00Z",extensionId:"pjkdpflanamfnnagnjidmjgnlmflhpgn" as const,assets:[{name:"Noscratch-Chrome-0.5.1.zip",size:10,sha512:Buffer.alloc(64).toString("base64"),kind:"zip" as const}]};
test("Chrome descriptor pins identity, filename/version and checksum",()=>{
 assert.ok(parseChromeRelease(release));
 // Keyless ZIPs (0.5.20+) claim no fixed ID; 0.5.19 and earlier descriptors still parse for the downgrade guard.
 const {extensionId:_legacy,...keyless}=release;assert.ok(parseChromeRelease(keyless));assert.equal(parseChromeRelease(keyless)?.extensionId,undefined);
 for(const invalid of [{...release,extensionId:"other"},{...release,version:"0.5.2"},{...release,assets:[{...release.assets[0],name:"../secret.zip"}]},{...release,assets:[{...release.assets[0],sha512:"bad"}]}])assert.equal(parseChromeRelease(invalid),null);
});
test("Chrome downloads are separately allowlisted and use existing range behavior",async()=>{
 const entries=new Map([["versions/chrome/0.5.1/release.json",JSON.stringify(release)],["stable/chrome/release.json",JSON.stringify(release)],["versions/chrome/0.5.1/Noscratch-Chrome-0.5.1.zip","0123456789"]]);
 const bucket={async get(key:string,options?:{range?:{offset:number;length:number}}){const value=entries.get(key);if(value===undefined)return null;const data=Buffer.from(value),r=options?.range;return {body:new Blob([r?data.subarray(r.offset,r.offset+r.length):data]).stream(),size:data.length,etag:'"fixture"',async text(){return value;}};}};
 const url="https://noscratch.nowly.co.jp/releases/chrome/versions/0.5.1/Noscratch-Chrome-0.5.1.zip";
 const r=await serveRelease(new Request(url,{headers:{Range:"bytes=2-4"}}),bucket);assert.equal(r.status,206);assert.equal(await r.text(),"234");assert.equal(r.headers.get("content-type"),"application/zip");
 assert.equal((await serveRelease(new Request(url.replace("0.5.1.zip","secret.zip")),bucket)).status,404);
 const stable=await serveRelease(new Request("https://noscratch.nowly.co.jp/releases/chrome/stable/release.json"),bucket);assert.equal(stable.status,200);assert.equal(stable.headers.get("cache-control"),"no-store");
});
test("Chrome publication is immutable, blocks downgrade, leaves native stable unchanged",async()=>{
 const entries=new Map<string,{body:Buffer;etag:string}>([["stable/release.json",{body:Buffer.from("native"),etag:'"native"'}]]);
 let n=0;
 const store={async read(key:string){return entries.get(key)??null;},async put(key:string,body:Buffer,condition:string){const old=entries.get(key);if(condition==="absent"?!!old:old?.etag!==condition)return false;entries.set(key,{body,etag:String(++n)});return true;},async remove(key:string,etag:string){assert.equal(entries.get(key)?.etag,etag);entries.delete(key);}};
 const body=Buffer.from("0123456789");
 const actual={...release,assets:[{...release.assets[0],sha512:createHash("sha512").update(body).digest("base64")}]};
 await promoteChromeRelease(store,actual,body);await promoteChromeRelease(store,actual,body);
 assert.equal(entries.get("stable/release.json")?.body.toString(),"native");
 await assert.rejects(promoteChromeRelease(store,{...actual,publishedAt:"2026-10-26T00:00:00Z"},body),/IMMUTABLE/);
 const lower={...actual,version:"0.5.0",assets:[{...actual.assets[0],name:"Noscratch-Chrome-0.5.0.zip"}]};
 await assert.rejects(promoteChromeRelease(store,lower,body),/DOWNGRADE/);
 await assert.rejects(promoteChromeRelease(store,actual,Buffer.from("corrupt")),/CHECKSUM/);
});
test("Chrome versions use canonical bounded components before ordering",()=>{
 for(const version of ["01.2.3","65536.0.0","9007199254740993.0.0","0.0.0"]){
  assert.equal(parseChromeRelease({...release,version,assets:[{...release.assets[0],name:`Noscratch-Chrome-${version}.zip`}]}),null);
 }
});
