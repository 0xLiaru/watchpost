/**
 * Ödeme sistemi: 3 günlük deneme, ardından Stellar üzerinden (varsayılan USDC) ön ödemeli abonelik.
 *
 * Kullanıcı bir plan seçince benzersiz bir memo'lu ödeme talebi oluşturulur. PaymentWatcher, ödeme hesabına gelen
 * işlemleri Horizon'dan okur; memo'su bir taleple eşleşen ödeme o talebe işlenir ve tutar tamamlanınca hesap süresi uzar.
 * Hiçbir anahtar tutulmaz: sunucu yalnızca kendi ödeme hesabının gelen ödemelerini okur.
 */
import type { Logger } from "./log.ts";
import { billingEmail, type Mailer } from "./mailer.ts";
import type { BillingSettings, PlanId } from "./settings.ts";
import { accessUntil, type PaymentOutcome, type Store, type User } from "./store.ts";

const DAY_MS = 86_400_000;
const STROOPS = 10_000_000n;

/** "19.5" → 195000000 (7 ondalık basamak; Stellar tutarlarının en küçük birimi). */
export function toStroops(amount: string): number {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!m) throw new Error(`Geçersiz tutar: ${amount}`);
  return Number(BigInt(m[1]!) * STROOPS + BigInt((m[2] ?? "").padEnd(7, "0")));
}

/** 195000000 → "19.5" */
export function fromStroops(stroops: number): string {
  const n = BigInt(stroops);
  const frac = (n % STROOPS).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${n / STROOPS}.${frac}` : `${n / STROOPS}`;
}

export type BillingStatus = "unlimited" | "trial" | "active" | "expired";

export function billingStatus(u: Pick<User, "trialEndsAt" | "paidUntil">, enabled: boolean, now = Date.now()): BillingStatus {
  if (!enabled) return "unlimited";
  if ((u.paidUntil ?? 0) > now) return "active";
  if (u.trialEndsAt > now) return "trial";
  return "expired";
}

export const hasAccess = (u: Pick<User, "trialEndsAt" | "paidUntil">, enabled: boolean, now = Date.now()): boolean =>
  !enabled || accessUntil(u) > now;

/** SEP-7 ödeme bağlantısı: destekleyen cüzdanlar tutar, varlık ve memo dolu olarak açar. */
export function sep7PayUri(b: BillingSettings, amount: string, memo: string): string {
  const q = new URLSearchParams({
    destination: b.address ?? "",
    amount,
    asset_code: b.assetCode,
    asset_issuer: b.assetIssuer,
    memo,
    memo_type: "MEMO_TEXT",
    network_passphrase: b.networkPassphrase,
  });
  return `web+stellar:pay?${q.toString().replace(/\+/g, "%20")}`;
}

export function planPrice(b: BillingSettings, plan: PlanId): { amount: string; amountStroops: number; days: number } {
  const p = b.plans[plan];
  return { amount: p.price, amountStroops: toStroops(p.price), days: p.days };
}

// Horizon'dan gelen ödemeleri izleme

interface HorizonPayment {
  id: string;
  paging_token: string;
  type: string;
  transaction_successful?: boolean;
  transaction_hash: string;
  created_at: string;
  from?: string;
  to?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  amount?: string;
  transaction?: { memo?: string; memo_type?: string };
}

const PAYMENT_TYPES = new Set(["payment", "path_payment_strict_receive", "path_payment_strict_send"]);

export interface PaymentWatcherOptions {
  billing: BillingSettings;
  store: Store;
  log: Logger;
  /** Talep tamamen ödendiğinde ya da eksik/fazla ödeme geldiğinde çağrılır. */
  onPayment?: (outcome: PaymentOutcome) => void;
  fetch?: typeof fetch;
}

export class PaymentWatcher {
  readonly status: { lastCheckAt: string | null; lastError: string | null } = { lastCheckAt: null, lastError: null };
  private readonly o: PaymentWatcherOptions;
  private inFlight: Promise<number> | null = null;
  private missingLogged = false;

  constructor(o: PaymentWatcherOptions) {
    this.o = o;
  }

  private get cursorKey(): string {
    return `payments_cursor:${this.o.billing.address}`;
  }

  /** Yeni ödemeleri okur ve işler. Aynı anda yalnızca bir okuma yapılır. İşlenen kayıt sayısını döner. */
  poll(): Promise<number> {
    this.inFlight ??= this.pollInner().finally(() => (this.inFlight = null));
    return this.inFlight;
  }

  private async pollInner(): Promise<number> {
    const { billing, store, log } = this.o;
    const doFetch = this.o.fetch ?? fetch;
    let processed = 0;
    // Ödeme hesabına ilk ödeme talebinden önce gelen ödemeler (hesabın eski geçmişi) yok sayılır.
    // Talep yoksa eşleşecek bir şey de yoktur; konum yine ilerletilir.
    const firstInvoiceAt = store.firstInvoiceAt(billing.address!);
    const since = firstInvoiceAt === null ? Infinity : firstInvoiceAt - 3600_000;
    try {
      for (let page = 0; page < 20; page++) {
        // "now" kullanılmaz: Horizon'da istek anından sonrasını döndürür ve yeni kayıt yoksa konum ilerlemez,
        // bu yüzden iki sorgu arasında gelen ödemeler kaçardı. Baştan okunur, yukarıdaki tarih süzgeci uygulanır.
        const cursor = store.getState(this.cursorKey) ?? "0";
        const url = `${billing.horizonUrl}/accounts/${billing.address}/payments?order=asc&limit=200&join=transactions&cursor=${encodeURIComponent(cursor)}`;
        const res = await doFetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
        if (res.status === 404) {
          // Hesap ağda henüz yok (fonlanmamış). Ödeme gelemez; hesap açılınca kendiliğinden çalışır.
          if (!this.missingLogged) log.warn(`Ödeme hesabı ${billing.address} ağda bulunamadı; hesabı fonlayıp ${billing.assetCode} güven hattı (trustline) ekleyin.`);
          this.missingLogged = true;
          break;
        }
        if (!res.ok) throw new Error(`Horizon HTTP ${res.status}`);
        this.missingLogged = false;
        const body = (await res.json()) as { _embedded?: { records?: HorizonPayment[] } };
        const records = body._embedded?.records ?? [];
        for (const r of records) {
          const payment = this.incoming(r);
          if (payment && Date.parse(payment.paidAt) >= since) {
            const outcome = store.recordPayment(payment);
            this.report(outcome, payment.amountStroops, payment.memo);
            processed++;
          }
          store.setState(this.cursorKey, r.paging_token);
        }
        if (records.length < 200) break;
      }
      this.status.lastError = null;
    } catch (e) {
      this.status.lastError = (e as Error).message;
      throw e;
    } finally {
      this.status.lastCheckAt = new Date().toISOString();
    }
    return processed;
  }

  private incoming(r: HorizonPayment) {
    const b = this.o.billing;
    if (!PAYMENT_TYPES.has(r.type) || r.transaction_successful === false) return null;
    if (r.to !== b.address || r.asset_type === "native" || r.asset_code !== b.assetCode || r.asset_issuer !== b.assetIssuer) return null;
    if (!r.amount || !r.from) return null;
    const t = r.transaction;
    const memo = t && (t.memo_type === "text" || t.memo_type === "id") ? (t.memo ?? null) : null;
    return { opId: r.id, txHash: r.transaction_hash, from: r.from, amountStroops: toStroops(r.amount), memo, paidAt: r.created_at };
  }

  private report(outcome: PaymentOutcome, amount: number, memo: string | null): void {
    const { log, billing } = this.o;
    const amt = `${fromStroops(amount)} ${billing.assetCode}`;
    if (outcome.kind === "paid") {
      log.info(`Ödeme alındı: ${outcome.invoice.amount} ${billing.assetCode} (son parça ${amt}), talep #${outcome.invoice.id}, hesap #${outcome.user.id}`);
    }
    else if (outcome.kind === "partial") log.warn(`Eksik ödeme: ${amt}, talep #${outcome.invoice.id} (henüz tamamlanmadı)`);
    else if (outcome.kind === "extra") log.warn(`Zaten ödenmiş talebe ek ödeme: ${amt}, talep #${outcome.invoice.id}; elle inceleyin`);
    else if (outcome.kind === "unmatched") log.warn(`Eşleşmeyen ödeme: ${amt}, memo "${memo ?? ""}"; elle inceleyin`);
    if (outcome.kind !== "duplicate" && outcome.kind !== "unmatched") this.o.onPayment?.(outcome);
  }

  async run(intervalMs: number, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.poll().catch((e) => this.o.log.error("Ödemeler okunamadı", e));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, intervalMs);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done);
      });
    }
  }
}

// Hatırlatmalar

export interface BillingRemindersOptions {
  billing: BillingSettings;
  store: Store;
  mailer: Mailer | null;
  publicUrl: string;
  log: Logger;
  /** Bir hesabın izleme hakkı bittiğinde çağrılır (kurallar hemen yeniden yüklensin diye). */
  onExpired?: () => void;
  now?: () => number;
}

/**
 * Deneme bitmeden 1 gün, abonelik bitmeden 3 gün önce ve süre dolduğunda birer kez e-posta gönderir.
 * Her hatırlatma (tür + bitiş anı) yalnızca bir kez gider; ödeme yapılıp bitiş anı değişirse yeni dönem için yeniden gider.
 */
export class BillingReminders {
  private readonly o: BillingRemindersOptions;
  constructor(o: BillingRemindersOptions) {
    this.o = o;
  }

  check(): void {
    const { store, mailer, billing, publicUrl } = this.o;
    const now = (this.o.now ?? Date.now)();
    let expired = 0;
    for (const u of store.usersNearAccessEnd(now, 3 * DAY_MS)) {
      const end = accessUntil(u);
      const paid = (u.paidUntil ?? 0) >= u.trialEndsAt && u.paidUntil !== null;
      let kind: "trial_ending" | "renew_soon" | "expired" | null = null;
      if (end <= now) kind = "expired";
      else if (paid) kind = "renew_soon";
      else if (end - now <= DAY_MS) kind = "trial_ending";
      if (!kind || !store.markBillingNotice(u.id, kind, end, now)) continue;
      if (kind === "expired") expired++;
      if (mailer) {
        mailer
          .send(billingEmail(u.locale, kind, u, new Date(end), `${publicUrl}/billing`, billing.plans.monthly.price, billing.assetCode))
          .catch((e: unknown) => this.o.log.error("Abonelik hatırlatması gönderilemedi", e));
      }
    }
    if (expired > 0) this.o.onExpired?.();
  }
}
