/**
 * Otomatik veritabanı yedeği. SQLite'ın VACUUM INTO komutu, çalışan veritabanının tutarlı bir kopyasını
 * kilitlemeden tek dosya olarak yazar. Yedekler BACKUP_DIR klasöründe tutulur, en yeni BACKUP_KEEP tanesi saklanır.
 */
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "./log.ts";

export interface BackupTarget {
  backupTo(file: string): void;
}

export interface BackupOptions {
  store: BackupTarget;
  dir: string;
  keep: number;
  log: Logger;
  onError?: (err: unknown) => void;
}

const NAME = /^watchpost-\d{8}-\d{6}\.db$/;

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

export class Backups {
  private readonly o: BackupOptions;
  constructor(o: BackupOptions) {
    this.o = o;
  }

  /** Bir yedek alır, eskileri siler. Yedeğin yolunu döner; hata olursa null. */
  run(now = new Date()): string | null {
    const { dir, store, log } = this.o;
    const file = join(dir, `watchpost-${stamp(now)}.db`);
    const tmp = `${file}.partial`;
    try {
      mkdirSync(dir, { recursive: true });
      rmSync(tmp, { force: true });
      store.backupTo(tmp);
      // Yarım kalmış bir yedek, tamamlanmış gibi görünmesin.
      renameSync(tmp, file);
      const size = statSync(file).size;
      log.info(`Veritabanı yedeği alındı: ${file} (${Math.round(size / 1024)} KB)`);
      this.prune();
      return file;
    } catch (e) {
      rmSync(tmp, { force: true });
      log.error("Veritabanı yedeği alınamadı", e);
      this.o.onError?.(e);
      return null;
    }
  }

  /** Yedek dosyaları, en yeni önce. */
  list(): string[] {
    try {
      return readdirSync(this.o.dir)
        .filter((f) => NAME.test(f))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }

  private prune(): void {
    for (const f of this.list().slice(Math.max(1, this.o.keep))) rmSync(join(this.o.dir, f), { force: true });
  }
}
