import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DeliveryError, Outbox } from "../src/notify/index.ts";
import { validateRule } from "../src/rule-schema.ts";
import { Store } from "../src/store.ts";
import { SpyNotifier, contract, makeAlert, seedUser, silentLog, spyFactory } from "./helpers.ts";

function setup(opts: ConstructorParameters<typeof Outbox>[3] = {}) {
  const store = new Store(":memory:");
  const { factory, spies } = spyFactory();
  let now = Date.parse("2026-12-04T10:00:00Z");
  const clock = { get: () => now, advance: (ms: number) => (now += ms) };
  const outbox = new Outbox(store, factory, silentLog, { baseDelayMs: 1000, now: clock.get, ...opts });
  return { store, spies, outbox, clock };
}

describe("outbox", () => {
  it("delivers each alert to the owner's channels only", async () => {
    const { store, spies, outbox } = setup();
    const a = seedUser(store, "a@example.com");
    const b = seedUser(store, "b@example.com");
    outbox.record(makeAlert({ userId: a.userId }));
    outbox.record(makeAlert({ userId: b.userId }));
    outbox.record(makeAlert({ userId: b.userId }));
    const r = await outbox.flush();
    assert.equal(r.sent, 3);
    assert.equal(spies.get(a.channelId)!.sent.length, 1);
    assert.equal(spies.get(b.channelId)!.sent.length, 2);
    assert.ok(spies.get(b.channelId)!.sent.every((x) => x.userId === b.userId));
  });

  it("respects each channel's minimum severity and skips disabled channels", async () => {
    const { store, spies, outbox } = setup();
    const { userId, channelId } = seedUser(store, "a@example.com");
    const critOnly = store.createChannel(userId, { type: "webhook", name: "crit", minSeverity: "critical", config: { url: "https://example.com/c" } });
    store.createChannel(userId, { type: "webhook", name: "off", minSeverity: "info", config: { url: "https://example.com/o" }, enabled: false });
    outbox.record(makeAlert({ userId, severity: "warning" }));
    outbox.record(makeAlert({ userId, severity: "critical" }));
    await outbox.flush();
    assert.equal(spies.get(channelId)!.sent.length, 2);
    assert.deepEqual(spies.get(critOnly)!.sent.map((a) => a.severity), ["critical"]);
    assert.equal(spies.size, 2, "the disabled channel was never used");
  });

  it("never records the same alert twice", () => {
    const { store, outbox } = setup();
    const { userId } = seedUser(store, "a@example.com");
    const a = makeAlert({ userId });
    assert.ok(outbox.record(a));
    assert.equal(outbox.record({ ...a }), null);
    assert.ok(outbox.record({ ...a, ruleKey: "other-rule" }), "another rule on the same event is a new alert");
    assert.ok(outbox.record({ ...a, userId: seedUser(store, "b@example.com").userId }), "another user on the same event is a new alert");
  });

  it("an alert with no channels is still kept in history", async () => {
    const { store, outbox } = setup();
    const userId = store.createUser({ email: "x@example.com", name: "x", passwordHash: "h", locale: "en" })!;
    outbox.record(makeAlert({ userId }));
    assert.equal((await outbox.flush()).sent, 0);
    assert.equal(store.queryAlerts(userId).total, 1);
  });

  it("retries with growing delays, honours Retry-After and gives up after maxAttempts", async () => {
    const { store, spies, outbox, clock } = setup({ maxAttempts: 3 });
    const { userId, channelId } = seedUser(store, "a@example.com");
    outbox.record(makeAlert({ userId }));
    const spy = new SpyNotifier();
    spies.set(channelId, spy);

    spy.failWith = [new DeliveryError("busy", { retryable: true, retryAfterMs: 4000 })];
    assert.deepEqual(await outbox.flush(), { sent: 0, retried: 1, failed: 0 });
    clock.advance(3000);
    assert.equal((await outbox.flush()).retried, 0, "not due yet");
    clock.advance(1000);
    spy.failWith = [new Error("boom")];
    assert.equal((await outbox.flush()).retried, 1);
    clock.advance(3000);
    spy.failWith = [new Error("boom")];
    assert.deepEqual(await outbox.flush(), { sent: 0, retried: 0, failed: 1 });
    const [d] = store.deliveriesFor([1]).get(1)!;
    assert.equal(d!.status, "failed");
    assert.equal(d!.attempts, 3);
    assert.equal(d!.lastError, "boom");
  });

  it("permanent errors fail immediately; retryFailed queues them again", async () => {
    const { store, spies, outbox } = setup();
    const { userId, channelId } = seedUser(store, "a@example.com");
    const other = seedUser(store, "b@example.com");
    const spy = new SpyNotifier();
    spies.set(channelId, spy);
    spy.failWith = [new DeliveryError("HTTP 401", { retryable: false })];
    outbox.record(makeAlert({ userId }));
    assert.equal((await outbox.flush()).failed, 1);
    assert.equal(outbox.retryFailed(other.userId), 0, "users cannot retry other users' deliveries");
    assert.equal(outbox.retryFailed(userId, channelId), 1);
    await outbox.flush();
    assert.equal(spy.sent.length, 1);
    assert.equal(store.channelStats(userId)[0]!.sent, 1);
  });

  it("sends a digest when many alerts pile up on a channel", async () => {
    const { store, spies, outbox } = setup({ digestThreshold: 5 });
    const { userId, channelId } = seedUser(store, "a@example.com");
    for (let i = 0; i < 7; i++) outbox.record(makeAlert({ userId }));
    await outbox.flush();
    const spy = spies.get(channelId)!;
    assert.equal(spy.digests.length, 1);
    assert.equal(spy.digests[0]!.length, 7);
    assert.equal(spy.sent.length, 0);
  });

  it("a broken channel does not hold up other users", async () => {
    const { store, spies, outbox } = setup();
    const a = seedUser(store, "a@example.com");
    const b = seedUser(store, "b@example.com");
    const bad = new SpyNotifier();
    bad.failWith = Array.from({ length: 10 }, () => new Error("down"));
    spies.set(a.channelId, bad);
    outbox.record(makeAlert({ userId: a.userId }));
    outbox.record(makeAlert({ userId: b.userId }));
    const r = await outbox.flush();
    assert.equal(r.sent, 1);
    assert.equal(spies.get(b.channelId)!.sent.length, 1);
  });

  it("pending deliveries to a channel that was disabled are marked failed, not sent", async () => {
    const { store, spies, outbox } = setup();
    const { userId, channelId } = seedUser(store, "a@example.com");
    outbox.record(makeAlert({ userId }));
    const ch = store.getChannel(userId, channelId)!;
    store.updateChannel(userId, channelId, { ...ch, enabled: false });
    const r = await outbox.flush();
    assert.equal(r.failed, 1);
    assert.equal(spies.size, 0);
  });

  it("concurrent flush calls do not send twice", async () => {
    const { store, spies, outbox } = setup();
    const { userId, channelId } = seedUser(store, "a@example.com");
    outbox.record(makeAlert({ userId }));
    await Promise.all([outbox.flush(), outbox.flush(), outbox.flush()]);
    assert.equal(spies.get(channelId)!.sent.length, 1);
  });

  it("pending deliveries survive a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nobetci-"));
    const path = join(dir, "db.sqlite");
    try {
      const s1 = new Store(path);
      const { userId, channelId } = seedUser(s1, "a@example.com");
      new Outbox(s1, spyFactory().factory, silentLog).record(makeAlert({ userId }));
      s1.close();
      const s2 = new Store(path);
      const { factory, spies } = spyFactory();
      await new Outbox(s2, factory, silentLog).flush();
      assert.equal(spies.get(channelId)!.sent.length, 1);
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("store", () => {
  it("keeps every user's contracts, rules, channels and alerts apart", () => {
    const store = new Store(":memory:");
    const a = seedUser(store, "a@example.com");
    const b = seedUser(store, "b@example.com");
    const address = contract();
    const rule = validateRule({ name: "admin", type: "admin_change" }, "en");
    const ca = store.createContract(a.userId, address, "A's", [rule])!;
    const cb = store.createContract(b.userId, address, "B's", [])!;
    assert.ok(ca && cb, "two users can watch the same contract");
    assert.equal(store.createContract(a.userId, address, "again", []), null, "but not twice each");
    assert.equal(store.getContract(b.userId, ca), null);
    assert.equal(store.renameContract(b.userId, ca, "hijack"), false);
    assert.equal(store.deleteContract(b.userId, ca), false);
    assert.equal(store.getChannel(b.userId, a.channelId), null);
    assert.equal(store.deleteChannel(b.userId, a.channelId), false);
    const ruleId = store.listContracts(a.userId)[0]!.rules[0]!.id;
    assert.equal(store.getRule(b.userId, ruleId), null);
    assert.deepEqual(store.watchedAddresses(), [address]);
    assert.equal(store.activeRules().length, 1);
  });

  it("rule names are unique per contract", () => {
    const store = new Store(":memory:");
    const { userId } = seedUser(store, "a@example.com");
    const id = store.createContract(userId, contract(), "C", [])!;
    const r = validateRule({ name: "dup", type: "admin_change" }, "en");
    assert.ok(store.createRule(id, r));
    assert.equal(store.createRule(id, r), null);
  });

  it("queries alerts with filters, search and paging", () => {
    const store = new Store(":memory:");
    const { userId } = seedUser(store, "a@example.com");
    const other = seedUser(store, "b@example.com");
    const c1 = contract();
    for (let i = 0; i < 5; i++) store.insertAlert(makeAlert({ userId, contractId: c1, severity: i % 2 ? "warning" : "critical", txHash: `hash${i}` }), []);
    store.insertAlert(makeAlert({ userId, source: "system", ruleKey: "system", severity: "info", title: "Monitoring outage" }), []);
    store.insertAlert(makeAlert({ userId: other.userId }), []);
    assert.equal(store.queryAlerts(userId).total, 6);
    assert.equal(store.queryAlerts(userId, { severity: "warning" }).total, 2);
    assert.equal(store.queryAlerts(userId, { contractId: c1 }).total, 5);
    assert.equal(store.queryAlerts(userId, { source: "system" }).total, 1);
    assert.equal(store.queryAlerts(userId, { search: "hash3" }).total, 1);
    assert.equal(store.queryAlerts(userId, { search: "outage" }).total, 1);
    const page = store.queryAlerts(userId, { limit: 4, offset: 4 });
    assert.equal(page.items.length, 2);
    assert.equal(store.alertSummary(userId, new Date(0)).recent.critical, 3);
  });

  it("deleting a user removes all of their data", () => {
    const store = new Store(":memory:");
    const { userId } = seedUser(store, "a@example.com");
    store.createContract(userId, contract(), "C", [validateRule({ name: "x", type: "admin_change" }, "en")]);
    store.insertAlert(makeAlert({ userId }), store.channelIdsFor(userId, "critical"));
    store.deleteUser(userId);
    assert.equal(store.countUsers(), 0);
    assert.deepEqual(store.watchedAddresses(), []);
    assert.equal(store.queryAlerts(userId).total, 0);
    assert.deepEqual(store.dueChannelIds(Date.now() + 1e9), []);
  });

  it("sessions expire and Telegram link codes work once", () => {
    const store = new Store(":memory:");
    const { userId } = seedUser(store, "a@example.com");
    store.createSession({ tokenHash: "h1", userId, expiresAt: 2000, userAgent: null }, 1000);
    assert.equal(store.sessionUser("h1", 1500)?.user.id, userId);
    assert.equal(store.sessionUser("h1", 2500), null);
    store.createTelegramLink("code1", userId, 5000);
    assert.equal(store.consumeTelegramLink("code1", 6000), null, "expired");
    store.createTelegramLink("code2", userId, 5000);
    assert.equal(store.consumeTelegramLink("code2", 1000), userId);
    assert.equal(store.consumeTelegramLink("code2", 1000), null, "single use");
  });

  it("splits watched contracts into groups of 25 and keeps cursors when contracts are added", () => {
    const store = new Store(":memory:");
    const first = Array.from({ length: 30 }, () => contract());
    const groups = store.syncScanGroups(first);
    assert.deepEqual(groups.map((g) => g.addresses.length), [25, 5]);
    store.setGroupCursor(groups[1]!.id, "cur-1");
    const added = contract();
    const next = store.syncScanGroups([...first, added]);
    const g = next.find((x) => x.addresses.includes(added))!;
    assert.equal(g.id, groups[1]!.id, "a new contract joins a group with free space");
    assert.equal(g.cursor, "cur-1");
    const removed = store.syncScanGroups(first.slice(0, 25));
    assert.equal(removed.length, 1);
  });
});
