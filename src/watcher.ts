import { decodeEvent } from "./decode.ts";
import type { Logger } from "./log.ts";
import type { EventSource } from "./rpc.ts";
import { RpcError } from "./rpc.ts";
import type { RuleBinding, RuleEngine } from "./rules.ts";
import type { ScanGroup, Store } from "./store.ts";
import type { Alert, ContractEvent } from "./types.ts";

/** Uyarıların gittiği yer (Outbox). Testlerde sahtesi kullanılabilir. */
export interface AlertSink {
  record(alert: Alert): number | null;
  kick(): void;
}

export interface WatcherOptions {
  source: EventSource;
  store: Store;
  engine: RuleEngine;
  outbox: AlertSink;
  /** Tüm kullanıcıların etkin kurallarını döner; kurallar değiştiğinde yeniden çağrılır. */
  loadRules: () => RuleBinding[];
  /** İlk açılışta kaç ledger geriden başlanacağı. Sonradan eklenen contract'lar eklendikleri andan itibaren izlenir. */
  startFromLedgersAgo: number;
  log: Logger;
  pageLimit?: number;
  /** Bir grup için bir turda en fazla kaç sayfa okunacağı; geride kalınca döngünün kilitlenmesini önler. */
  maxPagesPerPoll?: number;
  /** Kurallar en geç bu aralıkla yeniden yüklenir (değişiklik bildirimi kaçsa bile). */
  reloadIntervalMs?: number;
  now?: () => number;
}

export interface WatcherStatus {
  startedAt: string;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  latestLedger: number | null;
  eventsProcessed: number;
  alertsRaised: number;
  watchedContracts: number;
}

/** Stellar RPC'den tüm kullanıcıların contract olaylarını okur, kurallardan geçirir ve uyarıları kuyruğa yazar. */
export class Watcher {
  readonly status: WatcherStatus = {
    startedAt: new Date().toISOString(),
    lastPollAt: null,
    lastSuccessAt: null,
    lastError: null,
    latestLedger: null,
    eventsProcessed: 0,
    alertsRaised: 0,
    watchedContracts: 0,
  };
  private readonly o: Required<WatcherOptions>;
  private dirty = true;
  private lastReload = 0;
  private firstPoll = true;

  /** Son tur sayfa sınırına takıldıysa true: okunmamış olay var, beklemeden devam edilmeli. */
  behind = false;

  constructor(opts: WatcherOptions) {
    this.o = { pageLimit: 1000, maxPagesPerPoll: 10, reloadIntervalMs: 60_000, now: Date.now, ...opts };
  }

  /** Kullanıcı bir contract ya da kural eklediğinde/değiştirdiğinde çağrılır; bir sonraki turda yeniden yüklenir. */
  markRulesChanged(): void {
    this.dirty = true;
  }

  private reloadIfNeeded(): void {
    const now = this.o.now();
    if (!this.dirty && now - this.lastReload < this.o.reloadIntervalMs) return;
    this.o.engine.setRules(this.o.loadRules());
    this.dirty = false;
    this.lastReload = now;
  }

  /** Bir tur: her okuma grubunun yeni olaylarını işler. İşlenen olay sayısını döner. */
  async pollOnce(): Promise<number> {
    const { source, store } = this.o;
    this.status.lastPollAt = new Date().toISOString();
    let processed = 0;
    try {
      this.reloadIfNeeded();
      const groups = store.syncScanGroups(this.o.engine.contractAddresses);
      this.status.watchedContracts = groups.reduce((n, g) => n + g.addresses.length, 0);

      let latest: number | null = null;
      if (groups.length === 0 || groups.some((g) => !g.cursor)) {
        latest = await source.getLatestLedger();
        this.status.latestLedger = latest;
      }

      this.behind = false;
      for (const g of groups) processed += await this.pollGroup(g, latest);
      this.firstPoll = false;

      this.status.eventsProcessed += processed;
      this.status.lastSuccessAt = new Date().toISOString();
      this.status.lastError = null;
      return processed;
    } catch (e) {
      this.status.eventsProcessed += processed;
      this.status.lastError = (e as Error).message;
      throw e;
    }
  }

  private async pollGroup(g: ScanGroup, latest: number | null): Promise<number> {
    const { source, store, engine, outbox, log } = this.o;
    let cursor = g.cursor ?? undefined;
    let startLedger: number | undefined;
    if (!cursor) {
      const back = this.firstPoll ? this.o.startFromLedgersAgo : 0;
      startLedger = Math.max(1, (latest ?? (await source.getLatestLedger())) - back);
      log.info(`Okuma grubu ${g.id} (${g.addresses.length} contract) ${startLedger} numaralı ledger'dan başlıyor`);
    }

    let processed = 0;
    try {
      for (let page = 0; page < this.o.maxPagesPerPoll; page++) {
        const res = await source.getEvents({ cursor, startLedger, contractIds: g.addresses, limit: this.o.pageLimit });
        this.status.latestLedger = Math.max(this.status.latestLedger ?? 0, res.latestLedger);

        const decoded: ContractEvent[] = [];
        for (const raw of res.events) {
          if (raw.inSuccessfulContractCall === false) continue;
          try {
            decoded.push(decodeEvent(raw));
          } catch (e) {
            log.warn(`Olay çözülemedi, atlanıyor (${raw.id})`, e);
          }
        }
        store.recordEvents(decoded);

        let newAlerts = 0;
        for (const ev of decoded) {
          processed++;
          for (const alert of engine.evaluate(ev)) {
            // Uyarı ve kanal teslimatları birlikte kalıcı olarak yazılır; aynı olay tekrar işlenirse yazılmaz.
            if (outbox.record(alert) === null) continue;
            this.status.alertsRaised++;
            newAlerts++;
          }
        }
        // Gönderim arka planda yapılır: yavaş bir kanal izlemeyi geciktirmez.
        if (newAlerts > 0) outbox.kick();

        store.setGroupCursor(g.id, res.cursor);
        cursor = res.cursor;
        startLedger = undefined;
        if (res.events.length < this.o.pageLimit) break;
        if (page === this.o.maxPagesPerPoll - 1) this.behind = true;
      }
    } catch (e) {
      // Cursor RPC'nin sakladığı aralığın dışına düştüyse grup güncel ledger'dan yeniden başlar; aradaki olaylar kaçırılmış olur.
      if (e instanceof RpcError && e.code === -32600) {
        log.warn(`Okuma grubu ${g.id}: RPC cursor'ı kabul etmedi; güncel ledger'dan yeniden başlatılıyor. Aradaki olaylar kaçırılmış olabilir.`);
        store.setGroupCursor(g.id, null);
      }
      this.status.eventsProcessed += processed;
      throw e;
    }
    return processed;
  }

  /** signal iptal edilene kadar düzenli aralıklarla pollOnce çalıştırır. Hatalarda bekleme süresini artırır. */
  async run(intervalMs: number, signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        const n = await this.pollOnce();
        if (n > 0) this.o.log.debug(`${n} olay işlendi`);
        failures = 0;
      } catch (e) {
        failures++;
        this.o.log.error(`İzleme turu başarısız (${failures}. kez)`, e);
      }
      if (failures === 0 && this.behind) {
        // Geride kaldık (ör. kesinti sonrası): beklemeden okumaya devam et, ama olay döngüsüne nefes aldır.
        await new Promise((r) => setImmediate(r));
        continue;
      }
      const wait = failures === 0 ? intervalMs : Math.min(intervalMs * 2 ** failures, 60_000);
      await sleep(wait, signal);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}
