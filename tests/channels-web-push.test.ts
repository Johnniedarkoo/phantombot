import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addSubscription,
  encryptPushPayload,
  generateVapidKeys,
  loadOrCreateVapidKeys,
  parseSubscription,
  pushToAll,
  readSubscriptions,
  removeSubscription,
  vapidAuthorization,
  type PushFetch,
} from "../src/channels/web/push.ts";
import { createWebHandler } from "../src/channels/web/server.ts";
import { runNotify } from "../src/cli/notify.ts";
import { buildWebChannelConfig, type Config, type WebChannelSettings } from "../src/config.ts";
import { openMemoryStore, type MemoryStore } from "../src/memory/store.ts";
import type { TelegramTransport } from "../src/channels/telegram.ts";

const b64 = (b: Buffer) => b.toString("base64url");

/** A browser-side subscription: its ECDH key pair and auth secret. */
function browser() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    auth,
    keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) },
  };
}

/** Decrypt an aes128gcm push body the way a browser does (RFC 8291). */
function decrypt(body: Buffer, ua: ReturnType<typeof browser>): string {
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  const shared = ua.ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), ua.ecdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, ua.auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  expect(plain[plain.length - 1]).toBe(2); // last-record delimiter
  return plain.subarray(0, plain.length - 1).toString("utf8");
}

let workdir: string;
let memory: MemoryStore;
beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "phantombot-push-"));
  memory = await openMemoryStore(":memory:");
});
afterEach(async () => {
  await memory.close();
  await rm(workdir, { recursive: true, force: true });
});

describe("payload encryption", () => {
  test("RFC 8291 appendix A test vector", () => {
    const body = encryptPushPayload(Buffer.from("When I grow up, I want to be a watermelon"), {
      p256dh:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    }, {
      serverPrivateKey: Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"),
      salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"),
    });
    expect(b64(body)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  test("a browser can decrypt what we send", () => {
    const ua = browser();
    const body = encryptPushPayload(Buffer.from('{"title":"t","body":"héllo"}'), ua.keys);
    expect(JSON.parse(decrypt(body, ua))).toEqual({ title: "t", body: "héllo" });
  });
});

describe("VAPID", () => {
  test("the JWT verifies against the public key and names the push origin", () => {
    const keys = generateVapidKeys();
    const auth = vapidAuthorization("https://web.push.apple.com/abc", keys, "mailto:me@example.com", 1000);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(auth)!;
    expect(m[4]).toBe(keys.publicKey);
    const claims = JSON.parse(Buffer.from(m[2]!, "base64url").toString());
    expect(claims).toEqual({ aud: "https://web.push.apple.com", exp: 1000 + 12 * 3600, sub: "mailto:me@example.com" });
    const raw = Buffer.from(keys.publicKey, "base64url");
    const pub = createPublicKey({
      format: "jwk",
      key: { kty: "EC", crv: "P-256", x: b64(raw.subarray(1, 33)), y: b64(raw.subarray(33)) },
    });
    const ok = verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(m[3]!, "base64url"));
    expect(ok).toBe(true);
  });

  test("keys are created once, privately, and reused", async () => {
    const a = await loadOrCreateVapidKeys(workdir);
    const b = await loadOrCreateVapidKeys(workdir);
    expect(b).toEqual(a);
    const path = join(workdir, "web-push", "vapid.json");
    expect(existsSync(path)).toBe(true);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0);
  });
});

describe("subscriptions and sending", () => {
  test("parseSubscription refuses non-https endpoints and bad keys", () => {
    const ua = browser();
    expect(parseSubscription({ endpoint: "http://x/y", keys: ua.keys })).toBe("endpoint must be https");
    expect(parseSubscription({ endpoint: "https://x/y", keys: { p256dh: "AAAA", auth: ua.keys.auth } })).toBe(
      "invalid p256dh key",
    );
    expect(parseSubscription({ endpoint: "https://x/y", keys: ua.keys })).toEqual({
      endpoint: "https://x/y",
      keys: ua.keys,
    });
  });

  test("pushToAll encrypts per subscription and prunes 410s", async () => {
    await loadOrCreateVapidKeys(workdir);
    const live = browser();
    const dead = browser();
    await addSubscription(workdir, "Owner@github", { endpoint: "https://push.example/live", keys: live.keys });
    await addSubscription(workdir, "owner@github", { endpoint: "https://push.example/dead", keys: dead.keys });
    const seen: { url: string; headers: Headers; body: Buffer }[] = [];
    const fetchImpl: PushFetch = async (url, init) => {
      seen.push({ url, headers: new Headers(init.headers), body: Buffer.from(init.body as Buffer) });
      return new Response(null, { status: url.endsWith("/dead") ? 410 : 201 });
    };
    const report = await pushToAll(workdir, { title: "tester", body: "stretch" }, { fetchImpl });
    expect(report.delivered).toBe(1);
    expect(report.attempted).toBe(2);
    expect(report.deliveredLogins).toEqual(["owner@github"]);
    const sent = seen.find((s) => s.url.endsWith("/live"))!;
    expect(sent.headers.get("content-encoding")).toBe("aes128gcm");
    expect(sent.headers.get("authorization")).toStartWith("vapid t=");
    expect(JSON.parse(decrypt(sent.body, live))).toEqual({ title: "tester", body: "stretch" });
    expect((await readSubscriptions(workdir)).map((s) => s.endpoint)).toEqual(["https://push.example/live"]);
  });

  test("no keys or no subscriptions is reported, not thrown", async () => {
    const report = await pushToAll(workdir, { title: "t", body: "b" });
    expect(report.delivered).toBe(0);
    expect(report.reason).toContain("no phone");
  });

  test("only the owning login can remove a subscription", async () => {
    await addSubscription(workdir, "a@github", { endpoint: "https://push.example/1", keys: browser().keys });
    expect(await removeSubscription(workdir, "b@github", "https://push.example/1")).toBe(false);
    expect(await removeSubscription(workdir, "A@github", "https://push.example/1")).toBe(true);
  });
});

describe("config", () => {
  test("push_notifications and push_subject are parsed and validated", () => {
    const s = buildWebChannelConfig({ allowed_logins: ["o@github"], push_notifications: true })!;
    expect(s.pushNotifications).toBe(true);
    expect(() => buildWebChannelConfig({ allowed_logins: ["o@github"], push_notifications: "yes" })).toThrow();
    expect(() => buildWebChannelConfig({ allowed_logins: ["o@github"], push_subject: "me@x" })).toThrow();
    expect(buildWebChannelConfig({ allowed_logins: ["o@github"] })!.pushNotifications).toBeUndefined();
  });
});

const OWNER = { "tailscale-user-login": "owner@github" };

function handler(push: boolean) {
  const settings: WebChannelSettings = {
    host: "127.0.0.1",
    port: 0,
    allowedLogins: ["Owner@github"],
    ...(push ? { pushNotifications: true } : {}),
  };
  return createWebHandler({
    config: { voice: { provider: "none" } } as unknown as Config,
    persona: "tester",
    agentDir: workdir,
    harnesses: [],
    memory,
    settings,
    sttSupportImpl: async () => ({ ok: false, reason: "provider_none" }) as never,
  });
}

const post = (path: string, body: unknown) =>
  new Request(`http://127.0.0.1:7790${path}`, {
    method: "POST",
    headers: { ...OWNER, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("web endpoints", () => {
  test("off by default: endpoints 404 and info says push is off", async () => {
    const h = handler(false);
    expect((await h(new Request("http://x/api/push/key", { headers: OWNER }), "127.0.0.1")).status).toBe(404);
    const info = await (await h(new Request("http://x/api/info", { headers: OWNER }), "127.0.0.1")).json() as any;
    expect(info.push).toBe(false);
  });

  test("key, subscribe, info and unsubscribe for the signed-in login", async () => {
    const h = handler(true);
    const key = await (await h(new Request("http://x/api/push/key", { headers: OWNER }), "127.0.0.1")).json() as any;
    expect(Buffer.from(key.publicKey, "base64url").length).toBe(65);
    const ua = browser();
    const res = await h(post("/api/push/subscribe", { endpoint: "https://web.push.apple.com/x", keys: ua.keys }), "127.0.0.1");
    expect(res.status).toBe(200);
    expect((await readSubscriptions(workdir))[0]!.login).toBe("owner@github");
    const info = await (await h(new Request("http://x/api/info", { headers: OWNER }), "127.0.0.1")).json() as any;
    expect(info).toMatchObject({ push: true, pushSubscribed: true });
    expect((await h(post("/api/push/subscribe", { endpoint: "http://insecure" , keys: ua.keys }), "127.0.0.1")).status).toBe(400);
    const off = await (await h(post("/api/push/unsubscribe", { endpoint: "https://web.push.apple.com/x" }), "127.0.0.1")).json() as any;
    expect(off.removed).toBe(true);
  });

  test("a stranger cannot subscribe", async () => {
    const h = handler(true);
    const res = await h(
      new Request("http://x/api/push/subscribe", {
        method: "POST",
        headers: { "tailscale-user-login": "stranger@github" },
        body: "{}",
      }),
      "127.0.0.1",
    );
    expect(res.status).toBe(403);
  });
});

describe("notify routing", () => {
  const telegramTransport = () => {
    const sent: string[] = [];
    const t = {
      sendMessage: async (_c: string, text: string) => void sent.push(text),
      sendVoice: async () => {},
    } as unknown as TelegramTransport;
    return { t, sent };
  };
  const cfg = (): Config =>
    ({
      defaultPersona: "tester",
      personasDir: workdir,
      memoryDbPath: ":memory:",
      channels: { telegram: { token: "tok", pollTimeoutS: 30, allowedUserIds: [42] } },
      web: { host: "127.0.0.1", port: 7790, allowedLogins: ["Owner@github"], pushNotifications: true },
      voice: { provider: "none" },
    }) as unknown as Config;
  const sink = () => {
    let text = "";
    return { write: (s: string) => ((text += s), true), get text() { return text; } };
  };

  test("push on: the phone gets it, Telegram does not, the chat records it", async () => {
    const dir = join(workdir, "tester");
    await loadOrCreateVapidKeys(dir);
    const ua = browser();
    await addSubscription(dir, "owner@github", { endpoint: "https://web.push.apple.com/x", keys: ua.keys });
    let body: Buffer | undefined;
    const { t, sent } = telegramTransport();
    const code = await runNotify({
      config: cfg(),
      persona: "tester",
      message: "Time to stretch",
      transport: t,
      memory,
      pushFetch: async (_url, init) => {
        body = Buffer.from(init.body as Buffer);
        return new Response(null, { status: 201 });
      },
      out: sink(),
      err: sink(),
    });
    expect(code).toBe(0);
    expect(sent).toEqual([]);
    expect(JSON.parse(decrypt(body!, ua))).toEqual({ title: "tester", body: "Time to stretch", url: "./" });
    const rows = await memory.recentTurnsForConversationDisplay("tester", "web:owner@github", 10);
    expect(rows.map((r) => r.text)).toEqual(["[notification] Time to stretch"]);
  });

  test("push on but no phone subscribed: not silent, still no Telegram", async () => {
    const { t, sent } = telegramTransport();
    const err = sink();
    const code = await runNotify({
      config: cfg(),
      persona: "tester",
      message: "Call the dentist",
      transport: t,
      memory,
      out: sink(),
      err,
    });
    expect(code).toBe(1);
    expect(sent).toEqual([]);
    expect(err.text).toContain("NOT delivered");
    const rows = await memory.recentTurnsForConversationDisplay("tester", "web:owner@github", 10);
    expect(rows.map((r) => r.text)).toEqual(["[notification — not delivered to the phone] Call the dentist"]);
  });

  test("push off: Telegram as before", async () => {
    const c = cfg();
    (c as { web?: unknown }).web = undefined;
    const { t, sent } = telegramTransport();
    const code = await runNotify({ config: c, persona: "tester", message: "hi", transport: t, memory, out: sink(), err: sink() });
    expect(code).toBe(0);
    expect(sent).toEqual(["hi"]);
  });
});

describe("reply push while away", () => {
  async function setup() {
    await loadOrCreateVapidKeys(workdir);
    const ua = browser();
    await addSubscription(workdir, "owner@github", { endpoint: "https://web.push.apple.com/r", keys: ua.keys });
    const sent: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const h = createWebHandler({
      config: { voice: { provider: "none" } } as unknown as Config,
      persona: "tester",
      agentDir: workdir,
      harnesses: [],
      memory,
      settings: { host: "127.0.0.1", port: 0, allowedLogins: ["owner@github"], pushNotifications: true },
      inboxRoot: () => join(workdir, "inbox"),
      runTurnImpl: async function* () {
        await gate;
        yield { type: "text", text: "**Done**: the report is ready." };
        yield { type: "done", finalText: "**Done**: the report is ready." };
      } as never,
      pushFetch: async (_url, init) => {
        sent.push(decrypt(Buffer.from(init.body as Uint8Array), ua));
        return new Response(null, { status: 201 });
      },
    });
    /** Send a message; `meanwhile` runs while the reply is being written. */
    const send = async (meanwhile: () => Promise<unknown> = async () => {}) => {
      const form = new FormData();
      form.set("text", "write the report");
      await h(new Request("http://x/api/message", { method: "POST", headers: OWNER, body: form }), "127.0.0.1");
      await meanwhile();
      release();
      await new Promise((r) => setTimeout(r, 50));
    };
    return { h, sent, send };
  }

  test("a reply that finishes with the app hidden is pushed", async () => {
    const { h, sent, send } = await setup();
    const stream = await h(new Request("http://x/api/events", { headers: OWNER }), "127.0.0.1");
    await send(() => h(post("/api/presence", { visible: false }), "127.0.0.1"));
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).body).toBe("Done: the report is ready.");
    await stream.body?.cancel();
  });

  test("no push while the app is on screen", async () => {
    const { h, sent, send } = await setup();
    const stream = await h(new Request("http://x/api/events", { headers: OWNER }), "127.0.0.1");
    await h(post("/api/presence", { visible: true }), "127.0.0.1");
    await send();
    expect(sent).toHaveLength(0);
    await stream.body?.cancel();
  });

  test("a closed app (no event stream) counts as away", async () => {
    const { sent, send } = await setup();
    await send();
    expect(sent).toHaveLength(1);
  });
});

describe("presence ordering", () => {
  test("a late 'hidden' report older than the newest 'visible' one is ignored", async () => {
    await loadOrCreateVapidKeys(workdir);
    const ua = browser();
    await addSubscription(workdir, "owner@github", { endpoint: "https://web.push.apple.com/p", keys: ua.keys });
    const sent: string[] = [];
    const h = createWebHandler({
      config: { voice: { provider: "none" } } as unknown as Config,
      persona: "tester",
      agentDir: workdir,
      harnesses: [],
      memory,
      settings: { host: "127.0.0.1", port: 0, allowedLogins: ["owner@github"], pushNotifications: true },
      inboxRoot: () => join(workdir, "inbox"),
      runTurnImpl: async function* () {
        yield { type: "done", finalText: "ok" };
      } as never,
      pushFetch: async () => {
        sent.push("x");
        return new Response(null, { status: 201 });
      },
    });
    const stream = await h(new Request("http://x/api/events", { headers: OWNER }), "127.0.0.1");
    await h(post("/api/presence", { visible: true, at: 2000 }), "127.0.0.1");
    await h(post("/api/presence", { visible: false, at: 1000 }), "127.0.0.1");
    const form = new FormData();
    form.set("text", "hi");
    await h(new Request("http://x/api/message", { method: "POST", headers: OWNER, body: form }), "127.0.0.1");
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(0);
    await stream.body?.cancel();
  });
});
