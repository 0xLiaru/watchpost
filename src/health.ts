import { t, type Locale } from "./i18n.ts";
import type { Logger } from "./log.ts";
import { formatDuration, formatTime } from "./notify/format.ts";
import type { User } from "./store.ts";
import type { Alert } from "./types.ts";
import type { AlertSink, WatcherStatus } from "./watcher.ts";

export interface HealthMonitorOptions {
  status: WatcherStatus;
  outbox: AlertSink;
  /** Sistem uyarılarının gönderileceği kullanıcılar (en az bir contract izleyenler). */
  users: () => User[];
  /** Bu süre boyunca başarılı bir okuma olmazsa kesinti uyarısı gönderilir. */
  thresholdSeconds: number;
  log: Logger;
  now?: () => number;
  /** Kesinti başladığında ve bittiğinde çağrılır (yöneticilere e-posta için). */
  onChange?: (e: { down: boolean; since: number; now: number; lastError: string | null }) => void;
}

type SystemAlert = Pick<Alert, "severity" | "title" | "detail" | "fields" | "eventId" | "at">;

/**
 * Watchpost'un kendisini izler. Stellar RPC'den uzun süre olay okunamazsa her kullanıcıya "izleme kesintisi" (kritik),
 * düzelince "izleme yeniden çalışıyor" (bilgi) uyarısı gönderir. Sessizce durmuş bir izleme servisi kullanıcıya
 * her şey yolundaymış gibi görünür; bu sınıf bunu önler.
 */
export class HealthMonitor {
  private readonly o: Required<HealthMonitorOptions>;
  /** Kesinti varsa: son başarılı okumanın zamanı (ms). */
  private downSince: number | null = null;

  constructor(opts: HealthMonitorOptions) {
    this.o = { now: Date.now, onChange: () => {}, ...opts };
  }

  get isDown(): boolean {
    return this.downSince !== null;
  }

  check(): void {
    const { status, thresholdSeconds, log } = this.o;
    const now = this.o.now();
    const lastOk = Date.parse(status.lastSuccessAt ?? status.startedAt);
    const stale = now - lastOk > thresholdSeconds * 1000;

    if (stale && this.downSince === null) {
      this.downSince = lastOk;
      log.error(`İzleme ${formatDuration(now - lastOk)} boyunca olay okuyamadı; kesinti uyarısı gönderiliyor`);
      this.o.onChange({ down: true, since: lastOk, now, lastError: status.lastError ?? null });
      this.emit((locale) => {
        const m = t(locale).health;
        return {
          severity: "critical",
          title: m.outageTitle,
          detail: m.outageDetail(formatDuration(now - lastOk, locale)),
          fields: [
            { label: m.lastSuccess, value: status.lastSuccessAt ? formatTime(new Date(lastOk), locale) : m.noneYet },
            { label: m.lastError, value: status.lastError ?? m.unknown },
          ],
          eventId: `system:outage:${lastOk}`,
          at: new Date(now),
        };
      });
    } else if (!stale && this.downSince !== null) {
      const since = this.downSince;
      this.downSince = null;
      log.info(`İzleme yeniden çalışıyor (kesinti: ${formatDuration(now - since)})`);
      this.o.onChange({ down: false, since, now, lastError: null });
      this.emit((locale) => {
        const m = t(locale).health;
        return {
          severity: "info",
          title: m.recoveredTitle,
          detail: m.recoveredDetail,
          fields: [
            { label: m.outageDuration, value: formatDuration(now - since, locale) },
            { label: m.outageStart, value: formatTime(new Date(since), locale) },
          ],
          eventId: `system:recovered:${since}`,
          at: new Date(now),
        };
      });
    }
  }

  private emit(build: (locale: Locale) => SystemAlert): void {
    let any = false;
    for (const u of this.o.users()) {
      const id = this.o.outbox.record({
        ...build(u.locale),
        userId: u.id,
        source: "system",
        ruleKey: "system",
        ruleId: "health",
        ruleType: "system_health",
        contractId: "system",
        contractName: t(u.locale).health.serviceName,
        txHash: null,
        ledger: null,
      });
      if (id !== null) any = true;
    }
    if (any) this.o.outbox.kick();
  }
}
