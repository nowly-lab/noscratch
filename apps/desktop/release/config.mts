import {validateReleaseConfig, type ReleaseConfig} from './release-config.mts';
export interface ReleaseProduct { version: string; buildNumber: unknown }
export interface ReleaseInputs { config: ReleaseConfig; identity: string; notaryProfile: string; buildNumber: number }
export function releaseInputs({env=process.env,product}: {env?: NodeJS.ProcessEnv; product?: ReleaseProduct}={}): ReleaseInputs {
 if(!product||typeof product.buildNumber!=='number'||!Number.isSafeInteger(product.buildNumber)||product.buildNumber<1)throw Error('PRODUCT_BUILD_NUMBER_REQUIRED');
 const config=validateReleaseConfig({version:1,mode:'release',appVersion:product.version,feedUrl:env.SLACK_TERMINAL_UPDATE_FEED_URL||null,storeUrl:env.SLACK_TERMINAL_CHROME_STORE_URL||null});
 const identity=env.SLACK_TERMINAL_SIGN_IDENTITY,notaryProfile=env.SLACK_TERMINAL_NOTARY_PROFILE;
 if(!identity||!/^Developer ID Application: .+ \([A-Z0-9]{10}\)$/.test(identity))throw Error('SLACK_TERMINAL_SIGN_IDENTITY_REQUIRED');
 if(!notaryProfile||notaryProfile.length>120||/[\r\n]/.test(notaryProfile))throw Error('SLACK_TERMINAL_NOTARY_PROFILE_REQUIRED');
 return {config,identity,notaryProfile,buildNumber:product.buildNumber};
}
