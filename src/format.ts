import { t, type Locale } from "./i18n.ts";

const DECIMAL_RE = /^\d+(\.\d+)?$/;

/** "1250.5" gibi bir tutarı, verilen ondalık basamağa göre en küçük birime çevirir. */
export function parseUnits(value: string, decimals: number): bigint {
  const v = value.trim();
  if (!DECIMAL_RE.test(v)) throw new Error(`Invalid amount: "${value}"`);
  const [int = "0", frac = ""] = v.split(".");
  if (frac.length > decimals) throw new Error(`"${value}" has more than ${decimals} fractional digits`);
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** En küçük birimdeki tutarı makine biçiminde ("1250.5") döner; formlarda ve API'de kullanılır. */
export function unitsToDecimal(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const frac = decimals > 0 ? (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${abs / base}${frac ? "." + frac : ""}`;
}

/** En küçük birimdeki tutarı kullanıcının dilinde okunabilir hale getirir (tr: 1.250,5 · en: 1,250.5). */
export function formatUnits(value: bigint, decimals: number, locale: Locale = "tr"): string {
  const { group, decimal } = t(locale).number;
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const int = (abs / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, group);
  const frac = decimals > 0 ? (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${int}${frac ? decimal + frac : ""}`;
}

export function shortAddr(addr: string | null | undefined): string {
  if (!addr) return "?";
  return addr.length > 12 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

/** Olay değerinden tutarı çıkarır: i128, sayı ya da { amount } haritası (CAP-67 muxed transfer). */
export function toBigInt(v: unknown): bigint | null {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  if (v !== null && typeof v === "object" && "amount" in v) {
    return toBigInt((v as { amount: unknown }).amount);
  }
  return null;
}

/** SAC transfer olaylarının 4. topic'i SEP-11 varlık adıdır: "native" ya da "USDC:G...". */
export function assetLabel(topic: unknown): string | null {
  if (typeof topic !== "string") return null;
  if (topic === "native") return "XLM";
  const i = topic.indexOf(":");
  return i > 0 ? topic.slice(0, i) : null;
}
