import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { toStroops } from "../src/billing.ts";
import { Outbox } from "../src/notify/index.ts";
import { starterRules } from "../src/rule-schema.ts";
import { startServer } from "../src/server.ts";
import { loadSettings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { WatcherStatus } from "../src/watcher.ts";
import { account, contract, silentLog, spyFactory, testSettings } from "./helpers.ts";

const DAY = 86_400_000;
const PAY_TO = account();
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

describe("admin settings", () => {
  it("reads ADMIN_EMAILS as a lowercased list", () => {
    assert.deepEqual(loadSettings({}).adminEmails, []);
    assert.deepEqual(loadSettings({ ADMIN_EMAILS: " Boss@Example.com , ops@example.com,," }).adminEmails, ["boss@example.com", "ops@example.com"]);
  });
});

describe("admin store", () => {
  it("lists, filters, extends and suspends accounts", () => {
    const store = new Store(":memory:");
    const now = Date.now();
    const trial = store.createUser({ email: "trial@example.com", name: "Trial", passwordHash: "x", locale: "en", trialEndsAt: now + DAY })!;
    const expired = store.createUser({ email: "old@example.com", name: "Old", passwordHash: "x", locale: "en", trialEndsAt: now - DAY })!;
    const paid = store.createUser({ email: "paid@example.com", name: "Paid", passwordHash: "x", locale: "en", trialEndsAt: now - DAY })!;
    store.extendAccess(paid, 30, now);
    assert.ok(Math.abs(store.userById(paid)!.paidUntil! - (now + 30 * DAY)) < 1000);

    // Remaining time is kept: a trial with 1 day left extended by 30 days ends in 31.
    store.extendAccess(trial, 30, now);
    assert.ok(Math.abs(store.userById(trial)!.paidUntil! - (now + 31 * DAY)) < 1000);

    const all = store.adminUsers({ limit: 50, offset: 0 }, now);
    assert.equal(all.total, 3);
    assert.equal("passwordHash" in all.items[0]!, false);
    assert.deepEqual(store.adminUsers({ status: "expired", limit: 50, offset: 0 }, now).items.map((u) => u.id), [expired]);
    assert.deepEqual(store.adminUsers({ search: "PAID", limit: 50, offset: 0 }, now).items.map((u) => u.id), [paid]);
    // LIKE wildcards in the search are literal.
    assert.equal(store.adminUsers({ search: "%", limit: 50, offset: 0 }, now).total, 0);

    // Suspension closes sessions and drops the account from monitoring.
    const c = store.createContract(paid, contract(), "Vault", starterRules("en"))!;
    assert.ok(c);
    assert.equal(store.activeRules(now).length > 0, true);
    store.createSession({ tokenHash: "h1", userId: paid, expiresAt: now + DAY, userAgent: null });
    store.setSuspended(paid, true, now);
    assert.equal(store.sessionUser("h1"), null);
    assert.equal(store.activeRules(now).length, 0);
    assert.equal(store.activeRules().length, 0);
    assert.equal(store.usersWithContracts().length, 0);
    assert.deepEqual(store.adminUsers({ status: "suspended", limit: 50, offset: 0 }, now).items.map((u) => u.id), [paid]);
    assert.equal(store.adminUsers({ status: "active", limit: 50, offset: 0 }, now).items.some((u) => u.id === paid), false);
    const stats = store.adminStats(now);
    assert.equal(stats.users, 3);
    assert.equal(stats.suspended, 1);
    assert.equal(stats.contracts, 1);
    store.setSuspended(paid, false, now);
    assert.equal(store.activeRules(now).length > 0, true);
    assert.equal(store.userById(paid)!.suspendedAt, null);
  });

  it("applies an unmatched payment to an account exactly once", () => {
    const store = new Store(":memory:");
    const now = Date.now();
    const id = store.createUser({ email: "a@example.com", name: "A", passwordHash: "x", locale: "en", trialEndsAt: now - DAY })!;
    const inv = { plan: "monthly", days: 30, amount: "19", amountStroops: toStroops("19"), assetCode: "USDC", assetIssuer: ISSUER, destination: PAY_TO };
    store.createInvoice(id, inv, now - 1000);
    const out = store.recordPayment({ opId: "777", txHash: "tx777", from: account(), amountStroops: toStroops("19"), memo: "WRONG", paidAt: new Date(now).toISOString() }, now);
    assert.equal(out.kind, "unmatched");
    assert.equal(store.adminStats(now).unmatchedPayments, 1);
    assert.equal(store.adminPayments({ unmatchedOnly: true, limit: 10, offset: 0 }).items[0]!.opId, "777");

    const applied = store.assignPayment("777", id, inv, now)!;
    assert.equal(applied.status, "paid");
    assert.equal(applied.receivedStroops, toStroops("19"));
    assert.ok(Math.abs(store.userById(id)!.paidUntil! - (now + 30 * DAY)) < 1000);
    assert.equal(store.adminStats(now).unmatchedPayments, 0);
    assert.deepEqual(store.adminStats(now).revenue30d, [{ assetCode: "USDC", stroops: toStroops("19") }]);
    const row = store.adminPayments({ unmatchedOnly: false, limit: 10, offset: 0 }).items[0]!;
    assert.equal(row.userEmail, "a@example.com");
    assert.equal(row.invoiceId, applied.id);
    // Second attempt and unknown payments are refused.
    assert.equal(store.assignPayment("777", id, inv, now), null);
    assert.equal(store.assignPayment("999", id, inv, now), null);
  });
});

describe("admin API", () => {
  it("is only reachable by admins and records every change", async () => {
    const store = new Store(":memory:");
    const billing = loadSettings({ PAYMENT_ADDRESS: PAY_TO, HORIZON_URL: "https://horizon.test" }).billing;
    const settings = testSettings({ port: 0, billing, adminEmails: ["boss@example.com"] });
    const status = { startedAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString() } as WatcherStatus;
    let rulesChanged = 0;
    const server = await startServer({
      settings,
      store,
      outbox: new Outbox(store, spyFactory().factory, silentLog),
      watcher: { status, markRulesChanged: () => void rulesChanged++ },
      telegram: null,
      mailer: null,
      payments: { status: { lastCheckAt: null, lastError: null }, poll: async () => 0 },
      log: silentLog,
      version: "test",
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client = () => {
      let cookie = "";
      return async (method: string, path: string, body?: unknown) => {
        const res = await fetch(base + path, {
          method,
          headers: { cookie, "x-nobetci-request": "1", "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const set = res.headers.get("set-cookie");
        if (set) cookie = set.split(";")[0]!;
        return { status: res.status, data: (await res.json()) as any };
      };
    };
    const boss = client();
    const user = client();
    try {
      const pw = "correct-horse-battery";
      const b = await boss("POST", "/api/auth/register", { name: "Boss", email: "Boss@Example.com", acceptTerms: true, password: pw });
      assert.equal(b.data.user.isAdmin, true);
      const u = await user("POST", "/api/auth/register", { name: "User", email: "user@example.com", acceptTerms: true, password: pw });
      assert.equal(u.data.user.isAdmin, false);
      const userId = u.data.user.id;
      const bossId = b.data.user.id;

      // Non-admins and anonymous visitors are refused.
      assert.equal((await user("GET", "/api/admin/overview")).status, 403);
      assert.equal((await user("GET", "/api/admin/users")).status, 403);
      assert.equal((await user("POST", `/api/admin/users/${bossId}/suspend`, { suspended: true })).status, 403);
      assert.equal((await client()("GET", "/api/admin/overview")).status, 401);

      const o = await boss("GET", "/api/admin/overview");
      assert.equal(o.status, 200);
      assert.equal(o.data.users, 2);
      assert.equal(o.data.trial, 2);
      assert.equal(o.data.billingEnabled, true);

      const list = await boss("GET", "/api/admin/users?q=user");
      assert.equal(list.data.total, 1);
      assert.equal(list.data.items[0].email, "user@example.com");
      assert.equal(list.data.items[0].passwordHash, undefined);

      // Extend: validated, applied on top of the remaining trial, logged.
      assert.equal((await boss("POST", `/api/admin/users/${userId}/extend`, { days: 0 })).data.field, "days");
      assert.equal((await boss("POST", `/api/admin/users/${userId}/extend`, { days: "30" })).status, 400);
      const ext = await boss("POST", `/api/admin/users/${userId}/extend`, { days: 30 });
      assert.equal(ext.status, 200);
      assert.equal(ext.data.user.billing.status, "active");
      const left = (Date.parse(ext.data.user.billing.paidUntil) - Date.now()) / DAY;
      assert.ok(left > 32.9 && left <= 33);
      // An admin may extend their own access.
      assert.equal((await boss("POST", `/api/admin/users/${bossId}/extend`, { days: 365 })).status, 200);

      // Suspend: not on yourself, signs the user out, blocks sign-in and password reset.
      assert.equal((await boss("POST", `/api/admin/users/${bossId}/suspend`, { suspended: true })).status, 400);
      const before = rulesChanged;
      const s = await boss("POST", `/api/admin/users/${userId}/suspend`, { suspended: true });
      assert.equal(s.status, 200);
      assert.ok(s.data.user.suspendedAt);
      assert.ok(rulesChanged > before);
      assert.equal((await user("GET", "/api/me")).status, 401);
      const login = await user("POST", "/api/auth/login", { email: "user@example.com", password: pw });
      assert.equal(login.status, 403);
      assert.match(login.data.error, /suspended/);
      assert.equal((await boss("GET", "/api/admin/users?status=suspended")).data.total, 1);
      await boss("POST", `/api/admin/users/${userId}/suspend`, { suspended: false });
      assert.equal((await user("POST", "/api/auth/login", { email: "user@example.com", password: pw })).status, 200);

      // Unmatched payment applied by hand.
      store.recordPayment({ opId: "4242", txHash: "ab12", from: account(), amountStroops: toStroops("190"), memo: null, paidAt: new Date().toISOString() });
      const unmatched = await boss("GET", "/api/admin/payments?filter=unmatched");
      assert.equal(unmatched.data.total, 1);
      assert.equal(unmatched.data.items[0].amount, "190");
      assert.match(unmatched.data.items[0].url, /tx\/ab12/);
      assert.equal((await boss("POST", "/api/admin/payments/4242/assign", { userId, plan: "weekly" })).data.field, "plan");
      assert.equal((await boss("POST", "/api/admin/payments/4242/assign", { userId: 999, plan: "yearly" })).status, 404);
      const assigned = await boss("POST", "/api/admin/payments/4242/assign", { userId, plan: "yearly" });
      assert.equal(assigned.status, 200);
      assert.equal(assigned.data.invoice.status, "paid");
      assert.equal(assigned.data.invoice.plan, "yearly");
      assert.equal((await boss("POST", "/api/admin/payments/4242/assign", { userId, plan: "yearly" })).status, 409);
      assert.equal((await boss("GET", "/api/admin/payments?filter=unmatched")).data.total, 0);
      const mine = await user("GET", "/api/billing");
      assert.equal(mine.data.invoices.length, 1);

      const after = await boss("GET", "/api/admin/overview");
      assert.deepEqual(after.data.revenue30d, [{ assetCode: "USDC", amount: "190" }]);
      assert.deepEqual(
        after.data.log.map((l: { action: string }) => l.action),
        ["assign_payment", "unsuspend", "suspend", "extend", "extend"],
      );
      assert.equal(after.data.log[0].adminEmail, "boss@example.com");
      assert.equal(after.data.log[0].targetEmail, "user@example.com");
    } finally {
      server.close();
    }
  });
});
