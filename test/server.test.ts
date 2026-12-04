import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { hashPassword } from "../src/auth.ts";
import type { MailMessage } from "../src/mailer.ts";
import { Outbox } from "../src/notify/index.ts";
import { startServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { TelegramBot } from "../src/telegram-bot.ts";
import type { WatcherStatus } from "../src/watcher.ts";
import { contract, makeAlert, silentLog, spyFactory, testSettings } from "./helpers.ts";

const PASSWORD = "correct-horse-battery";

/** Minimal browser: keeps the session cookie and sends the CSRF header like the dashboard does. */
class Client {
  cookie = "";
  readonly base: string;
  constructor(base: string) {
    this.base = base;
  }
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { accept: "application/json", ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (method !== "GET" && !("x-nobetci-request" in headers)) h["x-nobetci-request"] = "1";
    if (body !== undefined) h["content-type"] = "application/json";
    const res = await fetch(this.base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0]!.endsWith("=") ? "" : set.split(";")[0]!;
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data, headers: res.headers };
  }
  get = (p: string) => this.req("GET", p);
  post = (p: string, b?: unknown, h?: Record<string, string>) => this.req("POST", p, b ?? {}, h);
  patch = (p: string, b: unknown) => this.req("PATCH", p, b);
  del = (p: string) => this.req("DELETE", p);
  async register(email: string, locale = "en") {
    const r = await this.post("/api/auth/register", { name: email.split("@")[0], email, acceptTerms: true, password: PASSWORD, locale });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.user as { id: number; locale: string };
  }
}

/** Fake Telegram Bot API. */
function fakeTelegram() {
  const calls: { method: string; body: any }[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const method = (req.url ?? "").split("/").pop()!;
      calls.push({ method, body: body ? JSON.parse(body) : {} });
      const result = method === "getMe" ? { username: "nobetci_test_bot" } : { message_id: 1 };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  return { server, calls };
}

describe("HTTP API", () => {
  let server: Server;
  let base = "";
  let store: Store;
  let rulesChanged = 0;
  let bot: TelegramBot;
  const mails: MailMessage[] = [];
  const mailsTo = (to: string) => mails.filter((m) => m.to === to);
  const tg = fakeTelegram();
  const status: WatcherStatus = {
    startedAt: new Date().toISOString(),
    lastPollAt: null,
    lastSuccessAt: new Date().toISOString(),
    lastError: null,
    latestLedger: 100,
    eventsProcessed: 0,
    alertsRaised: 0,
    watchedContracts: 0,
  };

  before(async () => {
    await new Promise<void>((r) => tg.server.listen(0, "127.0.0.1", () => r()));
    const tgBase = `http://127.0.0.1:${(tg.server.address() as AddressInfo).port}`;
    store = new Store(":memory:");
    const settings = testSettings({ port: 0, allowPrivateWebhooks: true, telegramBotToken: "1:T", telegramApiBase: tgBase, maxContractsPerUser: 2, requireEmailVerification: false });
    bot = new TelegramBot({ token: "1:T", apiBase: tgBase, store, log: silentLog });
    await bot.init();
    const outbox = new Outbox(store, spyFactory().factory, silentLog);
    server = await startServer({
      settings,
      store,
      outbox,
      watcher: { status, markRulesChanged: () => rulesChanged++ },
      telegram: bot,
      mailer: { send: async (m) => void mails.push(m) },
      payments: null,
      log: silentLog,
      version: "test",
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
    tg.server.close();
  });

  it("serves the app shell, assets and health with security headers", async () => {
    const c = new Client(base);
    for (const path of ["/", "/login", "/alerts", "/settings", "/forgot-password", "/reset-password"]) {
      const r = await c.get(path);
      assert.equal(r.status, 200, path);
      assert.match(String(r.data), /<div id="app"/);
    }
    const page = await c.get("/overview");
    const csp = page.headers.get("content-security-policy")!;
    assert.match(csp, /script-src 'self'/);
    assert.ok(!csp.includes("unsafe-inline"));
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.equal((await c.get("/assets/app.js")).status, 200);
    assert.equal((await c.get("/assets/i18n.js")).status, 200);
    assert.equal((await c.get("/nope")).status, 404);
    const health = await c.get("/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    const meta = await c.get("/api/meta");
    assert.deepEqual(meta.data.telegram, { enabled: true, username: "nobetci_test_bot" });
    assert.equal(meta.data.passwordReset, true);
  });

  it("sign up, sign in, sign out", async () => {
    const c = new Client(base);
    assert.equal((await c.get("/api/me")).status, 401);
    const user = await c.register("Alice@Example.com", "tr");
    assert.equal(user.locale, "tr");
    assert.ok(c.cookie.startsWith("nobetci_session="));
    const me = await c.get("/api/me");
    assert.equal(me.data.user.email, "alice@example.com");

    const dup = await new Client(base).post("/api/auth/register", { name: "x", email: "alice@example.com", acceptTerms: true, password: PASSWORD });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.field, "email");

    assert.equal((await c.post("/api/auth/logout")).status, 200);
    assert.equal((await c.get("/api/me")).status, 401);

    const wrong = await c.post("/api/auth/login", { email: "alice@example.com", password: "wrong-password" });
    assert.equal(wrong.status, 401);
    const ok = await c.post("/api/auth/login", { email: "ALICE@example.com", password: PASSWORD });
    assert.equal(ok.status, 200);
    assert.equal((await c.get("/api/me")).status, 200);
  });

  it("validates sign-up input and answers in the request's language", async () => {
    const c = new Client(base);
    const short = await c.post("/api/auth/register", { name: "x", email: "x@example.com", acceptTerms: true, password: "short" });
    assert.equal(short.status, 400);
    assert.equal(short.data.field, "password");
    const bad = await c.post("/api/auth/register", { name: "x", email: "not-an-email", acceptTerms: true, password: PASSWORD }, { "accept-language": "tr-TR,tr;q=0.9" });
    assert.equal(bad.data.field, "email");
    const badEn = await c.post("/api/auth/register", { name: "x", email: "not-an-email", acceptTerms: true, password: PASSWORD }, { "accept-language": "en-US" });
    assert.notEqual(bad.data.error, badEn.data.error);
  });

  it("rejects state-changing requests without the CSRF header or from another origin", async () => {
    const c = new Client(base);
    await c.register("csrf@example.com");
    const noHeader = await c.req("POST", "/api/contracts", { address: contract() }, { "x-nobetci-request": "" });
    assert.equal(noHeader.status, 403);
    const foreign = await c.req("POST", "/api/contracts", { address: contract() }, { origin: "https://evil.example" });
    assert.equal(foreign.status, 403);
    assert.equal((await c.get("/api/contracts")).data.items.length, 0);
  });

  it("contracts and rules: create with templates, edit, limits, delete", async () => {
    const c = new Client(base);
    await c.register("rules@example.com");
    const before = rulesChanged;

    const bad = await c.post("/api/contracts", { address: "CABC" });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.field, "address");

    const address = contract();
    const tok = await c.post("/api/contracts", { address: address.toLowerCase(), name: "USDC", template: "token", token: { minAmount: "5000", decimals: 7, symbol: "USDC" } });
    assert.equal(tok.status, 201, JSON.stringify(tok.data));
    assert.equal(tok.data.item.address, address);
    assert.deepEqual(tok.data.item.rules.map((r: any) => r.type), ["large_transfer", "admin_change"]);
    assert.ok(rulesChanged > before, "the watcher is told to reload");

    const dupe = await c.post("/api/contracts", { address });
    assert.equal(dupe.status, 409);

    const badTok = await c.post("/api/contracts", { address: contract(), template: "token", token: { minAmount: "abc" } });
    assert.equal(badTok.data.field, "minAmount");

    const empty = await c.post("/api/contracts", { address: contract(), template: "none" });
    assert.deepEqual(empty.data.item.rules, []);
    const limit = await c.post("/api/contracts", { address: contract() });
    assert.equal(limit.status, 403, "limit of 2 contracts per user");

    const id = tok.data.item.id;
    const rule = await c.post(`/api/contracts/${id}/rules`, { name: "withdrawals", type: "event_watch", params: { eventNames: "withdraw" } });
    assert.equal(rule.status, 201);
    const again = await c.post(`/api/contracts/${id}/rules`, { name: "withdrawals", type: "admin_change" });
    assert.equal(again.status, 409);
    assert.equal(again.data.field, "name");

    const off = await c.patch(`/api/rules/${rule.data.item.id}`, { enabled: false });
    assert.equal(off.data.item.enabled, false);
    assert.equal(off.data.item.name, "withdrawals");

    const renamed = await c.patch(`/api/contracts/${id}`, { name: "Circle USDC" });
    assert.equal(renamed.data.item.name, "Circle USDC");

    assert.equal((await c.del(`/api/rules/${rule.data.item.id}`)).status, 200);
    assert.equal((await c.del(`/api/contracts/${id}`)).status, 200);
    assert.equal((await c.get("/api/contracts")).data.items.length, 1);
  });

  it("users cannot see or change each other's data", async () => {
    const alice = new Client(base);
    const mallory = new Client(base);
    const a = await alice.register("owner@example.com");
    await mallory.register("mallory@example.com");
    const ct = (await alice.post("/api/contracts", { address: contract() })).data.item;
    const ch = (await alice.post("/api/channels", { type: "webhook", config: { url: "https://example.com/h", secret: "topsecret" } })).data.item;
    const ruleId = ct.rules[0].id;
    store.insertAlert(makeAlert({ userId: a.id }), []);
    const alertId = store.queryAlerts(a.id).items[0]!.id;

    assert.equal((await mallory.get("/api/contracts")).data.items.length, 0);
    assert.equal((await mallory.get("/api/channels")).data.items.length, 0);
    assert.equal((await mallory.get("/api/alerts")).data.total, 0);
    assert.equal((await mallory.get(`/api/alerts/${alertId}`)).status, 404);
    assert.equal((await mallory.patch(`/api/contracts/${ct.id}`, { name: "x" })).status, 404);
    assert.equal((await mallory.del(`/api/contracts/${ct.id}`)).status, 404);
    assert.equal((await mallory.patch(`/api/rules/${ruleId}`, { enabled: false })).status, 404);
    assert.equal((await mallory.post(`/api/contracts/${ct.id}/rules`, { name: "x", type: "admin_change" })).status, 404);
    assert.equal((await mallory.patch(`/api/channels/${ch.id}`, { name: "x" })).status, 404);
    assert.equal((await mallory.post(`/api/channels/${ch.id}/test`)).status, 404);
    assert.equal((await mallory.del(`/api/channels/${ch.id}`)).status, 404);
    assert.equal((await alice.get(`/api/alerts/${alertId}`)).status, 200);
  });

  it("channels: masked config, secret kept on edit, test delivery reports errors", async () => {
    const c = new Client(base);
    await c.register("channels@example.com");
    const hook = createServer((_req, res) => {
      res.writeHead(500);
      res.end();
    });
    await new Promise<void>((r) => hook.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`;
    try {
      const created = await c.post("/api/channels", { type: "webhook", name: "Ops", minSeverity: "warning", config: { url, secret: "s3cr3t" } });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const ch = created.data.item;
      assert.equal(ch.config.hasSecret, true);
      assert.ok(!JSON.stringify(ch).includes("s3cr3t"), "secrets never reach the browser");

      const edited = await c.patch(`/api/channels/${ch.id}`, { name: "Ops 2", config: { url: "", secret: "" } });
      assert.equal(edited.data.item.name, "Ops 2");
      assert.equal(edited.data.item.config.hasSecret, true);
      assert.equal(store.channelById(ch.id)!.config.secret, "s3cr3t");

      const test = await c.post(`/api/channels/${ch.id}/test`);
      assert.equal(test.status, 502);
      assert.match(test.data.error, /HTTP 500/);

      const bad = await c.post("/api/channels", { type: "discord", config: { webhookUrl: "https://example.com" } });
      assert.equal(bad.data.field, "webhookUrl");
    } finally {
      hook.close();
    }
  });

  it("Telegram: link code connects a chat to the right account", async () => {
    const c = new Client(base);
    const user = await c.register("tg@example.com", "tr");
    const link = await c.post("/api/telegram/link");
    assert.equal(link.status, 201);
    assert.equal(link.data.urls.chat, `https://t.me/nobetci_test_bot?start=${link.data.code}`);

    await bot.handle({ update_id: 1, message: { message_id: 1, chat: { id: -1001, type: "supergroup", title: "Security" }, text: `/start@nobetci_test_bot ${link.data.code}` } });
    const channels = (await c.get("/api/channels")).data.items;
    assert.equal(channels.length, 1);
    assert.equal(channels[0].type, "telegram");
    assert.equal(channels[0].config.chatId, "-1001");
    assert.equal(channels[0].config.chatTitle, "Security");
    assert.match(tg.calls.at(-1)!.body.text, /tg@example\.com/);
    assert.match(tg.calls.at(-1)!.body.text, /bağlandı/, "the reply uses the account's language");

    const reused = tg.calls.length;
    await bot.handle({ update_id: 2, message: { message_id: 2, chat: { id: 5, type: "private", first_name: "Eve" }, from: { language_code: "en" }, text: `/start ${link.data.code}` } });
    assert.match(tg.calls.at(-1)!.body.text, /invalid or has expired/, "codes work only once");
    assert.equal(tg.calls.length, reused + 1);
    assert.equal(store.listChannels(user.id).length, 1);
  });

  it("alerts: list, filter, detail with links, CSV per language, retry", async () => {
    const c = new Client(base);
    const user = await c.register("alerts@example.com", "tr");
    const ch = (await c.post("/api/channels", { type: "webhook", config: { url: "https://example.com/x" } })).data.item;
    const address = contract();
    store.insertAlert(makeAlert({ userId: user.id, contractId: address, severity: "critical", title: "=cmd|' /C calc'!A0" }), [ch.id]);
    store.insertAlert(makeAlert({ userId: user.id, severity: "info" }), [ch.id]);

    const all = await c.get("/api/alerts");
    assert.equal(all.data.total, 2);
    assert.equal(all.data.items[0].userId, undefined, "internal fields are hidden");
    assert.equal(all.data.items[0].deliveries[0].status, "pending");
    assert.equal((await c.get(`/api/alerts?severity=critical&contract=${address}`)).data.total, 1);

    const detail = await c.get(`/api/alerts/${all.data.items[0].id}`);
    assert.match(detail.data.links.tx, /stellar\.expert\/explorer\/testnet\/tx\//);

    const res = await fetch(base + "/api/alerts.csv", { headers: { cookie: c.cookie } });
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM for Excel");
    const csv = new TextDecoder().decode(bytes);
    assert.match(res.headers.get("content-disposition")!, /nobetci-uyarilar-/);
    assert.ok(csv.split("\r\n")[0]!.includes(";"), "Turkish CSV uses semicolons");
    assert.ok(csv.includes("'=cmd"), "formula injection is neutralised");

    await c.patch("/api/me", { locale: "en" });
    const en = await fetch(base + "/api/alerts.csv", { headers: { cookie: c.cookie } });
    assert.match(en.headers.get("content-disposition")!, /nobetci-alerts-/);

    store.markFailed(store.dueDeliveries(ch.id, Date.now() + 1e9, 10)[0]!.id, 12, "down");
    const retry = await c.post("/api/deliveries/retry", { channelId: ch.id });
    assert.equal(retry.data.requeued, 1);
  });

  it("password change signs out other sessions; account deletion needs the password", async () => {
    const a = new Client(base);
    await a.register("pw@example.com");
    const b = new Client(base);
    await b.post("/api/auth/login", { email: "pw@example.com", password: PASSWORD });
    const wrong = await a.post("/api/me/password", { currentPassword: "nope-nope-nope", newPassword: "another-password-1" });
    assert.equal(wrong.data.field, "currentPassword");
    const changed = await a.post("/api/me/password", { currentPassword: PASSWORD, newPassword: "another-password-1" });
    assert.equal(changed.data.otherSessionsClosed, 1);
    assert.equal((await b.get("/api/me")).status, 401);
    assert.equal((await a.get("/api/me")).status, 200);
    const [notice] = mailsTo("pw@example.com");
    assert.equal(notice?.subject, "Your Nöbetçi password was changed");
    assert.match(notice!.text, /\/forgot-password/);

    assert.equal((await a.post("/api/me/delete", { password: PASSWORD })).status, 400);
    assert.equal((await a.post("/api/me/delete", { password: "another-password-1" })).status, 200);
    assert.equal((await a.get("/api/me")).status, 401);
    assert.equal(store.userByEmail("pw@example.com"), null);
  });

  it("password reset by email: one-time link, signs out other sessions, no account enumeration", async () => {
    const email = "reset@example.com";
    const userId = store.createUser({ email, name: "Reset", passwordHash: await hashPassword(PASSWORD), locale: "tr" })!;
    const other = new Client(base);
    assert.equal((await other.post("/api/auth/login", { email, password: PASSWORD })).status, 200);

    const c = new Client(base);
    assert.equal((await c.post("/api/auth/forgot", { email: "nobody@example.com" })).status, 200, "same answer for unknown accounts");
    assert.equal(mailsTo("nobody@example.com").length, 0);
    assert.equal((await c.post("/api/auth/forgot", { email: "nope" })).data.field, "email");

    const tokenOf = (m: MailMessage) => new URL(m.text.match(/http\S+reset-password\S+/)![0]).searchParams.get("token")!;
    assert.equal((await c.post("/api/auth/forgot", { email: "RESET@example.com" })).status, 200);
    const [first] = mailsTo(email);
    assert.equal(first?.subject, "Nöbetçi parola sıfırlama", "mail is in the account's language");
    assert.ok(first!.text.startsWith("Merhaba Reset,"));
    assert.ok(first!.html.includes(`href="http://localhost:8787/reset-password?token=${tokenOf(first!)}"`));
    assert.equal(store.passwordResetUser("x".repeat(64)), null, "only the hash is stored");

    // A new request replaces the earlier link.
    await c.post("/api/auth/forgot", { email });
    const second = mailsTo(email)[1]!;
    assert.equal((await c.post("/api/auth/reset/check", { token: tokenOf(first!) })).status, 400);
    assert.equal((await c.post("/api/auth/reset/check", { token: tokenOf(second) })).status, 200);
    assert.equal((await c.post("/api/auth/reset/check", { token: "bad" })).data.field, "token");

    const short = await c.post("/api/auth/reset", { token: tokenOf(second), password: "short" });
    assert.equal(short.data.field, "password");
    const done = await c.post("/api/auth/reset", { token: tokenOf(second), password: "brand-new-password" });
    assert.equal(done.status, 200);
    assert.equal(done.data.user.id, userId);
    assert.equal((await c.get("/api/me")).status, 200, "signed in after reset");
    assert.equal((await other.get("/api/me")).status, 401, "other sessions closed");
    assert.equal(mailsTo(email)[2]?.subject, "Nöbetçi parolanız değiştirildi");
    assert.equal((await c.post("/api/auth/reset", { token: tokenOf(second), password: "another-new-password" })).status, 400, "link works once");
    assert.equal((await new Client(base).post("/api/auth/login", { email, password: PASSWORD })).status, 401);
    assert.equal((await new Client(base).post("/api/auth/login", { email, password: "brand-new-password" })).status, 200);

    // Three emails per address per hour; further requests get the same answer but send nothing.
    await c.post("/api/auth/forgot", { email });
    const before = mailsTo(email).length;
    assert.equal((await c.post("/api/auth/forgot", { email })).status, 200);
    assert.equal(mailsTo(email).length, before);
  });

  it("rate limits sign-ups and repeated failed sign-ins", async () => {
    const c = new Client(base);
    // Earlier tests in this suite already created 10 accounts from this address.
    const signup = await c.post("/api/auth/register", { name: "x", email: "limit@example.com", acceptTerms: true, password: PASSWORD });
    assert.equal(signup.status, 429);
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await c.post("/api/auth/login", { email: "alice@example.com", password: "wrong-password" })).status;
    assert.equal(last, 429);
    const blocked = await c.post("/api/auth/login", { email: "alice@example.com", password: PASSWORD });
    assert.equal(blocked.status, 429, "even the right password waits until the window passes");
  });
});
