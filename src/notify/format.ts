import { shortAddr } from "../format.ts";
import { t, type Locale } from "../i18n.ts";
import type { Network } from "../settings.ts";
import { SEVERITY_RANK, type Alert, type AlertField, type Severity } from "../types.ts";

export const SEVERITY_COLOR: Record<Severity, number> = { critical: 0xb42318, warning: 0xdc6803, info: 0x1d4f91 };

export const severityLabel = (s: Severity, locale: Locale): string => t(locale).severity[s];

export interface Link {
  kind: "tx" | "contract";
  label: string;
  url: string;
}

export function explorer(network: Network) {
  const base = `https://stellar.expert/explorer/${network === "mainnet" ? "public" : "testnet"}`;
  return {
    tx: (hash: string) => `${base}/tx/${hash}`,
    address: (a: string) => `${base}/${a.startsWith("C") ? "contract" : "account"}/${a}`,
  };
}

/** tr: "04.12.2026 02:19:07 UTC" · en: "2026-12-04 02:19:07 UTC" */
export function formatTime(d: Date, locale: Locale = "tr"): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const time = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
  return locale === "tr"
    ? `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${time}`
    : `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${time}`;
}

/** 200 sn → tr: "3 dk 20 sn" · en: "3 min 20 s" */
export function formatDuration(ms: number, locale: Locale = "tr"): string {
  const u = t(locale).units;
  const s = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts = [d && `${d} ${u.day}`, h && `${h} ${u.hour}`, m && `${m} ${u.minute}`, (sec || s === 0) && `${sec} ${u.second}`].filter(Boolean);
  return parts.slice(0, 2).join(" ");
}

export const fieldText = (f: AlertField): string => (f.kind === "address" ? shortAddr(f.value) : f.value);

/** Uyarının explorer bağlantıları: işlem ve (contract uyarısıysa) contract sayfası. */
export function alertLinks(a: Alert, network: Network, locale: Locale = "tr"): Link[] {
  const ex = explorer(network);
  const links: Link[] = [];
  if (a.txHash) links.push({ kind: "tx", label: t(locale).notify.viewTx, url: ex.tx(a.txHash) });
  if (a.source === "rule" && a.contractId) links.push({ kind: "contract", label: t(locale).notify.contract, url: ex.address(a.contractId) });
  return links;
}

/** "Ledger 6065420 · 04.12.2026 02:19:07 UTC" */
export function footerLine(a: Alert, locale: Locale = "tr"): string {
  return [a.ledger !== null ? `Ledger ${a.ledger}` : null, formatTime(a.at, locale)].filter(Boolean).join(" · ");
}

export function highestSeverity(alerts: Alert[]): Severity {
  return alerts.reduce<Severity>((m, a) => (SEVERITY_RANK[a.severity] > SEVERITY_RANK[m] ? a.severity : m), "info");
}

/** Toplu bildirimin başlığı: "12 yeni uyarı (3 kritik)" */
export function digestHeadline(alerts: Alert[], locale: Locale = "tr"): string {
  const crit = alerts.filter((a) => a.severity === "critical").length;
  return t(locale).notify.digestHeadline(alerts.length, crit);
}

/** Konsol ve düz metin kanalları için. */
export function plainText(a: Alert, network: Network, locale: Locale = "tr"): string {
  const m = t(locale).notify;
  const lines = [
    `${severityLabel(a.severity, locale)} · ${a.title}`,
    a.source === "rule" ? `${a.contractName} · ${m.rule}: ${a.ruleId}` : a.contractName,
    ...a.fields.map((f) => `${f.label}: ${fieldText(f)}`),
    footerLine(a, locale),
    ...alertLinks(a, network, locale).map((l) => `${l.label}: ${l.url}`),
  ];
  return lines.join("\n");
}
