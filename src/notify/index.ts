import { UserError, t, type Locale } from "../i18n.ts";
import type { Settings } from "../settings.ts";
import { CHANNEL_TYPES, type ChannelType, type StoredChannel } from "../store.ts";
import { SEVERITY_RANK, type Severity } from "../types.ts";
import type { Mailer } from "../mailer.ts";
import { DiscordNotifier, SlackNotifier, TelegramNotifier, WebhookNotifier, type Notifier } from "./channels.ts";
import { EmailNotifier } from "./email.ts";
import { pointsToPrivateNetwork } from "./http.ts";

export * from "./channels.ts";
export * from "./format.ts";
export * from "./http.ts";
export * from "./outbox.ts";
export * from "./email.ts";

const SEVERITIES = Object.keys(SEVERITY_RANK) as Severity[];

export interface ValidChannel {
  type: ChannelType;
  name: string;
  minSeverity: Severity;
  enabled: boolean;
  config: Record<string, string>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

/**
 * Kanal girdisini doğrular. Düzenlemede gizli alanlar (webhook adresi, imza anahtarı) boş bırakılırsa
 * mevcut değer korunur; böylece panel gizli değerleri hiç geri göstermek zorunda kalmaz.
 */
export async function validateChannel(
  input: unknown,
  locale: Locale,
  settings: Pick<Settings, "telegramBotToken" | "allowPrivateWebhooks">,
  current?: StoredChannel,
  /** E-posta kanalı için: sunucuda e-posta gönderimi var mı ve hesabın (doğrulanmış) adresi. */
  account?: { mailer: boolean; email: string; verified: boolean },
): Promise<ValidChannel> {
  const e = t(locale).errors;
  if (!isObj(input)) throw new UserError(400, e.invalidJson);
  const type = (current?.type ?? input.type) as ChannelType;
  if (!CHANNEL_TYPES.includes(type)) throw new UserError(400, e.channelTypeInvalid, "type");

  const name = input.name === undefined && current ? current.name : str(input.name) || t(locale).channelTypes[type];
  if (name.length < 1 || name.length > 60) throw new UserError(400, e.channelNameInvalid, "name");

  const minSeverity = (input.minSeverity ?? current?.minSeverity ?? "info") as Severity;
  if (!SEVERITIES.includes(minSeverity)) throw new UserError(400, e.severityInvalid, "minSeverity");
  const enabled = input.enabled === undefined ? (current?.enabled ?? true) : input.enabled === true;

  const c = isObj(input.config) ? input.config : {};
  const prev = current?.config ?? {};
  const keep = (key: string) => (c[key] === undefined || str(c[key]) === "" ? (prev[key] ?? "") : str(c[key]));
  const config: Record<string, string> = {};

  switch (type) {
    case "telegram": {
      if (!settings.telegramBotToken) throw new UserError(400, e.telegramUnavailable, "type");
      const chatId = keep("chatId");
      if (!/^-?\d{1,20}$/.test(chatId)) throw new UserError(400, e.telegramChatInvalid, "chatId");
      config.chatId = chatId;
      const thread = c.threadId === undefined ? (prev.threadId ?? "") : str(c.threadId);
      if (thread && !/^\d{1,12}$/.test(thread)) throw new UserError(400, e.telegramThreadInvalid, "threadId");
      if (thread) config.threadId = thread;
      if (prev.chatTitle && prev.chatId === chatId) config.chatTitle = prev.chatTitle;
      break;
    }
    case "discord": {
      const url = keep("webhookUrl");
      if (!/^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(url)) {
        throw new UserError(400, e.discordUrlInvalid, "webhookUrl");
      }
      config.webhookUrl = url;
      const mention = c.criticalMention === undefined ? (prev.criticalMention ?? "") : str(c.criticalMention);
      if (mention && !/^(@here|@everyone|<@!?\d{5,25}>|<@&\d{5,25}>)$/.test(mention)) {
        throw new UserError(400, e.mentionInvalid, "criticalMention");
      }
      if (mention) config.criticalMention = mention;
      break;
    }
    case "slack": {
      const url = keep("webhookUrl");
      if (!/^https:\/\/hooks\.slack\.com\/(services|workflows|triggers)\/[\w/-]+$/.test(url)) {
        throw new UserError(400, e.slackUrlInvalid, "webhookUrl");
      }
      config.webhookUrl = url;
      break;
    }
    case "email": {
      // Kötüye kullanımı önlemek için uyarılar yalnızca hesabın kendi, doğrulanmış adresine gider.
      if (!account?.mailer) throw new UserError(400, e.emailChannelUnavailable, "type");
      if (!account.verified) throw new UserError(400, e.emailChannelUnverified, "type");
      config.to = account.email;
      break;
    }
    case "webhook": {
      const url = keep("url");
      let parsed: URL | null = null;
      try {
        parsed = new URL(url);
      } catch {
        parsed = null;
      }
      const okProtocol = parsed && (parsed.protocol === "https:" || (settings.allowPrivateWebhooks && parsed.protocol === "http:"));
      if (!parsed || !okProtocol || url.length > 500 || parsed.username || parsed.password) {
        throw new UserError(400, e.webhookUrlInvalid, "url");
      }
      if (!settings.allowPrivateWebhooks && (await pointsToPrivateNetwork(url))) throw new UserError(400, e.webhookPrivate, "url");
      config.url = url;
      const secret = input.clearSecret === true ? "" : keep("secret");
      if (secret.length > 200) throw new UserError(400, e.secretInvalid, "secret");
      if (secret) config.secret = secret;
      break;
    }
  }
  return { type, name, minSeverity, enabled, config };
}

function mask(value: string, visible = 4): string {
  return value.length <= visible ? "••••" : `••••${value.slice(-visible)}`;
}

/** Kanalın panelde gösterilecek, gizli değer içermeyen özeti. */
export function publicChannelConfig(ch: StoredChannel): Record<string, string | boolean> {
  const c = ch.config;
  switch (ch.type) {
    case "telegram":
      return { chatId: c.chatId ?? "", threadId: c.threadId ?? "", chatTitle: c.chatTitle ?? "" };
    case "discord": {
      const m = /webhooks\/(\d+)\/([\w-]+)$/.exec(c.webhookUrl ?? "");
      return { target: m ? `discord.com/api/webhooks/${m[1]}/${mask(m[2] ?? "")}` : "", criticalMention: c.criticalMention ?? "" };
    }
    case "slack": {
      const path = (c.webhookUrl ?? "").replace(/^https:\/\/hooks\.slack\.com\//, "");
      return { target: `hooks.slack.com/${path.split("/").slice(0, -1).join("/")}/${mask(path.split("/").at(-1) ?? "")}` };
    }
    case "webhook": {
      let target = "";
      try {
        const u = new URL(c.url ?? "");
        target = `${u.host}${u.pathname}`;
      } catch {
        target = "";
      }
      return { target, hasSecret: Boolean(c.secret) };
    }
    case "email":
      return { target: c.to ?? "" };
  }
}

/** Saklanan kanaldan bildirimci üretir. */
export function notifierFor(
  ch: StoredChannel,
  locale: Locale,
  settings: Pick<Settings, "network" | "telegramBotToken" | "telegramApiBase" | "allowPrivateWebhooks" | "publicUrl">,
  mailer: Mailer | null = null,
): Notifier {
  const ctx = { network: settings.network, locale };
  const c = ch.config;
  switch (ch.type) {
    case "telegram":
      if (!settings.telegramBotToken) throw new Error("telegram bot is not configured");
      return new TelegramNotifier({
        ...ctx,
        botToken: settings.telegramBotToken,
        apiBase: settings.telegramApiBase,
        chatId: c.chatId ?? "",
        threadId: c.threadId || undefined,
      });
    case "discord":
      return new DiscordNotifier({ ...ctx, webhookUrl: c.webhookUrl ?? "", criticalMention: c.criticalMention || undefined });
    case "slack":
      return new SlackNotifier({ ...ctx, webhookUrl: c.webhookUrl ?? "" });
    case "webhook":
      return new WebhookNotifier({ ...ctx, url: c.url ?? "", secret: c.secret || null, allowPrivate: settings.allowPrivateWebhooks });
    case "email":
      if (!mailer) throw new Error("email is not configured");
      return new EmailNotifier({ ...ctx, mailer, to: c.to ?? "", appUrl: settings.publicUrl });
  }
}
