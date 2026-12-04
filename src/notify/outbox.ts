import type { Logger } from "../log.ts";
import type { DueDelivery, StoredChannel, Store } from "../store.ts";
import type { Alert } from "../types.ts";
import type { Notifier } from "./channels.ts";
import { formatDuration } from "./format.ts";
import { DeliveryError } from "./http.ts";

export interface OutboxOptions {
  /** Bir teslimat en fazla kaç kez denenir; sonra "başarısız" olarak işaretlenir. */
  maxAttempts?: number;
  /** Bir kanalda bu kadar ya da daha fazla uyarı birikmişse tek bir toplu mesaj gönderilir. */
  digestThreshold?: number;
  /** İlk yeniden deneme gecikmesi; her denemede 3 katına çıkar. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Toplu mesaj desteklemeyen kanallarda bir turda en fazla kaç teslimat işlenir. */
  batchSize?: number;
  /** Aynı anda en fazla kaç kanala gönderim yapılır. */
  concurrency?: number;
  now?: () => number;
}

/** Bir toplu mesajın kapsayabileceği en fazla uyarı (mesajda ilk 15'i listelenir, kalanı sayı olarak). */
const DIGEST_MAX = 1000;

export interface FlushResult {
  sent: number;
  retried: number;
  failed: number;
}

/** Kanal kaydından bildirimci üretir (kullanıcının diline göre). */
export type NotifierFactory = (channel: StoredChannel) => Notifier;

/**
 * Kalıcı bildirim kuyruğu. Uyarılar önce veritabanına (kanal başına bir teslimat kaydıyla) yazılır,
 * sonra bu kuyruktan gönderilir. Böylece:
 *  - servis çökse bile bekleyen bildirimler yeniden başlayınca gönderilir,
 *  - bir kanal geçici olarak erişilemezse artan aralıklarla yeniden denenir (429'da karşı tarafın istediği kadar beklenir),
 *  - kalıcı hatalarda (yanlış token gibi) boşuna denenmez, panelde "başarısız" görünür,
 *  - kısa sürede çok sayıda uyarı biriktiğinde kanallar boğulmaz, tek bir özet mesaj gider,
 *  - bir kullanıcının sorunlu kanalı başka kullanıcıların bildirimlerini geciktirmez.
 */
export class Outbox {
  private readonly store: Store;
  private readonly factory: NotifierFactory;
  private readonly log: Logger;
  private readonly o: Required<OutboxOptions>;
  private inFlight: Promise<FlushResult> | null = null;
  private again = false;

  constructor(store: Store, factory: NotifierFactory, log: Logger, opts: OutboxOptions = {}) {
    this.store = store;
    this.factory = factory;
    this.log = log;
    this.o = {
      maxAttempts: 12,
      digestThreshold: 5,
      baseDelayMs: 5_000,
      maxDelayMs: 60 * 60_000,
      batchSize: 50,
      concurrency: 8,
      now: Date.now,
      ...opts,
    };
  }

  /** Uyarıyı ve kullanıcının uygun kanallarına teslimatlarını kaydeder. Daha önce kaydedildiyse null döner. */
  record(alert: Alert): number | null {
    return this.store.insertAlert(alert, this.store.channelIdsFor(alert.userId, alert.severity), this.o.now());
  }

  /** Başarısız teslimatları yeniden kuyruğa alır ve gönderimi hemen başlatır. */
  retryFailed(userId: number, channelId?: number): number {
    const n = this.store.requeueFailed(userId, channelId, this.o.now());
    if (n > 0) this.kick();
    return n;
  }

  /** Beklemeden arka planda gönderimi başlatır. İzleme döngüsünü bildirim gönderimine bağlamaz. */
  kick(): void {
    this.flush().catch((e) => this.log.error("Bildirim kuyruğu işlenemedi", e));
  }

  /** Vadesi gelmiş tüm teslimatları gönderir. Aynı anda tek bir tur çalışır; çakışan çağrılar bir tur daha ister. */
  flush(): Promise<FlushResult> {
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    this.inFlight = (async () => {
      const total: FlushResult = { sent: 0, retried: 0, failed: 0 };
      try {
        do {
          this.again = false;
          const r = await this.flushOnce();
          total.sent += r.sent;
          total.retried += r.retried;
          total.failed += r.failed;
        } while (this.again);
      } finally {
        this.inFlight = null;
      }
      return total;
    })();
    return this.inFlight;
  }

  private async flushOnce(): Promise<FlushResult> {
    const result: FlushResult = { sent: 0, retried: 0, failed: 0 };
    const queue = this.store.dueChannelIds(this.o.now());
    // Kanallar birbirini beklemez; aynı anda en fazla `concurrency` kanala gönderilir.
    const workers = Array.from({ length: Math.min(this.o.concurrency, queue.length) }, async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await this.flushChannel(id, result);
    });
    await Promise.all(workers);
    return result;
  }

  private async flushChannel(channelId: number, result: FlushResult): Promise<void> {
    const ch = this.store.channelById(channelId);
    let notifier: Notifier | null = null;
    let setupError: string | null = null;
    if (!ch) setupError = "channel deleted";
    else if (!ch.enabled) setupError = "channel disabled";
    else {
      try {
        notifier = this.factory(ch);
      } catch (e) {
        setupError = (e as Error).message;
      }
    }

    const limit = notifier?.supportsDigest ? DIGEST_MAX : this.o.batchSize;
    const due = this.store.dueDeliveries(channelId, this.o.now(), limit);
    if (due.length === 0) return;
    const label = ch ? `${ch.type}#${ch.id}` : `#${channelId}`;

    if (!notifier) {
      for (const d of due) this.store.markFailed(d.id, d.attempts, setupError ?? "unavailable", this.o.now());
      result.failed += due.length;
      return;
    }

    if (notifier.supportsDigest && notifier.sendDigest && due.length >= this.o.digestThreshold) {
      try {
        await notifier.sendDigest(due.map((d) => d.alert));
        this.store.markSent(due.map((d) => d.id), this.o.now());
        result.sent += due.length;
        this.log.info(`${label}: ${due.length} uyarı tek bir toplu mesajla gönderildi`);
      } catch (e) {
        this.log.warn(`${label}: ${due.length} uyarılık toplu mesaj gönderilemedi (${(e as Error).message})`);
        for (const d of due) this.failure(label, d, e, result, false);
      }
      return;
    }

    for (const d of due) {
      try {
        await notifier.send(d.alert);
        this.store.markSent([d.id], this.o.now());
        result.sent++;
      } catch (e) {
        this.failure(label, d, e, result);
        // Kanal sorunluysa (429, bağlantı hatası) sıradakileri şimdi zorlamıyoruz; sıra korunur.
        if (!(e instanceof DeliveryError) || e.retryable) break;
      }
    }
  }

  private failure(label: string, d: DueDelivery, e: unknown, result: FlushResult, verbose = true): void {
    const attempts = d.attempts + 1;
    const msg = (e as Error).message ?? String(e);
    const retryable = !(e instanceof DeliveryError) || e.retryable;
    const where = `${label} · alert #${d.alertId}`;

    if (!retryable || attempts >= this.o.maxAttempts) {
      this.store.markFailed(d.id, attempts, msg, this.o.now());
      result.failed++;
      this.log.warn(
        retryable
          ? `${where}: ${attempts} denemeden sonra gönderilemedi, vazgeçildi. Son hata: ${msg}`
          : `${where}: kalıcı hata, tekrar denenmeyecek (${msg})`,
      );
      return;
    }
    const backoff = Math.min(this.o.baseDelayMs * 3 ** (attempts - 1), this.o.maxDelayMs);
    const delay = e instanceof DeliveryError && e.retryAfterMs !== null ? Math.max(e.retryAfterMs, 1000) : backoff;
    this.store.markRetry(d.id, attempts, this.o.now() + delay, msg, this.o.now());
    result.retried++;
    if (verbose) this.log.warn(`${where}: gönderilemedi (${msg}); ${formatDuration(delay)} sonra yeniden denenecek (${attempts}/${this.o.maxAttempts})`);
  }

  /** signal iptal edilene kadar düzenli aralıklarla kuyruğu işler (yeniden denemeler için). */
  async run(intervalMs: number, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.flush().catch((e) => this.log.error("Bildirim kuyruğu işlenemedi", e));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, intervalMs);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
}
