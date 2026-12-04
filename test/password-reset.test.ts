import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { passwordChangedEmail, passwordResetEmail } from "../src/mailer.ts";
import { Outbox } from "../src/notify/index.ts";
import { startServer } from "../src/server.ts";
import { SettingsError, loadSettings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { WatcherStatus } from "../src/watcher.ts";
import { seedUser, silentLog, spyFactory, testSettings } from "./helpers.ts";

describe("password reset storage", () => {
  it("links expire, are single-use and close every session", () => {
    const store = new Store(":memory:");
    const { userId } = seedUser(store, "a@example.com");
    store.createSession({ tokenHash: "s1", userId, expiresAt: Date.now() + 60_000, userAgent: null });
    const now = 1_000_000;
    store.createPasswordReset(userId, "h1", now + 60_000, now);
    assert.equal(store.passwordResetUser("h1", now + 59_999), userId);
    assert.equal(store.passwordResetUser("h1", now + 60_000), null, "expired");
    assert.equal(store.consumePasswordReset("h1", "new-hash", now + 60_000), null);

    assert.equal(store.consumePasswordReset("h1", "new-hash", now + 1), userId);
    assert.equal(store.userById(userId)?.passwordHash, "new-hash");
    assert.equal(store.sessionUser("s1"), null);
    assert.equal(store.consumePasswordReset("h1", "other", now + 2), null, "single use");

    store.createPasswordReset(userId, "h2", now + 10, now);
    store.purgeExpired(now + 10);
    assert.equal(store.passwordResetUser("h2", now), null, "purged");
  });

  it("upgrades a v3 database without losing accounts, and gives existing accounts a trial", () => {
    const dir = mkdtempSync(join(tmpdir(), "nobetci-"));
    try {
      const path = join(dir, "db.sqlite");
      const s1 = new Store(path);
      seedUser(s1, "keep@example.com");
      s1.close();
      // Turn the file back into a v3 database (before password reset and billing).
      const raw = new DatabaseSync(path);
      raw.exec(`
        DROP TABLE password_resets; DROP TABLE payments; DROP TABLE invoices; DROP TABLE billing_notices;
        ALTER TABLE users DROP COLUMN trial_ends_at; ALTER TABLE users DROP COLUMN paid_until;
        DROP TABLE admin_log; ALTER TABLE users DROP COLUMN suspended_at;
        DROP TABLE support_messages; DROP TABLE support_tickets;
        DROP TABLE email_verifications; DROP TABLE contact_messages; ALTER TABLE users DROP COLUMN email_verified_at; ALTER TABLE users DROP COLUMN terms_accepted_at;
        PRAGMA user_version = 3;
      `);
      raw.close();
      const s2 = new Store(path);
      const user = s2.userByEmail("keep@example.com")!;
      assert.ok(user);
      const days = (user.trialEndsAt - Date.now()) / 86_400_000;
      assert.ok(days > 2.9 && days <= 3, `trial of 3 days, got ${days}`);
      assert.equal(user.paidUntil, null);
      s2.createPasswordReset(user.id, "h", Date.now() + 1000);
      s2.close();
    } finally {
      // Windows may keep the file locked briefly; a leftover temp folder is harmless.
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    }
  });
});

describe("account emails", () => {
  it("escape user input and include a plain-text version", () => {
    const m = passwordResetEmail("en", { email: "x@example.com", name: "<b>Eve</b>" }, "https://watch.example.com/reset-password?token=abc", 60);
    assert.equal(m.subject, "Reset your Nöbetçi password");
    assert.ok(m.html.includes("Hello &lt;b&gt;Eve&lt;/b&gt;,"));
    assert.ok(!m.html.includes("<b>Eve"));
    assert.ok(m.text.includes("https://watch.example.com/reset-password?token=abc"));
    assert.ok(m.text.includes("60 minutes"));
    const c = passwordChangedEmail("tr", { email: "x@example.com", name: "Ayşe" }, new Date("2026-12-04T10:30:00Z"), "https://w.example.com/forgot-password");
    assert.ok(c.text.includes("2026-12-04 10:30 UTC"));
  });
});

describe("mail settings", () => {
  it("is off without SMTP, and requires a sender with SMTP", () => {
    assert.equal(loadSettings({}).mail.transport, "none");
    assert.throws(() => loadSettings({ SMTP_HOST: "smtp.example.com" }), /MAIL_FROM/);
    const s = loadSettings({ SMTP_HOST: "smtp.example.com", MAIL_FROM: "Nöbetçi <a@example.com>", SMTP_PORT: "465", SMTP_USER: "u", SMTP_PASS: "p" });
    assert.equal(s.mail.transport, "smtp");
    assert.equal(s.mail.smtpSecure, true, "port 465 uses TLS from the start");
    assert.equal(loadSettings({ SMTP_HOST: "h", MAIL_FROM: "a@b.co" }).mail.smtpSecure, false);
    assert.equal(loadSettings({ MAIL_TRANSPORT: "log" }).mail.transport, "log");
    assert.throws(() => loadSettings({ MAIL_TRANSPORT: "smtp" }), SettingsError);
    assert.throws(() => loadSettings({ MAIL_TRANSPORT: "carrier-pigeon" }), SettingsError);
  });

  it("without a mailer the API says reset is unavailable", async () => {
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
      const meta = await (await fetch(`${base}/api/meta`)).json();
      assert.equal(meta.passwordReset, false);
      const r = await fetch(`${base}/api/auth/forgot`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-nobetci-request": "1" },
        body: JSON.stringify({ email: "a@example.com" }),
      });
      assert.equal(r.status, 503);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
