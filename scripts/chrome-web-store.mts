import { createSign } from 'node:crypto';

// Chrome Web Store API v2: https://developer.chrome.com/docs/webstore/api
// Publisher and item IDs are public identifiers, not credentials.
export const STORE_API = 'https://chromewebstore.googleapis.com';
export const PUBLISHER_ID = '56694f3f-063b-4cdb-a06c-f97250107c15';
export const ITEM_ID = 'aegmikojilonbnbfahefjbgjeiofnimc';
const ITEM = `publishers/${PUBLISHER_ID}/items/${ITEM_ID}`;
const SCOPE = 'https://www.googleapis.com/auth/chromewebstore';
const UPLOAD_WAIT_MS = 120_000;
const UPLOAD_POLL_MS = 5_000;
// Per request: a stuck connection fails instead of hanging the release. Uploads get longer.
const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_REQUEST_TIMEOUT_MS = 300_000;

export type ItemRevisionStatus = { state?: string; distributionChannels?: { crxVersion?: string; deployPercentage?: number }[] };
export type StoreStatus = {
  publishedItemRevisionStatus?: ItemRevisionStatus;
  submittedItemRevisionStatus?: ItemRevisionStatus;
  lastAsyncUploadState?: string;
  takenDown?: boolean;
  warned?: boolean;
};
export type StorePlan = { action: 'submit' } | { action: 'skip'; reason: 'already-submitted' | 'already-published' } | { action: 'blocked'; reason: string };
export type StoreResult =
  | { action: 'submitted'; version: string; state: string; warnings: string[] }
  | { action: 'skipped'; version: string; reason: 'already-submitted' | 'already-published' };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const optionalString = (value: unknown) => (typeof value === 'string' ? value : undefined);

function parseRevision(value: unknown): ItemRevisionStatus | undefined {
  if (!isRecord(value)) return undefined;
  const channels = Array.isArray(value.distributionChannels) ? value.distributionChannels.filter(isRecord) : [];
  return {
    state: optionalString(value.state),
    distributionChannels: channels.map(channel => ({
      crxVersion: optionalString(channel.crxVersion),
      deployPercentage: typeof channel.deployPercentage === 'number' ? channel.deployPercentage : undefined,
    })),
  };
}

function parseStatus(value: unknown): StoreStatus {
  if (!isRecord(value)) throw Error('CHROME_WEB_STORE_STATUS_INVALID');
  return {
    publishedItemRevisionStatus: parseRevision(value.publishedItemRevisionStatus),
    submittedItemRevisionStatus: parseRevision(value.submittedItemRevisionStatus),
    lastAsyncUploadState: optionalString(value.lastAsyncUploadState),
    takenDown: value.takenDown === true,
    warned: value.warned === true,
  };
}

const versionsOf = (revision: ItemRevisionStatus | undefined) => (revision?.distributionChannels ?? []).map(channel => channel.crxVersion).filter(Boolean);

export function planStoreSubmission(status: StoreStatus, version: string): StorePlan {
  if (status.takenDown) return { action: 'blocked', reason: 'The item is taken down in the Chrome Web Store.' };
  const submitted = status.submittedItemRevisionStatus;
  const inFlight = submitted?.state === 'PENDING_REVIEW' || submitted?.state === 'STAGED';
  if (inFlight && versionsOf(submitted).includes(version)) return { action: 'skip', reason: 'already-submitted' };
  if (versionsOf(status.publishedItemRevisionStatus).includes(version)) return { action: 'skip', reason: 'already-published' };
  if (inFlight) {
    return { action: 'blocked', reason: `Version ${versionsOf(submitted).join(', ') || '(unknown)'} is ${String(submitted?.state)} in the Chrome Web Store; wait for it or cancel it in the dashboard.` };
  }
  return { action: 'submit' };
}

async function readJson(response: Response, label: string): Promise<unknown> {
  const text = await response.text();
  let body: unknown;
  try { body = text ? JSON.parse(text) : {}; } catch { body = undefined; }
  if (!response.ok) {
    const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
    const message = optionalString(error?.message) ?? optionalString(isRecord(body) ? body.error_description : undefined) ?? response.statusText;
    throw Error(`CHROME_WEB_STORE_HTTP_${response.status} (${label}): ${message}`);
  }
  if (body === undefined) throw Error(`CHROME_WEB_STORE_RESPONSE_INVALID (${label})`);
  return body;
}

function parseServiceAccount(json: string) {
  let value: unknown;
  try { value = JSON.parse(json); } catch { value = undefined; }
  if (!isRecord(value) || typeof value.client_email !== 'string' || typeof value.private_key !== 'string' || typeof value.token_uri !== 'string') {
    throw Error('CHROME_WEB_STORE_SERVICE_ACCOUNT_INVALID: expected a Google service account key JSON with client_email, private_key and token_uri');
  }
  return { clientEmail: value.client_email, privateKey: value.private_key, tokenUri: value.token_uri };
}

export async function getAccessToken(serviceAccountJson: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const account = parseServiceAccount(serviceAccountJson);
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: account.clientEmail, scope: SCOPE, aud: account.tokenUri, iat: now, exp: now + 3600 })}`;
  let signature: string;
  try {
    signature = createSign('RSA-SHA256').update(unsigned).sign(account.privateKey).toString('base64url');
  } catch {
    throw Error('CHROME_WEB_STORE_SERVICE_ACCOUNT_INVALID: private_key could not sign');
  }
  const response = await fetchImpl(account.tokenUri, {
    method: 'POST', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }).toString(),
  });
  const body = await readJson(response, 'token');
  if (!isRecord(body) || typeof body.access_token !== 'string') throw Error('CHROME_WEB_STORE_TOKEN_INVALID');
  return body.access_token;
}

export async function fetchStoreStatus(token: string, fetchImpl: typeof fetch = fetch): Promise<StoreStatus> {
  const response = await fetchImpl(`${STORE_API}/v2/${ITEM}:fetchStatus`, { method: 'GET', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  return parseStatus(await readJson(response, 'fetchStatus'));
}

export async function readStoreStatus(serviceAccountJson: string, fetchImpl: typeof fetch = fetch): Promise<StoreStatus> {
  return fetchStoreStatus(await getAccessToken(serviceAccountJson, fetchImpl), fetchImpl);
}

export async function submitToChromeWebStore(input: {
  zip: Uint8Array; version: string; serviceAccountJson: string;
  fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>;
}): Promise<StoreResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const sleep = input.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const token = await getAccessToken(input.serviceAccountJson, fetchImpl);
  const plan = planStoreSubmission(await fetchStoreStatus(token, fetchImpl), input.version);
  if (plan.action === 'skip') return { action: 'skipped', version: input.version, reason: plan.reason };
  if (plan.action === 'blocked') throw Error(`CHROME_WEB_STORE_SUBMISSION_BLOCKED: ${plan.reason}`);

  const uploadResponse = await fetchImpl(`${STORE_API}/upload/v2/${ITEM}:upload`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/zip' }, body: input.zip,
    signal: AbortSignal.timeout(UPLOAD_REQUEST_TIMEOUT_MS),
  });
  const upload = await readJson(uploadResponse, 'upload');
  if (!isRecord(upload)) throw Error('CHROME_WEB_STORE_UPLOAD_INVALID');
  let state = optionalString(upload.uploadState);
  const waitUntil = Date.now() + UPLOAD_WAIT_MS;
  while (state === 'IN_PROGRESS' || state === 'UPLOAD_IN_PROGRESS') {
    if (Date.now() > waitUntil) throw Error('CHROME_WEB_STORE_UPLOAD_TIMEOUT');
    await sleep(UPLOAD_POLL_MS);
    state = (await fetchStoreStatus(token, fetchImpl)).lastAsyncUploadState;
  }
  if (state !== 'SUCCEEDED') throw Error(`CHROME_WEB_STORE_UPLOAD_${state ?? 'UNKNOWN'}`);
  const uploaded = optionalString(upload.crxVersion);
  if (uploaded !== undefined && uploaded !== input.version) throw Error(`CHROME_WEB_STORE_UPLOAD_VERSION_MISMATCH: uploaded ${uploaded}, expected ${input.version}`);

  const publishResponse = await fetchImpl(`${STORE_API}/v2/${ITEM}:publish`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }),
  });
  const published = await readJson(publishResponse, 'publish');
  if (!isRecord(published)) throw Error('CHROME_WEB_STORE_PUBLISH_INVALID');
  const warningInfo = isRecord(published.warningInfo) && Array.isArray(published.warningInfo.warnings) ? published.warningInfo.warnings.filter(isRecord) : [];
  return {
    action: 'submitted', version: input.version, state: optionalString(published.state) ?? 'UNKNOWN',
    warnings: warningInfo.map(warning => [optionalString(warning.reason), optionalString(warning.description)].filter(Boolean).join(': ')),
  };
}
