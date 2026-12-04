import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { BillingReminders, PaymentWatcher, billingStatus, fromStroops, sep7PayUri, toStroops } from "../src/billing.ts";
import type { MailMessage } from "../src/mailer.ts";
import { Outbox } from "../src/notify/index.ts";
import { starterRules } from "../src/rule-schema.ts";
import { startServer } from "../src/server.ts";
import { SettingsError, loadSettings, type BillingSettings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { WatcherStatus } from "../src/watcher.ts";
import { account, contract, seedUser, silentLog, spyFactory, testSettings } from "./helpers.ts";

const DAY = 86_400_000;
const PAY_TO = account();
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

function billingSettings(): BillingSettings {
  return loadSettings({ PAYMENT_ADDRESS: PAY_TO, HORIZON_URL: "https://horizon.test" }).billing;
}

const invoiceInput = (plan = "monthly", amount = "19") => ({
  plan,
  days: plan === "yearly" ? 365 : 30,
  amount,
  amountStroops: toStroops(amount),
  assetCode: "USDC",
  assetIssuer: ISSUER,
  destination: PAY_TO,
});

let op = 0;
const payment = (memo: string | null, amount: string) => ({
  opId: String(++op),
  txHash: `tx${op}`,
  from: account(),
  amountStroops: toStroops(amount),
  memo,
  paidAt: "2026-12-04T12:00:00Z",
});

describe("billing amounts and status", () => {
  it("converts amounts to and from stroops without floating point errors", () => {
    assert.equal(toStroops("19"), 190_000_000);
    assert.equal(toStroops("0.1"), 1_000_000);
    assert.equal(toStroops("190.0000001"), 1_900_000_001);
    assert.equal(fromStroops(190_000_000), "19");
    assert.equal(fromStroops(195_000_000), "19.5");
    assert.equal(fromStroops(1), "0.0000001");
    assert.throws(() => toStroops("1.12345678"));
    assert.throws(() => toStroops("-1"));
  });

  it("derives the status from trial and paid dates", () => {
    const now = 1_000 * DAY;
    assert.equal(billingStatus({ trialEndsAt: now + 1, paidUntil: null }, true, now), "trial");
    assert.equal(billingStatus({ trialEndsAt: now - 1, paidUntil: null }, true, now), "expired");
    assert.equal(billingStatus({ trialEndsAt: now - 1, paidUntil: now + 1 }, true, now), "active");
    assert.equal(billingStatus({ trialEndsAt: 0, paidUntil: null }, false, now), "unlimited");
  });

  it("builds a SEP-7 link with amount, asset and memo", () => {
    const u = new URL(sep7PayUri(billingSettings(), "19", "NB-ABCDEFGH").replace("web+stellar:", "https://x/"));
    assert.equal(u.searchParams.get("destination"), PAY_TO);
    assert.equal(u.searchParams.get("amount"), "19");
    assert.equal(u.searchParams.get("asset_code"), "USDC");
    assert.equal(u.searchParams.get("asset_issuer"), ISSUER);
    assert.equal(u.searchParams.get("memo"), "NB-ABCDEFGH");
    assert.equal(u.searchParams.get("network_passphrase"), "Test SDF Network ; September 2015");
  });

  it("reads billing settings and rejects bad values", () => {
    assert.equal(loadSettings({}).billing.enabled, false);
    const b = billingSettings();
    assert.equal(b.enabled, true);
    assert.equal(b.trialDays, 3);
    assert.deepEqual(b.plans, { monthly: { price: "19", days: 30 }, yearly: { price: "190", days: 365 } });
    assert.equal(b.assetIssuer, ISSUER, "Circle testnet USDC by default");
    assert.equal(loadSettings({ NOBETCI_NETWORK: "mainnet", RPC_URL: "https://rpc.example.com" }).billing.assetIssuer, "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
    assert.throws(() => loadSettings({ PAYMENT_ADDRESS: "GABC" }), SettingsError);
    assert.throws(() => loadSettings({ PRICE_MONTHLY: "0" }), SettingsError);
    assert.throws(() => loadSettings({ PRICE_MONTHLY: "1.123456789" }), SettingsError);
    assert.throws(() => loadSettings({ TRIAL_DAYS: "-1" }), SettingsError);
  });
});

describe("invoices and payments", () => {
  function setup() {
    const store = new Store(":memory:");
    const { userId } = seedUser(store, "payer@example.com");
    return { store, userId };
  }

  it("reuses the open invoice for the same plan so the memo stays the same", () => {
    const { store, userId } = setup();
    const a = store.createInvoice(userId, invoiceInput());
    const b = store.createInvoice(userId, invoiceInput());
    const yearly = store.createInvoice(userId, invoiceInput("yearly", "190"));
    assert.equal(a.id, b.id);
    assert.match(a.memo, /^NB-[2-9A-HJKMNP-Z]{8}$/);
    assert.notEqual(yearly.memo, a.memo);
    assert.ok(Buffer.byteLength(a.memo) <= 28, "fits a Stellar text memo");
  });

  it("matches by memo, adds up partial payments and extends from the end of the trial", () => {
    const { store, userId } = setup();
    const now = Date.parse("2026-12-04T12:00:00Z");
    const trialEnd = now + 2 * DAY;
    (store as any).db.prepare("UPDATE users SET trial_ends_at = ? WHERE id = ?").run(trialEnd, userId);
    const inv = store.createInvoice(userId, invoiceInput(), now);

    assert.equal(store.recordPayment(payment(null, "19"), now).kind, "unmatched");
    assert.equal(store.recordPayment(payment("NB-NOPE", "19"), now).kind, "unmatched");

    const p1 = payment(inv.memo.toLowerCase() + " ", "10");
    const partial = store.recordPayment(p1, now);
    assert.equal(partial.kind, "partial");
    assert.equal(store.recordPayment(p1, now).kind, "duplicate", "the same operation is counted once");
    assert.equal(store.userById(userId)!.paidUntil, null);

    const done = store.recordPayment(payment(inv.memo, "9"), now);
    assert.equal(done.kind, "paid");
    const user = store.userById(userId)!;
    assert.equal(user.paidUntil, trialEnd + 30 * DAY, "remaining trial days are kept");
    const paid = store.getInvoice(userId, inv.id)!;
    assert.equal(paid.status, "paid");
    assert.equal(paid.receivedStroops, toStroops("19"));
    assert.equal(store.invoicePayments(inv.id).length, 2);

    assert.equal(store.recordPayment(payment(inv.memo, "19"), now).kind, "extra", "a second payment on a paid invoice is flagged, not applied");
    assert.equal(store.userById(userId)!.paidUntil, trialEnd + 30 * DAY);

    // A renewal while still active adds to the current period.
    const next = store.createInvoice(userId, invoiceInput("yearly", "190"), now);
    store.recordPayment(payment(next.memo, "190"), now);
    assert.equal(store.userById(userId)!.paidUntil, trialEnd + 30 * DAY + 365 * DAY);
  });

  it("pauses the rules of accounts whose trial or subscription has ended", () => {
    const store = new Store(":memory:");
    const now = Date.now();
    const active = store.createUser({ email: "a@example.com", name: "a", passwordHash: "x", locale: "en", trialEndsAt: now + DAY })!;
    const expired = store.createUser({ email: "b@example.com", name: "b", passwordHash: "x", locale: "en", trialEndsAt: now - 1 })!;
    for (const u of [active, expired]) {
      const c = store.createContract(u, contract(), "C", starterRules("en").slice(0, 1));
      assert.ok(c);
    }
    assert.equal(store.activeRules().length, 2, "no filter when billing is off");
    assert.deepEqual(store.activeRules(now).map((r) => r.userId), [active]);
    assert.deepEqual(store.usersWithContracts(now).map((u) => u.id), [active]);
  });
});

describe("payment watcher", () => {
  function horizon(pages: object[][]) {
    const calls: string[] = [];
    let i = 0;
    const fakeFetch = (async (url: string) => {
      calls.push(url);
      const records = pages[i++] ?? [];
      return new Response(JSON.stringify({ _embedded: { records } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return { calls, fakeFetch };
  }

  const rec = (over: Record<string, unknown>) => ({
    id: String(++op),
    paging_token: `pt${op}`,
    type: "payment",
    transaction_successful: true,
    transaction_hash: `h${op}`,
    created_at: new Date().toISOString(),
    from: account(),
    to: PAY_TO,
    asset_type: "credit_alphanum4",
    asset_code: "USDC",
    asset_issuer: ISSUER,
    amount: "19.0000000",
    transaction: { memo_type: "none" },
    ...over,
  });

  it("credits only incoming USDC payments from the right issuer, keeps its place, and reports outcomes", async () => {
    const store = new Store(":memory:");
    const { userId } = seedUser(store, "w@example.com");
    const inv = store.createInvoice(userId, invoiceInput());
    const memo = { memo_type: "text", memo: inv.memo };
    const page = [
      rec({ transaction: memo, asset_issuer: account() }), // fake USDC
      rec({ transaction: memo, asset_type: "native", asset_code: undefined, asset_issuer: undefined }),
      rec({ transaction: memo, to: account() }), // outgoing
      rec({ transaction: memo, transaction_successful: false }),
      rec({ type: "create_account", transaction: memo }),
      rec({ transaction: memo, type: "path_payment_strict_send", amount: "19.0000000" }),
    ];
    const { calls, fakeFetch } = horizon([page]);
    const outcomes: string[] = [];
    const w = new PaymentWatcher({ billing: billingSettings(), store, log: silentLog, fetch: fakeFetch, onPayment: (o) => outcomes.push(o.kind) });
    assert.equal(await w.poll(), 1);
    assert.deepEqual(outcomes, ["paid"]);
    assert.ok(calls[0]!.startsWith(`https://horizon.test/accounts/${PAY_TO}/payments?order=asc&limit=200&join=transactions&cursor=0`));
    assert.equal(store.getState(`payments_cursor:${PAY_TO}`), page.at(-1)!.paging_token);

    // The next poll continues from the saved cursor.
    await w.poll();
    assert.ok(calls[1]!.endsWith(`cursor=${page.at(-1)!.paging_token}`));
    assert.equal(w.status.lastError, null);
  });

  it("does not miss payments between polls and ignores the account's history before the first invoice", async () => {
    // Like real Horizon: records are ordered by paging token; cursor=now would return only later ones.
    const store = new Store(":memory:");
    const { userId } = seedUser(store, "h@example.com");
    const ledger: ReturnType<typeof rec>[] = [];
    const fakeFetch = (async (url: string) => {
      const cursor = new URL(url).searchParams.get("cursor")!;
      const after = cursor === "now" ? Infinity : Number(cursor.replace("pt", ""));
      const out = ledger.filter((r) => Number(r.paging_token.replace("pt", "")) > after);
      return new Response(JSON.stringify({ _embedded: { records: out } }), { status: 200 });
    }) as unknown as typeof fetch;
    const outcomes: string[] = [];
    const w = new PaymentWatcher({ billing: billingSettings(), store, log: silentLog, fetch: fakeFetch, onPayment: (o) => outcomes.push(o.kind) });

    const old = rec({ created_at: new Date(Date.now() - 30 * DAY).toISOString(), transaction: { memo_type: "text", memo: "NB-OLDPAYMT" } });
    ledger.push(old);
    await w.poll(); // server starts before anyone has an invoice
    assert.equal(store.getState(`payments_cursor:${PAY_TO}`), old.paging_token, "cursor moves past old history");

    const inv = store.createInvoice(userId, invoiceInput());
    await w.poll(); // nothing new yet
    ledger.push(rec({ created_at: new Date().toISOString(), transaction: { memo_type: "text", memo: inv.memo } }));
    await w.poll();
    assert.deepEqual(outcomes, ["paid"]);
    assert.equal(store.getInvoice(userId, inv.id)!.status, "paid");
  });

  it("follows full pages and tolerates a payment account that does not exist yet", async () => {
    const store = new Store(":memory:");
    const full = Array.from({ length: 200 }, () => rec({}));
    const { calls, fakeFetch } = horizon([full, [rec({})]]);
    const w = new PaymentWatcher({ billing: billingSettings(), store, log: silentLog, fetch: fakeFetch });
    await w.poll();
    assert.equal(calls.length, 2);

    const missing = new PaymentWatcher({
      billing: billingSettings(),
      store,
      log: silentLog,
      fetch: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
    });
    assert.equal(await missing.poll(), 0);
    const failing = new PaymentWatcher({
      billing: billingSettings(),
      store,
      log: silentLog,
      fetch: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch,
    });
    await assert.rejects(failing.poll(), /HTTP 503/);
    assert.equal(failing.status.lastError, "Horizon HTTP 503");
  });
});

describe("billing reminders", () => {
  it("sends each reminder once, in the account's language, and pauses expired accounts", async () => {
    const store = new Store(":memory:");
    let now = Date.parse("2026-12-04T12:00:00Z");
    const id = store.createUser({ email: "r@example.com", name: "Rana", passwordHash: "x", locale: "tr", trialEndsAt: now + 2 * DAY })!;
    const mails: MailMessage[] = [];
    let expired = 0;
    const r = new BillingReminders({
      billing: billingSettings(),
      store,
      mailer: { send: async (m) => void mails.push(m) },
      publicUrl: "https://watch.example.com",
      log: silentLog,
      onExpired: () => expired++,
      now: () => now,
    });
    r.check();
    assert.equal(mails.length, 0, "more than a day left");
    now += DAY + 60_000;
    r.check();
    r.check();
    assert.deepEqual(mails.map((m) => m.subject), ["Nöbetçi deneme süreniz yarın bitiyor"]);
    assert.ok(mails[0]!.text.includes("https://watch.example.com/billing"));
    now += DAY;
    r.check();
    r.check();
    assert.equal(mails.at(-1)!.subject, "Nöbetçi izlemeniz duraklatıldı");
    assert.equal(expired, 1);

    // After paying, the next reminder is about renewal, three days before the end.
    const inv = store.createInvoice(id, invoiceInput(), now);
    store.recordPayment(payment(inv.memo, "19"), now);
    now += 28 * DAY;
    r.check();
    assert.equal(mails.at(-1)!.subject, "Nöbetçi aboneliğiniz 3 gün içinde bitiyor");
    assert.equal(mails.length, 3);
  });
});

describe("billing API", () => {
  it("trial on sign-up, invoices with QR, payment detection and the paywall", async () => {
    const store = new Store(":memory:");
    const settings = testSettings({ port: 0, billing: billingSettings() });
    const records: object[] = [];
    const fakeFetch = (async () => {
      const out = records.splice(0);
      return new Response(JSON.stringify({ _embedded: { records: out } }), { status: 200 });
    }) as unknown as typeof fetch;
    const payments = new PaymentWatcher({ billing: settings.billing, store, log: silentLog, fetch: fakeFetch });
    const status = { startedAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString() } as WatcherStatus;
    const server = await startServer({
      settings,
      store,
      outbox: new Outbox(store, spyFactory().factory, silentLog),
      watcher: { status, markRulesChanged() {} },
      telegram: null,
      mailer: null,
      payments,
      log: silentLog,
      version: "test",
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let cookie = "";
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, {
        method,
        headers: { cookie, "x-nobetci-request": "1", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0]!;
      const type = res.headers.get("content-type") ?? "";
      return { status: res.status, type, data: type.includes("json") ? await res.json() : await res.text() };
    };
    try {
      const meta = await call("GET", "/api/meta");
      assert.deepEqual(meta.data.billing, { enabled: true, trialDays: 3, assetCode: "USDC", plans: { monthly: { price: "19", days: 30 }, yearly: { price: "190", days: 365 } } });

      const reg = await call("POST", "/api/auth/register", { name: "Pay", email: "pay@example.com", acceptTerms: true, password: "correct-horse-battery" });
      assert.equal(reg.data.user.billing.status, "trial");
      const left = (Date.parse(reg.data.user.billing.trialEndsAt) - Date.now()) / DAY;
      assert.ok(left > 2.99 && left <= 3);

      const b = await call("GET", "/api/billing");
      assert.equal(b.data.status, "trial");
      assert.deepEqual(b.data.payment, { address: PAY_TO, assetCode: "USDC", assetIssuer: ISSUER });
      assert.equal((await call("POST", "/api/billing/invoices", { plan: "weekly" })).data.field, "plan");

      const created = await call("POST", "/api/billing/invoices", { plan: "monthly" });
      const inv = created.data.invoice;
      assert.equal(inv.amount, "19");
      assert.equal(inv.due, "19");
      assert.ok(inv.payUri.startsWith("web+stellar:pay?destination="));
      const qr = await call("GET", inv.qrUrl);
      assert.equal(qr.status, 200);
      assert.match(qr.type, /image\/svg\+xml/);
      assert.match(qr.data as string, /^<svg/);

      // Partial payment, then the rest; "check now" reads Horizon immediately.
      records.push({
        id: "op1", paging_token: "p1", type: "payment", transaction_successful: true, transaction_hash: "aa11", created_at: new Date().toISOString(),
        from: account(), to: PAY_TO, asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER, amount: "4.5", transaction: { memo_type: "text", memo: inv.memo },
      });
      const half = await call("GET", `/api/billing/invoices/${inv.id}?check=1`);
      assert.equal(half.data.invoice.received, "4.5");
      assert.equal(half.data.invoice.due, "14.5");
      assert.equal(half.data.invoice.status, "pending");
      records.push({
        id: "op2", paging_token: "p2", type: "payment", transaction_successful: true, transaction_hash: "bb22", created_at: new Date().toISOString(),
        from: account(), to: PAY_TO, asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER, amount: "14.5", transaction: { memo_type: "text", memo: inv.memo },
      });
      const paid = await call("GET", `/api/billing/invoices/${inv.id}?check=1`);
      assert.equal(paid.data.invoice.status, "paid");
      assert.equal(paid.data.user.billing.status, "active");
      assert.equal(paid.data.invoice.payments.length, 2);
      assert.match(paid.data.invoice.payments[0].url, /stellar\.expert\/explorer\/testnet\/tx\/aa11/);

      // Another account cannot see this invoice.
      const mine = cookie;
      await call("POST", "/api/auth/register", { name: "Other", email: "other@example.com", acceptTerms: true, password: "correct-horse-battery" });
      assert.equal((await call("GET", `/api/billing/invoices/${inv.id}`)).status, 404);
      assert.equal((await call("GET", inv.qrUrl)).status, 404);

      // When the trial has ended, nothing new can be added, but data stays readable.
      (store as any).db.prepare("UPDATE users SET trial_ends_at = ? WHERE email = ?").run(Date.now() - 1, "other@example.com");
      const blocked = await call("POST", "/api/contracts", { address: contract(), name: "X", template: "none" });
      assert.equal(blocked.status, 402);
      assert.equal((await call("POST", "/api/channels", { type: "webhook", name: "h", config: { url: "https://example.com/h" } })).status, 402);
      assert.equal((await call("GET", "/api/contracts")).status, 200);
      assert.equal((await call("GET", "/api/me")).data.user.billing.status, "expired");
      cookie = mine;
      assert.equal((await call("GET", "/api/me")).data.user.billing.status, "active");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("is hidden when billing is off", async () => {
    const store = new Store(":memory:");
    const status = { startedAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString() } as WatcherStatus;
    const server = await startServer({
      settings: testSettings({ port: 0 }),
      store,
      outbox: new Outbox(store, spyFactory().factory, silentLog),
      watcher: { status, markRulesChanged() {} },
      telegram: null,
      mailer: null,
      payments: null,
      log: silentLog,
      version: "test",
    });
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      assert.deepEqual((await (await fetch(`${base}/api/meta`)).json()).billing, { enabled: false });
      const reg = await fetch(`${base}/api/auth/register`, {
        method: "POST",
        headers: { "x-nobetci-request": "1", "content-type": "application/json" },
        body: JSON.stringify({ name: "n", email: "n@example.com", acceptTerms: true, password: "correct-horse-battery" }),
      });
      const cookie = reg.headers.get("set-cookie")!.split(";")[0]!;
      assert.equal((await reg.json()).user.billing.status, "unlimited");
      assert.equal((await fetch(`${base}/api/billing`, { headers: { cookie } })).status, 404);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
