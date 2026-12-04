import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Outbox } from "../src/notify/index.ts";
import { RpcError } from "../src/rpc.ts";
import { RuleEngine, type RuleBinding } from "../src/rules.ts";
import { Store } from "../src/store.ts";
import { Watcher } from "../src/watcher.ts";
import { FakeSource, account, binding, contract, seedUser, silentLog, spyFactory, transferEvent } from "./helpers.ts";

const XLM = 10_000_000n;

function setup(opts: { startFromLedgersAgo?: number; pageLimit?: number; maxPagesPerPoll?: number } = {}) {
  const store = new Store(":memory:");
  const source = new FakeSource();
  const { factory, spies } = spyFactory();
  const outbox = new Outbox(store, factory, silentLog);
  const bindings: RuleBinding[] = [];
  const engine = new RuleEngine();
  const watcher = new Watcher({
    source,
    store,
    engine,
    outbox,
    loadRules: () => bindings,
    startFromLedgersAgo: opts.startFromLedgersAgo ?? 100,
    log: silentLog,
    pageLimit: opts.pageLimit ?? 1000,
    maxPagesPerPoll: opts.maxPagesPerPoll ?? 10,
  });
  return { store, source, outbox, spies, bindings, engine, watcher };
}

const big = (token: string, ledger: number) => transferEvent(token, account(), account(), 5000n * XLM, { ledger });
const rule = (token: string, userId: number) => binding(token, { type: "large_transfer", params: { minAmount: "1000" } }, { userId });

describe("watcher", () => {
  it("reads new events, raises alerts for the right user and delivers them", async () => {
    const t = setup();
    const { userId, channelId } = seedUser(t.store, "a@example.com");
    const token = contract();
    t.bindings.push(rule(token, userId));
    t.source.events = [big(token, 4950), big(contract(), 4960), big(token, 4990)];
    assert.equal(await t.watcher.pollOnce(), 2, "only watched contracts are processed");
    assert.equal(t.watcher.status.alertsRaised, 2);
    await t.outbox.flush();
    assert.equal(t.spies.get(channelId)!.sent.length, 2);
    assert.equal(t.watcher.status.watchedContracts, 1);
  });

  it("resumes from the stored cursor and never alerts twice for the same event", async () => {
    const t = setup();
    const { userId } = seedUser(t.store, "a@example.com");
    const token = contract();
    t.bindings.push(rule(token, userId));
    t.source.events = [big(token, 4950)];
    await t.watcher.pollOnce();
    t.source.events.push(big(token, 4995));
    assert.equal(await t.watcher.pollOnce(), 1, "only the new event");
    assert.ok(t.source.calls.at(-1)!.cursor, "second poll used the cursor");
    assert.equal(t.store.queryAlerts(userId).total, 2);
  });

  it("a contract added later joins the running scan and is alerted from then on", async () => {
    const t = setup();
    const a = seedUser(t.store, "a@example.com");
    t.bindings.push(rule(contract(), a.userId));
    await t.watcher.pollOnce();

    const later = contract();
    const b = seedUser(t.store, "b@example.com");
    t.bindings.push(rule(later, b.userId));
    t.watcher.markRulesChanged();
    t.source.events.push(big(later, 4999));
    await t.watcher.pollOnce();
    const call = t.source.calls.at(-1)!;
    assert.ok(call.cursor && call.contractIds.includes(later), "same request, continuing from the group's cursor");
    assert.equal(t.store.queryAlerts(b.userId).total, 1);
  });

  it("a new scan group created after start-up begins at the current ledger, without back-fill", async () => {
    const t = setup({ startFromLedgersAgo: 100 });
    const { userId } = seedUser(t.store, "a@example.com");
    for (let i = 0; i < 25; i++) t.bindings.push(rule(contract(), userId));
    await t.watcher.pollOnce();
    assert.equal(t.source.calls[0]!.startLedger, 4900, "first start back-fills");

    const extra = contract();
    t.source.events = [big(extra, 4950)];
    t.bindings.push(rule(extra, userId));
    t.watcher.markRulesChanged();
    await t.watcher.pollOnce();
    const call = t.source.calls.find((c) => c.contractIds.includes(extra))!;
    assert.equal(call.startLedger, 5000);
    assert.equal(t.store.queryAlerts(userId).total, 0, "history before the contract was added is not replayed");
  });

  it("two users watching the same contract each get their own alert", async () => {
    const t = setup();
    const a = seedUser(t.store, "a@example.com");
    const b = seedUser(t.store, "b@example.com");
    const token = contract();
    t.bindings.push(rule(token, a.userId), rule(token, b.userId));
    t.source.events = [big(token, 4950)];
    await t.watcher.pollOnce();
    assert.equal(t.store.queryAlerts(a.userId).total, 1);
    assert.equal(t.store.queryAlerts(b.userId).total, 1);
    assert.equal(t.watcher.status.watchedContracts, 1, "the contract is read once");
  });

  it("splits more than 25 contracts into separate RPC requests", async () => {
    const t = setup();
    const { userId } = seedUser(t.store, "a@example.com");
    const tokens = Array.from({ length: 30 }, () => contract());
    for (const tk of tokens) t.bindings.push(rule(tk, userId));
    await t.watcher.pollOnce();
    const sizes = t.source.calls.map((c) => c.contractIds.length).sort((x, y) => y - x);
    assert.deepEqual(sizes, [25, 5]);
  });

  it("pages through backlogs and reports when it is behind", async () => {
    const t = setup({ pageLimit: 2, maxPagesPerPoll: 2 });
    const { userId } = seedUser(t.store, "a@example.com");
    const token = contract();
    t.bindings.push(rule(token, userId));
    t.source.events = Array.from({ length: 7 }, (_, i) => big(token, 4910 + i));
    assert.equal(await t.watcher.pollOnce(), 4);
    assert.equal(t.watcher.behind, true);
    assert.equal(await t.watcher.pollOnce(), 3);
    assert.equal(t.watcher.behind, false);
  });

  it("records RPC errors in the status and restarts a group whose cursor expired", async () => {
    const t = setup();
    const { userId } = seedUser(t.store, "a@example.com");
    const token = contract();
    t.bindings.push(rule(token, userId));
    await t.watcher.pollOnce();
    t.source.failNext = new RpcError("cursor out of range", -32600);
    await assert.rejects(t.watcher.pollOnce());
    assert.match(t.watcher.status.lastError!, /cursor out of range/);
    await t.watcher.pollOnce();
    assert.equal(t.watcher.status.lastError, null);
    assert.ok(t.source.calls.at(-1)!.startLedger, "restarted from a ledger, not the old cursor");
  });
});
