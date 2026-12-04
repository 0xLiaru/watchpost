import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import type { MailMessage } from "../src/mailer.ts";
import { EmailNotifier, Outbox, renderEmail } from "../src/notify/index.ts";
import { startServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { Alert } from "../src/types.ts";
import type { WatcherStatus } from "../src/watcher.ts";
import { silentLog, spyFactory, testSettings } from "./helpers.ts";

async function setup(opts: { mailer?: boolean } = {}) {
  const store = new Store(":memory:");
  const settings = testSettings({ port: 0, allowPrivateWebhooks: true, adminEmails: ["boss@example.com"], publicUrl: "https://app.test" });
  const mails: MailMessage[] = [];
  const status = { startedAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString() } as WatcherStatus;
  const server = await startServer({
    settings,
    store,
    outbox: new Outbox(store, spyFactory().factory, silentLog),
    watcher: { status, markRulesChanged() {} },
    telegram: null,
    mailer: opts.mailer === false ? null : { send: async (m) => void mails.push(m) },
    payments: null,
    log: silentLog,
    version: "test",
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = () => {
    let cookie = "";
    return async (method: string, path: string, body?: unknown) => {
      const res = await fetch(url + path, {
        method,
        headers: { cookie, "x-nobetci-request": "1", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0]!;
      return { status: res.status, data: (await res.json()) as any };
    };
  };
  const flush = () => new Promise((r) => setTimeout(r, 20));
  return { store, server, mails, client, flush, url };
}

const reg = (email: string, extra: Record<string, unknown> = {}) => ({ name: email.split("@")[0], email, password: "correct-horse-battery", locale: "en", acceptTerms: true, ...extra });

describe("sign-up: terms and email verification", () => {
  it("requires accepting the terms", async () => {
    const t = await setup();
    try {
      const c = t.client();
      const r = await c("POST", "/api/auth/register", reg("a@example.com", { acceptTerms: false }));
      assert.equal(r.status, 400);
      assert.equal(r.data.field, "acceptTerms");
      assert.equal((await c("POST", "/api/auth/register", reg("a@example.com"))).status, 201);
      assert.ok(t.store.userByEmail("a@example.com")!);
    } finally {
      t.server.close();
    }
  });

  it("blocks monitoring until the emailed link is opened, then unlocks it", async () => {
    const t = await setup();
    try {
      const c = t.client();
      const r = await c("POST", "/api/auth/register", reg("v@example.com"));
      assert.equal(r.data.user.emailVerified, false);
      await t.flush();
      const mail = t.mails.find((m) => m.to === "v@example.com")!;
      const token = /verify-email\?token=([\w-]+)/.exec(mail.text)?.[1];
      assert.ok(token, "verification link in the email");

      const blocked = await c("POST", "/api/channels", { type: "webhook", config: { url: "https://example.com/hook" } });
      assert.equal(blocked.status, 403);

      assert.equal((await c("POST", "/api/auth/verify", { token: "x".repeat(30) })).status, 400);
      const ok = await c("POST", "/api/auth/verify", { token });
      assert.equal(ok.status, 200);
      assert.equal(ok.data.user.emailVerified, true);
      // One-time link.
      assert.equal((await c("POST", "/api/auth/verify", { token })).status, 400);
      assert.equal((await c("POST", "/api/channels", { type: "webhook", config: { url: "https://example.com/hook" } })).status, 201);
      assert.equal((await c("POST", "/api/auth/verify/resend")).data.alreadyVerified, true);
    } finally {
      t.server.close();
    }
  });

  it("without email sending, accounts are usable right away", async () => {
    const t = await setup({ mailer: false });
    try {
      const c = t.client();
      const r = await c("POST", "/api/auth/register", reg("n@example.com"));
      assert.equal(r.data.user.emailVerified, true);
      assert.equal((await c("POST", "/api/channels", { type: "webhook", config: { url: "https://example.com/hook" } })).status, 201);
      // The email channel needs email sending.
      const email = await c("POST", "/api/channels", { type: "email" });
      assert.equal(email.status, 400);
      assert.equal(email.data.field, "type");
    } finally {
      t.server.close();
    }
  });
});

describe("contact form", () => {
  it("stores the message, emails admins with reply-to, ignores bots and lists for admins", async () => {
    const t = await setup();
    try {
      const anon = t.client();
      const bad = await anon("POST", "/api/contact", { name: "", email: "x", message: "hi" });
      assert.equal(bad.status, 400);
      const bot = await anon("POST", "/api/contact", { name: "Bot", email: "bot@example.com", message: "Buy cheap things now!!", website: "http://spam" });
      assert.equal(bot.status, 200);
      const ok = await anon("POST", "/api/contact", { name: "Deniz", email: "Deniz@Example.com", topic: "sales", message: "Do you offer a team plan?" });
      assert.equal(ok.status, 200);
      await t.flush();
      const mail = t.mails.find((m) => m.to === "boss@example.com")!;
      assert.equal(mail.replyTo, "deniz@example.com");
      assert.match(mail.text, /team plan/);

      const boss = t.client();
      await boss("POST", "/api/auth/register", reg("boss@example.com"));
      const user = t.client();
      await user("POST", "/api/auth/register", reg("u@example.com"));
      assert.equal((await user("GET", "/api/admin/contact")).status, 403);
      const list = await boss("GET", "/api/admin/contact");
      assert.equal(list.data.total, 1, "the bot message was not stored");
      const m = list.data.items[0];
      assert.equal(m.topic, "sales");
      assert.equal((await boss("GET", "/api/admin/overview")).data.contactOpen, 1);
      assert.equal((await boss("POST", `/api/admin/contact/${m.id}`, { handled: true })).status, 200);
      assert.equal((await boss("GET", "/api/admin/contact")).data.total, 0);
      assert.equal((await boss("GET", "/api/admin/contact?filter=all")).data.total, 1);
    } finally {
      t.server.close();
    }
  });

  it("is rate limited per address", async () => {
    const t = await setup();
    try {
      const c = t.client();
      const send = () => c("POST", "/api/contact", { name: "A", email: "a@example.com", message: "A message long enough." });
      for (let i = 0; i < 5; i++) assert.equal((await send()).status, 200);
      assert.equal((await send()).status, 429);
    } finally {
      t.server.close();
    }
  });
});

describe("email alert channel", () => {
  const alert: Alert = {
    userId: 1,
    source: "rule",
    ruleKey: "1",
    ruleId: "big",
    ruleType: "large_transfer",
    severity: "critical",
    contractId: "C".padEnd(56, "A"),
    contractName: "Vault",
    title: "Large transfer",
    detail: "1,000,000 USDC moved",
    fields: [{ label: "Amount", value: "1,000,000 USDC" }],
    txHash: "ab".repeat(32),
    ledger: 123,
    eventId: "e1",
    at: new Date("2026-12-04T10:00:00Z"),
  };

  it("renders a readable alert email", async () => {
    const sent: MailMessage[] = [];
    const o = { network: "testnet" as const, locale: "en" as const, mailer: { send: async (m: MailMessage) => void sent.push(m) }, to: "me@example.com", appUrl: "https://app.test" };
    const m = renderEmail(alert, o);
    assert.match(m.subject, /^\[CRITICAL\] Large transfer · Vault/);
    assert.match(m.text, /Amount: 1,000,000 USDC/);
    assert.match(m.html, /stellar\.expert/);
    const n = new EmailNotifier(o);
    await n.sendDigest([alert, { ...alert, eventId: "e2" }]);
    assert.equal(sent[0]!.to, "me@example.com");
    assert.match(sent[0]!.text, /app\.test\/alerts/);
  });

  it("only sends to the account's own verified address", async () => {
    const t = await setup();
    try {
      const c = t.client();
      await c("POST", "/api/auth/register", reg("me@example.com"));
      await t.flush();
      const unverified = await c("POST", "/api/channels", { type: "email", config: { to: "victim@example.com" } });
      assert.equal(unverified.status, 403);
      const token = /token=([\w-]+)/.exec(t.mails[0]!.text)![1];
      await c("POST", "/api/auth/verify", { token });
      const r = await c("POST", "/api/channels", { type: "email", config: { to: "victim@example.com" } });
      assert.equal(r.status, 201);
      assert.equal(r.data.item.config.target, "me@example.com");
      assert.equal((await c("GET", "/api/meta")).data.emailAlerts, true);
    } finally {
      t.server.close();
    }
  });
});
