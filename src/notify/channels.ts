import { createHmac } from "node:crypto";
import { shortAddr } from "../format.ts";
import { t, type Locale } from "../i18n.ts";
import type { Network } from "../settings.ts";
import type { Alert, Severity } from "../types.ts";
import {
  SEVERITY_COLOR,
  alertLinks,
  digestHeadline,
  explorer,
  footerLine,
  formatTime,
  highestSeverity,
  severityLabel,
} from "./format.ts";
import { postJson } from "./http.ts";

export interface Notifier {
  /** Loglarda görünen ad. */
  readonly name: string;
  /** Biriken çok sayıda uyarıyı tek mesajda özetleyebilir mi. */
  readonly supportsDigest: boolean;
  send(alert: Alert): Promise<void>;
  sendDigest?(alerts: Alert[]): Promise<void>;
}

export interface RenderContext {
  network: Network;
  locale: Locale;
}

/** Bir toplu mesajda tek tek listelenen en fazla uyarı sayısı. */
export const DIGEST_LIST_LIMIT = 15;

// Discord

const mdEsc = (s: string) => s.replace(/([\\*_~`|>\[\]])/g, "\\$1");
const DISCORD_FIELD_MAX = 1024;

export function renderDiscord(a: Alert, ctx: RenderContext): Record<string, unknown> {
  const m = t(ctx.locale).notify;
  const ex = explorer(ctx.network);
  const links = alertLinks(a, ctx.network, ctx.locale);
  const fields: { name: string; value: string; inline: boolean }[] = [];
  if (a.source === "rule") {
    fields.push({ name: m.contract, value: `[${mdEsc(a.contractName)}](${ex.address(a.contractId)})`, inline: true });
    fields.push({ name: m.ruleField, value: `\`${a.ruleId}\``, inline: true });
  }
  if (a.ledger !== null) fields.push({ name: "Ledger", value: String(a.ledger), inline: true });
  for (const f of a.fields) {
    const v = f.kind === "address" ? `[${shortAddr(f.value)}](${ex.address(f.value)})` : mdEsc(f.value);
    fields.push({ name: f.label, value: v.slice(0, DISCORD_FIELD_MAX) || "—", inline: v.length <= 40 });
  }
  if (links.length) fields.push({ name: m.links, value: links.map((l) => `[${l.label}](${l.url})`).join(" · "), inline: false });
  return {
    title: `${severityLabel(a.severity, ctx.locale)} · ${a.title}`.slice(0, 256),
    url: a.txHash ? ex.tx(a.txHash) : undefined,
    description: mdEsc(a.detail).slice(0, 4096),
    color: SEVERITY_COLOR[a.severity],
    fields: fields.slice(0, 25),
    timestamp: a.at.toISOString(),
    footer: { text: `Watchpost · ${ctx.network}` },
  };
}

export interface DiscordOptions extends RenderContext {
  webhookUrl: string;
  /** Kritik uyarılarda eklenecek bahsetme, ör. "@here" ya da "<@&ROL_ID>". */
  criticalMention?: string;
}

export class DiscordNotifier implements Notifier {
  readonly name = "discord";
  readonly supportsDigest = true;
  private readonly o: DiscordOptions;
  constructor(o: DiscordOptions) {
    this.o = o;
  }
  private payload(severity: Severity, embeds: unknown[]): Record<string, unknown> {
    const mention = severity === "critical" ? this.o.criticalMention : undefined;
    return {
      username: "Watchpost",
      content: mention,
      // Bahsetme yalnızca açıkça yapılandırıldıysa çalışır; uyarı metnindeki @'ler kimseyi çağırmaz.
      allowed_mentions: mention ? { parse: ["everyone", "roles", "users"] } : { parse: [] },
      embeds,
    };
  }
  async send(a: Alert): Promise<void> {
    await postJson(this.o.webhookUrl, this.payload(a.severity, [renderDiscord(a, this.o)]));
  }
  async sendDigest(alerts: Alert[]): Promise<void> {
    const m = t(this.o.locale).notify;
    const sev = highestSeverity(alerts);
    const list = alerts
      .slice(0, DIGEST_LIST_LIMIT)
      .map((a) => `[${severityLabel(a.severity, this.o.locale)}] **${mdEsc(a.title)}** · ${mdEsc(a.contractName)} — ${mdEsc(a.detail)}`);
    const rest = alerts.length - DIGEST_LIST_LIMIT;
    if (rest > 0) list.push(m.digestMore(rest));
    const embed = {
      title: digestHeadline(alerts, this.o.locale),
      description: list.join("\n").slice(0, 4096),
      color: SEVERITY_COLOR[sev],
      timestamp: (alerts.at(-1)?.at ?? new Date()).toISOString(),
      footer: { text: `Watchpost · ${this.o.network} · ${m.digestFooter}` },
    };
    await postJson(this.o.webhookUrl, this.payload(sev, [embed]));
  }
}

// Slack

const slackEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderSlack(a: Alert, ctx: RenderContext): Record<string, unknown> {
  const m = t(ctx.locale).notify;
  const ex = explorer(ctx.network);
  const links = alertLinks(a, ctx.network, ctx.locale);
  const head = `${severityLabel(a.severity, ctx.locale)} · ${a.title}`;
  const sub =
    a.source === "rule"
      ? `*<${ex.address(a.contractId)}|${slackEsc(a.contractName)}>* · ${m.rule} \`${slackEsc(a.ruleId)}\``
      : `*${slackEsc(a.contractName)}*`;
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: head.slice(0, 150), emoji: false } },
    { type: "section", text: { type: "mrkdwn", text: `${sub}\n${slackEsc(a.detail)}` } },
  ];
  if (a.fields.length) {
    blocks.push({
      type: "section",
      fields: a.fields.slice(0, 10).map((f) => ({
        type: "mrkdwn",
        text: `*${slackEsc(f.label)}*\n${f.kind === "address" ? `<${ex.address(f.value)}|${shortAddr(f.value)}>` : slackEsc(f.value).slice(0, 1900)}`,
      })),
    });
  }
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `${slackEsc(footerLine(a, ctx.locale))} · Watchpost · ${ctx.network}` }] });
  if (links.length) {
    blocks.push({
      type: "actions",
      elements: links.map((l, i) => ({
        type: "button",
        text: { type: "plain_text", text: l.label },
        url: l.url,
        ...(i === 0 && a.severity === "critical" ? { style: "danger" } : {}),
      })),
    });
  }
  return { text: `${head}: ${a.detail}`, blocks };
}

export interface SlackOptions extends RenderContext {
  webhookUrl: string;
}

export class SlackNotifier implements Notifier {
  readonly name = "slack";
  readonly supportsDigest = true;
  private readonly o: SlackOptions;
  constructor(o: SlackOptions) {
    this.o = o;
  }
  async send(a: Alert): Promise<void> {
    await postJson(this.o.webhookUrl, renderSlack(a, this.o));
  }
  async sendDigest(alerts: Alert[]): Promise<void> {
    const m = t(this.o.locale).notify;
    const list = alerts
      .slice(0, DIGEST_LIST_LIMIT)
      .map((a) => `[${severityLabel(a.severity, this.o.locale)}] *${slackEsc(a.title)}* · ${slackEsc(a.contractName)} — ${slackEsc(a.detail)}`);
    const rest = alerts.length - DIGEST_LIST_LIMIT;
    if (rest > 0) list.push(m.digestMore(rest));
    const headline = digestHeadline(alerts, this.o.locale);
    await postJson(this.o.webhookUrl, {
      text: headline,
      blocks: [
        { type: "header", text: { type: "plain_text", text: headline, emoji: false } },
        { type: "section", text: { type: "mrkdwn", text: list.join("\n").slice(0, 2900) } },
        { type: "context", elements: [{ type: "mrkdwn", text: `Watchpost · ${this.o.network} · ${m.digestFooter}` }] },
      ],
    });
  }
}

// Webhook

export const WEBHOOK_SCHEMA_VERSION = 1;

export function signWebhook(secret: string, timestamp: string, body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function webhookPayload(a: Alert, network: Network, locale: Locale = "en"): Record<string, unknown> {
  const { userId: _userId, ruleKey: _ruleKey, ...alert } = a;
  return {
    version: WEBHOOK_SCHEMA_VERSION,
    type: "alert",
    id: `${a.eventId}:${a.ruleKey}`,
    network,
    alert: { ...alert, at: a.at.toISOString() },
    links: Object.fromEntries(alertLinks(a, network, locale).map((l) => [l.kind, l.url])),
  };
}

export interface WebhookOptions extends RenderContext {
  url: string;
  secret: string | null;
  /** false ise adres yerel/özel bir ağı gösteriyorsa gönderilmez (SSRF koruması). */
  allowPrivate: boolean;
}

/**
 * Uyarıyı JSON olarak POST eder (her uyarı ayrı istek; toplu gönderim yapılmaz).
 * Gizli anahtar verilirse: X-Watchpost-Signature: sha256=<hex(hmac(secret, timestamp + "." + body))>
 */
export class WebhookNotifier implements Notifier {
  readonly name = "webhook";
  readonly supportsDigest = false;
  private readonly o: WebhookOptions;
  constructor(o: WebhookOptions) {
    this.o = o;
  }
  async send(a: Alert): Promise<void> {
    const body = JSON.stringify(webhookPayload(a, this.o.network, this.o.locale));
    const headers: Record<string, string> = { "x-watchpost-event": "alert" };
    if (this.o.secret) {
      const ts = Math.floor(Date.now() / 1000).toString();
      headers["x-watchpost-timestamp"] = ts;
      headers["x-watchpost-signature"] = signWebhook(this.o.secret, ts, body);
    }
    await postJson(this.o.url, body, headers, 10_000, { blockPrivate: !this.o.allowPrivate });
  }
}
