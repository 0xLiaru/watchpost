import { isLocale, t, type Locale } from "./i18n.ts";
import type { Logger } from "./log.ts";
import type { Store } from "./store.ts";

interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  first_name?: string;
}

interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  chat: TgChat;
  from?: { language_code?: string };
  text?: string;
}

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

export interface TelegramBotOptions {
  token: string;
  apiBase: string;
  store: Store;
  log: Logger;
  /** Yeni bir kanal bağlandığında çağrılır. */
  onConnected?: (userId: number, channelId: number) => void;
}

const START_RE = /^\/start(?:@\w+)?(?:\s+([A-Za-z0-9_-]{8,64}))?\s*$/;
const OFFSET_KEY = "telegram_update_offset";

/**
 * Platformun Telegram botu. Kullanıcı panelde "Telegram'ı bağla" dediğinde tek kullanımlık bir kod üretilir;
 * kullanıcı t.me/<bot>?start=<kod> bağlantısını açınca bot bu sohbeti hesabına bildirim kanalı olarak ekler.
 * Böylece kullanıcının sohbet ID'si bulmasına ya da kendi botunu kurmasına gerek kalmaz.
 */
export class TelegramBot {
  private readonly o: TelegramBotOptions;
  username: string | null = null;

  constructor(o: TelegramBotOptions) {
    this.o = o;
  }

  private async call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    const res = await fetch(`${this.o.apiBase}/bot${this.o.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
    if (!body?.ok) throw new Error(`Telegram ${method}: ${body?.description ?? `HTTP ${res.status}`}`);
    return body.result as T;
  }

  /** Botun kullanıcı adını öğrenir; token geçersizse hata fırlatır. */
  async init(): Promise<string> {
    const me = await this.call<{ username: string }>("getMe");
    this.username = me.username;
    return me.username;
  }

  linkUrls(code: string): { chat: string; group: string } | null {
    if (!this.username) return null;
    return {
      chat: `https://t.me/${this.username}?start=${code}`,
      group: `https://t.me/${this.username}?startgroup=${code}`,
    };
  }

  /** Bir güncellemeyi işler. Testlerde doğrudan çağrılabilir. */
  async handle(update: TgUpdate): Promise<void> {
    const msg = update.message;
    if (!msg?.text) return;
    const m = START_RE.exec(msg.text.trim());
    if (!m) return;
    const lang: Locale = isLocale(msg.from?.language_code?.slice(0, 2)) ? (msg.from!.language_code!.slice(0, 2) as Locale) : "en";
    const reply = (text: string) =>
      this.call("sendMessage", {
        chat_id: msg.chat.id,
        message_thread_id: msg.is_topic_message ? msg.message_thread_id : undefined,
        text,
      }).catch((e) => this.o.log.warn("Telegram yanıtı gönderilemedi", e));

    const code = m[1];
    if (!code) return void (await reply(t(lang).telegram.help));

    const userId = this.o.store.consumeTelegramLink(code);
    const user = userId === null ? null : this.o.store.userById(userId);
    if (!user) return void (await reply(t(lang).telegram.invalidCode));

    const chatTitle =
      msg.chat.type === "private"
        ? [msg.chat.first_name, msg.chat.username ? `@${msg.chat.username}` : null].filter(Boolean).join(" ") || t(user.locale).telegram.chatPrivate
        : (msg.chat.title ?? String(msg.chat.id));
    const config: Record<string, string> = { chatId: String(msg.chat.id), chatTitle: chatTitle.slice(0, 80) };
    if (msg.is_topic_message && msg.message_thread_id) config.threadId = String(msg.message_thread_id);

    const existing = this.o.store.listChannels(user.id).find((c) => c.type === "telegram" && c.config.chatId === config.chatId);
    let channelId: number;
    if (existing) {
      this.o.store.updateChannel(user.id, existing.id, { ...existing, config: { ...existing.config, ...config }, enabled: true });
      channelId = existing.id;
    } else {
      channelId = this.o.store.createChannel(user.id, {
        type: "telegram",
        name: `Telegram · ${chatTitle}`.slice(0, 60),
        minSeverity: "info",
        config,
      });
    }
    this.o.log.info(`Telegram sohbeti bağlandı (kullanıcı #${user.id}, kanal #${channelId})`);
    this.o.onConnected?.(user.id, channelId);
    await reply(t(user.locale).telegram.connected(user.email));
  }

  /** Uzun sorgulama (long polling) ile güncellemeleri alır. */
  async run(signal: AbortSignal): Promise<void> {
    let offset = Number(this.o.store.getState(OFFSET_KEY) ?? 0) || 0;
    let failures = 0;
    while (!signal.aborted) {
      try {
        const updates = await this.call<TgUpdate[]>(
          "getUpdates",
          { offset, timeout: 25, allowed_updates: ["message"] },
          35_000,
        );
        failures = 0;
        for (const u of updates) {
          offset = u.update_id + 1;
          this.o.store.setState(OFFSET_KEY, String(offset));
          await this.handle(u).catch((e) => this.o.log.error("Telegram güncellemesi işlenemedi", e));
        }
      } catch (e) {
        if (signal.aborted) break;
        failures++;
        if (failures === 1 || failures % 20 === 0) this.o.log.warn(`Telegram güncellemeleri alınamadı (${failures}. kez)`, e);
        await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** failures, 60_000)));
      }
    }
  }
}
