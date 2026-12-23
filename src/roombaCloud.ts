/**
 * roombaCloud.ts
 *
 * Self-contained TypeScript implementation of iRobot's cloud authentication
 * flow. Given an iRobot account email + password, returns the per-robot
 * credentials (BLID + local MQTT password) plus metadata needed to talk to
 * the robot on the LAN via dorita980.
 *
 * Reverse-engineered from:
 *   - @karlvr/dorita980 `bin/getPasswordCloud.js`   (verbatim Gigya -> /v2/login flow)
 *   - NickWaterton/Roomba980-Python `getcloudpassword.py`
 *     (confirms the per-region discovery endpoint and that the Gigya API key
 *     + httpBase should be looked up dynamically, not hardcoded)
 *
 * Flow
 * ----
 * 1. GET  https://disc-prod.iot.irobotapi.com/v1/discover/endpoints?country_code=XX
 *    -> { deployments: { <name>: { httpBase: "...", ... } },
 *         gigya: { api_key: "...", datacenter_domain: "us1.gigya.com" },
 *         httpBase: "https://unauth2.prod.iot.irobotapi.com",
 *         ... }
 *    The response tells us which Gigya datacenter + API key to use for the
 *    account's region and which iRobot API base to hit for /v2/login. The
 *    defaults baked into dorita980's CLI (`accounts.us1.gigya.com` + the
 *    hardcoded API key) work for US accounts only; EU/APAC accounts need
 *    discovery or they fail with errorCode 403005 / "invalid apikey".
 *
 * 2. POST https://accounts.<datacenter_domain>/accounts.login
 *    Query string: apiKey, targetenv=mobile, loginID=<email>,
 *                  password=<password>, format=json, targetEnv=mobile
 *    (Yes, both camelCase `targetEnv` AND lowercase `targetenv` are sent;
 *    that mirrors the official Android app and dorita980. Dropping either
 *    can trigger captcha gating on some accounts.)
 *    -> { statusCode: 200, errorCode: 0, UID, UIDSignature,
 *         signatureTimestamp, sessionInfo: { sessionToken, ... } }
 *    Non-zero errorCode means credential/captcha failure — see error map below.
 *
 * 3. POST <httpBase>/v2/login
 *    JSON body:
 *      {
 *        "app_id": "ANDROID-C7FB240E-DF34-42D7-AE4E-A8C17079A294",
 *        "assume_robot_ownership": 0,
 *        "gigya": { "signature": UIDSignature,
 *                   "timestamp": signatureTimestamp,
 *                   "uid":       UID }
 *      }
 *    -> { robots: { "<BLID>": { name, password, sku, softwareVer, ... } },
 *         access_token, id_token, ... }
 *    `password` here is the 8-char-ish local MQTT password that dorita980
 *    needs to connect on port 8883. BLID is the object key, not a field.
 *
 * Risks / gotchas
 * ---------------
 * - Rate limiting: hammering /accounts.login from one IP trips Gigya's
 *   captcha after ~5-10 failures. We surface errorCode 403042 ("Security
 *   verification failed") as a distinct error so callers can prompt the user
 *   to log in via the app once to clear the flag.
 * - Token expiry: the /v2/login response contains access_token/id_token that
 *   expire (~1h). For LAN-only use we don't care — BLID + local password are
 *   stable for the life of the robot. Only rerun this flow if the user
 *   changes their iRobot password or factory-resets a robot.
 * - IP discovery: the cloud response does NOT include the robot's LAN IP.
 *   Plugin must mDNS / UDP-broadcast discover it (dorita980 ships
 *   `lib/discovery.js` — UDP broadcast to 255.255.255.255:5678 with payload
 *   "irobotmcs"). We leave `ip` undefined here; the platform layer fills it.
 * - Region codes: dorita980's CLI defaults to no region (Gigya US1). We
 *   default to "US" for the discovery call which works globally — the
 *   response still contains the correct per-account datacenter_domain
 *   because Gigya federates. Users in CN/JP may need to pass their own code.
 * - Node 24 / undici: global `fetch` is stable. No AbortController needed
 *   for the short-lived requests, but we add a 15s timeout per call defensively.
 *
 * This module intentionally has zero runtime dependencies — we cannot import
 * the flow from @karlvr/dorita980 because it's only exposed as a CLI.
 */

import { createHash, createHmac } from 'node:crypto';
import type { CloudMap, CloudRegion } from './roomSync.js';

export interface RoombaCloudCredentials {
  /** iRobot account email. */
  email: string;
  /** iRobot account password. */
  password: string;
  /**
   * ISO country code for the discovery endpoint. Defaults to "US".
   * Gigya federates so this rarely matters, but pass "DE", "JP", etc. if
   * discovery returns the wrong datacenter for your account.
   */
  countryCode?: string;
  /**
   * Optional override Gigya API key. If set, skips discovery entirely and
   * uses `accounts.us1.gigya.com`. Matches dorita980 CLI's third positional
   * arg / GIGYA_API_KEY env var. Only useful for debugging.
   */
  gigyaApiKeyOverride?: string;
}

export interface RoombaCloudRobot {
  /** Robot BLID — the MQTT username for local connections. */
  blid: string;
  /** Local MQTT password (long random-looking string). */
  password: string;
  /** LAN IP — never populated by this module, filled in by LAN discovery. */
  ip?: string;
  /** User-assigned robot name (e.g. "Rosie"). */
  name: string;
  /** Model SKU, e.g. "R981040". Used to branch feature support. */
  sku: string;
  /** Current firmware version string, e.g. "22.29.3+4". */
  softwareVer: string;
}

/** Discriminated error type so callers can react to auth failures specifically. */
export type RoombaCloudErrorKind =
  | 'discovery_failed'
  | 'gigya_invalid_credentials'
  | 'gigya_captcha_required'
  | 'gigya_other'
  | 'irobot_login_failed'
  | 'network'
  | 'unexpected_response'
  /** The signed API call was refused (session expired or not authorised). */
  | 'auth_expired'
  /** iRobot is rate-limiting this account; back off, don't retry immediately. */
  | 'rate_limited';

export class RoombaCloudError extends Error {
  public readonly kind: RoombaCloudErrorKind;
  public readonly statusCode?: number;
  public readonly details?: unknown;

  constructor(kind: RoombaCloudErrorKind, message: string, opts?: { statusCode?: number; details?: unknown; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'RoombaCloudError';
    this.kind = kind;
    this.statusCode = opts?.statusCode;
    this.details = opts?.details;
  }
}

/**
 * Magic constants — all sourced from dorita980/Roomba980-Python so that
 * iRobot's backend treats us as a legitimate Android app client.
 */
const APP_ID = 'ANDROID-C7FB240E-DF34-42D7-AE4E-A8C17079A294';
const DISCOVERY_BASE = 'https://disc-prod.iot.irobotapi.com/v1/discover/endpoints';
const FALLBACK_GIGYA_DATACENTER = 'us1.gigya.com';
const FALLBACK_GIGYA_API_KEY = '3_rWtvxmUKwgOzu3AUPTMLnM46lj-LxURGflmu5PcE_sGptTbD-wMeshVbLvYpq01K';
const FALLBACK_IROBOT_HTTP_BASE = 'https://unauth2.prod.iot.irobotapi.com';
const FALLBACK_IROBOT_HTTP_BASE_AUTH = 'https://auth2.prod.iot.irobotapi.com';
const FALLBACK_AWS_REGION = 'us-east-1';
const DEFAULT_COUNTRY_CODE = 'US';
const REQUEST_TIMEOUT_MS = 15_000;

// --- Response type shapes (minimal — only the fields we read). --------------

interface DiscoveryResponse {
  httpBase?: string;
  httpBaseAuth?: string;
  gigya?: {
    api_key?: string;
    datacenter_domain?: string;
  };
  deployments?: Record<string, { httpBase?: string; httpBaseAuth?: string }>;
  current_deployment?: string;
}

interface GigyaLoginResponse {
  statusCode?: number;
  errorCode?: number;
  errorMessage?: string;
  errorDetails?: string;
  UID?: string;
  UIDSignature?: string;
  signatureTimestamp?: string;
  sessionInfo?: {
    sessionToken?: string;
  };
}

interface IRobotRobotEntry {
  name?: string;
  password?: string;
  sku?: string;
  softwareVer?: string;
}

interface IRobotLoginResponse {
  robots?: Record<string, IRobotRobotEntry>;
  /** Temporary AWS credentials for the SigV4-signed REST API (pmaps etc.). */
  credentials?: {
    AccessKeyId?: string;
    SecretKey?: string;
    SessionToken?: string;
    /** "<aws-region>:<uuid>" — the region part is the SigV4 signing region. */
    CognitoId?: string;
    Expiration?: string | number;
  };
  access_token?: string;
  id_token?: string;
}

// --- Tiny fetch helper with timeout + JSON decoding -------------------------

async function fetchJson<T>(url: string, init: RequestInit): Promise<{ status: number; body: T }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    throw new RoombaCloudError('network', `Network error calling ${url}: ${(err as Error).message}`, { cause: err });
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let body: unknown;
  if (text.length === 0) {
    body = {};
  } else {
    try {
      body = JSON.parse(text);
    } catch (err) {
      throw new RoombaCloudError('unexpected_response', `Non-JSON response from ${url} (status ${response.status})`, {
        statusCode: response.status,
        details: text.slice(0, 500),
        cause: err,
      });
    }
  }
  return { status: response.status, body: body as T };
}

// --- Step 1: discovery -------------------------------------------------------

async function discoverEndpoints(countryCode: string): Promise<{
  gigyaApiKey: string;
  gigyaDatacenter: string;
  iRobotHttpBase: string;
  iRobotHttpBaseAuth: string;
}> {
  const url = `${DISCOVERY_BASE}?country_code=${encodeURIComponent(countryCode)}`;
  const { status, body } = await fetchJson<DiscoveryResponse>(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Connection: 'close',
    },
  });

  if (status !== 200) {
    throw new RoombaCloudError('discovery_failed', `Discovery endpoint returned HTTP ${status}`, {
      statusCode: status,
      details: body,
    });
  }

  const gigyaApiKey = body.gigya?.api_key ?? FALLBACK_GIGYA_API_KEY;
  const gigyaDatacenter = body.gigya?.datacenter_domain ?? FALLBACK_GIGYA_DATACENTER;

  // Prefer top-level httpBase; fall back to current_deployment entry, then constant.
  let iRobotHttpBase = body.httpBase;
  if (!iRobotHttpBase && body.current_deployment && body.deployments) {
    iRobotHttpBase = body.deployments[body.current_deployment]?.httpBase;
  }
  if (!iRobotHttpBase) {
    iRobotHttpBase = FALLBACK_IROBOT_HTTP_BASE;
  }
  let iRobotHttpBaseAuth = body.httpBaseAuth;
  if (!iRobotHttpBaseAuth && body.current_deployment && body.deployments) {
    iRobotHttpBaseAuth = body.deployments[body.current_deployment]?.httpBaseAuth;
  }
  if (!iRobotHttpBaseAuth) {
    iRobotHttpBaseAuth = FALLBACK_IROBOT_HTTP_BASE_AUTH;
  }

  return {
    gigyaApiKey,
    gigyaDatacenter,
    iRobotHttpBase: iRobotHttpBase.replace(/\/+$/, ''),
    iRobotHttpBaseAuth: iRobotHttpBaseAuth.replace(/\/+$/, ''),
  };
}

// --- Step 2: Gigya login -----------------------------------------------------

async function gigyaLogin(
  email: string,
  password: string,
  apiKey: string,
  datacenter: string,
): Promise<Required<Pick<GigyaLoginResponse, 'UID' | 'UIDSignature' | 'signatureTimestamp'>>> {
  const qs = new URLSearchParams({
    apiKey,
    targetenv: 'mobile',
    loginID: email,
    password,
    format: 'json',
    // Yes, both cases on purpose — see module header.
    targetEnv: 'mobile',
  });
  const url = `https://accounts.${datacenter}/accounts.login?${qs.toString()}`;

  const { status, body } = await fetchJson<GigyaLoginResponse>(url, {
    method: 'POST',
    headers: {
      Connection: 'close',
      Accept: 'application/json',
    },
  });

  if (status === 401 || status === 403) {
    throw new RoombaCloudError('gigya_invalid_credentials', 'iRobot/Gigya rejected credentials (HTTP ' + status + ').', {
      statusCode: status,
      details: body,
    });
  }
  if (status !== 200) {
    throw new RoombaCloudError('gigya_other', `Gigya returned unexpected HTTP ${status}.`, {
      statusCode: status,
      details: body,
    });
  }

  // Gigya embeds its real status inside the JSON body even when HTTP is 200.
  const innerStatus = body.statusCode;
  const innerError = body.errorCode ?? 0;

  // Check the specific errorCodes FIRST before falling back on statusCode — Gigya
  // returns HTTP 200 always but embeds different failure modes in `errorCode`, and
  // returns innerStatus 403 for many of them (not just captcha).
  if (innerError === 403041 || innerError === 403043 || innerError === 400009 || innerError === 401030) {
    // Various "invalid login" / "invalid password" codes.
    throw new RoombaCloudError('gigya_invalid_credentials', body.errorMessage ?? 'Invalid email or password.', {
      statusCode: innerStatus,
      details: body,
    });
  }
  if (innerError === 403042) {
    // 403042 = "Security verification failed" (captcha gate).
    throw new RoombaCloudError(
      'gigya_captcha_required',
      'Gigya is requiring a captcha. Sign in once via the official iRobot app to clear it, then retry.',
      { statusCode: innerStatus, details: body },
    );
  }
  if (innerError !== 0) {
    throw new RoombaCloudError(
      'gigya_other',
      `Gigya error ${innerError}: ${body.errorMessage ?? 'unknown'} (${body.errorDetails ?? ''})`,
      { statusCode: innerStatus, details: body },
    );
  }

  const { UID, UIDSignature, signatureTimestamp, sessionInfo } = body;
  if (!UID || !UIDSignature || !signatureTimestamp || !sessionInfo?.sessionToken) {
    throw new RoombaCloudError('unexpected_response', 'Gigya login succeeded but required fields are missing.', {
      details: body,
    });
  }
  return { UID, UIDSignature, signatureTimestamp };
}

// --- Step 3: iRobot /v2/login -----------------------------------------------

async function iRobotLogin(
  httpBase: string,
  gigya: { UID: string; UIDSignature: string; signatureTimestamp: string },
): Promise<IRobotLoginResponse> {
  const url = `${httpBase}/v2/login`;
  const { status, body } = await fetchJson<IRobotLoginResponse>(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Connection: 'close',
    },
    body: JSON.stringify({
      app_id: APP_ID,
      assume_robot_ownership: 0,
      gigya: {
        signature: gigya.UIDSignature,
        timestamp: gigya.signatureTimestamp,
        uid: gigya.UID,
      },
    }),
  });

  if (status !== 200) {
    throw new RoombaCloudError('irobot_login_failed', `iRobot /v2/login returned HTTP ${status}.`, {
      statusCode: status,
      details: body,
    });
  }
  return body;
}

// --- Public entry points -----------------------------------------------------

/** A logged-in iRobot cloud session: the account's robots plus API credentials. */
export interface RoombaCloudSession {
  robots: RoombaCloudRobot[];
  /** Base URL for SigV4-signed API calls (e.g. https://auth2.prod.iot.irobotapi.com). */
  httpBaseAuth: string;
  awsRegion: string;
  aws?: { accessKeyId: string; secretKey: string; sessionToken?: string };
  /** When the AWS credentials expire (ms since epoch); ~1 hour after login. */
  expiresAt: number;
}

/**
 * Log in to the iRobot cloud: discovery → Gigya → /v2/login.
 *
 * - Invalid credentials -> throws `RoombaCloudError` with kind `gigya_invalid_credentials`.
 * - Captcha required    -> throws `RoombaCloudError` with kind `gigya_captcha_required`.
 * - Network failure     -> throws `RoombaCloudError` with kind `network`.
 * - Account has no robots -> resolves with `robots: []`.
 */
export async function loginRoombaCloud(input: RoombaCloudCredentials): Promise<RoombaCloudSession> {
  const email = input.email?.trim();
  const password = input.password;
  if (!email || !password) {
    throw new RoombaCloudError('gigya_invalid_credentials', 'Email and password are required.');
  }
  const countryCode = (input.countryCode ?? DEFAULT_COUNTRY_CODE).toUpperCase();

  // Step 1: discovery (skippable if user passed an override API key).
  let gigyaApiKey: string;
  let gigyaDatacenter: string;
  let iRobotHttpBase: string;
  let iRobotHttpBaseAuth: string;
  if (input.gigyaApiKeyOverride) {
    gigyaApiKey = input.gigyaApiKeyOverride;
    gigyaDatacenter = FALLBACK_GIGYA_DATACENTER;
    iRobotHttpBase = FALLBACK_IROBOT_HTTP_BASE;
    iRobotHttpBaseAuth = FALLBACK_IROBOT_HTTP_BASE_AUTH;
  } else {
    ({ gigyaApiKey, gigyaDatacenter, iRobotHttpBase, iRobotHttpBaseAuth } = await discoverEndpoints(countryCode));
  }

  // Step 2: Gigya login.
  const gigyaSession = await gigyaLogin(email, password, gigyaApiKey, gigyaDatacenter);

  // Step 3: iRobot /v2/login.
  const loginBody = await iRobotLogin(iRobotHttpBase, gigyaSession);

  const robots: RoombaCloudRobot[] = [];
  for (const [blid, entry] of Object.entries(loginBody.robots ?? {})) {
    if (!entry || !entry.password) {
      // Skip entries that don't have a local password — robot isn't paired.
      continue;
    }
    robots.push({
      blid,
      password: entry.password,
      name: entry.name ?? blid,
      sku: entry.sku ?? 'unknown',
      softwareVer: entry.softwareVer ?? 'unknown',
      // ip intentionally omitted; caller performs LAN discovery.
    });
  }

  const c = loginBody.credentials;
  const aws =
    c?.AccessKeyId && c.SecretKey ? { accessKeyId: c.AccessKeyId, secretKey: c.SecretKey, sessionToken: c.SessionToken } : undefined;
  const awsRegion = c?.CognitoId?.includes(':') ? c.CognitoId.split(':')[0] : FALLBACK_AWS_REGION;
  const parsedExpiry = typeof c?.Expiration === 'number' ? c.Expiration * (c.Expiration < 1e12 ? 1000 : 1) : Date.parse(c?.Expiration ?? '');
  // Refresh a few minutes early; default to 50 minutes if the expiry is missing.
  const expiresAt = (Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + 55 * 60_000) - 5 * 60_000;

  return { robots, httpBaseAuth: iRobotHttpBaseAuth, awsRegion, aws, expiresAt };
}

/**
 * Log in to the iRobot cloud and enumerate the account's robots.
 * Thin wrapper over `loginRoombaCloud` for callers that only need credentials.
 */
export async function getRoombaCloudCredentials(input: RoombaCloudCredentials): Promise<RoombaCloudRobot[]> {
  return (await loginRoombaCloud(input)).robots;
}

// --- AWS SigV4 ------------------------------------------------------------------

const rfc3986 = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
const sha256Hex = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data, 'utf8').digest();

/**
 * Build AWS Signature Version 4 headers for a body-less GET request.
 * Exported for tests (checked against AWS's published `get-vanilla` vector).
 */
export function signAwsGet(opts: {
  url: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretKey: string;
  sessionToken?: string;
  date?: Date;
}): Record<string, string> {
  const u = new URL(opts.url);
  const amzDate = (opts.date ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const canonicalUri = u.pathname
    .split('/')
    .map((seg) => rfc3986(decodeURIComponent(seg)))
    .join('/') || '/';
  const canonicalQuery = [...u.searchParams.entries()]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const headers: Record<string, string> = { host: u.host, 'x-amz-date': amzDate };
  if (opts.sessionToken) headers['x-amz-security-token'] = opts.sessionToken;
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h].trim()}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = ['GET', canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, sha256Hex('')].join('\n');
  const scope = `${dateStamp}/${opts.region}/${opts.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${opts.secretKey}`, dateStamp);
  const kRegion = hmac(kDate, opts.region);
  const kService = hmac(kRegion, opts.service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

// --- Maps (pmaps) ---------------------------------------------------------------

interface PmapsRegionJson {
  id?: string | number;
  name?: string;
  region_type?: string;
  time_estimates?: Array<{ unit?: string; estimate?: number; params?: { twoPass?: boolean } }>;
}
interface PmapsEntryJson {
  pmap_id?: string;
  user_pmapv_id?: string;
  active_pmapv_id?: string;
  active_pmapv_details?: {
    active_pmapv?: { pmapv_id?: string };
    map_header?: { name?: string };
    regions?: PmapsRegionJson[];
    zones?: PmapsRegionJson[];
  } | null;
}

/**
 * Parse the `/v1/<blid>/pmaps` response into the plugin's CloudMap shape.
 * Tolerates a bare array or `{ pmaps: [...] }`, and `active_pmapv_details: null`
 * (a map the cloud hasn't processed yet — returned with no rooms).
 */
function toCloudRegion(r: PmapsRegionJson | undefined, kind: 'rid' | 'zid'): CloudRegion | null {
  if (r?.id === undefined || r.id === null || `${r.id}` === '') return null;
  const region: CloudRegion = { id: `${r.id}`, name: (r.name ?? '').trim(), kind, regionType: kind === 'rid' ? r.region_type : undefined };
  for (const t of Array.isArray(r.time_estimates) ? r.time_estimates : []) {
    if (t?.unit !== 'seconds' || !t.estimate || t.estimate <= 0) continue;
    region.estimate = { ...region.estimate, [t.params?.twoPass ? 'twoPass' : 'onePass']: t.estimate };
  }
  return region;
}

function regionsOf(details: { regions?: PmapsRegionJson[]; zones?: PmapsRegionJson[] } | undefined): CloudRegion[] {
  return [
    ...(details?.regions ?? []).map((r) => toCloudRegion(r, 'rid')),
    ...(details?.zones ?? []).map((r) => toCloudRegion(r, 'zid')),
  ].filter((r): r is CloudRegion => r !== null);
}

export function parsePmaps(body: unknown): CloudMap[] {
  const list: PmapsEntryJson[] = Array.isArray(body)
    ? body
    : Array.isArray((body as { pmaps?: unknown })?.pmaps)
      ? (body as { pmaps: PmapsEntryJson[] }).pmaps
      : [];
  const maps: CloudMap[] = [];
  for (const entry of list) {
    if (!entry?.pmap_id) continue;
    const details = entry.active_pmapv_details ?? undefined;
    maps.push({
      pmapId: entry.pmap_id,
      userPmapvId: entry.user_pmapv_id,
      name: details?.map_header?.name,
      regions: regionsOf(details),
      robotPmapvId: details?.active_pmapv?.pmapv_id ?? entry.active_pmapv_id,
    });
  }
  return maps;
}

/**
 * Rooms and zones from a map-version document (`.../versions/<v>/umf`).
 * The document holds `maps: [{ regions, zones, ... }]` with the same
 * `{ id, name, region_type }` entries as the pmaps summary.
 */
export function parseUmfRegions(body: unknown): CloudRegion[] | undefined {
  const map = (body as { maps?: Array<{ regions?: PmapsRegionJson[]; zones?: PmapsRegionJson[] }> })?.maps?.[0];
  if (!map || !Array.isArray(map.regions)) return undefined;
  return regionsOf(map);
}

async function signedGet(session: RoombaCloudSession, url: string, what: string): Promise<unknown> {
  if (!session.aws) {
    throw new RoombaCloudError('unexpected_response', 'iRobot login did not return API credentials; cannot read maps.');
  }
  const headers = signAwsGet({
    url,
    region: session.awsRegion,
    service: 'execute-api',
    accessKeyId: session.aws.accessKeyId,
    secretKey: session.aws.secretKey,
    sessionToken: session.aws.sessionToken,
  });
  const { status, body } = await fetchJson<unknown>(url, {
    method: 'GET',
    headers: { ...headers, Accept: 'application/json', 'User-Agent': 'aws-sdk-iOS/2.27.6 iOS/18.0.1 en_US' },
  });
  if (status === 401 || status === 403) {
    throw new RoombaCloudError('auth_expired', `iRobot ${what} API refused the request (HTTP ${status}).`, { statusCode: status });
  }
  if (status === 429) {
    throw new RoombaCloudError('rate_limited', 'iRobot is rate-limiting this account; try again later.', { statusCode: status });
  }
  if (status !== 200) {
    throw new RoombaCloudError('unexpected_response', `iRobot ${what} API returned HTTP ${status}.`, { statusCode: status, details: body });
  }
  return body;
}

/** Fetch one robot's maps + rooms with an existing session. */
export async function fetchCloudMaps(session: RoombaCloudSession, blid: string): Promise<CloudMap[]> {
  const base = `${session.httpBaseAuth}/v1/${encodeURIComponent(blid)}/pmaps`;
  const maps = parsePmaps(await signedGet(session, `${base}?activeDetails=2&visible=true`, 'maps'));

  // The summary's room list comes from the robot's LATEST map version, but
  // room cleans are sent with the version the user saved. When the robot has
  // updated the map on its own (found a new area, re-split a room) and the
  // update hasn't been reviewed in the iRobot app, rooms that exist only in
  // that update can't be cleaned — the robot drives off and comes straight
  // back. Read the saved version's own room list instead.
  for (const map of maps) {
    if (!map.userPmapvId || !map.robotPmapvId || map.robotPmapvId === map.userPmapvId) continue;
    const url = `${base}/${encodeURIComponent(map.pmapId)}/versions/${encodeURIComponent(map.userPmapvId)}/umf?activeDetails=2`;
    const saved = parseUmfRegions(await signedGet(session, url, 'map version'));
    if (!saved) continue; // unexpected shape: keep the summary's list
    const key = (r: CloudRegion): string => `${r.kind}|${r.id}`;
    const savedKeys = new Set(saved.map(key));
    map.unsavedRegions = map.regions.filter((r) => !savedKeys.has(key(r)));
    // Names/types: prefer the summary's (latest edits), fall back to saved.
    const latest = new Map(map.regions.map((r) => [key(r), r]));
    map.regions = saved.map((r) => {
      const l = latest.get(key(r));
      return l ? { ...r, name: l.name || r.name, regionType: l.regionType ?? r.regionType, estimate: l.estimate ?? r.estimate } : r;
    });
  }
  return maps;
}

/**
 * Holds one login for the plugin's lifetime and re-logs in when the ~1h
 * credentials expire or a signed call is refused (once). Never retries a login
 * that failed on credentials or a captcha: repeated bad logins can lock the
 * user's iRobot account, so after one such failure the client stays disabled
 * until the plugin restarts.
 */
export class RoombaCloudClient {
  private session?: RoombaCloudSession;
  private loginInFlight?: Promise<RoombaCloudSession>;
  private blockedBy?: RoombaCloudError;

  constructor(private readonly credentials: RoombaCloudCredentials) {}

  /** Why the client stopped logging in, if it did. */
  get blockedReason(): string | undefined {
    return this.blockedBy ? `${this.blockedBy.kind}: ${this.blockedBy.message}` : undefined;
  }

  async getSession(forceRelogin = false): Promise<RoombaCloudSession> {
    if (this.blockedBy) throw this.blockedBy;
    if (!forceRelogin && this.session && Date.now() < this.session.expiresAt) return this.session;
    if (!this.loginInFlight) {
      this.loginInFlight = loginRoombaCloud(this.credentials)
        .then((s) => (this.session = s))
        .catch((err: unknown) => {
          if (err instanceof RoombaCloudError && (err.kind === 'gigya_invalid_credentials' || err.kind === 'gigya_captcha_required')) {
            this.blockedBy = err;
          }
          throw err;
        })
        .finally(() => (this.loginInFlight = undefined));
    }
    return this.loginInFlight;
  }

  async getRobots(): Promise<RoombaCloudRobot[]> {
    return (await this.getSession()).robots;
  }

  async getMaps(blid: string): Promise<CloudMap[]> {
    try {
      return await fetchCloudMaps(await this.getSession(), blid);
    } catch (err) {
      if (err instanceof RoombaCloudError && err.kind === 'auth_expired') {
        return fetchCloudMaps(await this.getSession(true), blid);
      }
      throw err;
    }
  }
}
