import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { Backups } from "../src/backup.ts";
import { Store } from "../src/store.ts";
import { silentLog } from "./helpers.ts";

describe("database backups", () => {
  it("writes a consistent copy and keeps only the newest ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "watchpost-backup-"));
    try {
      const store = new Store(join(dir, "live.db"));
      store.createUser({ email: "keep@example.com", name: "Keep", passwordHash: "x", locale: "en" });
      const backups = new Backups({ store, dir: join(dir, "backups"), keep: 2, log: silentLog });
      const files = [0, 1, 2].map((i) => backups.run(new Date(Date.UTC(2026, 11, 4, 10, i))));
      assert.ok(files.every(Boolean));
      assert.deepEqual(backups.list(), ["watchpost-20261204-100200.db", "watchpost-20261204-100100.db"]);
      assert.equal(readdirSync(join(dir, "backups")).length, 2, "no partial files left");

      const copy = new DatabaseSync(files[2]!);
      const row = copy.prepare("SELECT email FROM users").get() as { email: string };
      copy.close();
      assert.equal(row.email, "keep@example.com");
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports failures instead of throwing", () => {
    let failed: unknown = null;
    const backups = new Backups({
      store: { backupTo: () => { throw new Error("disk full"); } },
      dir: join(tmpdir(), `watchpost-fail-${process.pid}`),
      keep: 3,
      log: silentLog,
      onError: (e) => (failed = e),
    });
    assert.equal(backups.run(), null);
    assert.match(String(failed), /disk full/);
    rmSync(join(tmpdir(), `watchpost-fail-${process.pid}`), { recursive: true, force: true });
  });
});
