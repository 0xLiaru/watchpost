import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { Outbox } from "../src/notify/index.ts";
import { startServer } from "../src/server.ts";
import { loadSettings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { SupportAnswer, SupportRequest, SupportTurn } from "../src/support-ai.ts";
import { createFaqResponder, faqList, matchFaq, normalize, type SupportFacts } from "../src/support-faq.ts";
import type { WatcherStatus } from "../src/watcher.ts";
import { account, silentLog, spyFactory, testSettings } from "./helpers.ts";

const facts = (over: Partial<SupportFacts> = {}): SupportFacts => ({
  billingEnabled: true,
  status: "trial",
  accessUntil: "2026-12-07T10:00:00.000Z",
  trialDays: 3,
  prices: { monthly: "19", yearly: "190", asset: "USDC" },
  openInvoice: null,
  contracts: 1,
  maxContracts: 25,
  maxRules: 20,
  channels: 1,
  maxChannels: 10,
  failingChannels: [],
  telegramBot: true,
  serviceHealthy: true,
  ...over,
});

const ask = (body: string, f: SupportFacts | undefined = facts(), locale: "tr" | "en" = "tr", earlier: SupportTurn[] = []): Promise<SupportAnswer> => {
  const req: SupportRequest = { locale, subject: "Soru", category: "other", account: "", facts: f, history: [...earlier, { author: "user", body }] };
  return createFaqResponder()(req);
};

describe("FAQ assistant", () => {
  it("normalizes Turkish text", () => {
    assert.equal(normalize("Şifremi UNUTTUM, ödeme yaptım!"), "sifremi unuttum odeme yaptim");
    assert.equal(normalize("İade"), "iade");
  });

  it("matches common questions in Turkish and English", () => {
    const top = (q: string) => matchFaq(q)[0]?.id;
    assert.equal(top("Telegram bildirimlerini nasıl bağlarım?"), "telegram");
    assert.equal(top("How do I connect Telegram?"), "telegram");
    assert.equal(top("Telegram bildirimi gelmiyor"), "no_alerts");
    assert.equal(top("nasıl ödeme yaparım usdc ile"), "how_to_pay");
    assert.equal(top("I paid but my plan is not active"), "paid_issue");
    assert.equal(top("şifremi unuttum"), "password");
    assert.equal(top("hesabımı silmek istiyorum"), "delete_account");
    assert.equal(top("büyük transfer kuralının eşiğini nasıl değiştiririm"), "rules");
    assert.equal(top("can I export alerts to csv"), "export");
    assert.deepEqual(matchFaq("merhaba"), []);
  });

  it("fills answers from the account: open memo, partial payment, failing channels", async () => {
    const inv = { memo: "NB-ABCD2345", amount: "19", due: "19", received: "0", asset: "USDC", address: account() };
    const pay = await ask("Nasıl ödeme yaparım?", facts({ openInvoice: inv }));
    assert.equal(pay.needsHuman, false);
    assert.match(pay.reply, /NB-ABCD2345/);
    assert.match(pay.reply, /Bir insanla görüşmek istiyorum/);

    const partial = await ask("Ödeme yaptım ama aktif olmadı", facts({ openInvoice: { ...inv, received: "4.5", due: "14.5" } }));
    assert.equal(partial.needsHuman, false);
    assert.match(partial.reply, /14\.5 USDC eksik/);

    const unmatched = await ask("Ödeme yaptım ama memo yazmayı unuttum", facts());
    assert.equal(unmatched.needsHuman, true);
    assert.match(unmatched.reason, /no matching payment/);

    const active = await ask("I paid but it's not active", facts({ status: "active", accessUntil: "2027-01-05T00:00:00.000Z" }), "en");
    assert.equal(active.needsHuman, false);
    assert.match(active.reply, /active until 2027-01-05 00:00 UTC/);

    const failing = await ask("Bildirim gelmiyor", facts({ failingChannels: [{ name: "ops-discord", lastError: "HTTP 404" }] }));
    assert.match(failing.reply, /"ops-discord".*HTTP 404/);
    const empty = await ask("I'm not receiving alerts", facts({ contracts: 0, channels: 0 }), "en");
    assert.match(empty.reply, /don't monitor any contract/);
    assert.match(empty.reply, /no notification channel/);
  });

  it("hands over for refunds, people, unknown questions, repeats and secret keys", async () => {
    assert.equal((await ask("İade istiyorum")).needsHuman, true);
    assert.equal((await ask("Bir insanla görüşmek istiyorum lütfen")).needsHuman, true);
    const unknown = await ask("Merhaba, bir sorum var");
    assert.equal(unknown.needsHuman, true);
    assert.equal(unknown.reason, "No FAQ answer matched");

    const first = await ask("Telegram'ı nasıl bağlarım?");
    const again = await ask("Telegram yine bağlanmadı", facts(), "tr", [
      { author: "user", body: "Telegram'ı nasıl bağlarım?" },
      { author: "ai", body: first.reply },
    ]);
    assert.equal(again.needsHuman, true);
    assert.match(again.reason, /did not solve/);

    const thanks = await ask("Teşekkürler, oldu", facts(), "tr", [{ author: "user", body: "x" }, { author: "ai", body: first.reply }]);
    assert.equal(thanks.needsHuman, false);
    assert.match(thanks.reply, /Rica ederiz/);

    const secret = await ask(`Anahtarım S${"A".repeat(55)} çalışmıyor`);
    assert.equal(secret.needsHuman, true);
    assert.match(secret.reply, /ele geçirilmiş/);
  });

  it("lists the FAQ without internal-only topics", () => {
    const list = faqList("en", facts());
    assert.ok(list.length >= 10);
    assert.equal(list.some((q) => q.id === "refund" || q.id === "paid_issue"), false);
    assert.ok(list.every((q) => q.question && q.answer));
  });
});

describe("FAQ assistant through the API", () => {
  it("answers instantly with the user's own memo and offers the FAQ list", async () => {
    const store = new Store(":memory:");
    const billing = loadSettings({ PAYMENT_ADDRESS: account(), HORIZON_URL: "https://horizon.test" }).billing;
    const settings = testSettings({ port: 0, billing });
    const status = { startedAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString() } as WatcherStatus;
    const server = await startServer({
      settings,
      store,
      outbox: new Outbox(store, spyFactory().factory, silentLog),
      watcher: { status, markRulesChanged() {} },
      telegram: null,
      mailer: null,
      payments: { status: { lastCheckAt: null, lastError: null }, poll: async () => 0 },
      support: createFaqResponder(),
      supportMode: "faq",
      log: silentLog,
      version: "test",
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let cookie = "";
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, { method, headers: { cookie, "x-nobetci-request": "1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0]!;
      return (await res.json()) as any;
    };
    try {
      await call("POST", "/api/auth/register", { name: "Ayşe", email: "ayse@example.com", acceptTerms: true, password: "correct-horse-battery", locale: "tr" });
      const inv = (await call("POST", "/api/billing/invoices", { plan: "monthly" })).invoice;
      const meta = await call("GET", "/api/support");
      assert.equal(meta.assistant, "faq");
      assert.ok(meta.faq.some((q: { question: string }) => /Telegram/.test(q.question)));
      // Telegram bot is not configured in this server, so the FAQ says so.
      assert.match(meta.faq.find((q: { id: string }) => q.id === "telegram").answer, /henüz kurulmamış/);

      const created = await call("POST", "/api/support/tickets", { category: "billing", subject: "Ödeme", message: "Nasıl ödeme yaparım?" });
      let tk = created.ticket;
      for (let i = 0; i < 50 && tk.status === "pending_ai"; i++) {
        await new Promise((r) => setTimeout(r, 10));
        tk = (await call("GET", `/api/support/tickets/${tk.id}`)).ticket;
      }
      assert.equal(tk.status, "answered");
      assert.match(tk.messages[1].body, new RegExp(inv.memo));
      assert.equal((await call("GET", "/api/meta")).supportAssistant, "faq");
    } finally {
      server.close();
    }
  });
});
