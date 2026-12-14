import fs from 'node:fs/promises';import path from 'node:path';import {inventory,hash,verifyArtifact} from '../../../tooling/local-runtime/build.mts';
function isRuntimeNotice(value: unknown): value is {node: {sha256?: unknown}} {
 return typeof value==='object'&&value!==null&&'node' in value&&typeof value.node==='object'&&value.node!==null;
}
export async function signRuntimePayload({artifact,sign}: {artifact: string; sign: (file: string) => Promise<unknown>}): Promise<Awaited<ReturnType<typeof verifyArtifact>>> {
 const original=await verifyArtifact(artifact);
 for(const file of original.files){
  if(file.link)continue;
  const full=path.join(artifact,file.path),h=await fs.open(full,'r');let magic='';
  try{const b=Buffer.alloc(4);await h.read(b,0,4,0);magic=b.toString('hex');}finally{await h.close();}
  if(['cffaedfe','cefaedfe','feedfacf','feedface','cafebabe','bebafeca'].includes(magic))await sign(full);
 }
 const noticePath=path.join(artifact,'notices/inventory.json'),notice: unknown=JSON.parse(await fs.readFile(noticePath,'utf8'));
 if(!isRuntimeNotice(notice))throw Error('INVALID_RUNTIME_NOTICE');
 notice.node.sha256=hash(await fs.readFile(path.join(artifact,'bin/node')));
 await fs.writeFile(noticePath,JSON.stringify(notice,null,2));
 const files=await inventory(artifact),runtimeHash=hash(JSON.stringify(files));
 await fs.writeFile(path.join(artifact,'artifact.json'),JSON.stringify({...original,files,runtimeHash,artifactId:runtimeHash},null,2));
 return verifyArtifact(artifact);
}
