import { dirname, join } from "node:path";
import { Networks, StrKey } from "@stellar/stellar-sdk";

/** Sunucu ayarları ortam değişkenlerinden okunur (Docker ve barındırma platformlarıyla uyumlu). */
export type Network = "testnet" | "mainnet";

export interface Settings {
  network: Network;
  rpcUrl: string;
  host: string;
  port: number;
  /** Kullanıcıların paneli açtığı adres; çerez güvenliği ve Telegram bağlantıları için kullanılır. */
  publicUrl: string;
  dbPath: string;
  pollIntervalSeconds: number;
  /** İlk açılışta kaç ledger geriden başlanacağı. */
  startFromLedgersAgo: number;
  healthAlertAfterSeconds: number;
  /** Otomatik veritabanı yedeği; intervalHours 0 ise kapalı. */
  backup: { dir: string; intervalHours: number; keep: number };
  allowSignup: boolean;
  maxContractsPerUser: number;
  maxRulesPerContract: number;
  maxChannelsPerUser: number;
  telegramBotToken: string | null;
  telegramApiBase: string;
  /** Webhook adreslerinin yerel/özel ağları göstermesine izin verir (yalnızca geliştirme ve testler için). */
  allowPrivateWebhooks: boolean;
  /** Ters vekil arkasında istemci IP'si için X-Forwarded-For başlığına güvenilir. */
  trustProxy: boolean;
  mail: MailSettings;
  billing: BillingSettings;
  /** Bu adreslerle giriş yapan hesaplar yöneticidir (küçük harfe çevrilmiş). */
  adminEmails: string[];
  support: SupportSettings;
  /** Yeni hesaplar e-postalarını doğrulamadan contract/kanal ekleyemez (yalnızca e-posta gönderimi açıksa uygulanır). */
  requireEmailVerification: boolean;
  /** Hizmeti sunan kişi/şirket: yasal sayfalarda ve sayfa altında gösterilir. */
  operator: { name: string; email: string | null; address: string | null; country: string };
}

/**
 * Destek talepleri her zaman açıktır. İlk yanıtı kim verir:
 * faq: ücretsiz, sunucu içinde çalışan SSS asistanı (varsayılan) · claude: Claude (ANTHROPIC_API_KEY gerekir) · off: talepler doğrudan ekibe.
 */
export type SupportMode = "faq" | "claude" | "off";

export interface SupportSettings {
  mode: SupportMode;
  model: string;
  effort: "low" | "medium" | "high";
  /** Bir hesabın 24 saatte alabileceği en fazla yapay zekâ yanıtı (maliyet sınırı). */
  aiDailyLimit: number;
}

export type PlanId = "monthly" | "yearly";

/**
 * Ödeme: kullanıcı Stellar üzerinden (varsayılan USDC) PAYMENT_ADDRESS hesabına memo ile öder; sunucu Horizon'dan izler.
 * PAYMENT_ADDRESS yoksa ödeme kapalıdır ve herkes sınırsız süre kullanır (kendi sunucunuzda çalıştırma).
 */
export interface BillingSettings {
  enabled: boolean;
  trialDays: number;
  address: string | null;
  assetCode: string;
  assetIssuer: string;
  horizonUrl: string;
  networkPassphrase: string;
  plans: Record<PlanId, { price: string; days: number }>;
}

/** Circle'ın resmî USDC ihraççıları. */
export const USDC_ISSUER: Record<Network, string> = {
  mainnet: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};

/** smtp: gerçek gönderim · log: e-posta sunucu günlüğüne yazılır (geliştirme) · none: parola sıfırlama kapalı. */
export interface MailSettings {
  transport: "smtp" | "log" | "none";
  from: string;
  smtpHost: string | null;
  smtpPort: number;
  /** true: bağlantı baştan TLS (genelde 465) · false: STARTTLS (genelde 587). */
  smtpSecure: boolean;
  smtpRequireTls: boolean;
  smtpUser: string | null;
  smtpPass: string | null;
}

export class SettingsError extends Error {}

function str(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const v = env[key]?.trim();
  return v ? v : undefined;
}

function int(env: NodeJS.ProcessEnv, key: string, def: number, min: number, max: number): number {
  const raw = str(env, key);
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new SettingsError(`${key} ${min} ile ${max} arasında bir tam sayı olmalı (verilen: "${raw}")`);
  return n;
}

function bool(env: NodeJS.ProcessEnv, key: string, def: boolean): boolean {
  const raw = str(env, key)?.toLowerCase();
  if (raw === undefined) return def;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  throw new SettingsError(`${key} true ya da false olmalı (verilen: "${raw}")`);
}

function price(env: NodeJS.ProcessEnv, key: string, def: string): string {
  const raw = str(env, key) ?? def;
  if (!/^\d{1,9}(\.\d{1,7})?$/.test(raw) || Number(raw) <= 0) throw new SettingsError(`${key} pozitif bir tutar olmalı, en fazla 7 ondalık (verilen: "${raw}")`);
  // "19.50" → "19.5", "19.0" → "19"
  return raw.includes(".") ? raw.replace(/0+$/, "").replace(/\.$/, "") : raw;
}

function supportMode(env: NodeJS.ProcessEnv): SupportMode {
  const raw = (str(env, "SUPPORT_ASSISTANT") ?? "auto").toLowerCase();
  if (raw === "auto") return str(env, "ANTHROPIC_API_KEY") ? "claude" : "faq";
  if (raw === "faq" || raw === "claude" || raw === "off") return raw;
  throw new SettingsError("SUPPORT_ASSISTANT auto, faq, claude ya da off olmalı");
}

function effort(env: NodeJS.ProcessEnv): "low" | "medium" | "high" {
  const v = str(env, "SUPPORT_AI_EFFORT") ?? "medium";
  if (v !== "low" && v !== "medium" && v !== "high") throw new SettingsError("SUPPORT_AI_EFFORT low, medium ya da high olmalı");
  return v;
}

function url(value: string, key: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new SettingsError(`${key} geçerli bir adres olmalı (verilen: "${value}")`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new SettingsError(`${key} http(s) ile başlamalı`);
  return value.replace(/\/+$/, "");
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const network = (str(env, "NOBETCI_NETWORK") ?? "testnet") as Network;
  if (network !== "testnet" && network !== "mainnet") throw new SettingsError("NOBETCI_NETWORK testnet ya da mainnet olmalı");
  const rpcRaw = str(env, "RPC_URL") ?? (network === "testnet" ? "https://soroban-testnet.stellar.org" : undefined);
  if (!rpcRaw) throw new SettingsError("Mainnet için RPC_URL zorunlu (bir Stellar RPC sağlayıcısının adresi)");
  const port = int(env, "PORT", 8787, 1, 65535);
  const smtpHost = str(env, "SMTP_HOST") ?? null;
  const transport = str(env, "MAIL_TRANSPORT") ?? (smtpHost ? "smtp" : "none");
  if (transport !== "smtp" && transport !== "log" && transport !== "none") throw new SettingsError("MAIL_TRANSPORT smtp, log ya da none olmalı");
  if (transport === "smtp" && !smtpHost) throw new SettingsError("MAIL_TRANSPORT=smtp için SMTP_HOST zorunlu");
  const smtpPort = int(env, "SMTP_PORT", 587, 1, 65535);
  const from = str(env, "MAIL_FROM") ?? (transport === "smtp" ? undefined : "Nöbetçi <no-reply@localhost>");
  if (!from) throw new SettingsError('E-posta gönderimi için MAIL_FROM zorunlu (örnek: "Nöbetçi <no-reply@alanadiniz.com>")');
  const payAddress = str(env, "PAYMENT_ADDRESS") ?? null;
  if (payAddress && !StrKey.isValidEd25519PublicKey(payAddress)) throw new SettingsError("PAYMENT_ADDRESS G ile başlayan geçerli bir Stellar hesap adresi olmalı");
  const assetCode = str(env, "PAYMENT_ASSET_CODE") ?? "USDC";
  if (!/^[A-Za-z0-9]{1,12}$/.test(assetCode)) throw new SettingsError("PAYMENT_ASSET_CODE 1–12 harf/rakam olmalı");
  const assetIssuer = str(env, "PAYMENT_ASSET_ISSUER") ?? USDC_ISSUER[network];
  if (!StrKey.isValidEd25519PublicKey(assetIssuer)) throw new SettingsError("PAYMENT_ASSET_ISSUER geçerli bir Stellar hesap adresi olmalı");
  return {
    network,
    rpcUrl: url(rpcRaw, "RPC_URL"),
    host: str(env, "HOST") ?? "127.0.0.1",
    port,
    publicUrl: url(str(env, "PUBLIC_URL") ?? `http://localhost:${port}`, "PUBLIC_URL"),
    dbPath: str(env, "DB_PATH") ?? "data/nobetci.db",
    pollIntervalSeconds: int(env, "POLL_INTERVAL_SECONDS", 5, 1, 300),
    startFromLedgersAgo: int(env, "START_FROM_LEDGERS_AGO", 0, 0, 100_000),
    healthAlertAfterSeconds: int(env, "HEALTH_ALERT_AFTER_SECONDS", 120, 30, 86_400),
    backup: {
      dir: str(env, "BACKUP_DIR") ?? join(dirname(str(env, "DB_PATH") ?? "data/nobetci.db"), "backups"),
      intervalHours: int(env, "BACKUP_INTERVAL_HOURS", 24, 0, 24 * 30),
      keep: int(env, "BACKUP_KEEP", 7, 1, 365),
    },
    allowSignup: bool(env, "ALLOW_SIGNUP", true),
    maxContractsPerUser: int(env, "MAX_CONTRACTS_PER_USER", 25, 1, 1000),
    maxRulesPerContract: int(env, "MAX_RULES_PER_CONTRACT", 20, 1, 200),
    maxChannelsPerUser: int(env, "MAX_CHANNELS_PER_USER", 10, 1, 100),
    telegramBotToken: str(env, "TELEGRAM_BOT_TOKEN") ?? null,
    telegramApiBase: url(str(env, "TELEGRAM_API_BASE") ?? "https://api.telegram.org", "TELEGRAM_API_BASE"),
    allowPrivateWebhooks: bool(env, "ALLOW_PRIVATE_WEBHOOKS", false),
    trustProxy: bool(env, "TRUST_PROXY", false),
    mail: {
      transport,
      from,
      smtpHost,
      smtpPort,
      smtpSecure: bool(env, "SMTP_SECURE", smtpPort === 465),
      smtpRequireTls: bool(env, "SMTP_REQUIRE_TLS", true),
      smtpUser: str(env, "SMTP_USER") ?? null,
      smtpPass: env.SMTP_PASS || null,
    },
    support: {
      mode: supportMode(env),
      model: str(env, "SUPPORT_AI_MODEL") ?? "claude-opus-5-5",
      effort: effort(env),
      aiDailyLimit: int(env, "SUPPORT_AI_DAILY_LIMIT", 30, 1, 1000),
    },
    requireEmailVerification: bool(env, "REQUIRE_EMAIL_VERIFICATION", true),
    operator: {
      name: str(env, "OPERATOR_NAME") ?? "Nöbetçi",
      email: str(env, "OPERATOR_EMAIL") ?? null,
      address: str(env, "OPERATOR_ADDRESS") ?? null,
      country: str(env, "OPERATOR_COUNTRY") ?? "Türkiye",
    },
    adminEmails: (str(env, "ADMIN_EMAILS") ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
    billing: {
      enabled: payAddress !== null,
      trialDays: int(env, "TRIAL_DAYS", 3, 0, 90),
      address: payAddress,
      assetCode,
      assetIssuer,
      horizonUrl: url(str(env, "HORIZON_URL") ?? (network === "testnet" ? "https://horizon-testnet.stellar.org" : "https://horizon.stellar.org"), "HORIZON_URL"),
      networkPassphrase: network === "testnet" ? Networks.TESTNET : Networks.PUBLIC,
      plans: {
        monthly: { price: price(env, "PRICE_MONTHLY", "19"), days: 30 },
        yearly: { price: price(env, "PRICE_YEARLY", "190"), days: 365 },
      },
    },
  };
}
