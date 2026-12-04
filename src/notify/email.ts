import { t } from "../i18n.ts";
import { layout, type Mailer, type MailMessage } from "../mailer.ts";
import type { Alert } from "../types.ts";
import type { Notifier, RenderContext } from "./channels.ts";
import { DIGEST_LIST_LIMIT } from "./channels.ts";
import { alertLinks, digestHeadline, fieldText, footerLine, formatTime, severityLabel } from "./format.ts";

export interface EmailOptions extends RenderContext {
  mailer: Mailer;
  to: string;
  /** Panel adresi; e-postadaki düğme uyarılar sayfasına gider. */
  appUrl: string;
}

/** Uyarıyı e-postaya çevirir: konu satırında önem ve başlık, gövdede alanlar ve bağlantılar. */
export function renderEmail(a: Alert, o: EmailOptions): MailMessage {
  const m = t(o.locale);
  const sev = severityLabel(a.severity, o.locale);
  const lines = [
    a.source === "rule" ? `${a.contractName} · ${m.notify.rule}: ${a.ruleId}` : a.contractName,
    ...(a.fields.length ? a.fields.map((f) => `${f.label}: ${fieldText(f)}`) : [a.detail]),
    footerLine(a, o.locale),
  ];
  const links = alertLinks(a, o.network, o.locale);
  const button = links[0] ?? { label: m.notify.openAlerts, url: `${o.appUrl}/alerts` };
  const after = [...links.slice(1).map((l) => `${l.label}: ${l.url}`), m.notify.emailWhy];
  return {
    to: o.to,
    subject: `[${sev}] ${a.title} · ${a.contractName}`.slice(0, 200),
    text: [`${sev} · ${a.title}`, ...lines, ...links.map((l) => `${l.label}: ${l.url}`), "--", m.notify.emailWhy].join("\n"),
    html: layout([`${sev} · ${a.title}`, ...lines], button, after, m.mail.footer),
  };
}

export function renderEmailDigest(alerts: Alert[], o: EmailOptions): MailMessage {
  const m = t(o.locale);
  const head = digestHeadline(alerts, o.locale);
  const lines = alerts.slice(0, DIGEST_LIST_LIMIT).map((a) => `[${severityLabel(a.severity, o.locale)}] ${a.title} · ${a.contractName} — ${a.detail} (${formatTime(a.at, o.locale)})`);
  const rest = alerts.length - DIGEST_LIST_LIMIT;
  const body = [m.notify.digestNote, ...lines, ...(rest > 0 ? [m.notify.digestMore(rest)] : [])];
  const url = `${o.appUrl}/alerts`;
  return {
    to: o.to,
    subject: head.slice(0, 200),
    text: [head, ...body, url, "--", m.notify.emailWhy].join("\n"),
    html: layout([head, ...body], { label: m.notify.openAlerts, url }, [m.notify.emailWhy], m.mail.footer),
  };
}

export class EmailNotifier implements Notifier {
  readonly name = "email";
  readonly supportsDigest = true;
  private readonly o: EmailOptions;
  constructor(o: EmailOptions) {
    this.o = o;
  }
  async send(a: Alert): Promise<void> {
    await this.o.mailer.send(renderEmail(a, this.o));
  }
  async sendDigest(alerts: Alert[]): Promise<void> {
    await this.o.mailer.send(renderEmailDigest(alerts, this.o));
  }
}
