/**
 * Hesap e-postaları (parola sıfırlama, parola değişikliği bildirimi).
 * SMTP ayarlıysa nodemailer ile gönderilir; MAIL_TRANSPORT=log ise yalnızca sunucu günlüğüne yazılır (geliştirme için).
 */
import nodemailer, { type Transporter } from "nodemailer";
import { t, type Locale } from "./i18n.ts";
import type { Logger } from "./log.ts";
import type { Settings } from "./settings.ts";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Yanıtla denince gidecek adres (iletişim formu). */
  replyTo?: string;
}

export interface Mailer {
  send(msg: MailMessage): Promise<void>;
}

export function createMailer(settings: Settings, log: Logger): Mailer | null {
  const m = settings.mail;
  if (m.transport === "none") return null;
  if (m.transport === "log") {
    return {
      async send(msg) {
        log.warn(`E-posta gönderilmedi (MAIL_TRANSPORT=log) → ${msg.to} · ${msg.subject}\n${msg.text}`);
      },
    };
  }
  const transporter: Transporter = nodemailer.createTransport({
    host: m.smtpHost!,
    port: m.smtpPort,
    secure: m.smtpSecure,
    requireTLS: !m.smtpSecure && m.smtpRequireTls,
    auth: m.smtpUser ? { user: m.smtpUser, pass: m.smtpPass ?? "" } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  return {
    async send(msg) {
      await transporter.sendMail({ from: m.from, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html, replyTo: msg.replyTo });
    },
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Sade, tablo tabanlı HTML: e-posta istemcilerinin çoğunda aynı görünür. */
export function layout(before: string[], button: { label: string; url: string }, after: string[], footer: string): string {
  const para = (list: string[]) => list.map((x) => `<p style="margin:0 0 16px">${esc(x)}</p>`).join("");
  const b =
    `<p style="margin:24px 0"><a href="${esc(button.url)}" style="background:#1d4f91;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:4px;display:inline-block">${esc(button.label)}</a></p>` +
      `<p style="margin:0 0 16px;font-size:13px;color:#555;word-break:break-all">${esc(button.url)}</p>`;
  const f = `<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e5e8ec;font-size:12px;color:#777">${esc(footer)}</p>`;
  return (
    `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f5f7">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">` +
    `<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #d9dde3;border-radius:6px">` +
    `<tr><td style="padding:20px 28px;border-bottom:1px solid #e5e8ec;font:600 16px -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d4f91">Watchpost</td></tr>` +
    `<tr><td style="padding:24px 28px;font:15px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1f2328">${para(before)}${b}${para(after)}${f}</td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}

export function passwordResetEmail(locale: Locale, to: { email: string; name: string }, url: string, ttlMinutes: number): MailMessage {
  const m = t(locale).mail;
  const paragraphs = [m.greeting(to.name), m.resetIntro, m.resetExpiry(ttlMinutes), m.resetIgnore];
  return {
    to: to.email,
    subject: m.resetSubject,
    text: [paragraphs[0], paragraphs[1], url, paragraphs[2], paragraphs[3], "--", m.footer].join("\n\n"),
    html: layout(paragraphs.slice(0, 2), { label: m.resetButton, url }, paragraphs.slice(2), m.footer),
  };
}

export function verifyEmail(locale: Locale, to: { email: string; name: string }, url: string, ttlHours: number): MailMessage {
  const m = t(locale).mail;
  const before = [m.greeting(to.name), m.verifyIntro];
  const after = [m.verifyExpiry(ttlHours), m.verifyIgnore];
  return {
    to: to.email,
    subject: m.verifySubject,
    text: [...before, url, ...after, "--", m.footer].join("\n\n"),
    html: layout(before, { label: m.verifyButton, url }, after, m.footer),
  };
}

export function passwordChangedEmail(locale: Locale, to: { email: string; name: string }, at: Date, loginUrl: string): MailMessage {
  const m = t(locale).mail;
  const when = at.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const paragraphs = [m.greeting(to.name), m.changedIntro(when), m.changedNotYou];
  return {
    to: to.email,
    subject: m.changedSubject,
    text: [...paragraphs, loginUrl, "--", m.footer].join("\n\n"),
    html: layout(paragraphs, { label: m.changedButton, url: loginUrl }, [], m.footer),
  };
}

const utcMinute = (d: Date) => d.toISOString().replace("T", " ").slice(0, 16) + " UTC";

export type BillingNoticeKind = "trial_ending" | "renew_soon" | "expired";

/** Deneme/abonelik hatırlatmaları. */
export function billingEmail(
  locale: Locale,
  kind: BillingNoticeKind,
  to: { email: string; name: string },
  end: Date,
  billingUrl: string,
  monthlyPrice: string,
  assetCode: string,
): MailMessage {
  const m = t(locale).mail;
  const when = utcMinute(end);
  const body =
    kind === "trial_ending"
      ? { subject: m.trialEndingSubject, lines: [m.trialEndingIntro(when), m.trialEndingPrice(monthlyPrice, assetCode)] }
      : kind === "renew_soon"
        ? { subject: m.renewSoonSubject, lines: [m.renewSoonIntro(when), m.renewHow] }
        : { subject: m.expiredSubject, lines: [m.expiredIntro, m.expiredKept] };
  const paragraphs = [m.greeting(to.name), ...body.lines];
  return {
    to: to.email,
    subject: body.subject,
    text: [...paragraphs, billingUrl, "--", m.footer].join("\n\n"),
    html: layout(paragraphs, { label: m.billingButton, url: billingUrl }, [], m.footer),
  };
}

/** Ödeme makbuzu. */
export function paymentReceivedEmail(
  locale: Locale,
  to: { email: string; name: string },
  p: { amount: string; assetCode: string; plan: string; periodEnd: Date; txHash: string | null; txUrl: string | null },
  billingUrl: string,
): MailMessage {
  const m = t(locale).mail;
  const paragraphs = [
    m.greeting(to.name),
    m.paidIntro(`${p.amount} ${p.assetCode}`),
    m.paidUntil(m.planName(p.plan), utcMinute(p.periodEnd)),
    ...(p.txUrl ? [m.paidTx(p.txUrl)] : []),
  ];
  return {
    to: to.email,
    subject: m.paidSubject,
    text: [...paragraphs, billingUrl, "--", m.footer].join("\n\n"),
    html: layout(paragraphs, { label: m.billingButton, url: billingUrl }, [], m.footer),
  };
}

/** Ekip bir destek talebine yanıt verdiğinde kullanıcıya. */
export function supportReplyEmail(
  locale: Locale,
  to: { email: string; name: string },
  ticket: { id: number; subject: string },
  reply: string,
  url: string,
): MailMessage {
  const m = t(locale).mail;
  const excerpt = reply.length > 1200 ? `${reply.slice(0, 1200)}…` : reply;
  const before = [m.greeting(to.name), m.supportReplyIntro(ticket.id), excerpt];
  return {
    to: to.email,
    subject: m.supportReplySubject(ticket.id, ticket.subject),
    text: [...before, url, "--", m.footer].join("\n\n"),
    html: layout(before, { label: m.supportReplyButton, url }, [], m.footer),
  };
}

/** Bir talep ekip üyesi beklediğinde yöneticilere. */
export function supportHandoffEmail(
  locale: Locale,
  to: string,
  ticket: { id: number; subject: string; category: string; userEmail: string },
  reason: string,
  url: string,
): MailMessage {
  const m = t(locale).mail;
  const before = [m.supportNewIntro(ticket.userEmail, ticket.category), ...(reason ? [m.supportNewReason(reason)] : [])];
  return {
    to,
    subject: m.supportNewSubject(ticket.id, ticket.subject),
    text: [...before, url, "--", m.footer].join("\n\n"),
    html: layout(before, { label: m.supportNewButton, url }, [], m.footer),
  };
}

/** İletişim formundan gelen mesaj, yöneticilere. Yanıtla, gönderene gider. */
export function contactEmail(locale: Locale, to: string, c: { name: string; email: string; topic: string; message: string }, url: string): MailMessage {
  const m = t(locale).mail;
  const before = [m.contactIntro(c.name, c.email), c.message];
  return {
    to,
    replyTo: c.email,
    subject: m.contactSubject(m.contactTopics[c.topic] ?? c.topic, c.name),
    text: [...before, m.contactReplyHint, url, "--", m.footer].join("\n\n"),
    html: layout(before, { label: m.contactButton, url }, [m.contactReplyHint], m.footer),
  };
}

/** Yöneticilere işletim uyarısı (izleme kesintisi, yedek hatası). */
export function opsEmail(locale: Locale, to: string, subject: string, body: string, url: string): MailMessage {
  const m = t(locale).mail;
  return { to, subject, text: [body, url, "--", m.footer].join("\n\n"), html: layout([body], { label: m.opsButton, url }, [], m.footer) };
}
