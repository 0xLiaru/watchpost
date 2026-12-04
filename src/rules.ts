import { assetLabel, formatUnits, shortAddr, toBigInt } from "./format.ts";
import { t, type Locale } from "./i18n.ts";
import type { AdminChangeRule, EventWatchRule, LargeTransferRule, RuleConfig, VolumeSpikeRule } from "./rule-schema.ts";
import type { Alert, AlertField, ContractEvent } from "./types.ts";

export interface Finding {
  title: string;
  detail: string;
  fields: AlertField[];
}

/** G... (hesap), C... (contract) ya da M... (muxed) Stellar adresine benziyorsa döner. */
export const asAddress = (v: unknown): string | null =>
  typeof v === "string" && /^[GCM][A-Z2-7]{55,68}$/.test(v) ? v : null;

function describeValue(v: unknown): string {
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)) ?? String(v);
  } catch {
    return String(v);
  }
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Adresleri kısaltır, diğer değerleri en fazla 60 karakterle gösterir. */
function brief(v: unknown): string {
  const addr = asAddress(v);
  return addr ? shortAddr(addr) : clip(describeValue(v), 60);
}

/** Bir değeri alan olarak gösterir: adresse tam adres + bağlantı, değilse kısaltılmış metin. */
function valueField(label: string, v: unknown, max = 200): AlertField {
  const addr = asAddress(v);
  return addr ? { label, value: addr, kind: "address" } : { label, value: clip(describeValue(v), max) };
}

export function checkLargeTransfer(r: LargeTransferRule, ev: ContractEvent, locale: Locale = "tr"): Finding | null {
  if (!ev.name || !r.eventNames.includes(ev.name)) return null;
  const amount = toBigInt(ev.value);
  if (amount === null || amount < r.minAmount) return null;

  // SEP-41: transfer(from, to) / burn(from) / clawback([admin,] from). Eski clawback biçiminde ilk adres
  // admin'dir; bu yüzden clawback için topic'lerdeki son adres alınır (sondaki varlık adı adres sayılmaz).
  const from =
    ev.name === "clawback"
      ? (ev.topics.slice(1).map(asAddress).filter((a) => a !== null).at(-1) ?? null)
      : asAddress(ev.topics[1]);
  const to = ev.name === "transfer" ? asAddress(ev.topics[2]) : null;
  if (r.from && (!from || !r.from.includes(from))) return null;
  if (r.to && (!to || !r.to.includes(to))) return null;

  const m = t(locale).alert;
  const symbol = r.symbol ?? (ev.name === "transfer" ? assetLabel(ev.topics[3]) : null) ?? "";
  const unit = symbol ? " " + symbol : "";
  const amountText = `${formatUnits(amount, r.decimals, locale)}${unit}`;
  const route = to ? `${shortAddr(from)} → ${shortAddr(to)}` : m.sourceOnly(shortAddr(from));

  const fields: AlertField[] = [
    { label: m.amount, value: amountText },
    { label: m.threshold, value: `${formatUnits(r.minAmount, r.decimals, locale)}${unit}` },
  ];
  if (from) fields.push({ label: ev.name === "transfer" ? m.sender : m.sourceAccount, value: from, kind: "address" });
  if (to) fields.push({ label: m.recipient, value: to, kind: "address" });
  return {
    title: ev.name === "transfer" ? m.largeTransfer : m.largeOther(ev.name),
    detail: `${amountText} (${route})`,
    fields,
  };
}

function eventFields(ev: ContractEvent, locale: Locale, valueMax = 200): AlertField[] {
  const m = t(locale).alert;
  const fields: AlertField[] = [{ label: m.event, value: ev.name ?? "?" }];
  ev.topics.slice(1).forEach((x, i) => fields.push(valueField(m.param(i + 1), x)));
  fields.push(valueField(m.value, ev.value, valueMax));
  return fields;
}

export function checkAdminChange(r: AdminChangeRule, ev: ContractEvent, locale: Locale = "tr"): Finding | null {
  if (!ev.name || !r.eventNames.includes(ev.name)) return null;
  const m = t(locale).alert;
  const extra = ev.topics.slice(1).map(brief).join(", ");
  return { title: m.adminChange, detail: m.adminDetail(ev.name, extra, brief(ev.value)), fields: eventFields(ev, locale) };
}

export function checkEventWatch(r: EventWatchRule, ev: ContractEvent, locale: Locale = "tr"): Finding | null {
  if (!ev.name || !r.eventNames.includes(ev.name)) return null;
  return {
    title: t(locale).alert.eventWatch(ev.name),
    detail: clip(describeValue(ev.value), 140),
    fields: eventFields(ev, locale, 500),
  };
}

/** Bir kuralın kime ait olduğu ve hangi contract üzerinde çalıştığı. */
export interface RuleBinding {
  rule: RuleConfig;
  ruleName: string;
  userId: number;
  locale: Locale;
  contractAddress: string;
  contractName: string;
}

/**
 * Tüm kullanıcıların kurallarını olaylara uygular. Cooldown ve kayan pencere durumu kural kimliğine göre
 * bellekte tutulur; kurallar yeniden yüklendiğinde (kullanıcı bir kuralı düzenlediğinde) korunur.
 */
export class RuleEngine {
  private byContract = new Map<string, RuleBinding[]>();
  private readonly lastFired = new Map<string, number>();
  private readonly windows = new Map<string, number[]>();
  /** Kural tanımı değişince pencere sıfırlanır; değişmeyen kuralların durumu korunur. */
  private signatures = new Map<string, string>();

  constructor(bindings: RuleBinding[] = []) {
    this.setRules(bindings);
  }

  setRules(bindings: RuleBinding[]): void {
    const next = new Map<string, RuleBinding[]>();
    const sigs = new Map<string, string>();
    for (const b of bindings) {
      const list = next.get(b.contractAddress) ?? [];
      list.push(b);
      next.set(b.contractAddress, list);
      sigs.set(b.rule.id, JSON.stringify(b.rule, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    }
    for (const [id, sig] of this.signatures) {
      if (sigs.get(id) !== sig) {
        this.lastFired.delete(id);
        this.windows.delete(id);
      }
    }
    this.byContract = next;
    this.signatures = sigs;
  }

  get contractAddresses(): string[] {
    return [...this.byContract.keys()];
  }

  evaluate(ev: ContractEvent): Alert[] {
    const bindings = this.byContract.get(ev.contractId);
    if (!bindings) return [];
    const alerts: Alert[] = [];
    const now = ev.closedAt.getTime();

    for (const b of bindings) {
      const { rule } = b;
      const finding = this.check(b, ev, now);
      if (!finding) continue;

      const last = this.lastFired.get(rule.id);
      if (rule.cooldownSeconds > 0 && last !== undefined && now - last < rule.cooldownSeconds * 1000) continue;
      this.lastFired.set(rule.id, now);

      alerts.push({
        userId: b.userId,
        source: "rule",
        ruleKey: rule.id,
        ruleId: b.ruleName,
        ruleType: rule.type,
        severity: rule.severity,
        contractId: b.contractAddress,
        contractName: b.contractName,
        title: finding.title,
        detail: finding.detail,
        fields: finding.fields,
        txHash: ev.txHash || null,
        ledger: ev.ledger,
        eventId: ev.id,
        at: ev.closedAt,
      });
    }
    return alerts;
  }

  private check(b: RuleBinding, ev: ContractEvent, now: number): Finding | null {
    const { rule, locale } = b;
    switch (rule.type) {
      case "large_transfer":
        return checkLargeTransfer(rule, ev, locale);
      case "admin_change":
        return checkAdminChange(rule, ev, locale);
      case "event_watch":
        return checkEventWatch(rule, ev, locale);
      case "volume_spike":
        return this.checkVolumeSpike(rule, ev, now, locale);
    }
  }

  private checkVolumeSpike(r: VolumeSpikeRule, ev: ContractEvent, now: number, locale: Locale): Finding | null {
    if (r.eventNames && (!ev.name || !r.eventNames.includes(ev.name))) return null;
    const times = this.windows.get(r.id) ?? [];
    times.push(now);
    const cutoff = now - r.windowSeconds * 1000;
    while (times.length > 0 && (times[0] ?? now) <= cutoff) times.shift();
    this.windows.set(r.id, times);
    if (times.length <= r.maxEvents) return null;
    const m = t(locale).alert;
    const what = r.eventNames ? r.eventNames.join("/") : m.anyEvent;
    return {
      title: m.volumeSpike,
      detail: m.volumeDetail(r.windowSeconds, times.length, what, r.maxEvents),
      fields: [
        { label: m.eventCount, value: String(times.length) },
        { label: m.threshold, value: m.volumeThreshold(r.maxEvents, r.windowSeconds) },
        { label: m.eventType, value: what },
      ],
    };
  }
}
