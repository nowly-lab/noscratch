import {finalizeReleaseArtifacts} from './release/artifacts.mts';
import {build,Platform,Arch} from 'electron-builder';
import fs from 'node:fs/promises';import path from 'node:path';import {fileURLToPath} from 'node:url';import {execFileSync} from 'node:child_process';
import {packageTerminal} from './package-terminal.mts';import {releaseInputs,type ReleaseInputs} from './release/config.mts';import {signRuntimePayload} from './release/seal.mts';import {verifyArtifact} from '../../tooling/local-runtime/build.mts';
import {signElectronBundle} from './release/sign-bundle.mts';
import {readProductBrand,readProductVersion,type ProductVersion} from './product-metadata.mts';
const brand=await readProductBrand();
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,'../..');
export function releaseBuildOptions({stage,bundle,product,inputs,arch=process.arch}: {stage: string; bundle: string; product: Pick<ProductVersion,'version'>; inputs: {identity: string; config: Pick<ReleaseInputs['config'],'feedUrl'>}; arch?: string}): Parameters<typeof build>[0] {
 const feedUrl=inputs.config.feedUrl;
 if(!feedUrl)throw Error('RELEASE_FEED_REQUIRED');
 return {projectDir:here,targets:Platform.MAC.createTarget(['dmg','zip'],arch==='arm64'?Arch.arm64:Arch.x64),prepackaged:bundle,publish:'never',config:{
  appId:'com.nowly.slack-terminal',productName:brand.name,directories:{app:path.join(bundle,'Contents/Resources/app'),output:path.join(stage,'dist')},extraMetadata:{name:'slack-terminal',version:product.version,description:brand.name+' for Mac',author:'nowly'},forceCodeSigning:true,
  mac:{icon:path.join(here,'assets/Noscratch.icns'),identity:inputs.identity,artifactName:brand.filePrefix+'-${version}-${arch}.${ext}'},publish:[{provider:'generic',url:feedUrl}],
 }};
}
export async function buildRelease({env=process.env,checkOnly=false,artifact=path.join(root,'.dwarf/local-runtime/artifact'),out=path.join(root,'.dwarf/releases')}: {env?: NodeJS.ProcessEnv; checkOnly?: boolean; artifact?: string; out?: string}={}) {
 const product=await readProductVersion(),inputs=releaseInputs({env,product});
 if(process.platform!=='darwin')throw Error('MAC_RELEASE_HOST_REQUIRED');
 const identities=execFileSync('/usr/bin/security',['find-identity','-v','-p','codesigning'],{encoding:'utf8'});
 if(!identities.includes('"'+inputs.identity+'"'))throw Error('PRODUCT_SIGNING_IDENTITY_NOT_INSTALLED');
 if(checkOnly)return {configured:true,version:product.version,arch:process.arch,profileNameConfigured:true,notaryCredentialsVerified:false,releaseReady:false,published:false};
 await fs.mkdir(out,{recursive:true});const stage=await fs.mkdtemp(path.join(out,'.release-'));
 const signed=path.join(stage,'artifact'),bundle=path.join(stage,brand.bundleName),entitlements=path.join(here,'release/entitlements.plist');
 await fs.cp(artifact,signed,{recursive:true,verbatimSymlinks:true});
 const finalRuntime=await signRuntimePayload({artifact:signed,sign:async file=>execFileSync('/usr/bin/codesign',['--force','--sign',inputs.identity,'--options','runtime','--timestamp','--entitlements',entitlements,file],{stdio:'inherit'})});
 await packageTerminal({artifact:signed,bundle,sign:false,releaseConfig:inputs.config});
 // electron-builder deliberately does not sign --prepackaged inputs. Sign and
 // notarize this prepared app explicitly before producing DMG/update ZIP.
 const shared=path.join(bundle,'Contents/Resources/shared-runtime');
 await signElectronBundle({bundle,identity:inputs.identity,entitlements});
 if((await verifyArtifact(shared)).runtimeHash!==finalRuntime.runtimeHash)throw Error('SIGNING_CHANGED_SEALED_RUNTIME');
 const zip=path.join(stage,'notary.zip');execFileSync('/usr/bin/ditto',['-c','-k','--sequesterRsrc','--keepParent',bundle,zip]);
 execFileSync('/usr/bin/xcrun',['notarytool','submit',zip,'--keychain-profile',inputs.notaryProfile,'--wait'],{stdio:'inherit'});
 execFileSync('/usr/bin/xcrun',['stapler','staple',bundle],{stdio:'inherit'});
 execFileSync('/usr/bin/codesign',['--verify','--deep','--strict',bundle]);execFileSync('/usr/sbin/spctl',['--assess','--type','execute',bundle],{stdio:'inherit'});
 await build(releaseBuildOptions({stage,bundle,product,inputs}));
 await finalizeReleaseArtifacts({out:path.join(stage,'dist'),version:product.version,identity:inputs.identity,notaryProfile:inputs.notaryProfile});
 return {version:product.version,runtimeHash:finalRuntime.runtimeHash,output:path.join(stage,'dist'),published:false};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(await buildRelease({checkOnly:process.argv.includes('--check')})));
