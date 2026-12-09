/**
 * Web Push for the web channel: server keys, the phone's subscriptions, and
 * the encrypted send (RFC 8291 payload encryption, RFC 8292 VAPID).
 *
 * Everything lives under `<persona-dir>/web-push/`, mode 0600:
 *
 *   vapid.json          the server's P-256 key pair (generated once, never
 *                       committed; the public half is what the app subscribes
 *                       with, so rotating it invalidates every subscription)
 *   subscriptions.json  one entry per subscribed browser, tagged with the
 *                       Tailscale login that subscribed it
 *
 * No dependency: node:crypto has ECDH, HKDF, AES-GCM and ES256, which is all
 * the protocol needs. Payloads are end-to-end encrypted to the browser; the
 * push service (Apple, Google, Mozilla) only sees ciphertext.
 */

import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { log } from "../../lib/logger.ts";

/** Default VAPID `sub` claim. Push services want a contact URL or mailto. */
export const DEFAULT_PUSH_SUBJECT = "https://phantombot.bot";
/** Push services cap the encrypted body at 4096 bytes; stay well under. */
const MAX_BODY_CHARS = 1000;
const RECORD_SIZE = 4096;
const SEND_TIMEOUT_MS = 15_000;

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url (what the app subscribes with). */
  publicKey: string;
  /** Private scalar `d`, base64url. */
  privateKey: string;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  login: string;
  createdAt: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** Page the notification opens, relative to the app. */
  url?: string;
}

export interface PushSendResult {
  ok: boolean;
  status?: number;
  /** The subscription is gone (404/410) and should be deleted. */
  gone?: boolean;
  error?: string;
}

export type PushFetch = (url: string, init: RequestInit) => Promise<Response>;

const b64url = (b: Buffer | Uint8Array): string => Buffer.from(b).toString("base64url");
const unb64url = (s: string): Buffer => Buffer.from(s, "base64url");

export function webPushDir(agentDir: string): string {
  return join(agentDir, "web-push");
}

async function writePrivate(path: string, data: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, path);
  await chmod(path, 0o600).catch(() => {});
}

// ---------------------------------------------------------------- keys

export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pub = publicKey.export({ format: "jwk" });
  const priv = privateKey.export({ format: "jwk" });
  const raw = Buffer.concat([Buffer.from([4]), unb64url(pub.x!), unb64url(pub.y!)]);
  return { publicKey: b64url(raw), privateKey: priv.d! };
}

/** Load the persona's server keys, creating them on first use. */
export async function loadOrCreateVapidKeys(agentDir: string): Promise<VapidKeys> {
  const dir = webPushDir(agentDir);
  const path = join(dir, "vapid.json");
  if (existsSync(path)) {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<VapidKeys>;
    if (typeof parsed.publicKey === "string" && typeof parsed.privateKey === "string") {
      return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
    }
    throw new Error(`${path} is malformed; move it aside to generate new keys`);
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const keys = generateVapidKeys();
  await writePrivate(path, JSON.stringify(keys, null, 2) + "\n");
  log.info("web push: generated server keys", { path });
  return keys;
}

/** Read the keys without creating them (the notify path never mints keys). */
export async function readVapidKeys(agentDir: string): Promise<VapidKeys | undefined> {
  const path = join(webPushDir(agentDir), "vapid.json");
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<VapidKeys>;
  if (typeof parsed.publicKey !== "string" || typeof parsed.privateKey !== "string") return undefined;
  return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
}

function vapidPrivateKey(keys: VapidKeys) {
  const pub = unb64url(keys.publicKey);
  return createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: keys.privateKey,
      x: b64url(pub.subarray(1, 33)),
      y: b64url(pub.subarray(33, 65)),
    },
  });
}

/** `Authorization` header value for one push endpoint (RFC 8292). */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const header = b64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(
    Buffer.from(
      JSON.stringify({ aud: new URL(endpoint).origin, exp: nowSeconds + 12 * 3600, sub: subject }),
    ),
  );
  const unsigned = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: vapidPrivateKey(keys),
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${unsigned}.${b64url(signature)}, k=${keys.publicKey}`;
}

// ---------------------------------------------------------- encryption

const hkdf = (ikm: Buffer, salt: Buffer, info: Buffer, length: number): Buffer =>
  Buffer.from(hkdfSync("sha256", ikm, salt, info, length));

/**
 * Encrypt `plaintext` for one subscription (RFC 8291, `aes128gcm`). Returns
 * the full request body: the RFC 8188 header followed by a single record.
 * `serverKey`/`salt` are seams for the RFC test vector.
 */
export function encryptPushPayload(
  plaintext: Buffer,
  subscription: { p256dh: string; auth: string },
  seams: { serverPrivateKey?: Buffer; salt?: Buffer } = {},
): Buffer {
  const uaPublic = unb64url(subscription.p256dh);
  const authSecret = unb64url(subscription.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("bad p256dh key");
  if (authSecret.length < 16) throw new Error("bad auth secret");

  const ecdh = createECDH("prime256v1");
  if (seams.serverPrivateKey) ecdh.setPrivateKey(seams.serverPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hkdf(sharedSecret, authSecret, keyInfo, 32);
  const salt = seams.salt ?? randomBytes(16);
  const cek = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);

  // One record: plaintext, then the 0x02 last-record delimiter.
  if (plaintext.length + 1 + 16 > RECORD_SIZE) throw new Error("push payload too large");
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

/** The JSON the service worker receives. Bodies are trimmed to stay small. */
export function pushPayload(message: PushMessage): Buffer {
  const body =
    message.body.length > MAX_BODY_CHARS ? `${message.body.slice(0, MAX_BODY_CHARS - 1)}…` : message.body;
  return Buffer.from(
    JSON.stringify({ title: message.title, body, ...(message.url ? { url: message.url } : {}) }),
  );
}

// ------------------------------------------------------------- sending

export async function sendWebPush(
  subscription: PushSubscriptionRecord,
  message: PushMessage,
  keys: VapidKeys,
  subject: string,
  fetchImpl: PushFetch = fetch,
): Promise<PushSendResult> {
  let body: Buffer;
  let authorization: string;
  try {
    body = encryptPushPayload(pushPayload(message), subscription.keys);
    authorization = vapidAuthorization(subscription.endpoint, keys, subject);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  try {
    const res = await fetchImpl(subscription.endpoint, {
      method: "POST",
      headers: {
        authorization,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(24 * 3600),
        urgency: "high",
      },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    return {
      ok: false,
      status: res.status,
      gone: res.status === 404 || res.status === 410,
      error: `HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// -------------------------------------------------------- subscriptions

function subscriptionsPath(agentDir: string): string {
  return join(webPushDir(agentDir), "subscriptions.json");
}

export async function readSubscriptions(agentDir: string): Promise<PushSubscriptionRecord[]> {
  const path = subscriptionsPath(agentDir);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return Array.isArray(parsed) ? parsed.filter(isSubscriptionRecord) : [];
  } catch (e) {
    log.warn("web push: unreadable subscriptions file", { path, error: (e as Error).message });
    return [];
  }
}

async function writeSubscriptions(agentDir: string, subs: PushSubscriptionRecord[]): Promise<void> {
  await mkdir(webPushDir(agentDir), { recursive: true, mode: 0o700 });
  await writePrivate(subscriptionsPath(agentDir), JSON.stringify(subs, null, 2) + "\n");
}

function isSubscriptionRecord(v: unknown): v is PushSubscriptionRecord {
  const r = v as PushSubscriptionRecord;
  return (
    !!r &&
    typeof r.endpoint === "string" &&
    typeof r.login === "string" &&
    typeof r.keys?.p256dh === "string" &&
    typeof r.keys?.auth === "string"
  );
}

/**
 * Validate a browser `PushSubscription.toJSON()` body. Returns an error
 * string, or the cleaned subscription. Endpoints must be https.
 */
export function parseSubscription(
  raw: unknown,
): { endpoint: string; keys: { p256dh: string; auth: string } } | string {
  const r = raw as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (!r || typeof r.endpoint !== "string") return "missing endpoint";
  let url: URL;
  try {
    url = new URL(r.endpoint);
  } catch {
    return "invalid endpoint";
  }
  if (url.protocol !== "https:") return "endpoint must be https";
  const p256dh = r.keys?.p256dh;
  const auth = r.keys?.auth;
  if (typeof p256dh !== "string" || typeof auth !== "string") return "missing keys";
  const pub = unb64url(p256dh);
  if (pub.length !== 65 || pub[0] !== 4) return "invalid p256dh key";
  if (unb64url(auth).length < 16) return "invalid auth secret";
  return { endpoint: r.endpoint, keys: { p256dh, auth } };
}

/** Add or refresh a subscription (keyed by endpoint). */
export async function addSubscription(
  agentDir: string,
  login: string,
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
): Promise<void> {
  const subs = (await readSubscriptions(agentDir)).filter((s) => s.endpoint !== sub.endpoint);
  subs.push({ ...sub, login: login.toLowerCase(), createdAt: new Date().toISOString() });
  await writeSubscriptions(agentDir, subs);
}

/** Remove a subscription. Only the login that owns it may remove it. */
export async function removeSubscription(
  agentDir: string,
  login: string,
  endpoint: string,
): Promise<boolean> {
  const subs = await readSubscriptions(agentDir);
  const kept = subs.filter((s) => !(s.endpoint === endpoint && s.login === login.toLowerCase()));
  if (kept.length === subs.length) return false;
  await writeSubscriptions(agentDir, kept);
  return true;
}

export interface PushDeliveryReport {
  /** Subscriptions that accepted the push. */
  delivered: number;
  /** Subscriptions tried. */
  attempted: number;
  /** Logins with at least one accepted push. */
  deliveredLogins: string[];
  /** Why nothing went out, when `delivered === 0`. */
  reason?: string;
  errors: string[];
}

/**
 * Send `message` to every subscription of this persona (or of one login). Gone subscriptions
 * (404/410) are deleted. Never throws.
 */
export async function pushToAll(
  agentDir: string,
  message: PushMessage,
  opts: { subject?: string; fetchImpl?: PushFetch; login?: string } = {},
): Promise<PushDeliveryReport> {
  const report: PushDeliveryReport = { delivered: 0, attempted: 0, deliveredLogins: [], errors: [] };
  let keys: VapidKeys | undefined;
  try {
    keys = await readVapidKeys(agentDir);
  } catch (e) {
    report.reason = `server keys unreadable: ${(e as Error).message}`;
    return report;
  }
  const subs = (await readSubscriptions(agentDir)).filter(
    (sub) => opts.login === undefined || sub.login === opts.login,
  );
  if (!keys || subs.length === 0) {
    report.reason = "no phone has turned notifications on";
    return report;
  }
  const subject = opts.subject ?? DEFAULT_PUSH_SUBJECT;
  const gone = new Set<string>();
  const logins = new Set<string>();
  for (const sub of subs) {
    report.attempted++;
    const r = await sendWebPush(sub, message, keys, subject, opts.fetchImpl);
    if (r.ok) {
      report.delivered++;
      logins.add(sub.login);
      continue;
    }
    if (r.gone) gone.add(sub.endpoint);
    report.errors.push(r.error ?? "unknown error");
    log.warn("web push: send failed", {
      host: safeHost(sub.endpoint),
      status: r.status,
      error: r.error,
      removed: r.gone === true,
    });
  }
  if (gone.size > 0) {
    try {
      const current = await readSubscriptions(agentDir);
      await writeSubscriptions(agentDir, current.filter((s) => !gone.has(s.endpoint)));
    } catch (e) {
      log.warn("web push: could not prune expired subscriptions", { error: (e as Error).message });
    }
  }
  report.deliveredLogins = [...logins];
  if (report.delivered === 0) {
    report.reason = `every push failed (${report.errors.join("; ")})`;
  }
  return report;
}

function safeHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "?";
  }
}
