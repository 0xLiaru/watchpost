import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HealthMonitor } from "../src/health.ts";
import { Outbox } from "../src/notify/index.ts";
import { isHealthy } from "../src/server.ts";
import { SettingsError, loadSettings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { WatcherStatus } from "../src/watcher.ts";
import { seedUser, silentLog, spyFactory } from "./helpers.ts";

describe("health monitor", () => {
  function setup() {
    const store = new Store(":memory:");
    const en = seedUser(store, "en@example.com", "en");
    const tr = seedUser(store, "tr@example.com", "tr");
    const outbox = new Outbox(store, spyFactory().factory, silentLog);
    let now = Date.parse("2026-12-04T10:00:00Z");
    const status: WatcherStatus = {
      startedAt: new Date(now).toISOString(),
      lastPollAt: null,
      lastSuccessAt: new Date(now).toISOString(),
      lastError: null,
      latestLedger: 1,
      eventsProcessed: 0,
      alertsRaised: 0,
      watchedContracts: 1,
    };
    const users = () => [store.userById(en.userId)!, store.userById(tr.userId)!];
    const monitor = new HealthMonitor({ status, outbox, users, thresholdSeconds: 60, log: silentLog, now: () => now });
    return { store, en, tr, status, monitor, advance: (ms: number) => (now += ms), nowIso: () => new Date(now).toISOString() };
  }

  it("raises one outage alert per user in their language, then a recovery alert", () => {
    const t = setup();
    t.advance(30_000);
    t.monitor.check();
    assert.equal(t.store.queryAlerts(t.en.userId).total, 0, "below the threshold");

    t.status.lastError = "fetch failed";
    t.advance(40_000);
    t.monitor.check();
    t.monitor.check();
    assert.equal(t.monitor.isDown, true);
    const [enOut] = t.store.queryAlerts(t.en.userId).items;
    const [trOut] = t.store.queryAlerts(t.tr.userId).items;
    assert.equal(enOut?.title, "Monitoring outage");
    assert.equal(enOut?.severity, "critical");
    assert.equal(enOut?.source, "system");
    assert.equal(trOut?.title, "İzleme kesintisi");
    assert.ok(enOut!.fields.some((f) => f.value === "fetch failed"));
    assert.equal(t.store.queryAlerts(t.en.userId).total, 1, "no repeat while still down");

    t.status.lastSuccessAt = t.nowIso();
    t.monitor.check();
    assert.equal(t.monitor.isDown, false);
    const [enBack] = t.store.queryAlerts(t.en.userId).items;
    assert.equal(enBack?.title, "Monitoring restored");
    assert.equal(enBack?.severity, "info");
  });

  it("isHealthy allows five poll intervals plus 30 seconds", () => {
    const now = Date.parse("2026-12-04T10:00:00Z");
    const s = { startedAt: new Date(now - 1e6).toISOString(), lastSuccessAt: new Date(now - 54_000).toISOString() } as WatcherStatus;
    assert.equal(isHealthy(s, 5, now), true);
    assert.equal(isHealthy({ ...s, lastSuccessAt: new Date(now - 56_000).toISOString() }, 5, now), false);
  });
});

describe("settings", () => {
  it("has safe defaults", () => {
    const s = loadSettings({});
    assert.equal(s.network, "testnet");
    assert.equal(s.host, "127.0.0.1");
    assert.equal(s.port, 8787);
    assert.equal(s.publicUrl, "http://localhost:8787");
    assert.equal(s.allowSignup, true);
    assert.equal(s.allowPrivateWebhooks, false);
    assert.equal(s.trustProxy, false);
    assert.equal(s.telegramBotToken, null);
  });

  it("reads overrides", () => {
    const s = loadSettings({ PORT: "9000", ALLOW_SIGNUP: "false", MAX_CONTRACTS_PER_USER: "3", TELEGRAM_BOT_TOKEN: "1:x", PUBLIC_URL: "https://watch.example.com" });
    assert.equal(s.port, 9000);
    assert.equal(s.allowSignup, false);
    assert.equal(s.maxContractsPerUser, 3);
    assert.equal(s.telegramBotToken, "1:x");
    assert.equal(s.publicUrl, "https://watch.example.com");
  });

  it("rejects invalid values with a clear error", () => {
    assert.throws(() => loadSettings({ NOBETCI_NETWORK: "futurenet" }), SettingsError);
    assert.throws(() => loadSettings({ NOBETCI_NETWORK: "mainnet" }), /RPC_URL/);
    assert.throws(() => loadSettings({ PORT: "70000" }), SettingsError);
    assert.throws(() => loadSettings({ HEALTH_ALERT_AFTER_SECONDS: "5" }), SettingsError);
    assert.throws(() => loadSettings({ PUBLIC_URL: "not a url" }), SettingsError);
  });
});
