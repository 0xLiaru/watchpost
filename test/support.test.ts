import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import type { MailMessage } from "../src/mailer.ts";
import { Outbox } from "../src/notify/index.ts";
import { startServer } from "../src/server.ts";
import { loadSettings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { createClaudeResponder, supportMessages, supportSystemPrompt, type SupportAnswer, type SupportRequest, type SupportResponder } from "../src/support-ai.ts";
import type { WatcherStatus } from "../src/watcher.ts";
import { account, silentLog, spyFactory, testSettings } from "./helpers.ts";

describe("support settings and prompt", () => {
  it("uses the free FAQ assistant unless an API key is set", () => {
    assert.equal(loadSettings({}).support.mode, "faq");
    assert.equal(loadSettings({ ANTHROPIC_API_KEY: "test" }).support.mode, "claude");
    assert.equal(loadSettings({ ANTHROPIC_API_KEY: "test", SUPPORT_ASSISTANT: "faq" }).support.mode, "faq");
    assert.equal(loadSettings({ SUPPORT_ASSISTANT: "off" }).support.mode, "off");
    assert.throws(() => loadSettings({ SUPPORT_ASSISTANT: "gpt" }));
    const s = loadSettings({});
    assert.equal(s.support.model, "claude-opus-5-5");
    assert.equal(s.support.effort, "medium");
    assert.equal(s.support.aiDailyLimit, 30);
    assert.throws(() => loadSettings({ SUPPORT_AI_EFFORT: "max" }));
  });

  it("puts prices from the settings into the system prompt", () => {
    const billing = loadSettings({ PAYMENT_ADDRESS: account(), PRICE_MONTHLY: "25" });
    const p = supportSystemPrompt(billing);
    assert.match(p, /Monthly Pro \(25 USDC/);
    assert.match(p, /3-day free trial/);
    assert.match(supportSystemPrompt(loadSettings({})), /no paid plans/);
  });

  it("maps the ticket history to alternating turns with the account summary on the last message", () => {
    const req: SupportRequest = {
      locale: "tr",
      subject: "Ödeme",
      category: "billing",
      account: "Plan status: trial",
      history: [
        { author: "user", body: "Merhaba" },
        { author: "user", body: "Ödedim" },
        { author: "ai", body: "Memo'yu kontrol edin" },
        { author: "admin", body: "Ödemenizi işledik" },
        { author: "user", body: "Teşekkürler" },
      ],
    };
    const m = supportMessages(req);
    assert.deepEqual(m.map((x) => x.role), ["user", "assistant", "user"]);
    assert.match(m[0]!.content as string, /^Ticket language: tr\nCategory: billing\nSubject: Ödeme/);
    assert.match(m[0]!.content as string, /<customer_message>\nMerhaba\n<\/customer_message>[\s\S]*Ödedim/);
    assert.match(m[1]!.content as string, /\[Reply from the Nöbetçi team\]\nÖdemenizi işledik/);
    assert.match(m[2]!.content as string, /^<account_summary>\nPlan status: trial\n<\/account_summary>/);
    assert.doesNotMatch(m[0]!.content as string, /account_summary/);
  });
});

describe("Claude responder", () => {
  const settings = testSettings();
  const req: SupportRequest = { locale: "en", subject: "Hi", category: "other", account: "x", history: [{ author: "user", body: "How do I add Telegram?" }] };
  const fake = (response: object) => {
    const calls: Record<string, unknown>[] = [];
    const client = { beta: { messages: { create: async (p: Record<string, unknown>) => (calls.push(p), response) } } };
    return { calls, responder: createClaudeResponder({ settings, log: silentLog, model: "claude-opus-5-5", effort: "medium", client: client as never }) };
  };

  it("sends structured-output requests with refusal fallbacks and parses the answer", async () => {
    const { calls, responder } = fake({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify({ reply: "Open Notifications and pick Telegram.", needs_human: false, reason: "" }) }],
    });
    assert.deepEqual(await responder(req), { reply: "Open Notifications and pick Telegram.", needsHuman: false, reason: "" });
    const p = calls[0]!;
    assert.equal(p.model, "claude-opus-5-5");
    assert.equal(p.fallbacks, "default");
    assert.deepEqual(p.betas, ["server-side-fallback-2026-07-01"]);
    const oc = p.output_config as { effort: string; format: { type: string } };
    assert.equal(oc.effort, "medium");
    assert.equal(oc.format.type, "json_schema");
    assert.equal("thinking" in p, false);
  });

  it("hands over on refusal, empty replies and broken output", async () => {
    assert.equal((await fake({ stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] }).responder(req)).needsHuman, true);
    assert.equal((await fake({ stop_reason: "end_turn", content: [{ type: "text", text: '{"reply":"","needs_human":false,"reason":""}' }] }).responder(req)).needsHuman, true);
    await assert.rejects(fake({ stop_reason: "end_turn", content: [{ type: "text", text: "not json" }] }).responder(req));
    await assert.rejects(fake({ stop_reason: "max_tokens", content: [] }).responder(req));
  });
});

async function setup(opts: { support?: SupportResponder | null; aiDailyLimit?: number } = {}) {
  const store = new Store(":memory:");
  const base = testSettings({ port: 0, adminEmails: ["boss@example.com"], requireEmailVerification: false });
  const settings = { ...base, support: { ...base.support, mode: (opts.support ? "claude" : "off") as "claude" | "off", aiDailyLimit: opts.aiDailyLimit ?? 30 } };
  const mails: MailMessage[] = [];
  const status = { startedAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString() } as WatcherStatus;
  const server = await startServer({
    settings,
    store,
    outbox: new Outbox(store, spyFactory().factory, silentLog),
    watcher: { status, markRulesChanged() {} },
    telegram: null,
    mailer: { send: async (m) => void mails.push(m) },
    payments: null,
    support: opts.support ?? null,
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
  const signup = async (email: string, locale = "en") => {
    const c = client();
    const r = await c("POST", "/api/auth/register", { name: email.split("@")[0], email, acceptTerms: true, password: "correct-horse-battery", locale });
    assert.equal(r.status, 201);
    return c;
  };
  /** Arka plandaki yapay zekâ yanıtını bekler. */
  const settled = async (c: ReturnType<typeof client>, id: number) => {
    for (let i = 0; i < 100; i++) {
      const r = await c("GET", `/api/support/tickets/${id}`);
      if (r.data.ticket.status !== "pending_ai") return r.data.ticket;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("AI reply never arrived");
  };
  return { store, server, mails, client, signup, settled };
}

describe("support API", () => {
  it("AI answers first, hands over when needed, then the team takes over", async () => {
    const seen: SupportRequest[] = [];
    const answers: SupportAnswer[] = [
      { reply: "Open Notifications, choose Telegram and press Connect.", needsHuman: false, reason: "" },
      { reply: "I've passed this to the team; they'll email you.", needsHuman: true, reason: "Payment sent without memo" },
    ];
    const t = await setup({ support: async (req) => (seen.push(req), answers.shift()!) });
    try {
      const boss = await t.signup("boss@example.com");
      const user = await t.signup("user@example.com", "tr");
      const other = await t.signup("other@example.com");

      assert.equal((await user("POST", "/api/support/tickets", { category: "nope", subject: "Hello", message: "x" })).data.field, "category");
      assert.equal((await user("POST", "/api/support/tickets", { category: "technical", subject: "Hi", message: "x" })).data.field, "subject");
      assert.equal((await user("POST", "/api/support/tickets", { category: "technical", subject: "Hello", message: " " })).data.field, "message");

      const created = await user("POST", "/api/support/tickets", { category: "technical", subject: "Telegram", message: "How do I connect Telegram?" });
      assert.equal(created.status, 201);
      const id = created.data.ticket.id;
      let tk = await t.settled(user, id);
      assert.equal(tk.status, "answered");
      assert.deepEqual(tk.messages.map((m: { author: string }) => m.author), ["user", "ai"]);
      assert.equal(seen[0]!.locale, "tr");
      assert.match(seen[0]!.account, /Contracts: 0 of 25/);
      assert.match(seen[0]!.account, /Notification channels: 0/);
      assert.equal(seen[0]!.account.includes("other@example.com"), false);

      // Others cannot read it; the list shows it.
      assert.equal((await other("GET", `/api/support/tickets/${id}`)).status, 404);
      assert.equal((await other("POST", `/api/support/tickets/${id}/messages`, { message: "hi" })).status, 404);
      assert.equal((await user("GET", "/api/support")).data.tickets.length, 1);
      assert.equal((await user("GET", "/api/support")).data.aiEnabled, true);

      // Second message: the AI hands over; admins get an email.
      await user("POST", `/api/support/tickets/${id}/messages`, { message: "I paid but forgot the memo" });
      tk = await t.settled(user, id);
      assert.equal(tk.status, "needs_human");
      assert.equal(tk.handoff, undefined); // internal reason is not shown to the customer
      const handoffMail = t.mails.find((m) => m.to === "boss@example.com");
      assert.ok(handoffMail);
      assert.match(handoffMail.text, /Payment sent without memo/);
      assert.match(handoffMail.text, new RegExp(`/admin\\?ticket=${id}`));

      // After hand-over the AI is not called again.
      await user("POST", `/api/support/tickets/${id}/messages`, { message: "Any news?" });
      assert.equal(seen.length, 2);
      assert.equal((await user("GET", `/api/support/tickets/${id}`)).data.ticket.status, "needs_human");

      // Admin inbox.
      assert.equal((await user("GET", "/api/admin/support")).status, 403);
      const inbox = await boss("GET", "/api/admin/support");
      assert.equal(inbox.data.counts.needs_human, 1);
      assert.equal(inbox.data.items[0].user.email, "user@example.com");
      const detail = await boss("GET", `/api/admin/support/${id}`);
      assert.equal(detail.data.ticket.handoff, "Payment sent without memo");
      assert.match(detail.data.account, /Plan status/);
      assert.equal((await boss("GET", "/api/admin/overview")).data.supportWaiting, 1);

      const before = t.mails.length;
      const reply = await boss("POST", `/api/admin/support/${id}/reply`, { message: "Applied your payment by hand." });
      assert.equal(reply.data.ticket.status, "answered");
      const userMail = t.mails.slice(before).find((m) => m.to === "user@example.com")!;
      assert.match(userMail.subject, new RegExp(`#${id}`));
      assert.match(userMail.text, /Applied your payment by hand/);
      tk = (await user("GET", `/api/support/tickets/${id}`)).data.ticket;
      assert.equal(tk.messages.at(-1).author, "admin");
      assert.equal(tk.messages.at(-1).authorEmail, undefined);

      // The customer's next message goes to the team, not the AI.
      await user("POST", `/api/support/tickets/${id}/messages`, { message: "Thanks!" });
      assert.equal(seen.length, 2);
      await user("POST", `/api/support/tickets/${id}/close`);
      assert.equal((await user("GET", `/api/support/tickets/${id}`)).data.ticket.status, "closed");
    } finally {
      t.server.close();
    }
  });

  it("without AI, tickets go straight to the team; escalation and AI errors hand over too", async () => {
    const t = await setup();
    try {
      await t.signup("boss@example.com");
      const user = await t.signup("user@example.com");
      const r = await user("POST", "/api/support/tickets", { category: "account", subject: "Delete data", message: "Please delete my data" });
      assert.equal(r.data.ticket.status, "needs_human");
      assert.equal((await user("GET", "/api/support")).data.aiEnabled, false);
      assert.ok(t.mails.some((m) => m.to === "boss@example.com"));
    } finally {
      t.server.close();
    }

    const failing = await setup({ support: async () => Promise.reject(new Error("overloaded")) });
    try {
      const user = await failing.signup("user@example.com");
      const id = (await user("POST", "/api/support/tickets", { category: "other", subject: "Question", message: "Hello?" })).data.ticket.id;
      const tk = await failing.settled(user, id);
      assert.equal(tk.status, "needs_human");
      assert.equal(tk.messages.at(-1).author, "system");
      assert.match(tk.messages.at(-1).body, /support team/);
    } finally {
      failing.server.close();
    }

    let calls = 0;
    const ok = await setup({ support: async () => (calls++, { reply: "Hi", needsHuman: false, reason: "" }), aiDailyLimit: 1 });
    try {
      const user = await ok.signup("user@example.com");
      const id = (await user("POST", "/api/support/tickets", { category: "other", subject: "Question", message: "Hello?" })).data.ticket.id;
      await ok.settled(user, id);
      // Daily AI limit reached: the next message goes to the team.
      await user("POST", `/api/support/tickets/${id}/messages`, { message: "And another thing" });
      assert.equal((await user("GET", `/api/support/tickets/${id}`)).data.ticket.status, "needs_human");
      assert.equal(calls, 1);
      // Asking for a person on a fresh ticket.
      const id2 = (await user("POST", "/api/support/tickets", { category: "other", subject: "Second", message: "Hi" })).data.ticket.id;
      const esc = await user("POST", `/api/support/tickets/${id2}/escalate`);
      assert.equal(esc.data.ticket.status, "needs_human");
      assert.equal(esc.data.ticket.aiPaused, true);
    } finally {
      ok.server.close();
    }
  });
});
