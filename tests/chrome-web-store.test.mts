import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import {
  ITEM_ID, PUBLISHER_ID, getAccessToken, planStoreSubmission, submitToChromeWebStore, fetchStoreStatus, type StoreStatus,
} from '../scripts/chrome-web-store.mts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccountJson = JSON.stringify({
  type: 'service_account',
  client_email: 'noscratch-cws-release@noscratch-release.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  token_uri: 'https://oauth2.googleapis.com/token',
});
const itemPath = `publishers/${PUBLISHER_ID}/items/${ITEM_ID}`;
const decode = (part: string): unknown => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

type Call = { url: string; method: string; body: unknown; headers: Record<string, string>; signal: AbortSignal | null | undefined };
type Reply = { status?: number; json: unknown };

function fakeFetch(routes: (call: Call) => Reply) {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      url: String(input), method: init?.method ?? 'GET', body: init?.body,
      headers: Object.fromEntries(new Headers(init?.headers).entries()), signal: init?.signal,
    };
    calls.push(call);
    const reply = routes(call);
    return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, impl: impl as typeof fetch };
}

const status = (over: Partial<StoreStatus> = {}): StoreStatus => ({
  publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '0.5.23' }] },
  ...over,
});

test('access token comes from a signed RS256 JWT for the chromewebstore scope', async () => {
  const fake = fakeFetch(call => {
    assert.equal(call.url, 'https://oauth2.googleapis.com/token');
    assert.equal(call.method, 'POST');
    const form = new URLSearchParams(String(call.body));
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [header = '', claims = '', signature = ''] = String(form.get('assertion')).split('.');
    assert.deepEqual(decode(header), { alg: 'RS256', typ: 'JWT' });
    const c = decode(claims) as Record<string, unknown>;
    assert.equal(c.iss, 'noscratch-cws-release@noscratch-release.iam.gserviceaccount.com');
    assert.equal(c.scope, 'https://www.googleapis.com/auth/chromewebstore');
    assert.equal(c.aud, 'https://oauth2.googleapis.com/token');
    assert.equal(Number(c.exp) - Number(c.iat), 3600);
    const verify = createVerify('RSA-SHA256');
    verify.update(`${header}.${claims}`);
    assert.ok(verify.verify(publicKey, Buffer.from(signature, 'base64url')));
    return { json: { access_token: 'token-1', expires_in: 3600, token_type: 'Bearer' } };
  });
  assert.equal(await getAccessToken(serviceAccountJson, fake.impl), 'token-1');
});

test('an invalid service account is refused without echoing its contents', async () => {
  await assert.rejects(getAccessToken('{"client_email":"x","private_key":"SECRET-PEM"}', fakeFetch(() => ({ json: {} })).impl), (error: Error) => {
    assert.match(error.message, /CHROME_WEB_STORE_SERVICE_ACCOUNT_INVALID/);
    assert.doesNotMatch(error.message, /SECRET-PEM/);
    return true;
  });
  await assert.rejects(getAccessToken('not json', fakeFetch(() => ({ json: {} })).impl), /CHROME_WEB_STORE_SERVICE_ACCOUNT_INVALID/);
});

test('fetchStoreStatus reads the item status with the bearer token', async () => {
  const fake = fakeFetch(() => ({ json: status() }));
  const result = await fetchStoreStatus('token-1', fake.impl);
  const [call] = fake.calls;
  assert.equal(call?.url, `https://chromewebstore.googleapis.com/v2/${itemPath}:fetchStatus`);
  assert.equal(call?.method, 'GET');
  assert.equal(call?.headers.authorization, 'Bearer token-1');
  assert.equal(result.publishedItemRevisionStatus?.distributionChannels?.[0]?.crxVersion, '0.5.23');
});

test('planStoreSubmission skips the same version and blocks a different version in review', () => {
  assert.deepEqual(planStoreSubmission(status(), '0.6.6'), { action: 'submit' });
  assert.deepEqual(planStoreSubmission(status({ submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '0.6.6' }] } }), '0.6.6'), { action: 'skip', reason: 'already-submitted' });
  assert.deepEqual(planStoreSubmission(status({ submittedItemRevisionStatus: { state: 'STAGED', distributionChannels: [{ crxVersion: '0.6.6' }] } }), '0.6.6'), { action: 'skip', reason: 'already-submitted' });
  assert.deepEqual(planStoreSubmission(status({ publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '0.6.6' }] } }), '0.6.6'), { action: 'skip', reason: 'already-published' });
  const blocked = planStoreSubmission(status({ submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '0.6.5' }] } }), '0.6.6');
  assert.equal(blocked.action, 'blocked');
  assert.match(blocked.action === 'blocked' ? blocked.reason : '', /0\.6\.5/);
  // A rejected or cancelled earlier submission does not block a new version.
  assert.deepEqual(planStoreSubmission(status({ submittedItemRevisionStatus: { state: 'REJECTED', distributionChannels: [{ crxVersion: '0.6.5' }] } }), '0.6.6'), { action: 'submit' });
  assert.equal(planStoreSubmission(status({ takenDown: true }), '0.6.6').action, 'blocked');
});

const tokenReply = { json: { access_token: 'token-1', expires_in: 3600, token_type: 'Bearer' } };
const zip = new Uint8Array([80, 75, 3, 4]);

test('submit uploads the ZIP, then publishes with DEFAULT_PUBLISH', async () => {
  const fake = fakeFetch(call => {
    if (call.url.includes('oauth2')) return tokenReply;
    if (call.url.endsWith(':fetchStatus')) return { json: status() };
    if (call.url.endsWith(':upload')) return { json: { name: itemPath, itemId: ITEM_ID, crxVersion: '0.6.6', uploadState: 'SUCCEEDED' } };
    if (call.url.endsWith(':publish')) return { json: { name: itemPath, itemId: ITEM_ID, state: 'PENDING_REVIEW' } };
    throw Error('unexpected ' + call.url);
  });
  const result = await submitToChromeWebStore({ zip, version: '0.6.6', serviceAccountJson, fetchImpl: fake.impl, sleep: async () => {} });
  assert.deepEqual(result, { action: 'submitted', version: '0.6.6', state: 'PENDING_REVIEW', warnings: [] });
  const upload = fake.calls.find(call => call.url.endsWith(':upload'));
  assert.equal(upload?.url, `https://chromewebstore.googleapis.com/upload/v2/${itemPath}:upload`);
  assert.equal(upload?.method, 'POST');
  assert.equal(upload?.headers['content-type'], 'application/zip');
  assert.equal(upload?.body, zip);
  const publish = fake.calls.find(call => call.url.endsWith(':publish'));
  assert.equal(publish?.url, `https://chromewebstore.googleapis.com/v2/${itemPath}:publish`);
  assert.deepEqual(JSON.parse(String(publish?.body)), { publishType: 'DEFAULT_PUBLISH' });
  assert.ok(fake.calls.indexOf(upload!) < fake.calls.indexOf(publish!));
  // Every request carries a timeout so a stuck connection cannot hang the release.
  assert.ok(fake.calls.every(call => call.signal instanceof AbortSignal));
});

test('submit waits for an in-progress upload before publishing', async () => {
  let polls = 0;
  const fake = fakeFetch(call => {
    if (call.url.includes('oauth2')) return tokenReply;
    if (call.url.endsWith(':fetchStatus')) {
      polls += 1;
      return { json: polls === 1 ? status() : status({ lastAsyncUploadState: polls < 3 ? 'IN_PROGRESS' : 'SUCCEEDED', submittedItemRevisionStatus: undefined }) };
    }
    if (call.url.endsWith(':upload')) return { json: { name: itemPath, itemId: ITEM_ID, uploadState: 'UPLOAD_IN_PROGRESS' } };
    if (call.url.endsWith(':publish')) return { json: { state: 'PENDING_REVIEW' } };
    throw Error('unexpected ' + call.url);
  });
  const result = await submitToChromeWebStore({ zip, version: '0.6.6', serviceAccountJson, fetchImpl: fake.impl, sleep: async () => {} });
  assert.equal(result.action, 'submitted');
  assert.equal(polls, 3);
});

test('submit skips without uploading when the same version is already in review', async () => {
  const fake = fakeFetch(call => {
    if (call.url.includes('oauth2')) return tokenReply;
    if (call.url.endsWith(':fetchStatus')) return { json: status({ submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '0.6.6' }] } }) };
    throw Error('unexpected ' + call.url);
  });
  const result = await submitToChromeWebStore({ zip, version: '0.6.6', serviceAccountJson, fetchImpl: fake.impl, sleep: async () => {} });
  assert.deepEqual(result, { action: 'skipped', version: '0.6.6', reason: 'already-submitted' });
  assert.equal(fake.calls.some(call => call.url.endsWith(':upload')), false);
});

test('submit fails before publishing when the upload fails or reports another version', async () => {
  for (const reply of [{ uploadState: 'FAILED' }, { uploadState: 'SUCCEEDED', crxVersion: '0.6.5' }]) {
    const fake = fakeFetch(call => {
      if (call.url.includes('oauth2')) return tokenReply;
      if (call.url.endsWith(':fetchStatus')) return { json: status() };
      if (call.url.endsWith(':upload')) return { json: { itemId: ITEM_ID, ...reply } };
      throw Error('unexpected ' + call.url);
    });
    await assert.rejects(submitToChromeWebStore({ zip, version: '0.6.6', serviceAccountJson, fetchImpl: fake.impl, sleep: async () => {} }), /CHROME_WEB_STORE_UPLOAD_/);
    assert.equal(fake.calls.some(call => call.url.endsWith(':publish')), false);
  }
});

test('HTTP errors show the API message but never the token', async () => {
  const fake = fakeFetch(call => {
    if (call.url.includes('oauth2')) return tokenReply;
    return { status: 403, json: { error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } } };
  });
  await assert.rejects(submitToChromeWebStore({ zip, version: '0.6.6', serviceAccountJson, fetchImpl: fake.impl, sleep: async () => {} }), (error: Error) => {
    assert.match(error.message, /CHROME_WEB_STORE_HTTP_403/);
    assert.match(error.message, /does not have permission/);
    assert.doesNotMatch(error.message, /token-1/);
    return true;
  });
});
