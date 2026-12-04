import { StrKey } from "@stellar/stellar-sdk";
import { parseUnits } from "./format.ts";
import { UserError, t, type Locale } from "./i18n.ts";
import { SEVERITY_RANK, type Severity } from "./types.ts";

interface BaseRule {
  /** Veritabanındaki kural kimliği (metin olarak). */
  id: string;
  severity: Severity;
  /** Aynı kural bu süre içinde tekrar tetiklenirse bildirim gönderilmez. 0 = her seferinde. */
  cooldownSeconds: number;
}

/** Belirli bir tutarın üstündeki token hareketleri (transfer, burn, clawback...). */
export interface LargeTransferRule extends BaseRule {
  type: "large_transfer";
  minAmount: bigint;
  decimals: number;
  symbol: string | null;
  eventNames: string[];
  /** Sadece bu adreslerden çıkan hareketler (ör. korunan kasa contract'ı). */
  from: string[] | null;
  to: string[] | null;
}

/** Yetki/sahiplik değişikliği ya da contract güncellemesi olayları. */
export interface AdminChangeRule extends BaseRule {
  type: "admin_change";
  eventNames: string[];
}

/** Belirtilen adlardaki her olay için uyarı. */
export interface EventWatchRule extends BaseRule {
  type: "event_watch";
  eventNames: string[];
}

/** Kısa sürede olağandışı sayıda olay. */
export interface VolumeSpikeRule extends BaseRule {
  type: "volume_spike";
  windowSeconds: number;
  maxEvents: number;
  eventNames: string[] | null;
}

export type RuleConfig = LargeTransferRule | AdminChangeRule | EventWatchRule | VolumeSpikeRule;
export type RuleType = RuleConfig["type"];
export const RULE_TYPES: RuleType[] = ["large_transfer", "admin_change", "event_watch", "volume_spike"];

export const DEFAULT_TRANSFER_EVENTS = ["transfer", "burn", "clawback"];
export const DEFAULT_ADMIN_EVENTS = [
  "set_admin",
  "admin_changed",
  "set_owner",
  "transfer_ownership",
  "ownership_transferred",
  "upgrade",
  "upgraded",
];

const SEVERITIES = Object.keys(SEVERITY_RANK) as Severity[];
const RULE_NAME_RE = /^[\p{L}\p{N}_-]{1,60}$/u;
const EVENT_NAME_RE = /^[A-Za-z0-9_]{1,32}$/;

/** Veritabanında saklanan, doğrulanmış kural parametreleri (JSON). Tutarlar ondalık metin olarak tutulur. */
export type RuleParams =
  | { minAmount: string; decimals: number; symbol: string | null; eventNames: string[]; from: string[] | null; to: string[] | null }
  | { eventNames: string[] }
  | { windowSeconds: number; maxEvents: number; eventNames: string[] | null };

export interface ValidRule {
  name: string;
  type: RuleType;
  severity: Severity;
  cooldownSeconds: number;
  enabled: boolean;
  params: RuleParams;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

export const isContractAddress = (v: unknown): v is string => typeof v === "string" && StrKey.isValidContract(v);
const isStellarAddress = (v: string) => StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v);

/** "a, b" ya da ["a","b"] → ["a","b"]; boşsa null. */
function list(v: unknown): string[] | null {
  if (v === undefined || v === null || v === "") return null;
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : null;
  if (!items) return [""];
  const out = items.map((x) => (typeof x === "string" ? x.trim() : "")).filter((x, i, a) => x !== "" || a.length === 1);
  return out.length ? [...new Set(out)] : null;
}

function eventNames(v: unknown, locale: Locale, required: boolean): string[] | null {
  const names = list(v);
  if (!names) {
    if (required) throw new UserError(400, t(locale).errors.eventNamesInvalid, "eventNames");
    return null;
  }
  if (names.length > 20 || !names.every((n) => EVENT_NAME_RE.test(n))) {
    throw new UserError(400, t(locale).errors.eventNamesInvalid, "eventNames");
  }
  return names;
}

function addresses(v: unknown, locale: Locale, field: string): string[] | null {
  const items = list(v);
  if (!items) return null;
  for (const a of items) if (!isStellarAddress(a)) throw new UserError(400, t(locale).errors.addressListInvalid(a || "—"), field);
  if (items.length > 50) throw new UserError(400, t(locale).errors.addressListInvalid("…"), field);
  return items;
}

function intIn(v: unknown, min: number, max: number): number | null {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** API'den gelen kural girdisini doğrular. `current` verilirse eksik alanlar mevcut kuraldan alınır (düzenleme). */
export function validateRule(input: unknown, locale: Locale, current?: ValidRule): ValidRule {
  const e = t(locale).errors;
  if (!isObj(input)) throw new UserError(400, e.invalidJson);

  const name = input.name === undefined && current ? current.name : typeof input.name === "string" ? input.name.trim() : "";
  if (!RULE_NAME_RE.test(name)) throw new UserError(400, e.ruleNameInvalid, "name");

  const type = (input.type ?? current?.type) as RuleType;
  if (!RULE_TYPES.includes(type)) throw new UserError(400, e.ruleTypeInvalid, "type");

  const defaultSeverity: Severity = type === "large_transfer" || type === "admin_change" ? "critical" : "warning";
  const severity = (input.severity ?? current?.severity ?? defaultSeverity) as Severity;
  if (!SEVERITIES.includes(severity)) throw new UserError(400, e.severityInvalid, "severity");

  const enabled = input.enabled === undefined ? (current?.enabled ?? true) : input.enabled === true;
  const p = isObj(input.params) ? input.params : current && input.params === undefined ? (current.params as Obj) : {};

  let params: RuleParams;
  let defaultCooldown = 0;
  switch (type) {
    case "large_transfer": {
      const decimals = p.decimals === undefined || p.decimals === "" ? 7 : intIn(p.decimals, 0, 18);
      if (decimals === null) throw new UserError(400, e.decimalsInvalid, "decimals");
      const raw = typeof p.minAmount === "number" ? String(p.minAmount) : typeof p.minAmount === "string" ? p.minAmount.trim() : "";
      let amount: bigint;
      try {
        amount = parseUnits(raw, decimals);
      } catch {
        throw new UserError(400, e.amountInvalid, "minAmount");
      }
      if (amount <= 0n) throw new UserError(400, e.amountInvalid, "minAmount");
      const symbol = typeof p.symbol === "string" && p.symbol.trim() ? p.symbol.trim() : null;
      if (symbol && symbol.length > 12) throw new UserError(400, e.symbolInvalid, "symbol");
      params = {
        minAmount: raw.replace(/^0+(?=\d)/, ""),
        decimals,
        symbol,
        eventNames: eventNames(p.eventNames, locale, false) ?? DEFAULT_TRANSFER_EVENTS,
        from: addresses(p.from, locale, "from"),
        to: addresses(p.to, locale, "to"),
      };
      break;
    }
    case "admin_change":
      params = { eventNames: eventNames(p.eventNames, locale, false) ?? DEFAULT_ADMIN_EVENTS };
      break;
    case "event_watch":
      params = { eventNames: eventNames(p.eventNames, locale, true)! };
      break;
    case "volume_spike": {
      const windowSeconds = intIn(p.windowSeconds, 10, 86_400);
      if (windowSeconds === null) throw new UserError(400, e.windowInvalid, "windowSeconds");
      const maxEvents = intIn(p.maxEvents, 1, 100_000);
      if (maxEvents === null) throw new UserError(400, e.maxEventsInvalid, "maxEvents");
      params = { windowSeconds, maxEvents, eventNames: eventNames(p.eventNames, locale, false) };
      defaultCooldown = windowSeconds;
      break;
    }
  }

  const cdRaw = input.cooldownSeconds ?? (current && current.type === type ? current.cooldownSeconds : defaultCooldown);
  const cooldownSeconds = intIn(cdRaw, 0, 86_400);
  if (cooldownSeconds === null) throw new UserError(400, e.cooldownInvalid, "cooldownSeconds");

  return { name, type, severity, cooldownSeconds, enabled, params };
}

/** Saklanan kuraldan, kural motorunun kullandığı yapıyı üretir. */
export function toRuleConfig(id: string, r: Pick<ValidRule, "type" | "severity" | "cooldownSeconds" | "params">): RuleConfig {
  const base = { id, severity: r.severity, cooldownSeconds: r.cooldownSeconds };
  const p = r.params as Obj;
  switch (r.type) {
    case "large_transfer":
      return {
        ...base,
        type: "large_transfer",
        decimals: p.decimals as number,
        minAmount: parseUnits(p.minAmount as string, p.decimals as number),
        symbol: (p.symbol as string | null) ?? null,
        eventNames: p.eventNames as string[],
        from: (p.from as string[] | null) ?? null,
        to: (p.to as string[] | null) ?? null,
      };
    case "admin_change":
      return { ...base, type: "admin_change", eventNames: p.eventNames as string[] };
    case "event_watch":
      return { ...base, type: "event_watch", eventNames: p.eventNames as string[] };
    case "volume_spike":
      return {
        ...base,
        type: "volume_spike",
        windowSeconds: p.windowSeconds as number,
        maxEvents: p.maxEvents as number,
        eventNames: (p.eventNames as string[] | null) ?? null,
      };
  }
}

/** Yeni bir token contract'ı için önerilen başlangıç kuralları. */
export function tokenStarterRules(minAmount: string, decimals: number, symbol: string | null, locale: Locale): ValidRule[] {
  return [
    validateRule({ name: "large-transfer", type: "large_transfer", params: { minAmount, decimals, symbol } }, locale),
    validateRule({ name: "admin-change", type: "admin_change" }, locale),
  ];
}

export function starterRules(locale: Locale): ValidRule[] {
  return [validateRule({ name: "admin-change", type: "admin_change" }, locale)];
}
