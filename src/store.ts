import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isLocale, type Locale } from "./i18n.ts";
import type { RuleParams, RuleType, ValidRule } from "./rule-schema.ts";
import { SEVERITY_RANK, type Alert, type AlertField, type ContractEvent, type Severity } from "./types.ts";

// Tipler

export interface User {
  id: number;
  email: string;
  name: string;
  locale: Locale;
  createdAt: string;
  /** Deneme süresinin bittiği an (ms). */
  trialEndsAt: number;
  /** Ödenmiş dönemin bittiği an (ms); hiç ödeme yoksa null. */
  paidUntil: number | null;
  /** Yönetici tarafından askıya alındıysa zamanı; askıdaki hesap giriş yapamaz ve izlenmez. */
  suspendedAt: number | null;
  /** E-posta adresinin doğrulandığı an; doğrulanmamışsa null. */
  emailVerifiedAt: number | null;
}

/** Hesabın izleme hakkının sürdüğü son an: deneme ve ödenmiş dönemden hangisi sonraysa. */
export const accessUntil = (u: Pick<User, "trialEndsAt" | "paidUntil">): number => Math.max(u.trialEndsAt, u.paidUntil ?? 0);

export type InvoiceStatus = "pending" | "paid" | "cancelled";

export interface Invoice {
  id: number;
  userId: number;
  plan: string;
  days: number;
  amount: string;
  amountStroops: number;
  receivedStroops: number;
  assetCode: string;
  assetIssuer: string;
  destination: string;
  memo: string;
  status: InvoiceStatus;
  createdAt: number;
  paidAt: number | null;
  periodEnd: number | null;
}

export interface IncomingPayment {
  opId: string;
  txHash: string;
  from: string;
  amountStroops: number;
  memo: string | null;
  paidAt: string;
}

export type PaymentOutcome =
  | { kind: "duplicate" }
  | { kind: "unmatched" }
  | { kind: "partial" | "extra"; invoice: Invoice }
  | { kind: "paid"; invoice: Invoice; user: User };

export interface UserWithHash extends User {
  passwordHash: string;
}

export interface StoredRule extends ValidRule {
  id: number;
  contractId: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredContract {
  id: number;
  userId: number;
  address: string;
  name: string;
  createdAt: string;
  rules: StoredRule[];
}

export type ChannelType = "telegram" | "discord" | "slack" | "webhook" | "email";
export const CHANNEL_TYPES: ChannelType[] = ["telegram", "discord", "slack", "webhook", "email"];

export interface StoredChannel {
  id: number;
  userId: number;
  type: ChannelType;
  name: string;
  minSeverity: Severity;
  config: Record<string, string>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveRuleRow {
  ruleId: number;
  ruleName: string;
  type: RuleType;
  severity: Severity;
  cooldownSeconds: number;
  params: RuleParams;
  userId: number;
  locale: Locale;
  address: string;
  contractName: string;
}

export interface StoredAlert extends Omit<Alert, "at"> {
  id: number;
  at: string;
}

export interface ContractStats {
  contractId: string;
  events: number;
  lastEventAt: string | null;
  lastLedger: number | null;
}

export type DeliveryStatus = "pending" | "sent" | "failed";

export interface DeliveryInfo {
  channelId: number;
  channel: string;
  channelType: ChannelType;
  status: DeliveryStatus;
  attempts: number;
  lastError: string | null;
}

export interface DueDelivery {
  id: number;
  alertId: number;
  attempts: number;
  alert: Alert;
}

export interface ChannelStats {
  channelId: number;
  pending: number;
  sent: number;
  failed: number;
  lastError: string | null;
  lastSentAt: number | null;
}

export interface AlertQuery {
  severity?: Severity;
  contractId?: string;
  source?: "rule" | "system";
  search?: string;
  limit?: number;
  offset?: number;
}

export interface AlertSummary {
  total: number;
  since: string;
  recent: Record<Severity, number>;
}

export interface ScanGroup {
  id: number;
  cursor: string | null;
  addresses: string[];
}

/** Stellar RPC bir getEvents isteğinde en fazla 5 filtre × 5 contract kabul eder. */
export const CONTRACTS_PER_GROUP = 25;

const SCHEMA_VERSION = 8;

export type TicketStatus = "pending_ai" | "answered" | "needs_human" | "closed";
export type TicketAuthor = "user" | "ai" | "admin" | "system";

export interface Ticket {
  id: number;
  userId: number;
  userEmail: string;
  userName: string;
  userLocale: Locale;
  subject: string;
  category: string;
  status: TicketStatus;
  aiPaused: boolean;
  /** Yapay zekânın talebi ekibe devretme gerekçesi (yalnızca yöneticiye). */
  handoff: string;
  createdAt: number;
  updatedAt: number;
}

export interface TicketMessage {
  id: number;
  author: TicketAuthor;
  authorEmail: string | null;
  body: string;
  createdAt: number;
}

const rowToTicket = (r: Record<string, unknown>): Ticket => ({
  id: r.id as number,
  userId: r.user_id as number,
  userEmail: r.user_email as string,
  userName: r.user_name as string,
  userLocale: r.user_locale as Locale,
  subject: r.subject as string,
  category: r.category as string,
  status: r.status as TicketStatus,
  aiPaused: r.ai_paused === 1,
  handoff: r.handoff as string,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
});
const DAY_MS = 86_400_000;
const DEFAULT_TRIAL_DAYS = 3;

// Satır dönüştürücüler

interface AlertRow {
  id: number;
  user_id: number;
  at: string;
  source: string;
  rule_key: string;
  rule_name: string;
  rule_type: string;
  severity: string;
  contract_id: string;
  contract_name: string;
  title: string;
  detail: string;
  fields: string;
  tx_hash: string | null;
  ledger: number | null;
  event_id: string;
}

function parseJson<T>(json: string, fallback: T): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

function rowToStored(r: AlertRow): StoredAlert {
  const fields = parseJson<unknown>(r.fields, []);
  return {
    id: r.id,
    userId: r.user_id,
    at: r.at,
    source: r.source === "system" ? "system" : "rule",
    ruleKey: r.rule_key,
    ruleId: r.rule_name,
    ruleType: r.rule_type,
    severity: r.severity as Severity,
    contractId: r.contract_id,
    contractName: r.contract_name,
    title: r.title,
    detail: r.detail,
    fields: Array.isArray(fields) ? (fields as AlertField[]) : [],
    txHash: r.tx_hash,
    ledger: r.ledger,
    eventId: r.event_id,
  };
}

const ALERT_COLUMNS = `a.id, a.user_id, a.at, a.source, a.rule_key, a.rule_name, a.rule_type, a.severity, a.contract_id,
  a.contract_name, a.title, a.detail, a.fields, a.tx_hash, a.ledger, a.event_id`;

interface RuleRow {
  id: number;
  contract_id: number;
  name: string;
  type: string;
  severity: string;
  cooldown_seconds: number;
  params: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

function rowToRule(r: RuleRow): StoredRule {
  return {
    id: r.id,
    contractId: r.contract_id,
    name: r.name,
    type: r.type as RuleType,
    severity: r.severity as Severity,
    cooldownSeconds: r.cooldown_seconds,
    params: parseJson<RuleParams>(r.params, { eventNames: [] }),
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface ChannelRow {
  id: number;
  user_id: number;
  type: string;
  name: string;
  min_severity: string;
  config: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

function rowToChannel(r: ChannelRow): StoredChannel {
  return {
    id: r.id,
    userId: r.user_id,
    type: r.type as ChannelType,
    name: r.name,
    minSeverity: r.min_severity as Severity,
    config: parseJson<Record<string, string>>(r.config, {}),
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface UserRow {
  id: number;
  email: string;
  name: string;
  locale: string;
  created_at: string;
  password_hash: string;
  trial_ends_at: number;
  paid_until: number | null;
  suspended_at: number | null;
  email_verified_at: number | null;
}

function rowToUser(r: UserRow): UserWithHash {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    locale: isLocale(r.locale) ? r.locale : "en",
    createdAt: r.created_at,
    trialEndsAt: r.trial_ends_at,
    paidUntil: r.paid_until ?? null,
    suspendedAt: r.suspended_at ?? null,
    emailVerifiedAt: r.email_verified_at ?? null,
    passwordHash: r.password_hash,
  };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Ödeme memo'su: "NB-" + 8 karakter; karışabilecek harfler (0/O, 1/I/L) kullanılmaz. Stellar metin memo sınırı 28 bayttır. */
const MEMO_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
function newPaymentMemo(): string {
  const bytes = randomBytes(8);
  let out = "NB-";
  for (const b of bytes) out += MEMO_ALPHABET[b % MEMO_ALPHABET.length];
  return out;
}

/** Hesapları, oturumları, contract/kural/kanal tanımlarını, uyarıları, teslimatları ve okuma konumlarını SQLite'ta tutar. */
export class Store {
  private readonly db: DatabaseSync;

  /** path ":memory:" verilirse veriler sadece bellekte tutulur (testler için). */
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version >= SCHEMA_VERSION) return;
    const has = (name: string) => Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

    this.tx(() => {
      if (version < 3) this.createV3(version, has);
      if (version < 4) {
        this.db.exec(`
          CREATE TABLE password_resets (
            token_hash TEXT PRIMARY KEY,
            user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
          );
          CREATE INDEX password_resets_user ON password_resets (user_id);
        `);
      }
      if (version < 5) {
        // Ödeme sistemi: mevcut hesaplara yeni bir deneme süresi tanınır.
        this.db.exec(`
          ALTER TABLE users ADD COLUMN trial_ends_at INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE users ADD COLUMN paid_until INTEGER;
          CREATE TABLE invoices (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            plan            TEXT NOT NULL,
            days            INTEGER NOT NULL,
            amount          TEXT NOT NULL,
            amount_stroops  INTEGER NOT NULL,
            received_stroops INTEGER NOT NULL DEFAULT 0,
            asset_code      TEXT NOT NULL,
            asset_issuer    TEXT NOT NULL,
            destination     TEXT NOT NULL,
            memo            TEXT NOT NULL UNIQUE,
            status          TEXT NOT NULL DEFAULT 'pending',
            created_at      INTEGER NOT NULL,
            paid_at         INTEGER,
            period_end      INTEGER
          );
          CREATE INDEX invoices_user ON invoices (user_id, created_at DESC);
          CREATE TABLE payments (
            op_id          TEXT PRIMARY KEY,
            tx_hash        TEXT NOT NULL,
            invoice_id     INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
            from_account   TEXT NOT NULL,
            amount_stroops INTEGER NOT NULL,
            memo           TEXT,
            paid_at        TEXT NOT NULL,
            recorded_at    INTEGER NOT NULL
          );
          CREATE INDEX payments_invoice ON payments (invoice_id);
          CREATE TABLE billing_notices (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            kind    TEXT NOT NULL,
            ref     INTEGER NOT NULL,
            sent_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, kind, ref)
          );
        `);
        this.db.prepare("UPDATE users SET trial_ends_at = ?").run(Date.now() + DEFAULT_TRIAL_DAYS * DAY_MS);
      }
      if (version < 6) {
        // Yönetim: hesap askıya alma ve yönetici işlemlerinin kaydı.
        this.db.exec(`
          ALTER TABLE users ADD COLUMN suspended_at INTEGER;
          CREATE TABLE admin_log (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            admin_id       INTEGER,
            admin_email    TEXT NOT NULL,
            action         TEXT NOT NULL,
            target_user_id INTEGER,
            target_email   TEXT,
            detail         TEXT NOT NULL DEFAULT '',
            at             INTEGER NOT NULL
          );
          CREATE INDEX admin_log_at ON admin_log (at DESC);
        `);
      }
      if (version < 7) {
        // Destek talepleri ve yazışmaları.
        this.db.exec(`
          CREATE TABLE support_tickets (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
            subject     TEXT NOT NULL,
            category    TEXT NOT NULL,
            status      TEXT NOT NULL,
            ai_paused   INTEGER NOT NULL DEFAULT 0,
            handoff     TEXT NOT NULL DEFAULT '',
            created_at  INTEGER NOT NULL,
            updated_at  INTEGER NOT NULL
          );
          CREATE INDEX support_tickets_user ON support_tickets (user_id, updated_at DESC);
          CREATE INDEX support_tickets_status ON support_tickets (status, updated_at DESC);
          CREATE TABLE support_messages (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            ticket_id    INTEGER NOT NULL REFERENCES support_tickets (id) ON DELETE CASCADE,
            author       TEXT NOT NULL,
            author_email TEXT,
            body         TEXT NOT NULL,
            created_at   INTEGER NOT NULL
          );
          CREATE INDEX support_messages_ticket ON support_messages (ticket_id, id);
        `);
      }
      if (version < 8) {
        // E-posta doğrulama. Mevcut hesaplar doğrulanmış sayılır.
        this.db.exec(`
          ALTER TABLE users ADD COLUMN email_verified_at INTEGER;
          UPDATE users SET email_verified_at = ${Date.now()};
          CREATE TABLE email_verifications (
            token_hash TEXT PRIMARY KEY,
            user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
          );
          CREATE INDEX email_verifications_user ON email_verifications (user_id);
          ALTER TABLE users ADD COLUMN terms_accepted_at INTEGER;
          CREATE TABLE contact_messages (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT NOT NULL,
            email      TEXT NOT NULL,
            topic      TEXT NOT NULL,
            message    TEXT NOT NULL,
            locale     TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            handled_at INTEGER
          );
        `);
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  /** 0.3 şeması (çok kullanıcılı yapı). */
  private createV3(version: number, has: (name: string) => boolean): void {
    {
      // 0.1–0.2 tek kullanıcılıydı: eski uyarılar silinmez, legacy_ tablolarında saklanır; okuma konumu sıfırlanır.
      if (version < 3 && has("alerts")) {
        if (has("deliveries")) this.db.exec("DROP TABLE deliveries");
        this.db.exec("ALTER TABLE alerts RENAME TO legacy_alerts_v2");
      }
      if (has("state")) this.db.exec("DELETE FROM state WHERE key = 'cursor'");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS contract_stats (
          contract_id TEXT PRIMARY KEY, events INTEGER NOT NULL DEFAULT 0, last_event_at TEXT, last_ledger INTEGER
        );
        CREATE TABLE users (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
          name          TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          locale        TEXT NOT NULL DEFAULT 'en',
          created_at    TEXT NOT NULL
        );
        CREATE TABLE sessions (
          token_hash   TEXT PRIMARY KEY,
          user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at   INTEGER NOT NULL,
          expires_at   INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          user_agent   TEXT
        );
        CREATE INDEX sessions_user ON sessions (user_id);
        CREATE TABLE contracts (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          address    TEXT NOT NULL,
          name       TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (user_id, address)
        );
        CREATE INDEX contracts_address ON contracts (address);
        CREATE TABLE rules (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          contract_id      INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
          name             TEXT NOT NULL,
          type             TEXT NOT NULL,
          severity         TEXT NOT NULL,
          cooldown_seconds INTEGER NOT NULL DEFAULT 0,
          params           TEXT NOT NULL,
          enabled          INTEGER NOT NULL DEFAULT 1,
          created_at       TEXT NOT NULL,
          updated_at       TEXT NOT NULL,
          UNIQUE (contract_id, name)
        );
        CREATE TABLE channels (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          type         TEXT NOT NULL,
          name         TEXT NOT NULL,
          min_severity TEXT NOT NULL DEFAULT 'info',
          config       TEXT NOT NULL,
          enabled      INTEGER NOT NULL DEFAULT 1,
          created_at   TEXT NOT NULL,
          updated_at   TEXT NOT NULL
        );
        CREATE INDEX channels_user ON channels (user_id);
        CREATE TABLE alerts (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          at            TEXT NOT NULL,
          source        TEXT NOT NULL DEFAULT 'rule',
          rule_key      TEXT NOT NULL,
          rule_name     TEXT NOT NULL,
          rule_type     TEXT NOT NULL,
          severity      TEXT NOT NULL,
          contract_id   TEXT NOT NULL,
          contract_name TEXT NOT NULL,
          title         TEXT NOT NULL,
          detail        TEXT NOT NULL,
          fields        TEXT NOT NULL DEFAULT '[]',
          tx_hash       TEXT,
          ledger        INTEGER,
          event_id      TEXT NOT NULL,
          UNIQUE (user_id, event_id, rule_key)
        );
        CREATE INDEX alerts_user_at ON alerts (user_id, at DESC);
        CREATE TABLE deliveries (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          alert_id        INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
          channel_id      INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          status          TEXT NOT NULL DEFAULT 'pending',
          attempts        INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL,
          last_error      TEXT,
          updated_at      INTEGER NOT NULL,
          UNIQUE (alert_id, channel_id)
        );
        CREATE INDEX deliveries_due ON deliveries (status, next_attempt_at, channel_id);
        CREATE INDEX deliveries_channel ON deliveries (channel_id, status);
        CREATE TABLE scan_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, cursor TEXT);
        CREATE TABLE watched (
          address  TEXT PRIMARY KEY,
          group_id INTEGER NOT NULL REFERENCES scan_groups(id) ON DELETE CASCADE
        );
        CREATE TABLE telegram_links (
          code       TEXT PRIMARY KEY,
          user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL
        );
      `);
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // Hesaplar

  /** Yeni kullanıcı oluşturur; e-posta kullanılıyorsa null döner. */
  createUser(
    u: { email: string; name: string; passwordHash: string; locale: Locale; trialEndsAt?: number; emailVerified?: boolean; termsAccepted?: boolean },
    now = Date.now(),
  ): number | null {
    const r = this.db
      .prepare(
        "INSERT OR IGNORE INTO users (email, name, password_hash, locale, created_at, trial_ends_at, email_verified_at, terms_accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(u.email, u.name, u.passwordHash, u.locale, iso(now), u.trialEndsAt ?? 0, u.emailVerified === false ? null : now, u.termsAccepted ? now : null);
    return Number(r.changes) === 0 ? null : Number(r.lastInsertRowid);
  }

  userByEmail(email: string): UserWithHash | null {
    const row = this.db.prepare("SELECT * FROM users WHERE email = ?").get(email) as UserRow | undefined;
    return row ? rowToUser(row) : null;
  }

  userById(id: number): UserWithHash | null {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
    return row ? rowToUser(row) : null;
  }

  updateUser(id: number, patch: { name?: string; locale?: Locale }): void {
    if (patch.name !== undefined) this.db.prepare("UPDATE users SET name = ? WHERE id = ?").run(patch.name, id);
    if (patch.locale !== undefined) this.db.prepare("UPDATE users SET locale = ? WHERE id = ?").run(patch.locale, id);
  }

  setPasswordHash(id: number, hash: string): void {
    this.db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hash, id);
  }

  deleteUser(id: number): void {
    this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
  }

  countUsers(): number {
    return (this.db.prepare("SELECT count(*) AS n FROM users").get() as { n: number }).n;
  }

  /** En az bir contract izleyen kullanıcılar (sistem uyarıları bunlara gönderilir). */
  usersWithContracts(activeAt?: number): User[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM users u WHERE EXISTS (SELECT 1 FROM contracts c WHERE c.user_id = u.id) AND u.suspended_at IS NULL
           AND (? IS NULL OR max(u.trial_ends_at, coalesce(u.paid_until, 0)) > ?) ORDER BY id`,
      )
      .all(activeAt ?? null, activeAt ?? null) as unknown as UserRow[];
    return rows.map((r) => {
      const { passwordHash: _ignored, ...u } = rowToUser(r);
      return u;
    });
  }

  // Oturumlar

  createSession(s: { tokenHash: string; userId: number; expiresAt: number; userAgent: string | null }, now = Date.now()): void {
    this.db
      .prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)")
      .run(s.tokenHash, s.userId, now, s.expiresAt, now, s.userAgent?.slice(0, 300) ?? null);
  }

  /** Geçerli oturumun kullanıcısını döner; süresi dolmuşsa siler. */
  sessionUser(tokenHash: string, now = Date.now()): { user: User; lastSeenAt: number; expiresAt: number } | null {
    const row = this.db
      .prepare(
        `SELECT u.*, s.expires_at AS s_expires, s.last_seen_at AS s_seen FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as (UserRow & { s_expires: number; s_seen: number }) | undefined;
    if (!row) return null;
    if (row.s_expires <= now) {
      this.deleteSession(tokenHash);
      return null;
    }
    const { passwordHash: _ignored, ...user } = rowToUser(row);
    return { user, lastSeenAt: row.s_seen, expiresAt: row.s_expires };
  }

  touchSession(tokenHash: string, expiresAt: number, now = Date.now()): void {
    this.db.prepare("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?").run(now, expiresAt, tokenHash);
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }

  /** Kullanıcının diğer oturumlarını kapatır (ör. şifre değiştirildiğinde). */
  deleteOtherSessions(userId: number, keepTokenHash: string | null): number {
    const r = this.db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash IS NOT ?").run(userId, keepTokenHash);
    return Number(r.changes);
  }

  /** Çalışan veritabanının tutarlı bir kopyasını yazar (VACUUM INTO). */
  backupTo(file: string): void {
    this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  }

  purgeExpired(now = Date.now()): void {
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM telegram_links WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM password_resets WHERE expires_at <= ?").run(now);
  }

  // Ödemeler

  private rowToInvoice(r: Record<string, unknown>): Invoice {
    return {
      id: r.id as number,
      userId: r.user_id as number,
      plan: r.plan as string,
      days: r.days as number,
      amount: r.amount as string,
      amountStroops: r.amount_stroops as number,
      receivedStroops: r.received_stroops as number,
      assetCode: r.asset_code as string,
      assetIssuer: r.asset_issuer as string,
      destination: r.destination as string,
      memo: r.memo as string,
      status: r.status as InvoiceStatus,
      createdAt: r.created_at as number,
      paidAt: (r.paid_at as number | null) ?? null,
      periodEnd: (r.period_end as number | null) ?? null,
    };
  }

  /**
   * Ödeme talebi oluşturur. Aynı plan ve tutar için son 7 günde açılmış, ödenmemiş bir talep varsa onu döner;
   * böylece kullanıcı sayfayı yenilese de memo değişmez.
   */
  createInvoice(
    userId: number,
    inv: { plan: string; days: number; amount: string; amountStroops: number; assetCode: string; assetIssuer: string; destination: string },
    now = Date.now(),
  ): Invoice {
    return this.tx(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM invoices WHERE user_id = ? AND plan = ? AND status = 'pending' AND amount_stroops = ? AND asset_code = ?
             AND asset_issuer = ? AND destination = ? AND created_at > ? ORDER BY id DESC LIMIT 1`,
        )
        .get(userId, inv.plan, inv.amountStroops, inv.assetCode, inv.assetIssuer, inv.destination, now - 7 * DAY_MS) as
        | Record<string, unknown>
        | undefined;
      if (existing) return this.rowToInvoice(existing);
      for (let attempt = 0; ; attempt++) {
        const memo = newPaymentMemo();
        const r = this.db
          .prepare(
            `INSERT OR IGNORE INTO invoices (user_id, plan, days, amount, amount_stroops, asset_code, asset_issuer, destination, memo, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(userId, inv.plan, inv.days, inv.amount, inv.amountStroops, inv.assetCode, inv.assetIssuer, inv.destination, memo, now);
        if (Number(r.changes) === 1) return this.getInvoice(userId, Number(r.lastInsertRowid))!;
        if (attempt > 5) throw new Error("Benzersiz ödeme memo'su üretilemedi");
      }
    });
  }

  /** Bu ödeme adresi için açılmış ilk talebin zamanı (ms); hiç talep yoksa null. */
  firstInvoiceAt(destination: string): number | null {
    const r = this.db.prepare("SELECT min(created_at) AS at FROM invoices WHERE destination = ?").get(destination) as { at: number | null };
    return r.at ?? null;
  }

  getInvoice(userId: number, id: number): Invoice | null {
    const r = this.db.prepare("SELECT * FROM invoices WHERE id = ? AND user_id = ?").get(id, userId) as Record<string, unknown> | undefined;
    return r ? this.rowToInvoice(r) : null;
  }

  listInvoices(userId: number, limit = 20): Invoice[] {
    const rows = this.db
      .prepare("SELECT * FROM invoices WHERE user_id = ? AND (status = 'paid' OR received_stroops > 0 OR created_at > ?) ORDER BY id DESC LIMIT ?")
      .all(userId, Date.now() - 7 * DAY_MS, limit) as Record<string, unknown>[];
    return rows.map((r) => this.rowToInvoice(r));
  }

  invoicePayments(invoiceId: number): { txHash: string; from: string; amountStroops: number; paidAt: string }[] {
    const rows = this.db
      .prepare("SELECT tx_hash, from_account, amount_stroops, paid_at FROM payments WHERE invoice_id = ? ORDER BY paid_at")
      .all(invoiceId) as { tx_hash: string; from_account: string; amount_stroops: number; paid_at: string }[];
    return rows.map((r) => ({ txHash: r.tx_hash, from: r.from_account, amountStroops: r.amount_stroops, paidAt: r.paid_at }));
  }

  /**
   * Zincirde görülen bir ödemeyi kaydeder ve memo'suyla eşleşen talebe işler. Aynı işlem iki kez gelirse yok sayılır.
   * Talep tamamen ödendiğinde hesabın süresi uzatılır: kalan deneme ya da abonelik süresinin üstüne eklenir.
   */
  recordPayment(p: IncomingPayment, now = Date.now()): PaymentOutcome {
    return this.tx(() => {
      const memo = p.memo?.trim().toUpperCase() || null;
      const row = memo ? (this.db.prepare("SELECT * FROM invoices WHERE memo = ?").get(memo) as Record<string, unknown> | undefined) : undefined;
      const invoice = row ? this.rowToInvoice(row) : null;
      const ins = this.db
        .prepare(
          "INSERT OR IGNORE INTO payments (op_id, tx_hash, invoice_id, from_account, amount_stroops, memo, paid_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(p.opId, p.txHash, invoice?.id ?? null, p.from, p.amountStroops, p.memo, p.paidAt, now);
      if (Number(ins.changes) === 0) return { kind: "duplicate" };
      if (!invoice) return { kind: "unmatched" };

      const received = invoice.receivedStroops + p.amountStroops;
      if (invoice.status === "paid") {
        this.db.prepare("UPDATE invoices SET received_stroops = ? WHERE id = ?").run(received, invoice.id);
        return { kind: "extra", invoice: { ...invoice, receivedStroops: received } };
      }
      if (received < invoice.amountStroops) {
        this.db.prepare("UPDATE invoices SET received_stroops = ? WHERE id = ?").run(received, invoice.id);
        return { kind: "partial", invoice: { ...invoice, receivedStroops: received } };
      }
      const user = this.userById(invoice.userId)!;
      const periodEnd = Math.max(now, user.trialEndsAt, user.paidUntil ?? 0) + invoice.days * DAY_MS;
      this.db.prepare("UPDATE users SET paid_until = ? WHERE id = ?").run(periodEnd, user.id);
      this.db
        .prepare("UPDATE invoices SET received_stroops = ?, status = 'paid', paid_at = ?, period_end = ? WHERE id = ?")
        .run(received, now, periodEnd, invoice.id);
      const { passwordHash: _h, ...u } = this.userById(user.id)!;
      return { kind: "paid", invoice: this.getInvoice(user.id, invoice.id)!, user: u };
    });
  }

  /** Bir hatırlatmanın (tür + dönem) daha önce gönderilip gönderilmediğini işaretler; ilk kez işaretleniyorsa true döner. */
  markBillingNotice(userId: number, kind: string, ref: number, now = Date.now()): boolean {
    const r = this.db.prepare("INSERT OR IGNORE INTO billing_notices (user_id, kind, ref, sent_at) VALUES (?, ?, ?, ?)").run(userId, kind, ref, now);
    return Number(r.changes) === 1;
  }

  /** İzleme hakkı yakında bitecek ya da son 30 günde bitmiş hesaplar (hatırlatma e-postaları için). */
  usersNearAccessEnd(now: number, withinMs: number): User[] {
    const rows = this.db
      .prepare("SELECT * FROM users WHERE max(trial_ends_at, coalesce(paid_until, 0)) BETWEEN ? AND ? ORDER BY id")
      .all(now - 30 * DAY_MS, now + withinMs) as unknown as UserRow[];
    return rows.map((r) => {
      const { passwordHash: _ignored, ...u } = rowToUser(r);
      return u;
    });
  }

  // Destek talepleri

  createTicket(userId: number, t: { subject: string; category: string; body: string; status: TicketStatus }, now = Date.now()): number {
    return this.tx(() => {
      const r = this.db
        .prepare("INSERT INTO support_tickets (user_id, subject, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(userId, t.subject, t.category, t.status, now, now);
      const id = Number(r.lastInsertRowid);
      this.db.prepare("INSERT INTO support_messages (ticket_id, author, body, created_at) VALUES (?, 'user', ?, ?)").run(id, t.body, now);
      return id;
    });
  }

  /** Mesaj ekler ve talebin durumunu günceller. */
  addTicketMessage(
    ticketId: number,
    m: { author: TicketAuthor; authorEmail?: string | null; body: string },
    next: { status: TicketStatus; aiPaused?: boolean; handoff?: string },
    now = Date.now(),
  ): void {
    this.tx(() => {
      this.db
        .prepare("INSERT INTO support_messages (ticket_id, author, author_email, body, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(ticketId, m.author, m.authorEmail ?? null, m.body, now);
      this.updateTicket(ticketId, next, now);
    });
  }

  updateTicket(ticketId: number, next: { status: TicketStatus; aiPaused?: boolean; handoff?: string }, now = Date.now()): void {
    this.db
      .prepare(
        `UPDATE support_tickets SET status = ?, updated_at = ?,
           ai_paused = coalesce(?, ai_paused), handoff = coalesce(?, handoff) WHERE id = ?`,
      )
      .run(next.status, now, next.aiPaused === undefined ? null : next.aiPaused ? 1 : 0, next.handoff ?? null, ticketId);
  }

  /** userId verilirse yalnızca o hesabın talebi döner. */
  getTicket(id: number, userId: number | null = null): (Ticket & { messages: TicketMessage[] }) | null {
    const r = this.db
      .prepare(`SELECT t.*, u.email AS user_email, u.name AS user_name, u.locale AS user_locale FROM support_tickets t JOIN users u ON u.id = t.user_id
                 WHERE t.id = ? AND (? IS NULL OR t.user_id = ?)`)
      .get(id, userId, userId) as Record<string, unknown> | undefined;
    if (!r) return null;
    const messages = (this.db.prepare("SELECT * FROM support_messages WHERE ticket_id = ? ORDER BY id").all(id) as Record<string, unknown>[]).map((m) => ({
      id: m.id as number,
      author: m.author as TicketAuthor,
      authorEmail: (m.author_email as string | null) ?? null,
      body: m.body as string,
      createdAt: m.created_at as number,
    }));
    return { ...rowToTicket(r), messages };
  }

  listTickets(userId: number): Ticket[] {
    const rows = this.db
      .prepare(`SELECT t.*, u.email AS user_email, u.name AS user_name, u.locale AS user_locale FROM support_tickets t JOIN users u ON u.id = t.user_id
                 WHERE t.user_id = ? ORDER BY t.updated_at DESC LIMIT 200`)
      .all(userId) as Record<string, unknown>[];
    return rows.map(rowToTicket);
  }

  /** Yönetici gelen kutusu; status verilmezse kapalılar hariç hepsi. */
  adminTickets(q: { status?: TicketStatus | "all"; limit: number; offset: number }): { total: number; items: Ticket[]; counts: Record<TicketStatus, number> } {
    const w = q.status === "all" ? "" : q.status ? "WHERE t.status = ?" : "WHERE t.status != 'closed'";
    const args = q.status && q.status !== "all" ? [q.status] : [];
    const total = (this.db.prepare(`SELECT count(*) AS n FROM support_tickets t ${w}`).get(...args) as { n: number }).n;
    const rows = this.db
      .prepare(
        `SELECT t.*, u.email AS user_email, u.name AS user_name, u.locale AS user_locale FROM support_tickets t JOIN users u ON u.id = t.user_id ${w}
         ORDER BY CASE t.status WHEN 'needs_human' THEN 0 WHEN 'pending_ai' THEN 1 WHEN 'answered' THEN 2 ELSE 3 END, t.updated_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, q.limit, q.offset) as Record<string, unknown>[];
    const counts = { pending_ai: 0, answered: 0, needs_human: 0, closed: 0 } as Record<TicketStatus, number>;
    for (const c of this.db.prepare("SELECT status, count(*) AS n FROM support_tickets GROUP BY status").all() as { status: TicketStatus; n: number }[]) counts[c.status] = c.n;
    return { total, items: rows.map(rowToTicket), counts };
  }

  /** Yeniden başlatmada yarım kalan yapay zekâ yanıtları için. */
  ticketsPendingAi(): number[] {
    return (this.db.prepare("SELECT id FROM support_tickets WHERE status = 'pending_ai'").all() as { id: number }[]).map((r) => r.id);
  }

  countAiReplies(userId: number, since: number): number {
    return (
      this.db
        .prepare(`SELECT count(*) AS n FROM support_messages m JOIN support_tickets t ON t.id = m.ticket_id
                   WHERE t.user_id = ? AND m.author = 'ai' AND m.created_at > ?`)
        .get(userId, since) as { n: number }
    ).n;
  }

  countTicketsSince(userId: number, since: number): number {
    return (this.db.prepare("SELECT count(*) AS n FROM support_tickets WHERE user_id = ? AND created_at > ?").get(userId, since) as { n: number }).n;
  }

  // Yönetim

  /** Yönetim paneli için kullanıcı listesi: arama (e-posta/ad) ve duruma göre süzme. */
  adminUsers(
    q: { search?: string; status?: "trial" | "active" | "expired" | "suspended"; limit: number; offset: number },
    now = Date.now(),
  ): { total: number; items: (User & { contracts: number; lastSeenAt: number | null })[] } {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.search) {
      where.push("(u.email LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')");
      const like = `%${q.search.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
      args.push(like, like);
    }
    if (q.status === "suspended") where.push("u.suspended_at IS NOT NULL");
    else if (q.status) {
      where.push("u.suspended_at IS NULL");
      if (q.status === "active") where.push("coalesce(u.paid_until, 0) > ?");
      if (q.status === "trial") where.push("coalesce(u.paid_until, 0) <= ? AND u.trial_ends_at > ?");
      if (q.status === "expired") where.push("max(u.trial_ends_at, coalesce(u.paid_until, 0)) <= ?");
      args.push(...(q.status === "trial" ? [now, now] : [now]));
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = (this.db.prepare(`SELECT count(*) AS n FROM users u ${w}`).get(...args) as { n: number }).n;
    const rows = this.db
      .prepare(
        `SELECT u.*, (SELECT count(*) FROM contracts c WHERE c.user_id = u.id) AS n_contracts,
                (SELECT max(last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen
           FROM users u ${w} ORDER BY u.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, q.limit, q.offset) as unknown as (UserRow & { n_contracts: number; last_seen: number | null })[];
    return {
      total,
      items: rows.map((r) => {
        const { passwordHash: _h, ...u } = rowToUser(r);
        return { ...u, contracts: r.n_contracts, lastSeenAt: r.last_seen ?? null };
      }),
    };
  }

  /** Panelin özet kartları. */
  adminStats(now = Date.now()): {
    users: number;
    trial: number;
    active: number;
    expired: number;
    suspended: number;
    contracts: number;
    newUsers7d: number;
    revenue30d: { assetCode: string; stroops: number }[];
    unmatchedPayments: number;
  } {
    const one = (sql: string, ...a: number[]) => (this.db.prepare(sql).get(...a) as { n: number }).n;
    const revenue = this.db
      .prepare("SELECT asset_code, sum(amount_stroops) AS s FROM invoices WHERE status = 'paid' AND paid_at > ? GROUP BY asset_code")
      .all(now - 30 * DAY_MS) as { asset_code: string; s: number }[];
    return {
      users: one("SELECT count(*) AS n FROM users"),
      suspended: one("SELECT count(*) AS n FROM users WHERE suspended_at IS NOT NULL"),
      active: one("SELECT count(*) AS n FROM users WHERE suspended_at IS NULL AND coalesce(paid_until, 0) > ?", now),
      trial: one("SELECT count(*) AS n FROM users WHERE suspended_at IS NULL AND coalesce(paid_until, 0) <= ? AND trial_ends_at > ?", now, now),
      expired: one("SELECT count(*) AS n FROM users WHERE suspended_at IS NULL AND max(trial_ends_at, coalesce(paid_until, 0)) <= ?", now),
      contracts: one("SELECT count(*) AS n FROM contracts"),
      newUsers7d: this.countUsersSince(now - 7 * DAY_MS),
      revenue30d: revenue.map((r) => ({ assetCode: r.asset_code, stroops: r.s })),
      unmatchedPayments: one("SELECT count(*) AS n FROM payments WHERE invoice_id IS NULL"),
    };
  }

  private countUsersSince(ms: number): number {
    return (this.db.prepare("SELECT count(*) AS n FROM users WHERE created_at > ?").get(iso(ms)) as { n: number }).n;
  }

  /** Gelen ödemeler; unmatchedOnly ile yalnızca hiçbir talebe işlenmemiş olanlar. */
  adminPayments(q: { unmatchedOnly: boolean; limit: number; offset: number }): {
    total: number;
    items: { opId: string; txHash: string; from: string; amountStroops: number; memo: string | null; paidAt: string; invoiceId: number | null; userId: number | null; userEmail: string | null; plan: string | null; assetCode: string | null }[];
  } {
    const w = q.unmatchedOnly ? "WHERE p.invoice_id IS NULL" : "";
    const total = (this.db.prepare(`SELECT count(*) AS n FROM payments p ${w}`).get() as { n: number }).n;
    const rows = this.db
      .prepare(
        `SELECT p.*, i.user_id, i.plan, i.asset_code, u.email FROM payments p
           LEFT JOIN invoices i ON i.id = p.invoice_id LEFT JOIN users u ON u.id = i.user_id
           ${w} ORDER BY p.paid_at DESC, p.op_id DESC LIMIT ? OFFSET ?`,
      )
      .all(q.limit, q.offset) as Record<string, unknown>[];
    return {
      total,
      items: rows.map((r) => ({
        opId: r.op_id as string,
        txHash: r.tx_hash as string,
        from: r.from_account as string,
        amountStroops: r.amount_stroops as number,
        memo: (r.memo as string | null) ?? null,
        paidAt: r.paid_at as string,
        invoiceId: (r.invoice_id as number | null) ?? null,
        userId: (r.user_id as number | null) ?? null,
        userEmail: (r.email as string | null) ?? null,
        plan: (r.plan as string | null) ?? null,
        assetCode: (r.asset_code as string | null) ?? null,
      })),
    };
  }

  /** Hesabın süresini elle uzatır (ödenmiş süre olarak); kalan süre korunur. Yeni bitiş anını döner. */
  extendAccess(userId: number, days: number, now = Date.now()): number | null {
    const u = this.userById(userId);
    if (!u) return null;
    const end = Math.max(now, u.trialEndsAt, u.paidUntil ?? 0) + days * DAY_MS;
    this.db.prepare("UPDATE users SET paid_until = ? WHERE id = ?").run(end, userId);
    return end;
  }

  /** Askıya alır ya da askıdan çıkarır. Askıya alınan hesabın tüm oturumları kapatılır. */
  setSuspended(userId: number, suspended: boolean, now = Date.now()): void {
    this.tx(() => {
      this.db.prepare("UPDATE users SET suspended_at = ? WHERE id = ?").run(suspended ? now : null, userId);
      if (suspended) this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    });
  }

  /**
   * Eşleşmeyen bir ödemeyi bir hesaba işler: o hesap için ödenmiş bir talep oluşturur, ödemeyi ona bağlar ve süreyi uzatır.
   * Ödeme bulunamazsa ya da zaten bir talebe bağlıysa null döner.
   */
  assignPayment(
    opId: string,
    userId: number,
    inv: { plan: string; days: number; amount: string; amountStroops: number; assetCode: string; assetIssuer: string; destination: string },
    now = Date.now(),
  ): Invoice | null {
    return this.tx(() => {
      const p = this.db.prepare("SELECT * FROM payments WHERE op_id = ?").get(opId) as { invoice_id: number | null; amount_stroops: number } | undefined;
      const u = this.userById(userId);
      if (!p || p.invoice_id !== null || !u) return null;
      const end = Math.max(now, u.trialEndsAt, u.paidUntil ?? 0) + inv.days * DAY_MS;
      const r = this.db
        .prepare(
          `INSERT INTO invoices (user_id, plan, days, amount, amount_stroops, received_stroops, asset_code, asset_issuer, destination, memo, status, created_at, paid_at, period_end)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?)`,
        )
        .run(userId, inv.plan, inv.days, inv.amount, inv.amountStroops, p.amount_stroops, inv.assetCode, inv.assetIssuer, inv.destination, `ADMIN-${opId}`, now, now, end);
      const invoiceId = Number(r.lastInsertRowid);
      this.db.prepare("UPDATE payments SET invoice_id = ? WHERE op_id = ?").run(invoiceId, opId);
      this.db.prepare("UPDATE users SET paid_until = ? WHERE id = ?").run(end, userId);
      return this.getInvoice(userId, invoiceId);
    });
  }

  logAdminAction(e: { adminId: number; adminEmail: string; action: string; targetUserId: number | null; targetEmail: string | null; detail: string }, now = Date.now()): void {
    this.db
      .prepare("INSERT INTO admin_log (admin_id, admin_email, action, target_user_id, target_email, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(e.adminId, e.adminEmail, e.action, e.targetUserId, e.targetEmail, e.detail, now);
  }

  adminLog(limit = 50): { id: number; adminEmail: string; action: string; targetEmail: string | null; detail: string; at: number }[] {
    const rows = this.db.prepare("SELECT * FROM admin_log ORDER BY id DESC LIMIT ?").all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as number,
      adminEmail: r.admin_email as string,
      action: r.action as string,
      targetEmail: (r.target_email as string | null) ?? null,
      detail: r.detail as string,
      at: r.at as number,
    }));
  }

  // İletişim formu (giriş yapmadan)

  createContactMessage(m: { name: string; email: string; topic: string; message: string; locale: Locale }, now = Date.now()): number {
    const r = this.db
      .prepare("INSERT INTO contact_messages (name, email, topic, message, locale, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(m.name, m.email, m.topic, m.message, m.locale, now);
    return Number(r.lastInsertRowid);
  }

  contactMessages(q: { open: boolean; limit: number; offset: number }): {
    total: number;
    items: { id: number; name: string; email: string; topic: string; message: string; locale: string; createdAt: number; handledAt: number | null }[];
  } {
    const w = q.open ? "WHERE handled_at IS NULL" : "";
    const total = (this.db.prepare(`SELECT count(*) AS n FROM contact_messages ${w}`).get() as { n: number }).n;
    const rows = this.db.prepare(`SELECT * FROM contact_messages ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(q.limit, q.offset) as Record<string, unknown>[];
    return {
      total,
      items: rows.map((r) => ({
        id: r.id as number,
        name: r.name as string,
        email: r.email as string,
        topic: r.topic as string,
        message: r.message as string,
        locale: r.locale as string,
        createdAt: r.created_at as number,
        handledAt: (r.handled_at as number | null) ?? null,
      })),
    };
  }

  setContactHandled(id: number, handled: boolean, now = Date.now()): boolean {
    return Number(this.db.prepare("UPDATE contact_messages SET handled_at = ? WHERE id = ?").run(handled ? now : null, id).changes) > 0;
  }

  // E-posta doğrulama

  createEmailVerification(userId: number, tokenHash: string, expiresAt: number, now = Date.now()): void {
    this.tx(() => {
      this.db.prepare("DELETE FROM email_verifications WHERE user_id = ?").run(userId);
      this.db.prepare("INSERT INTO email_verifications (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(tokenHash, userId, now, expiresAt);
    });
  }

  /**
   * Doğrulama bağlantısını kullanır. Deneme süresi doğrulama anından başlar (hiç ödeme yoksa): kullanıcı e-postayı
   * geç açtıysa deneme süresinden kaybetmez. Hesabın id'sini döner; bağlantı geçersizse null.
   */
  consumeEmailVerification(tokenHash: string, trialDays: number, now = Date.now()): number | null {
    return this.tx(() => {
      const row = this.db.prepare("SELECT user_id, expires_at FROM email_verifications WHERE token_hash = ?").get(tokenHash) as { user_id: number; expires_at: number } | undefined;
      if (!row || row.expires_at <= now) return null;
      this.db.prepare("UPDATE users SET email_verified_at = coalesce(email_verified_at, ?) WHERE id = ?").run(now, row.user_id);
      if (trialDays > 0) {
        this.db
          .prepare("UPDATE users SET trial_ends_at = max(trial_ends_at, ?) WHERE id = ? AND paid_until IS NULL")
          .run(now + trialDays * DAY_MS, row.user_id);
      }
      this.db.prepare("DELETE FROM email_verifications WHERE user_id = ?").run(row.user_id);
      return row.user_id;
    });
  }

  // Parola sıfırlama

  /** Kullanıcının önceki sıfırlama bağlantılarını geçersiz kılar ve yenisini kaydeder. */
  createPasswordReset(userId: number, tokenHash: string, expiresAt: number, now = Date.now()): void {
    this.tx(() => {
      this.db.prepare("DELETE FROM password_resets WHERE user_id = ?").run(userId);
      this.db
        .prepare("INSERT INTO password_resets (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
        .run(tokenHash, userId, now, expiresAt);
    });
  }

  /** Geçerli bağlantının kullanıcısını döner; bağlantıyı tüketmez. */
  passwordResetUser(tokenHash: string, now = Date.now()): number | null {
    const row = this.db.prepare("SELECT user_id, expires_at FROM password_resets WHERE token_hash = ?").get(tokenHash) as
      | { user_id: number; expires_at: number }
      | undefined;
    return row && row.expires_at > now ? row.user_id : null;
  }

  /** Bağlantıyı tek seferde kullanır: yeni şifreyi yazar, kullanıcının tüm bağlantılarını ve oturumlarını siler. */
  consumePasswordReset(tokenHash: string, passwordHash: string, now = Date.now()): number | null {
    return this.tx(() => {
      const userId = this.passwordResetUser(tokenHash, now);
      if (userId === null) return null;
      this.db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, userId);
      this.db.prepare("DELETE FROM password_resets WHERE user_id = ?").run(userId);
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
      return userId;
    });
  }

  // Contract'lar ve kurallar

  private rulesFor(contractIds: number[]): Map<number, StoredRule[]> {
    const map = new Map<number, StoredRule[]>();
    if (contractIds.length === 0) return map;
    const rows = this.db
      .prepare(`SELECT * FROM rules WHERE contract_id IN (${contractIds.map(() => "?").join(",")}) ORDER BY id`)
      .all(...contractIds) as unknown as RuleRow[];
    for (const r of rows) {
      const list = map.get(r.contract_id) ?? [];
      list.push(rowToRule(r));
      map.set(r.contract_id, list);
    }
    return map;
  }

  listContracts(userId: number): StoredContract[] {
    const rows = this.db
      .prepare("SELECT id, user_id, address, name, created_at FROM contracts WHERE user_id = ? ORDER BY name COLLATE NOCASE, id")
      .all(userId) as unknown as { id: number; user_id: number; address: string; name: string; created_at: string }[];
    const rules = this.rulesFor(rows.map((r) => r.id));
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      address: r.address,
      name: r.name,
      createdAt: r.created_at,
      rules: rules.get(r.id) ?? [],
    }));
  }

  getContract(userId: number, id: number): StoredContract | null {
    return this.listContracts(userId).find((c) => c.id === id) ?? null;
  }

  countContracts(userId: number): number {
    return (this.db.prepare("SELECT count(*) AS n FROM contracts WHERE user_id = ?").get(userId) as { n: number }).n;
  }

  /** Contract'ı başlangıç kurallarıyla birlikte ekler; zaten ekliyse null döner. */
  createContract(userId: number, address: string, name: string, rules: ValidRule[], now = Date.now()): number | null {
    return this.tx(() => {
      const r = this.db
        .prepare("INSERT OR IGNORE INTO contracts (user_id, address, name, created_at) VALUES (?, ?, ?, ?)")
        .run(userId, address, name, iso(now));
      if (Number(r.changes) === 0) return null;
      const id = Number(r.lastInsertRowid);
      for (const rule of rules) this.insertRule(id, rule, now);
      return id;
    });
  }

  renameContract(userId: number, id: number, name: string): boolean {
    const r = this.db.prepare("UPDATE contracts SET name = ? WHERE id = ? AND user_id = ?").run(name, id, userId);
    return Number(r.changes) > 0;
  }

  deleteContract(userId: number, id: number): boolean {
    const r = this.db.prepare("DELETE FROM contracts WHERE id = ? AND user_id = ?").run(id, userId);
    return Number(r.changes) > 0;
  }

  private insertRule(contractId: number, r: ValidRule, now: number): number | null {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO rules (contract_id, name, type, severity, cooldown_seconds, params, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(contractId, r.name, r.type, r.severity, r.cooldownSeconds, JSON.stringify(r.params), r.enabled ? 1 : 0, iso(now), iso(now));
    return Number(res.changes) === 0 ? null : Number(res.lastInsertRowid);
  }

  /** Kural ekler; aynı adda kural varsa null döner. */
  createRule(contractId: number, r: ValidRule, now = Date.now()): number | null {
    return this.insertRule(contractId, r, now);
  }

  countRules(contractId: number): number {
    return (this.db.prepare("SELECT count(*) AS n FROM rules WHERE contract_id = ?").get(contractId) as { n: number }).n;
  }

  /** Kullanıcıya ait kuralı (contract'ıyla birlikte) döner. */
  getRule(userId: number, ruleId: number): StoredRule | null {
    const row = this.db
      .prepare("SELECT r.* FROM rules r JOIN contracts c ON c.id = r.contract_id WHERE r.id = ? AND c.user_id = ?")
      .get(ruleId, userId) as RuleRow | undefined;
    return row ? rowToRule(row) : null;
  }

  /** Kuralı günceller; aynı contract'ta aynı adda başka kural varsa false döner. */
  updateRule(ruleId: number, r: ValidRule, now = Date.now()): boolean {
    try {
      this.db
        .prepare(
          `UPDATE rules SET name = ?, type = ?, severity = ?, cooldown_seconds = ?, params = ?, enabled = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(r.name, r.type, r.severity, r.cooldownSeconds, JSON.stringify(r.params), r.enabled ? 1 : 0, iso(now), ruleId);
      return true;
    } catch (e) {
      if (/UNIQUE/.test((e as Error).message)) return false;
      throw e;
    }
  }

  deleteRule(ruleId: number): void {
    this.db.prepare("DELETE FROM rules WHERE id = ?").run(ruleId);
  }

  /** Etkin kurallar; activeAt verilirse yalnızca o anda izleme hakkı süren hesapların kuralları. */
  activeRules(activeAt?: number): ActiveRuleRow[] {
    const rows = this.db
      .prepare(
        `SELECT r.id, r.name, r.type, r.severity, r.cooldown_seconds, r.params, c.user_id, u.locale, c.address, c.name AS contract_name
           FROM rules r JOIN contracts c ON c.id = r.contract_id JOIN users u ON u.id = c.user_id
          WHERE r.enabled = 1 AND u.suspended_at IS NULL AND (? IS NULL OR max(u.trial_ends_at, coalesce(u.paid_until, 0)) > ?) ORDER BY r.id`,
      )
      .all(activeAt ?? null, activeAt ?? null) as unknown as {
      id: number;
      name: string;
      type: string;
      severity: string;
      cooldown_seconds: number;
      params: string;
      user_id: number;
      locale: string;
      address: string;
      contract_name: string;
    }[];
    return rows.map((r) => ({
      ruleId: r.id,
      ruleName: r.name,
      type: r.type as RuleType,
      severity: r.severity as Severity,
      cooldownSeconds: r.cooldown_seconds,
      params: parseJson<RuleParams>(r.params, { eventNames: [] }),
      userId: r.user_id,
      locale: isLocale(r.locale) ? r.locale : "en",
      address: r.address,
      contractName: r.contract_name,
    }));
  }

  /** İzlenmesi gereken tüm contract adresleri (en az bir etkin kuralı olanlar). */
  watchedAddresses(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT c.address FROM contracts c WHERE EXISTS (SELECT 1 FROM rules r WHERE r.contract_id = c.id AND r.enabled = 1)
          ORDER BY c.address`,
      )
      .all() as unknown as { address: string }[];
    return rows.map((r) => r.address);
  }

  // Bildirim kanalları

  listChannels(userId: number): StoredChannel[] {
    const rows = this.db.prepare("SELECT * FROM channels WHERE user_id = ? ORDER BY id").all(userId) as unknown as ChannelRow[];
    return rows.map(rowToChannel);
  }

  getChannel(userId: number, id: number): StoredChannel | null {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ? AND user_id = ?").get(id, userId) as ChannelRow | undefined;
    return row ? rowToChannel(row) : null;
  }

  channelById(id: number): StoredChannel | null {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(id) as ChannelRow | undefined;
    return row ? rowToChannel(row) : null;
  }

  countChannels(userId: number): number {
    return (this.db.prepare("SELECT count(*) AS n FROM channels WHERE user_id = ?").get(userId) as { n: number }).n;
  }

  createChannel(
    userId: number,
    c: { type: ChannelType; name: string; minSeverity: Severity; config: Record<string, string>; enabled?: boolean },
    now = Date.now(),
  ): number {
    const r = this.db
      .prepare(
        `INSERT INTO channels (user_id, type, name, min_severity, config, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, c.type, c.name, c.minSeverity, JSON.stringify(c.config), c.enabled === false ? 0 : 1, iso(now), iso(now));
    return Number(r.lastInsertRowid);
  }

  updateChannel(
    userId: number,
    id: number,
    c: { name: string; minSeverity: Severity; config: Record<string, string>; enabled: boolean },
    now = Date.now(),
  ): boolean {
    const r = this.db
      .prepare("UPDATE channels SET name = ?, min_severity = ?, config = ?, enabled = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .run(c.name, c.minSeverity, JSON.stringify(c.config), c.enabled ? 1 : 0, iso(now), id, userId);
    return Number(r.changes) > 0;
  }

  deleteChannel(userId: number, id: number): boolean {
    const r = this.db.prepare("DELETE FROM channels WHERE id = ? AND user_id = ?").run(id, userId);
    return Number(r.changes) > 0;
  }

  /** Bu önemdeki bir uyarının gideceği, kullanıcının etkin kanalları. */
  channelIdsFor(userId: number, severity: Severity): number[] {
    const rows = this.db
      .prepare("SELECT id, min_severity FROM channels WHERE user_id = ? AND enabled = 1 ORDER BY id")
      .all(userId) as unknown as { id: number; min_severity: string }[];
    return rows.filter((r) => SEVERITY_RANK[severity] >= (SEVERITY_RANK[r.min_severity as Severity] ?? 0)).map((r) => r.id);
  }

  // Genel durum değerleri

  getState(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM state WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string): void {
    this.db.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // Telegram bağlantı kodları

  createTelegramLink(code: string, userId: number, expiresAt: number): void {
    this.db.prepare("INSERT INTO telegram_links (code, user_id, expires_at) VALUES (?, ?, ?)").run(code, userId, expiresAt);
  }

  /** Kodu tek kullanımlık olarak tüketir; geçerliyse kullanıcı kimliğini döner. */
  consumeTelegramLink(code: string, now = Date.now()): number | null {
    return this.tx(() => {
      const row = this.db.prepare("SELECT user_id, expires_at FROM telegram_links WHERE code = ?").get(code) as
        | { user_id: number; expires_at: number }
        | undefined;
      if (!row) return null;
      this.db.prepare("DELETE FROM telegram_links WHERE code = ?").run(code);
      return row.expires_at > now ? row.user_id : null;
    });
  }

  // Uyarılar

  /**
   * Uyarıyı ve her kanal için bekleyen teslimatı tek işlemde kaydeder.
   * Aynı kullanıcı + olay + kural daha önce kaydedildiyse hiçbir şey yazmaz ve null döner.
   */
  insertAlert(a: Alert, channelIds: number[], now = Date.now()): number | null {
    return this.tx(() => {
      const r = this.db
        .prepare(
          `INSERT OR IGNORE INTO alerts
             (user_id, at, source, rule_key, rule_name, rule_type, severity, contract_id, contract_name, title, detail, fields,
              tx_hash, ledger, event_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          a.userId,
          a.at.toISOString(),
          a.source,
          a.ruleKey,
          a.ruleId,
          a.ruleType,
          a.severity,
          a.contractId,
          a.contractName,
          a.title,
          a.detail,
          JSON.stringify(a.fields),
          a.txHash,
          a.ledger,
          a.eventId,
        );
      if (Number(r.changes) === 0) return null;
      const id = Number(r.lastInsertRowid);
      const ins = this.db.prepare("INSERT INTO deliveries (alert_id, channel_id, next_attempt_at, updated_at) VALUES (?, ?, ?, ?)");
      for (const ch of channelIds) ins.run(id, ch, now, now);
      return id;
    });
  }

  /** Kullanıcının uyarılarını filtreli ve sayfalı döner; en yeni uyarı başta. */
  queryAlerts(userId: number, f: AlertQuery = {}): { total: number; items: StoredAlert[] } {
    const where = ["a.user_id = ?"];
    const args: (string | number)[] = [userId];
    if (f.severity) {
      where.push("a.severity = ?");
      args.push(f.severity);
    }
    if (f.contractId) {
      where.push("a.contract_id = ?");
      args.push(f.contractId);
    }
    if (f.source) {
      where.push("a.source = ?");
      args.push(f.source);
    }
    const q = f.search?.trim();
    if (q) {
      where.push(
        `instr(lower(a.title || ' ' || a.detail || ' ' || a.contract_name || ' ' || a.rule_name || ' ' ||
               coalesce(a.tx_hash, '') || ' ' || a.fields), lower(?)) > 0`,
      );
      args.push(q);
    }
    const clause = `WHERE ${where.join(" AND ")}`;
    const total = (this.db.prepare(`SELECT count(*) AS n FROM alerts a ${clause}`).get(...args) as { n: number }).n;
    const limit = Math.min(Math.max(Math.trunc(f.limit ?? 50), 1), 10_000);
    const offset = Math.max(Math.trunc(f.offset ?? 0), 0);
    const rows = this.db
      .prepare(`SELECT ${ALERT_COLUMNS} FROM alerts a ${clause} ORDER BY a.at DESC, a.id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as unknown as AlertRow[];
    return { total, items: rows.map(rowToStored) };
  }

  getAlert(userId: number, id: number): StoredAlert | null {
    const row = this.db.prepare(`SELECT ${ALERT_COLUMNS} FROM alerts a WHERE a.id = ? AND a.user_id = ?`).get(id, userId) as
      | AlertRow
      | undefined;
    return row ? rowToStored(row) : null;
  }

  /** Kullanıcının toplam uyarı sayısı ve verilen andan sonraki uyarıların önem dağılımı. */
  alertSummary(userId: number, since: Date): AlertSummary {
    const total = (this.db.prepare("SELECT count(*) AS n FROM alerts WHERE user_id = ?").get(userId) as { n: number }).n;
    const rows = this.db
      .prepare("SELECT severity, count(*) AS n FROM alerts WHERE user_id = ? AND at >= ? GROUP BY severity")
      .all(userId, since.toISOString()) as unknown as { severity: Severity; n: number }[];
    const recent = { critical: 0, warning: 0, info: 0 };
    for (const r of rows) if (r.severity in recent) recent[r.severity] = r.n;
    return { total, since: since.toISOString(), recent };
  }

  // Teslimatlar

  /** Vadesi gelmiş teslimatı olan kanallar. */
  dueChannelIds(now: number): number[] {
    const rows = this.db
      .prepare("SELECT DISTINCT channel_id FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY channel_id")
      .all(now) as unknown as { channel_id: number }[];
    return rows.map((r) => r.channel_id);
  }

  dueDeliveries(channelId: number, now: number, limit: number): DueDelivery[] {
    const rows = this.db
      .prepare(
        `SELECT d.id AS d_id, d.attempts AS d_attempts, ${ALERT_COLUMNS}
           FROM deliveries d JOIN alerts a ON a.id = d.alert_id
          WHERE d.channel_id = ? AND d.status = 'pending' AND d.next_attempt_at <= ?
          ORDER BY d.alert_id LIMIT ?`,
      )
      .all(channelId, now, limit) as unknown as (AlertRow & { d_id: number; d_attempts: number })[];
    return rows.map((r) => {
      const s = rowToStored(r);
      return { id: r.d_id, alertId: r.id, attempts: r.d_attempts, alert: { ...s, at: new Date(s.at) } };
    });
  }

  markSent(ids: number[], now = Date.now()): void {
    const st = this.db.prepare(
      "UPDATE deliveries SET status = 'sent', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ?",
    );
    this.tx(() => ids.forEach((id) => st.run(now, id)));
  }

  markRetry(id: number, attempts: number, nextAttemptAt: number, error: string, now = Date.now()): void {
    this.db
      .prepare("UPDATE deliveries SET attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .run(attempts, nextAttemptAt, error, now, id);
  }

  markFailed(id: number, attempts: number, error: string, now = Date.now()): void {
    this.db
      .prepare("UPDATE deliveries SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .run(attempts, error, now, id);
  }

  /** Kullanıcının başarısız teslimatlarını yeniden kuyruğa alır. Etkilenen sayıyı döner. */
  requeueFailed(userId: number, channelId?: number, now = Date.now()): number {
    const r = this.db
      .prepare(
        `UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = ?
          WHERE status = 'failed' AND channel_id IN (SELECT id FROM channels WHERE user_id = ? AND (? IS NULL OR id = ?))`,
      )
      .run(now, now, userId, channelId ?? null, channelId ?? null);
    return Number(r.changes);
  }

  deliveriesFor(alertIds: number[]): Map<number, DeliveryInfo[]> {
    const map = new Map<number, DeliveryInfo[]>();
    if (alertIds.length === 0) return map;
    const rows = this.db
      .prepare(
        `SELECT d.alert_id, d.channel_id, c.name, c.type, d.status, d.attempts, d.last_error
           FROM deliveries d JOIN channels c ON c.id = d.channel_id
          WHERE d.alert_id IN (${alertIds.map(() => "?").join(",")}) ORDER BY c.name, c.id`,
      )
      .all(...alertIds) as unknown as {
      alert_id: number;
      channel_id: number;
      name: string;
      type: string;
      status: DeliveryStatus;
      attempts: number;
      last_error: string | null;
    }[];
    for (const r of rows) {
      const list = map.get(r.alert_id) ?? [];
      list.push({
        channelId: r.channel_id,
        channel: r.name,
        channelType: r.type as ChannelType,
        status: r.status,
        attempts: r.attempts,
        lastError: r.last_error,
      });
      map.set(r.alert_id, list);
    }
    return map;
  }

  channelStats(userId: number): ChannelStats[] {
    return this.db
      .prepare(
        `SELECT c.id AS channelId,
                coalesce(SUM(d.status = 'pending'), 0) AS pending,
                coalesce(SUM(d.status = 'sent'), 0) AS sent,
                coalesce(SUM(d.status = 'failed'), 0) AS failed,
                (SELECT last_error FROM deliveries d2 WHERE d2.channel_id = c.id AND d2.last_error IS NOT NULL
                  ORDER BY d2.updated_at DESC LIMIT 1) AS lastError,
                (SELECT max(updated_at) FROM deliveries d3 WHERE d3.channel_id = c.id AND d3.status = 'sent') AS lastSentAt
           FROM channels c LEFT JOIN deliveries d ON d.channel_id = c.id
          WHERE c.user_id = ? GROUP BY c.id ORDER BY c.id`,
      )
      .all(userId) as unknown as ChannelStats[];
  }

  // Okuma grupları

  /**
   * İzlenecek adresleri en fazla 25'lik okuma gruplarına dağıtır ve grupları döner. Mevcut atamalar korunur;
   * yeni eklenen contract boş yeri olan bir gruba katılır ve o grubun konumundan itibaren izlenir.
   */
  syncScanGroups(addresses: string[]): ScanGroup[] {
    return this.tx(() => {
      const want = new Set(addresses);
      const current = this.db.prepare("SELECT address, group_id FROM watched").all() as unknown as { address: string; group_id: number }[];
      const del = this.db.prepare("DELETE FROM watched WHERE address = ?");
      for (const w of current) if (!want.has(w.address)) del.run(w.address);
      const have = new Set(current.filter((w) => want.has(w.address)).map((w) => w.address));

      const sizes = new Map<number, number>();
      for (const g of this.db.prepare("SELECT id FROM scan_groups ORDER BY id").all() as unknown as { id: number }[]) sizes.set(g.id, 0);
      for (const w of this.db.prepare("SELECT group_id, count(*) AS n FROM watched GROUP BY group_id").all() as unknown as {
        group_id: number;
        n: number;
      }[]) {
        sizes.set(w.group_id, w.n);
      }

      const ins = this.db.prepare("INSERT INTO watched (address, group_id) VALUES (?, ?)");
      for (const addr of addresses) {
        if (have.has(addr)) continue;
        let target = [...sizes.entries()].find(([, n]) => n < CONTRACTS_PER_GROUP)?.[0];
        if (target === undefined) {
          target = Number(this.db.prepare("INSERT INTO scan_groups (cursor) VALUES (NULL)").run().lastInsertRowid);
          sizes.set(target, 0);
        }
        ins.run(addr, target);
        sizes.set(target, (sizes.get(target) ?? 0) + 1);
      }
      for (const [id, n] of sizes) if (n === 0) this.db.prepare("DELETE FROM scan_groups WHERE id = ?").run(id);

      const groups = this.db.prepare("SELECT id, cursor FROM scan_groups ORDER BY id").all() as unknown as { id: number; cursor: string | null }[];
      const members = this.db.prepare("SELECT address, group_id FROM watched ORDER BY address").all() as unknown as {
        address: string;
        group_id: number;
      }[];
      return groups.map((g) => ({ id: g.id, cursor: g.cursor, addresses: members.filter((m) => m.group_id === g.id).map((m) => m.address) }));
    });
  }

  setGroupCursor(groupId: number, cursor: string | null): void {
    this.db.prepare("UPDATE scan_groups SET cursor = ? WHERE id = ?").run(cursor, groupId);
  }

  // İstatistik

  /** Bir sayfadaki olayların contract başına sayısını tek seferde yazar. */
  recordEvents(events: ContractEvent[]): void {
    const latest = new Map<string, { count: number; ev: ContractEvent }>();
    for (const ev of events) {
      const cur = latest.get(ev.contractId);
      latest.set(ev.contractId, { count: (cur?.count ?? 0) + 1, ev });
    }
    if (latest.size === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO contract_stats (contract_id, events, last_event_at, last_ledger) VALUES (?, ?, ?, ?)
       ON CONFLICT(contract_id) DO UPDATE SET
         events = events + excluded.events, last_event_at = excluded.last_event_at, last_ledger = excluded.last_ledger`,
    );
    this.tx(() => {
      for (const [id, { count, ev }] of latest) stmt.run(id, count, ev.closedAt.toISOString(), ev.ledger);
    });
  }

  contractStats(addresses: string[]): Map<string, ContractStats> {
    const map = new Map<string, ContractStats>();
    if (addresses.length === 0) return map;
    const rows = this.db
      .prepare(
        `SELECT contract_id AS contractId, events, last_event_at AS lastEventAt, last_ledger AS lastLedger
           FROM contract_stats WHERE contract_id IN (${addresses.map(() => "?").join(",")})`,
      )
      .all(...addresses) as unknown as ContractStats[];
    for (const r of rows) map.set(r.contractId, r);
    return map;
  }
}
