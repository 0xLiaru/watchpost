import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  PASSWORD_MAX,
  PASSWORD_MIN,
  RateLimiter,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  burnPasswordCheck,
  hashPassword,
  hashToken,
  newLinkCode,
  newSessionToken,
  normalizeEmail,
  verifyPassword,
} from "./auth.ts";
import { UserError, isLocale, localeFromHeader, t, type Locale } from "./i18n.ts";
import QRCode from "qrcode";
import { billingStatus, fromStroops, hasAccess, planPrice, sep7PayUri, type PaymentWatcher } from "./billing.ts";
import type { Logger } from "./log.ts";
import { contactEmail, passwordChangedEmail, passwordResetEmail, verifyEmail, supportHandoffEmail, supportReplyEmail, type Mailer, type MailMessage } from "./mailer.ts";
import type { SupportAnswer, SupportResponder } from "./support-ai.ts";
import { faqList, type SupportFacts } from "./support-faq.ts";
import { DeliveryError, explorer, notifierFor, publicChannelConfig, validateChannel, type Outbox } from "./notify/index.ts";
import { isContractAddress, starterRules, tokenStarterRules, validateRule, type ValidRule } from "./rule-schema.ts";
import type { Settings } from "./settings.ts";
import { accessUntil, type AlertQuery, type Invoice, type StoredAlert, type StoredChannel, type Store, type Ticket, type TicketMessage, type TicketStatus, type User } from "./store.ts";
import type { TelegramBot } from "./telegram-bot.ts";
import { SEVERITY_RANK, type Alert, type Severity } from "./types.ts";
import type { WatcherStatus } from "./watcher.ts";

export interface AppDeps {
  settings: Settings;
  store: Store;
  outbox: Pick<Outbox, "retryFailed" | "kick">;
  watcher: { status: WatcherStatus; markRulesChanged(): void };
  telegram: TelegramBot | null;
  /** null: e-posta yapılandırılmamış, şifre sıfırlama kapalı. */
  mailer: Mailer | null;
  /** null: ödeme sistemi kapalı (PAYMENT_ADDRESS tanımlı değil). */
  payments: Pick<PaymentWatcher, "poll" | "status"> | null;
  /** Yapay zekâ destek yanıtları; null ya da verilmemişse talepler doğrudan ekibe düşer. */
  support?: SupportResponder | null;
  /** Arayüzde gösterilecek asistan türü; support verilip bu verilmezse "claude" sayılır. */
  supportMode?: "faq" | "claude" | "off";
  log: Logger;
  version: string;
}

/** Son başarılı tur, kontrol aralığının 5 katından (+30 sn) eskiyse servis sağlıksız sayılır. */
export function isHealthy(status: WatcherStatus, pollIntervalSeconds: number, now = Date.now()): boolean {
  const last = Date.parse(status.lastSuccessAt ?? status.startedAt);
  return now - last < pollIntervalSeconds * 5_000 + 30_000;
}

// Statik dosyalar

const ASSET_DIR = new URL("./web/", import.meta.url);
const ASSETS: Record<string, { file: string; type: string }> = {
  "/assets/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/assets/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/assets/i18n.js": { file: "i18n.js", type: "text/javascript; charset=utf-8" },
  "/assets/legal.js": { file: "legal.js", type: "text/javascript; charset=utf-8" },
  "/assets/logo.svg": { file: "logo.svg", type: "image/svg+xml" },
};
/** Tek sayfalık uygulamanın yolları; hepsi aynı HTML'i döner, gerisini tarayıcı çizer. */
const APP_ROUTES = /^\/(?:|login|register|forgot-password|reset-password|verify-email|contact|terms|privacy|refunds|overview|billing|support|admin|alerts|contracts|channels|settings)$/;
const assetCache = new Map<string, Buffer>();
function asset(file: string): Buffer {
  let b = assetCache.get(file);
  if (!b) {
    b = readFileSync(new URL(file, ASSET_DIR));
    assetCache.set(file, b);
  }
  return b;
}

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "cross-origin-opener-policy": "same-origin",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

// İstek yardımcıları

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: string[];
  locale: Locale;
  ip: string;
  user: User | null;
  sessionHash: string | null;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[k] = part.slice(i + 1).trim();
    }
  }
  return out;
}

async function readJson(ctx: Ctx, max = 64 * 1024): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of ctx.req) {
    size += (c as Buffer).length;
    if (size > max) throw new UserError(413, t(ctx.locale).errors.bodyTooLarge);
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v as Record<string, unknown>;
  } catch {
    throw new UserError(400, t(ctx.locale).errors.invalidJson);
  }
}

function send(ctx: Ctx, code: number, type: string, body: string | Buffer, extra: Record<string, string | string[]> = {}): void {
  ctx.res.writeHead(code, { "content-type": type, "cache-control": "no-store", ...SECURITY_HEADERS, ...extra });
  ctx.res.end(ctx.req.method === "HEAD" ? undefined : body);
}

const json = (ctx: Ctx, code: number, body: unknown, extra: Record<string, string | string[]> = {}) =>
  send(ctx, code, "application/json; charset=utf-8", JSON.stringify(body), extra);

const idParam = (ctx: Ctx, i = 0): number => {
  const n = Number(ctx.params[i]);
  if (!Number.isSafeInteger(n) || n <= 0) throw new UserError(404, t(ctx.locale).errors.notFound);
  return n;
};

// Uygulama

export function createApp(d: AppDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { settings, store, log } = d;
  const secureCookie = settings.publicUrl.startsWith("https://");
  const publicHost = new URL(settings.publicUrl).host;
  const loginByIp = new RateLimiter(50, 15 * 60_000);
  const loginByAccount = new RateLimiter(10, 15 * 60_000);
  const signupByIp = new RateLimiter(10, 60 * 60_000);
  const testByUser = new RateLimiter(10, 60_000);
  const linkByUser = new RateLimiter(20, 60 * 60_000);
  const forgotByIp = new RateLimiter(10, 60 * 60_000);
  const forgotByEmail = new RateLimiter(3, 60 * 60_000);
  const resetByIp = new RateLimiter(30, 15 * 60_000);
  const RESET_TTL_MINUTES = 60;
  const checkByUser = new RateLimiter(12, 60_000);
  const billing = settings.billing;
  /** Doğrulama ancak e-posta gönderilebiliyorsa zorunludur. */
  const verifyRequired = settings.requireEmailVerification && Boolean(d.mailer);
  const VERIFY_TTL_HOURS = 48;
  const resendByUser = new RateLimiter(3, 60 * 60_000);

  function sendVerification(u: { id: number; email: string; name: string; locale: Locale }): void {
    const { token, hash } = newSessionToken();
    store.createEmailVerification(u.id, hash, Date.now() + VERIFY_TTL_HOURS * 3600_000);
    mail(verifyEmail(u.locale, u, `${settings.publicUrl}/verify-email?token=${token}`, VERIFY_TTL_HOURS));
  }

  /** E-posta arka planda gönderilir: yanıt süresi hesabın var olup olmadığını belli etmesin. */
  function mail(msg: MailMessage): void {
    d.mailer?.send(msg).catch((e: unknown) => log.error("E-posta gönderilemedi", e));
  }

  function resetTokenHash(ctx: Ctx, v: unknown): string {
    if (typeof v !== "string" || !/^[\w-]{20,100}$/.test(v)) throw new UserError(400, t(ctx.locale).errors.resetInvalid, "token");
    return hashToken(v);
  }

  const sessionCookie = (token: string, maxAgeMs: number) =>
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secureCookie ? "; Secure" : ""}`;

  function startSession(ctx: Ctx, userId: number): string {
    const { token, hash } = newSessionToken();
    store.createSession({ tokenHash: hash, userId, expiresAt: Date.now() + SESSION_TTL_MS, userAgent: ctx.req.headers["user-agent"] ?? null });
    ctx.sessionHash = hash;
    return sessionCookie(token, SESSION_TTL_MS);
  }

  function requireUser(ctx: Ctx): User {
    if (!ctx.user) throw new UserError(401, t(ctx.locale).errors.unauthorized);
    return ctx.user;
  }

  function limited(ctx: Ctx, limiter: RateLimiter, key: string): void {
    const wait = limiter.retryAfter(key);
    if (wait > 0) {
      throw new UserError(429, t(ctx.locale).errors.tooManyAttempts(Math.max(1, Math.ceil(wait / 60_000))));
    }
  }

  /** Durum değiştiren istekler yalnızca panelin kendisinden gelebilir. */
  function assertSameOrigin(ctx: Ctx): void {
    const e = t(ctx.locale).errors;
    if (ctx.req.headers["x-nobetci-request"] !== "1") throw new UserError(403, e.forbiddenOrigin);
    const origin = ctx.req.headers.origin;
    if (!origin) return;
    let host = "";
    try {
      host = new URL(origin).host;
    } catch {
      host = "";
    }
    if (host !== ctx.req.headers.host && host !== publicHost) throw new UserError(403, e.forbiddenOrigin);
  }

  const isoOrNull = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
  const admins = new Set(settings.adminEmails);
  const isAdmin = (u: Pick<User, "email">) => admins.has(u.email.toLowerCase());
  const userJson = (u: User) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    locale: u.locale,
    createdAt: u.createdAt,
    isAdmin: isAdmin(u),
    emailVerified: !verifyRequired || u.emailVerifiedAt !== null,
    billing: {
      status: billingStatus(u, billing.enabled),
      trialEndsAt: isoOrNull(u.trialEndsAt),
      paidUntil: isoOrNull(u.paidUntil),
      accessUntil: billing.enabled ? isoOrNull(accessUntil(u)) : null,
    },
  });

  /** Deneme ya da abonelik süresi dolmuşsa yeni contract, kural ve kanal eklenemez (mevcut veriler görüntülenebilir). */
  function requireAccess(ctx: Ctx, user: User): void {
    if (verifyRequired && user.emailVerifiedAt === null) throw new UserError(403, t(ctx.locale).errors.emailNotVerified);
    if (!hasAccess(user, billing.enabled)) throw new UserError(402, t(ctx.locale).errors.subscriptionRequired);
  }

  /** Eksik ödeme geldiyse kalan tutar; tamamı ödenmişse ya da hiç ödeme yoksa planın tutarı. */
  const amountDue = (inv: Invoice): string =>
    inv.receivedStroops > 0 && inv.receivedStroops < inv.amountStroops ? fromStroops(inv.amountStroops - inv.receivedStroops) : inv.amount;

  function invoiceJson(inv: Invoice) {
    const ex = explorer(settings.network);
    return {
      id: inv.id,
      plan: inv.plan,
      days: inv.days,
      amount: inv.amount,
      received: fromStroops(inv.receivedStroops),
      assetCode: inv.assetCode,
      assetIssuer: inv.assetIssuer,
      destination: inv.destination,
      memo: inv.memo,
      status: inv.status,
      createdAt: isoOrNull(inv.createdAt),
      paidAt: isoOrNull(inv.paidAt),
      periodEnd: isoOrNull(inv.periodEnd),
      due: amountDue(inv),
      payUri: sep7PayUri(billing, amountDue(inv), inv.memo),
      qrUrl: `/api/billing/invoices/${inv.id}/qr.svg`,
      payments: store.invoicePayments(inv.id).map((p) => ({ txHash: p.txHash, url: ex.tx(p.txHash), amount: fromStroops(p.amountStroops), paidAt: p.paidAt })),
    };
  }

  function requireAdmin(ctx: Ctx): User {
    const user = requireUser(ctx);
    if (!isAdmin(user)) throw new UserError(403, t(ctx.locale).errors.adminOnly);
    return user;
  }

  function requireBilling(ctx: Ctx): void {
    if (!billing.enabled || !d.payments) throw new UserError(404, t(ctx.locale).errors.billingDisabled);
  }

  function validName(ctx: Ctx, v: unknown, max = 80): string {
    const s = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "";
    if (s.length < 1 || s.length > max) throw new UserError(400, t(ctx.locale).errors.nameInvalid, "name");
    return s;
  }

  function validPassword(ctx: Ctx, v: unknown, field = "password"): string {
    const e = t(ctx.locale).errors;
    if (typeof v !== "string" || v.length < PASSWORD_MIN) throw new UserError(400, e.passwordShort(PASSWORD_MIN), field);
    if (v.length > PASSWORD_MAX) throw new UserError(400, e.passwordLong, field);
    return v;
  }

  // Görünümler

  function contractsJson(userId: number) {
    const contracts = store.listContracts(userId);
    const stats = store.contractStats(contracts.map((c) => c.address));
    const ex = explorer(settings.network);
    return contracts.map((c) => {
      const s = stats.get(c.address);
      return {
        id: c.id,
        address: c.address,
        name: c.name,
        url: ex.address(c.address),
        createdAt: c.createdAt,
        events: s?.events ?? 0,
        lastEventAt: s?.lastEventAt ?? null,
        rules: c.rules,
      };
    });
  }

  function channelsJson(userId: number) {
    const stats = new Map(store.channelStats(userId).map((s) => [s.channelId, s]));
    return store.listChannels(userId).map((c) => {
      const s = stats.get(c.id);
      return {
        id: c.id,
        type: c.type,
        name: c.name,
        minSeverity: c.minSeverity,
        enabled: c.enabled,
        createdAt: c.createdAt,
        config: publicChannelConfig(c),
        sent: s?.sent ?? 0,
        pending: s?.pending ?? 0,
        failed: s?.failed ?? 0,
        lastError: s?.lastError ?? null,
        lastSentAt: s?.lastSentAt ? new Date(s.lastSentAt).toISOString() : null,
      };
    });
  }

  function alertJson(a: StoredAlert, deliveries = store.deliveriesFor([a.id]).get(a.id) ?? []) {
    const ex = explorer(settings.network);
    const { userId: _userId, ruleKey: _ruleKey, ...rest } = a;
    return {
      ...rest,
      deliveries,
      links: {
        tx: a.txHash ? ex.tx(a.txHash) : null,
        contract: a.source === "rule" ? ex.address(a.contractId) : null,
      },
      fields: a.fields.map((f) => ({ ...f, url: f.kind === "address" ? ex.address(f.value) : null })),
    };
  }

  function alertQuery(params: URLSearchParams, maxLimit: number): AlertQuery {
    const sev = params.get("severity");
    const src = params.get("source");
    return {
      severity: sev && sev in SEVERITY_RANK ? (sev as Severity) : undefined,
      contractId: params.get("contract") || undefined,
      source: src === "rule" || src === "system" ? src : undefined,
      search: params.get("q")?.slice(0, 200) || undefined,
      limit: Math.min(Math.max(Number(params.get("limit")) || 50, 1), maxLimit),
      offset: Math.max(Number(params.get("offset")) || 0, 0),
    };
  }

  function serviceJson() {
    const s = d.watcher.status;
    return {
      healthy: isHealthy(s, settings.pollIntervalSeconds),
      startedAt: s.startedAt,
      lastSuccessAt: s.lastSuccessAt,
      lastPollAt: s.lastPollAt,
      lastError: s.lastError,
      latestLedger: s.latestLedger,
      pollIntervalSeconds: settings.pollIntervalSeconds,
      network: settings.network,
      version: d.version,
    };
  }

  // Yönlendirme tablosu

  type Handler = (ctx: Ctx) => Promise<void> | void;
  const routes: [string, RegExp, Handler][] = [];
  const route = (method: string, path: string, h: Handler) =>
    routes.push([method, new RegExp(`^${path.replace(/:id/g, "(\\d+)")}$`), h]);

  route("GET", "/health", (ctx) => {
    const ok = isHealthy(d.watcher.status, settings.pollIntervalSeconds);
    json(ctx, ok ? 200 : 503, { ok, lastSuccessAt: d.watcher.status.lastSuccessAt });
  });

  route("GET", "/api/meta", (ctx) =>
    json(ctx, 200, {
      version: d.version,
      network: settings.network,
      signupEnabled: settings.allowSignup,
      telegram: { enabled: Boolean(d.telegram?.username), username: d.telegram?.username ?? null },
      limits: {
        contracts: settings.maxContractsPerUser,
        rulesPerContract: settings.maxRulesPerContract,
        channels: settings.maxChannelsPerUser,
        passwordMin: PASSWORD_MIN,
      },
      passwordReset: Boolean(d.mailer),
      emailAlerts: Boolean(d.mailer),
      operator: settings.operator,
      contactEnabled: Boolean(d.mailer) || settings.adminEmails.length > 0,
      supportAssistant: assistant(),
      billing: billing.enabled
        ? {
            enabled: true,
            trialDays: billing.trialDays,
            assetCode: billing.assetCode,
            plans: { monthly: billing.plans.monthly, yearly: billing.plans.yearly },
          }
        : { enabled: false },
    }),
  );

  // Hesap

  route("POST", "/api/auth/register", async (ctx) => {
    const e = t(ctx.locale).errors;
    if (!settings.allowSignup) throw new UserError(403, e.signupDisabled);
    limited(ctx, signupByIp, ctx.ip);
    const body = await readJson(ctx);
    const name = validName(ctx, body.name);
    const email = normalizeEmail(body.email);
    if (!email) throw new UserError(400, e.emailInvalid, "email");
    const password = validPassword(ctx, body.password);
    if (body.acceptTerms !== true) throw new UserError(400, e.termsRequired, "acceptTerms");
    const locale = isLocale(body.locale) ? body.locale : ctx.locale;
    signupByIp.hit(ctx.ip);
    const trialEndsAt = billing.enabled ? Date.now() + billing.trialDays * 86_400_000 : 0;
    const id = store.createUser({ email, name, passwordHash: await hashPassword(password), locale, trialEndsAt, emailVerified: !verifyRequired, termsAccepted: true });
    if (id === null) throw new UserError(409, e.emailTaken, "email");
    log.info(`Yeni hesap oluşturuldu (#${id})`);
    if (verifyRequired) sendVerification({ id, email, name, locale });
    const cookie = startSession(ctx, id);
    const user = store.userById(id)!;
    json(ctx, 201, { user: userJson(user) }, { "set-cookie": cookie });
  });

  route("POST", "/api/auth/login", async (ctx) => {
    const e = t(ctx.locale).errors;
    const body = await readJson(ctx);
    const email = normalizeEmail(body.email) ?? "";
    const password = typeof body.password === "string" ? body.password.slice(0, PASSWORD_MAX) : "";
    const accountKey = `${ctx.ip}|${email}`;
    limited(ctx, loginByIp, ctx.ip);
    limited(ctx, loginByAccount, accountKey);
    const user = email ? store.userByEmail(email) : null;
    const ok = user ? await verifyPassword(password, user.passwordHash) : (await burnPasswordCheck(password), false);
    if (!user || !ok) {
      loginByIp.hit(ctx.ip);
      loginByAccount.hit(accountKey);
      throw new UserError(401, e.loginFailed);
    }
    loginByAccount.reset(accountKey);
    if (user.suspendedAt !== null) throw new UserError(403, e.accountSuspended);
    const cookie = startSession(ctx, user.id);
    const { passwordHash: _hash, ...u } = user;
    json(ctx, 200, { user: userJson(u) }, { "set-cookie": cookie });
  });

  route("POST", "/api/auth/forgot", async (ctx) => {
    const e = t(ctx.locale).errors;
    if (!d.mailer) throw new UserError(503, e.resetUnavailable);
    const body = await readJson(ctx);
    const email = normalizeEmail(body.email);
    if (!email) throw new UserError(400, e.emailInvalid, "email");
    limited(ctx, forgotByIp, ctx.ip);
    forgotByIp.hit(ctx.ip);
    // E-posta başına sınır aşıldığında da aynı yanıt döner; böylece hesabın varlığı anlaşılmaz.
    const user = store.userByEmail(email);
    if (user && forgotByEmail.retryAfter(email) === 0) {
      forgotByEmail.hit(email);
      const { token, hash } = newSessionToken();
      store.createPasswordReset(user.id, hash, Date.now() + RESET_TTL_MINUTES * 60_000);
      const url = `${settings.publicUrl}/reset-password?token=${token}`;
      mail(passwordResetEmail(user.locale, user, url, RESET_TTL_MINUTES));
      log.info(`Şifre sıfırlama bağlantısı gönderildi (#${user.id})`);
    }
    json(ctx, 200, { ok: true });
  });

  route("POST", "/api/auth/reset/check", async (ctx) => {
    const body = await readJson(ctx);
    limited(ctx, resetByIp, ctx.ip);
    resetByIp.hit(ctx.ip);
    const valid = store.passwordResetUser(resetTokenHash(ctx, body.token)) !== null;
    if (!valid) throw new UserError(400, t(ctx.locale).errors.resetInvalid, "token");
    json(ctx, 200, { ok: true });
  });

  route("POST", "/api/auth/reset", async (ctx) => {
    const body = await readJson(ctx);
    limited(ctx, resetByIp, ctx.ip);
    resetByIp.hit(ctx.ip);
    const hash = resetTokenHash(ctx, body.token);
    const resetUserId = store.passwordResetUser(hash);
    if (resetUserId === null) throw new UserError(400, t(ctx.locale).errors.resetInvalid, "token");
    if (store.userById(resetUserId)?.suspendedAt != null) throw new UserError(403, t(ctx.locale).errors.accountSuspended);
    const password = validPassword(ctx, body.password);
    const userId = store.consumePasswordReset(hash, await hashPassword(password));
    if (userId === null) throw new UserError(400, t(ctx.locale).errors.resetInvalid, "token");
    const { passwordHash: _hash, ...u } = store.userById(userId)!;
    mail(passwordChangedEmail(u.locale, u, new Date(), `${settings.publicUrl}/forgot-password`));
    log.info(`Şifre sıfırlandı (#${userId})`);
    const cookie = startSession(ctx, userId);
    json(ctx, 200, { user: userJson(u) }, { "set-cookie": cookie });
  });

  route("POST", "/api/auth/verify", async (ctx) => {
    const body = await readJson(ctx);
    limited(ctx, resetByIp, ctx.ip);
    resetByIp.hit(ctx.ip);
    const token = typeof body.token === "string" && /^[\w-]{20,100}$/.test(body.token) ? body.token : "";
    const userId = token ? store.consumeEmailVerification(hashToken(token), billing.enabled ? billing.trialDays : 0) : null;
    if (userId === null) throw new UserError(400, t(ctx.locale).errors.verifyInvalid, "token");
    log.info(`E-posta doğrulandı (#${userId})`);
    const { passwordHash: _h, ...u } = store.userById(userId)!;
    // Aynı tarayıcıda oturum açıksa güncel hesap bilgisi döner.
    json(ctx, 200, { ok: true, user: ctx.user?.id === userId ? userJson(u) : null });
  });

  route("POST", "/api/auth/verify/resend", (ctx) => {
    const user = requireUser(ctx);
    if (!verifyRequired || user.emailVerifiedAt !== null) return json(ctx, 200, { ok: true, alreadyVerified: true });
    limited(ctx, resendByUser, String(user.id));
    resendByUser.hit(String(user.id));
    sendVerification(user);
    json(ctx, 200, { ok: true });
  });

  // İletişim formu: giriş yapmadan yazılır, yöneticilere e-postayla gider ve Yönetim panelinde listelenir.
  const contactByIp = new RateLimiter(5, 60 * 60_000);
  const CONTACT_TOPICS = ["sales", "support", "account", "billing", "privacy", "other"] as const;
  route("POST", "/api/contact", async (ctx) => {
    const e = t(ctx.locale).errors;
    const body = await readJson(ctx);
    limited(ctx, contactByIp, ctx.ip);
    // Botlar için gizli alan: doluysa mesaj sessizce yok sayılır.
    if (typeof body.website === "string" && body.website.trim() !== "") return json(ctx, 200, { ok: true });
    const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ").slice(0, 80) : "";
    const email = normalizeEmail(body.email);
    const message = typeof body.message === "string" ? body.message.replace(/\r\n/g, "\n").trim() : "";
    const topic = typeof body.topic === "string" && (CONTACT_TOPICS as readonly string[]).includes(body.topic) ? body.topic : "other";
    if (!name || !email || message.length < 10 || message.length > 4000) throw new UserError(400, e.contactInvalid);
    contactByIp.hit(ctx.ip);
    const id = store.createContactMessage({ name, email, topic, message, locale: ctx.locale });
    log.info(`İletişim formu mesajı alındı (#${id})`);
    for (const admin of settings.adminEmails) {
      mail(contactEmail(store.userByEmail(admin)?.locale ?? "en", admin, { name, email, topic, message }, `${settings.publicUrl}/admin`));
    }
    json(ctx, 200, { ok: true });
  });

  route("GET", "/api/admin/contact", (ctx) => {
    requireAdmin(ctx);
    const p = ctx.url.searchParams;
    const limit = Math.min(Math.max(Number(p.get("limit")) || 20, 1), 100);
    const offset = Math.max(Number(p.get("offset")) || 0, 0);
    const r = store.contactMessages({ open: p.get("filter") !== "all", limit, offset });
    json(ctx, 200, { total: r.total, limit, offset, items: r.items.map((m) => ({ ...m, createdAt: isoOrNull(m.createdAt), handledAt: isoOrNull(m.handledAt) })) });
  });

  route("POST", "/api/admin/contact/:id", async (ctx) => {
    requireAdmin(ctx);
    const body = await readJson(ctx);
    if (!store.setContactHandled(idParam(ctx), body.handled === true)) throw new UserError(404, t(ctx.locale).errors.notFound);
    json(ctx, 200, { ok: true });
  });

  route("POST", "/api/auth/logout", (ctx) => {
    if (ctx.sessionHash) store.deleteSession(ctx.sessionHash);
    json(ctx, 200, { ok: true }, { "set-cookie": sessionCookie("", 0) });
  });

  route("GET", "/api/me", (ctx) => json(ctx, 200, { user: userJson(requireUser(ctx)) }));

  route("PATCH", "/api/me", async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    const patch: { name?: string; locale?: Locale } = {};
    if (body.name !== undefined) patch.name = validName(ctx, body.name);
    if (body.locale !== undefined) {
      if (!isLocale(body.locale)) throw new UserError(400, t(ctx.locale).errors.localeInvalid, "locale");
      patch.locale = body.locale;
    }
    store.updateUser(user.id, patch);
    // Dil değişince yeni uyarılar yeni dilde üretilsin.
    if (patch.locale) d.watcher.markRulesChanged();
    const { passwordHash: _hash, ...u } = store.userById(user.id)!;
    json(ctx, 200, { user: userJson(u) });
  });

  route("POST", "/api/me/password", async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    const full = store.userById(user.id)!;
    limited(ctx, loginByAccount, `pw|${user.id}`);
    if (!(await verifyPassword(typeof body.currentPassword === "string" ? body.currentPassword : "", full.passwordHash))) {
      loginByAccount.hit(`pw|${user.id}`);
      throw new UserError(400, t(ctx.locale).errors.passwordWrong, "currentPassword");
    }
    const next = validPassword(ctx, body.newPassword, "newPassword");
    store.setPasswordHash(user.id, await hashPassword(next));
    const closed = store.deleteOtherSessions(user.id, ctx.sessionHash);
    mail(passwordChangedEmail(full.locale, full, new Date(), `${settings.publicUrl}/forgot-password`));
    json(ctx, 200, { ok: true, otherSessionsClosed: closed });
  });

  route("POST", "/api/me/delete", async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    const full = store.userById(user.id)!;
    limited(ctx, loginByAccount, `pw|${user.id}`);
    if (!(await verifyPassword(typeof body.password === "string" ? body.password : "", full.passwordHash))) {
      loginByAccount.hit(`pw|${user.id}`);
      throw new UserError(400, t(ctx.locale).errors.passwordWrong, "password");
    }
    store.deleteUser(user.id);
    d.watcher.markRulesChanged();
    log.info(`Hesap silindi (#${user.id})`);
    json(ctx, 200, { ok: true }, { "set-cookie": sessionCookie("", 0) });
  });

  // Yönetim (yalnızca ADMIN_EMAILS içindeki hesaplar). Her değişiklik admin_log tablosuna yazılır.

  const adminUserJson = (u: Omit<User, "passwordHash"> & { contracts: number; lastSeenAt: number | null }) => ({
    ...userJson(u as User),
    suspendedAt: isoOrNull(u.suspendedAt),
    contracts: u.contracts,
    lastSeenAt: isoOrNull(u.lastSeenAt),
  });

  /** Süre uzatma yöneticinin kendisine de uygulanabilir; askıya alma kendisine ve diğer yöneticilere uygulanamaz. */
  function adminTarget(ctx: Ctx, admin: User, allowAdmins = false): User {
    const target = store.userById(idParam(ctx));
    if (!target) throw new UserError(404, t(ctx.locale).errors.notFound);
    if (!allowAdmins && (target.id === admin.id || isAdmin(target))) throw new UserError(400, t(ctx.locale).errors.adminTargetInvalid);
    return target;
  }

  function audit(admin: User, action: string, target: Pick<User, "id" | "email"> | null, detail: string): void {
    store.logAdminAction({ adminId: admin.id, adminEmail: admin.email, action, targetUserId: target?.id ?? null, targetEmail: target?.email ?? null, detail });
    log.info(`Yönetici işlemi: ${action} (yönetici #${admin.id}${target ? `, hesap #${target.id}` : ""}) ${detail}`);
  }

  route("GET", "/api/admin/overview", (ctx) => {
    requireAdmin(ctx);
    const s = store.adminStats();
    json(ctx, 200, {
      ...s,
      revenue30d: s.revenue30d.map((r) => ({ assetCode: r.assetCode, amount: fromStroops(r.stroops) })),
      billingEnabled: billing.enabled,
      supportWaiting: store.adminTickets({ status: "needs_human", limit: 1, offset: 0 }).total,
      contactOpen: store.contactMessages({ open: true, limit: 1, offset: 0 }).total,
      payments: d.payments ? { lastCheckAt: d.payments.status.lastCheckAt, lastError: d.payments.status.lastError } : null,
      service: serviceJson(),
      log: store.adminLog(20).map((l) => ({ ...l, at: isoOrNull(l.at) })),
    });
  });

  route("GET", "/api/admin/users", (ctx) => {
    requireAdmin(ctx);
    const p = ctx.url.searchParams;
    const st = p.get("status");
    const status = st === "trial" || st === "active" || st === "expired" || st === "suspended" ? st : undefined;
    const limit = Math.min(Math.max(Number(p.get("limit")) || 50, 1), 200);
    const offset = Math.max(Number(p.get("offset")) || 0, 0);
    const r = store.adminUsers({ search: p.get("q")?.trim().slice(0, 200) || undefined, status, limit, offset });
    json(ctx, 200, { total: r.total, limit, offset, items: r.items.map(adminUserJson) });
  });

  route("POST", "/api/admin/users/:id/extend", async (ctx) => {
    const admin = requireAdmin(ctx);
    const target = adminTarget(ctx, admin, true);
    const body = await readJson(ctx);
    const days = body.days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650) throw new UserError(400, t(ctx.locale).errors.daysInvalid, "days");
    const end = store.extendAccess(target.id, days)!;
    audit(admin, "extend", target, `+${days} gün, yeni bitiş ${new Date(end).toISOString()}`);
    d.watcher.markRulesChanged();
    const { passwordHash: _h, ...u } = store.userById(target.id)!;
    json(ctx, 200, { user: { ...userJson(u as User), suspendedAt: isoOrNull(u.suspendedAt) } });
  });

  route("POST", "/api/admin/users/:id/suspend", async (ctx) => {
    const admin = requireAdmin(ctx);
    const target = adminTarget(ctx, admin);
    const body = await readJson(ctx);
    const suspended = body.suspended === true;
    store.setSuspended(target.id, suspended);
    audit(admin, suspended ? "suspend" : "unsuspend", target, "");
    d.watcher.markRulesChanged();
    const { passwordHash: _h, ...u } = store.userById(target.id)!;
    json(ctx, 200, { user: { ...userJson(u as User), suspendedAt: isoOrNull(u.suspendedAt) } });
  });

  route("GET", "/api/admin/payments", (ctx) => {
    requireAdmin(ctx);
    const p = ctx.url.searchParams;
    const limit = Math.min(Math.max(Number(p.get("limit")) || 50, 1), 200);
    const offset = Math.max(Number(p.get("offset")) || 0, 0);
    const r = store.adminPayments({ unmatchedOnly: p.get("filter") === "unmatched", limit, offset });
    const ex = explorer(settings.network);
    json(ctx, 200, {
      total: r.total,
      limit,
      offset,
      items: r.items.map((x) => ({ ...x, amount: fromStroops(x.amountStroops), assetCode: x.assetCode ?? billing.assetCode, url: ex.tx(x.txHash) })),
    });
  });

  route("POST", "/api/admin/payments/:id/assign", async (ctx) => {
    const admin = requireAdmin(ctx);
    requireBilling(ctx);
    const e = t(ctx.locale).errors;
    const opId = ctx.params[0]!;
    const body = await readJson(ctx);
    if (body.plan !== "monthly" && body.plan !== "yearly") throw new UserError(400, e.planInvalid, "plan");
    const userId = typeof body.userId === "number" && Number.isSafeInteger(body.userId) ? body.userId : -1;
    const target = store.userById(userId);
    if (!target) throw new UserError(404, e.notFound, "userId");
    const price = planPrice(billing, body.plan);
    const inv = store.assignPayment(opId, target.id, {
      plan: body.plan,
      days: price.days,
      amount: price.amount,
      amountStroops: price.amountStroops,
      assetCode: billing.assetCode,
      assetIssuer: billing.assetIssuer,
      destination: billing.address!,
    });
    if (!inv) throw new UserError(409, e.paymentNotAssignable);
    audit(admin, "assign_payment", target, `ödeme ${opId} → talep #${inv.id} (${body.plan})`);
    d.watcher.markRulesChanged();
    json(ctx, 200, { invoice: invoiceJson(inv) });
  });

  // Destek

  const SUPPORT_CATEGORIES = ["billing", "account", "technical", "other"] as const;
  const TICKETS_PER_DAY = 10;
  const supportByUser = new RateLimiter(40, 60 * 60_000);
  const aiRunning = new Set<number>();
  const aiEnabled = () => Boolean(d.support);
  const assistant = (): "faq" | "claude" | "off" => (d.support ? (d.supportMode === "faq" ? "faq" : "claude") : "off");

  function supportFacts(userId: number): SupportFacts | undefined {
    const u = store.userById(userId);
    if (!u) return undefined;
    const open = store.listInvoices(userId, 5).find((i) => i.status === "pending") ?? null;
    const stats = store.channelStats(userId);
    const channels = store.listChannels(userId);
    return {
      billingEnabled: billing.enabled,
      status: billingStatus(u, billing.enabled),
      accessUntil: billing.enabled ? isoOrNull(accessUntil(u)) : null,
      trialDays: billing.trialDays,
      prices: { monthly: billing.plans.monthly.price, yearly: billing.plans.yearly.price, asset: billing.assetCode },
      openInvoice: open
        ? { memo: open.memo, amount: open.amount, due: amountDue(open), received: fromStroops(open.receivedStroops), asset: open.assetCode, address: open.destination }
        : null,
      contracts: store.listContracts(userId).length,
      maxContracts: settings.maxContractsPerUser,
      maxRules: settings.maxRulesPerContract,
      channels: channels.length,
      maxChannels: settings.maxChannelsPerUser,
      failingChannels: stats
        .filter((s) => s.failed > 0)
        .map((s) => ({ name: channels.find((c) => c.id === s.channelId)?.name ?? `#${s.channelId}`, lastError: s.lastError ? s.lastError.slice(0, 200) : null })),
      telegramBot: Boolean(d.telegram?.username),
      serviceHealthy: isHealthy(d.watcher.status, settings.pollIntervalSeconds),
    };
  }

  function ticketJson(tk: Ticket & { messages?: TicketMessage[] }, forAdmin = false) {
    return {
      id: tk.id,
      subject: tk.subject,
      category: tk.category,
      status: tk.status,
      aiPaused: tk.aiPaused,
      createdAt: isoOrNull(tk.createdAt),
      updatedAt: isoOrNull(tk.updatedAt),
      ...(forAdmin ? { handoff: tk.handoff, user: { id: tk.userId, email: tk.userEmail, name: tk.userName, locale: tk.userLocale } } : {}),
      ...(tk.messages
        ? {
            messages: tk.messages.map((m) => ({
              id: m.id,
              author: m.author,
              ...(forAdmin ? { authorEmail: m.authorEmail } : {}),
              body: m.body,
              createdAt: isoOrNull(m.createdAt),
            })),
          }
        : {}),
    };
  }

  function supportText(ctx: Ctx, v: unknown, min: number, max: number, msg: string, field: string): string {
    const s = typeof v === "string" ? v.replace(/\r\n/g, "\n").trim() : "";
    if (s.length < min || s.length > max) throw new UserError(400, msg, field);
    return s;
  }

  /** Yapay zekâya verilen hesap özeti: yalnızca bu kullanıcının verisi. */
  function accountSummary(userId: number): string {
    const u = store.userById(userId);
    if (!u) return "Account not found.";
    const now = Date.now();
    const status = billingStatus(u, billing.enabled, now);
    const lines = [
      `Name: ${u.name}`,
      `Signed up: ${u.createdAt}`,
      `Language: ${u.locale}`,
      `Plan status: ${status}${u.suspendedAt ? " (account suspended)" : ""}`,
    ];
    if (billing.enabled) {
      lines.push(`Trial ends: ${isoOrNull(u.trialEndsAt) ?? "-"}`, `Paid until: ${isoOrNull(u.paidUntil) ?? "never paid"}`, `Access until: ${isoOrNull(accessUntil(u))}`);
      const invoices = store.listInvoices(userId, 5);
      if (invoices.length) {
        lines.push("Payment requests (newest first):");
        for (const inv of invoices) {
          lines.push(
            `- #${inv.id} ${inv.plan}, ${inv.amount} ${inv.assetCode}, memo ${inv.memo}, status ${inv.status}, received ${fromStroops(inv.receivedStroops)}, created ${isoOrNull(inv.createdAt)}${inv.paidAt ? `, paid ${isoOrNull(inv.paidAt)}` : ""}`,
          );
        }
        lines.push(`Payments go to ${billing.address} (${billing.assetCode}, issuer ${billing.assetIssuer}).`);
      } else lines.push("Payment requests: none yet.");
    }
    const contracts = store.listContracts(userId);
    lines.push(`Contracts: ${contracts.length} of ${settings.maxContractsPerUser}`);
    for (const c of contracts.slice(0, 10)) {
      const active = c.rules.filter((r) => r.enabled).length;
      lines.push(`- ${c.name} (${c.address}), ${active}/${c.rules.length} rules on`);
    }
    const stats = new Map(store.channelStats(userId).map((s) => [s.channelId, s]));
    const channels = store.listChannels(userId);
    lines.push(`Notification channels: ${channels.length}`);
    for (const ch of channels) {
      const s = stats.get(ch.id);
      lines.push(
        `- ${ch.name} (${ch.type}, ${ch.enabled ? "on" : "off"}, min severity ${ch.minSeverity}): sent ${s?.sent ?? 0}, pending ${s?.pending ?? 0}, failed ${s?.failed ?? 0}${s?.lastError ? `, last error: ${s.lastError.slice(0, 200)}` : ""}`,
      );
    }
    const svc = d.watcher.status;
    lines.push(`Monitoring service: ${isHealthy(svc, settings.pollIntervalSeconds) ? "healthy" : "not healthy"}, last successful read ${svc.lastSuccessAt ?? "never"}`);
    return lines.join("\n");
  }

  function notifyAdmins(tk: Ticket, reason: string): void {
    const url = `${settings.publicUrl}/admin?ticket=${tk.id}`;
    for (const email of settings.adminEmails) {
      const locale = store.userByEmail(email)?.locale ?? "en";
      mail(supportHandoffEmail(locale, email, tk, reason, url));
    }
  }

  function handOff(tk: Ticket, body: string, reason: string): void {
    store.addTicketMessage(tk.id, { author: "system", body }, { status: "needs_human", aiPaused: true, handoff: reason });
    notifyAdmins(tk, reason);
  }

  /** Yapay zekâ yanıtı arka planda hazırlanır; arayüz talebi birkaç saniyede bir yeniler. */
  async function runSupportAi(ticketId: number): Promise<void> {
    if (!d.support || aiRunning.has(ticketId)) return;
    aiRunning.add(ticketId);
    try {
      const tk = store.getTicket(ticketId);
      if (!tk || tk.status !== "pending_ai") return;
      let ans: SupportAnswer;
      try {
        ans = await d.support({
          locale: tk.userLocale,
          subject: tk.subject,
          category: tk.category,
          account: accountSummary(tk.userId),
          facts: supportFacts(tk.userId),
          history: tk.messages.map((m) => ({ author: m.author, body: m.body })),
        });
      } catch (e) {
        log.error(`Destek talebi #${ticketId} için yapay zekâ yanıtı alınamadı`, e);
        ans = { reply: "", needsHuman: true, reason: `AI reply failed: ${(e as Error).message}` };
      }
      // Bu arada ekip yanıt verdiyse ya da talep kapandıysa yapay zekâ yanıtı eklenmez.
      const current = store.getTicket(ticketId);
      if (!current || current.status !== "pending_ai") return;
      if (ans.reply) {
        store.addTicketMessage(ticketId, { author: "ai", body: ans.reply }, ans.needsHuman ? { status: "needs_human", aiPaused: true, handoff: ans.reason } : { status: "answered" });
        if (ans.needsHuman) notifyAdmins(current, ans.reason);
      } else {
        handOff(current, t(current.userLocale).support.handedOff, ans.reason);
      }
    } finally {
      aiRunning.delete(ticketId);
    }
  }

  /** Kullanıcı yazdıktan sonra: yapay zekâ açıksa ve sınır aşılmadıysa yapay zekâ, değilse ekip. */
  function routeAfterUserMessage(tk: Ticket): void {
    const canAi = aiEnabled() && !tk.aiPaused && (assistant() !== "claude" || store.countAiReplies(tk.userId, Date.now() - 86_400_000) < settings.support.aiDailyLimit);
    if (canAi) {
      store.updateTicket(tk.id, { status: "pending_ai" });
      void runSupportAi(tk.id);
    } else {
      store.updateTicket(tk.id, { status: "needs_human" });
      // Ekip zaten talepteyse (yanıt bekliyorsa) her mesajda yeniden e-posta gönderilmez.
      if (tk.status !== "needs_human") notifyAdmins(tk, aiEnabled() ? (tk.aiPaused ? "Customer replied" : "AI daily limit reached") : "");
    }
  }

  for (const id of store.ticketsPendingAi()) {
    if (aiEnabled()) void runSupportAi(id);
    else store.updateTicket(id, { status: "needs_human" });
  }

  route("GET", "/api/support", (ctx) => {
    const user = requireUser(ctx);
    json(ctx, 200, {
      aiEnabled: aiEnabled(),
      assistant: assistant(),
      categories: SUPPORT_CATEGORIES,
      faq: faqList(user.locale, supportFacts(user.id)),
      tickets: store.listTickets(user.id).map((tk) => ticketJson(tk)),
    });
  });

  route("POST", "/api/support/tickets", async (ctx) => {
    const user = requireUser(ctx);
    const e = t(ctx.locale).errors;
    const body = await readJson(ctx);
    const subject = supportText(ctx, body.subject, 3, 120, e.ticketSubject, "subject").replace(/\s+/g, " ");
    const category = typeof body.category === "string" && (SUPPORT_CATEGORIES as readonly string[]).includes(body.category) ? body.category : null;
    if (!category) throw new UserError(400, e.ticketCategory, "category");
    const message = supportText(ctx, body.message, 1, 4000, e.ticketMessage, "message");
    if (store.countTicketsSince(user.id, Date.now() - 86_400_000) >= TICKETS_PER_DAY) throw new UserError(429, e.ticketLimit(TICKETS_PER_DAY));
    limited(ctx, supportByUser, String(user.id));
    supportByUser.hit(String(user.id));
    const id = store.createTicket(user.id, { subject, category, body: message, status: "answered" });
    log.info(`Destek talebi açıldı (#${id}, hesap #${user.id})`);
    routeAfterUserMessage(store.getTicket(id)!);
    json(ctx, 201, { ticket: ticketJson(store.getTicket(id, user.id)!) });
  });

  route("GET", "/api/support/tickets/:id", (ctx) => {
    const user = requireUser(ctx);
    const tk = store.getTicket(idParam(ctx), user.id);
    if (!tk) throw new UserError(404, t(ctx.locale).errors.notFound);
    json(ctx, 200, { ticket: ticketJson(tk) });
  });

  route("POST", "/api/support/tickets/:id/messages", async (ctx) => {
    const user = requireUser(ctx);
    const e = t(ctx.locale).errors;
    const tk = store.getTicket(idParam(ctx), user.id);
    if (!tk) throw new UserError(404, e.notFound);
    if (tk.status === "pending_ai") throw new UserError(409, e.ticketBusy);
    const body = await readJson(ctx);
    const message = supportText(ctx, body.message, 1, 4000, e.ticketMessage, "message");
    limited(ctx, supportByUser, String(user.id));
    supportByUser.hit(String(user.id));
    store.addTicketMessage(tk.id, { author: "user", body: message }, { status: tk.status === "closed" ? "answered" : tk.status });
    routeAfterUserMessage(tk);
    json(ctx, 200, { ticket: ticketJson(store.getTicket(tk.id, user.id)!) });
  });

  route("POST", "/api/support/tickets/:id/escalate", (ctx) => {
    const user = requireUser(ctx);
    const tk = store.getTicket(idParam(ctx), user.id);
    if (!tk) throw new UserError(404, t(ctx.locale).errors.notFound);
    if (tk.status !== "needs_human") handOff(tk, t(tk.userLocale).support.humanRequested, "Customer asked for a person");
    else store.updateTicket(tk.id, { status: "needs_human", aiPaused: true });
    json(ctx, 200, { ticket: ticketJson(store.getTicket(tk.id, user.id)!) });
  });

  route("POST", "/api/support/tickets/:id/close", (ctx) => {
    const user = requireUser(ctx);
    const tk = store.getTicket(idParam(ctx), user.id);
    if (!tk) throw new UserError(404, t(ctx.locale).errors.notFound);
    store.updateTicket(tk.id, { status: "closed" });
    json(ctx, 200, { ticket: ticketJson(store.getTicket(tk.id, user.id)!) });
  });

  route("GET", "/api/admin/support", (ctx) => {
    requireAdmin(ctx);
    const p = ctx.url.searchParams;
    const st = p.get("status");
    const status = st === "all" || st === "pending_ai" || st === "answered" || st === "needs_human" || st === "closed" ? (st as TicketStatus | "all") : undefined;
    const limit = Math.min(Math.max(Number(p.get("limit")) || 25, 1), 100);
    const offset = Math.max(Number(p.get("offset")) || 0, 0);
    const r = store.adminTickets({ status, limit, offset });
    json(ctx, 200, { aiEnabled: aiEnabled(), assistant: assistant(), total: r.total, limit, offset, counts: r.counts, items: r.items.map((tk) => ticketJson(tk, true)) });
  });

  route("GET", "/api/admin/support/:id", (ctx) => {
    requireAdmin(ctx);
    const tk = store.getTicket(idParam(ctx));
    if (!tk) throw new UserError(404, t(ctx.locale).errors.notFound);
    json(ctx, 200, { ticket: ticketJson(tk, true), account: accountSummary(tk.userId) });
  });

  route("POST", "/api/admin/support/:id/reply", async (ctx) => {
    const admin = requireAdmin(ctx);
    const e = t(ctx.locale).errors;
    const tk = store.getTicket(idParam(ctx));
    if (!tk) throw new UserError(404, e.notFound);
    const body = await readJson(ctx);
    const message = supportText(ctx, body.message, 1, 4000, e.ticketMessage, "message");
    // Ekip yanıt verince yapay zekâ bu talepte susar; sonraki kullanıcı mesajları doğrudan ekibe gelir.
    store.addTicketMessage(tk.id, { author: "admin", authorEmail: admin.email, body: message }, { status: body.close === true ? "closed" : "answered", aiPaused: true });
    mail(supportReplyEmail(tk.userLocale, { email: tk.userEmail, name: tk.userName }, tk, message, `${settings.publicUrl}/support?ticket=${tk.id}`));
    log.info(`Destek talebi #${tk.id} yanıtlandı (yönetici #${admin.id})`);
    json(ctx, 200, { ticket: ticketJson(store.getTicket(tk.id)!, true) });
  });

  route("POST", "/api/admin/support/:id/status", async (ctx) => {
    requireAdmin(ctx);
    const tk = store.getTicket(idParam(ctx));
    if (!tk) throw new UserError(404, t(ctx.locale).errors.notFound);
    const body = await readJson(ctx);
    const status = body.status === "closed" || body.status === "needs_human" || body.status === "answered" ? body.status : null;
    if (!status) throw new UserError(400, t(ctx.locale).errors.notFound, "status");
    store.updateTicket(tk.id, { status });
    json(ctx, 200, { ticket: ticketJson(store.getTicket(tk.id)!, true) });
  });

  // Abonelik

  route("GET", "/api/billing", (ctx) => {
    const user = requireUser(ctx);
    requireBilling(ctx);
    json(ctx, 200, {
      status: billingStatus(user, true),
      trialEndsAt: isoOrNull(user.trialEndsAt),
      paidUntil: isoOrNull(user.paidUntil),
      accessUntil: isoOrNull(accessUntil(user)),
      trialDays: billing.trialDays,
      network: settings.network,
      payment: { address: billing.address, assetCode: billing.assetCode, assetIssuer: billing.assetIssuer },
      plans: (["monthly", "yearly"] as const).map((id) => ({ id, price: billing.plans[id].price, days: billing.plans[id].days })),
      invoices: store.listInvoices(user.id).map(invoiceJson),
      lastCheckAt: d.payments!.status.lastCheckAt,
    });
  });

  route("POST", "/api/billing/invoices", async (ctx) => {
    const user = requireUser(ctx);
    requireBilling(ctx);
    if (verifyRequired && user.emailVerifiedAt === null) throw new UserError(403, t(ctx.locale).errors.emailNotVerified);
    const body = await readJson(ctx);
    if (body.plan !== "monthly" && body.plan !== "yearly") throw new UserError(400, t(ctx.locale).errors.planInvalid, "plan");
    const price = planPrice(billing, body.plan);
    const inv = store.createInvoice(user.id, {
      plan: body.plan,
      days: price.days,
      amount: price.amount,
      amountStroops: price.amountStroops,
      assetCode: billing.assetCode,
      assetIssuer: billing.assetIssuer,
      destination: billing.address!,
    });
    json(ctx, 200, { invoice: invoiceJson(inv) });
  });

  route("GET", "/api/billing/invoices/:id", async (ctx) => {
    const user = requireUser(ctx);
    requireBilling(ctx);
    const id = idParam(ctx);
    if (!store.getInvoice(user.id, id)) throw new UserError(404, t(ctx.locale).errors.notFound);
    // "Şimdi kontrol et": Horizon hemen okunur (kullanıcı başına dakikada en fazla 12 kez).
    if (ctx.url.searchParams.get("check") === "1" && checkByUser.retryAfter(String(user.id)) === 0) {
      checkByUser.hit(String(user.id));
      await d.payments!.poll().catch((e: unknown) => log.warn(`Ödeme kontrolü başarısız: ${(e as Error).message}`));
    }
    const inv = store.getInvoice(user.id, id)!;
    const fresh = store.userById(user.id)!;
    json(ctx, 200, { invoice: invoiceJson(inv), user: userJson(fresh), lastCheckAt: d.payments!.status.lastCheckAt });
  });

  route("GET", "/api/billing/invoices/:id/qr\\.svg", async (ctx) => {
    const user = requireUser(ctx);
    requireBilling(ctx);
    const id = Number(ctx.params[0]);
    const inv = Number.isSafeInteger(id) ? store.getInvoice(user.id, id) : null;
    if (!inv) throw new UserError(404, t(ctx.locale).errors.notFound);
    const svg = await QRCode.toString(sep7PayUri(billing, amountDue(inv), inv.memo), {
      type: "svg",
      errorCorrectionLevel: "M",
      margin: 1,
      color: { dark: "#1f2328", light: "#ffffff" },
    });
    send(ctx, 200, "image/svg+xml", svg, { "cache-control": "private, no-store" });
  });

  // Genel bakış

  route("GET", "/api/overview", (ctx) => {
    const user = requireUser(ctx);
    const contracts = store.listContracts(user.id);
    const channels = channelsJson(user.id);
    const recent = store.queryAlerts(user.id, { limit: 8 }).items;
    const dl = store.deliveriesFor(recent.map((a) => a.id));
    json(ctx, 200, {
      service: serviceJson(),
      alerts: store.alertSummary(user.id, new Date(Date.now() - 24 * 3600_000)),
      contracts: contracts.length,
      rules: contracts.reduce((n, c) => n + c.rules.length, 0),
      activeRules: contracts.reduce((n, c) => n + c.rules.filter((r) => r.enabled).length, 0),
      channels: channels.length,
      activeChannels: channels.filter((c) => c.enabled).length,
      deliveries: {
        pending: channels.reduce((n, c) => n + c.pending, 0),
        failed: channels.reduce((n, c) => n + c.failed, 0),
        sent: channels.reduce((n, c) => n + c.sent, 0),
      },
      recent: recent.map((a) => alertJson(a, dl.get(a.id) ?? [])),
    });
  });

  // Contract'lar ve kurallar

  route("GET", "/api/contracts", (ctx) => json(ctx, 200, { items: contractsJson(requireUser(ctx).id) }));

  route("POST", "/api/contracts", async (ctx) => {
    const user = requireUser(ctx);
    requireAccess(ctx, user);
    const e = t(ctx.locale).errors;
    const body = await readJson(ctx);
    const address = typeof body.address === "string" ? body.address.trim().toUpperCase() : "";
    if (!isContractAddress(address)) throw new UserError(400, e.contractInvalid, "address");
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : `${address.slice(0, 4)}…${address.slice(-4)}`;
    if (name.length > 80) throw new UserError(400, e.contractNameInvalid, "name");
    if (store.countContracts(user.id) >= settings.maxContractsPerUser) throw new UserError(403, e.contractLimit(settings.maxContractsPerUser));

    let rules: ValidRule[];
    if (body.template === "token") {
      const tok = (body.token ?? {}) as Record<string, unknown>;
      const decimals = tok.decimals === undefined || tok.decimals === "" ? 7 : Number(tok.decimals);
      rules = tokenStarterRules(String(tok.minAmount ?? ""), decimals, typeof tok.symbol === "string" ? tok.symbol : null, ctx.locale);
    } else if (body.template === "none") {
      rules = [];
    } else {
      rules = starterRules(ctx.locale);
    }
    const id = store.createContract(user.id, address, name, rules);
    if (id === null) throw new UserError(409, e.contractExists, "address");
    d.watcher.markRulesChanged();
    json(ctx, 201, { item: contractsJson(user.id).find((c) => c.id === id) });
  });

  route("PATCH", "/api/contracts/:id", async (ctx) => {
    const user = requireUser(ctx);
    const id = idParam(ctx);
    const body = await readJson(ctx);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > 80) throw new UserError(400, t(ctx.locale).errors.contractNameInvalid, "name");
    if (!store.renameContract(user.id, id, name)) throw new UserError(404, t(ctx.locale).errors.notFound);
    d.watcher.markRulesChanged();
    json(ctx, 200, { item: contractsJson(user.id).find((c) => c.id === id) });
  });

  route("DELETE", "/api/contracts/:id", (ctx) => {
    const user = requireUser(ctx);
    if (!store.deleteContract(user.id, idParam(ctx))) throw new UserError(404, t(ctx.locale).errors.notFound);
    d.watcher.markRulesChanged();
    json(ctx, 200, { ok: true });
  });

  route("POST", "/api/contracts/:id/rules", async (ctx) => {
    const user = requireUser(ctx);
    requireAccess(ctx, user);
    const e = t(ctx.locale).errors;
    const contract = store.getContract(user.id, idParam(ctx));
    if (!contract) throw new UserError(404, e.notFound);
    if (contract.rules.length >= settings.maxRulesPerContract) throw new UserError(403, e.ruleLimit(settings.maxRulesPerContract));
    const rule = validateRule(await readJson(ctx), ctx.locale);
    const id = store.createRule(contract.id, rule);
    if (id === null) throw new UserError(409, e.ruleNameTaken, "name");
    d.watcher.markRulesChanged();
    json(ctx, 201, { item: store.getRule(user.id, id) });
  });

  route("PATCH", "/api/rules/:id", async (ctx) => {
    const user = requireUser(ctx);
    const e = t(ctx.locale).errors;
    const current = store.getRule(user.id, idParam(ctx));
    if (!current) throw new UserError(404, e.notFound);
    const next = validateRule(await readJson(ctx), ctx.locale, current);
    if (!store.updateRule(current.id, next)) throw new UserError(409, e.ruleNameTaken, "name");
    d.watcher.markRulesChanged();
    json(ctx, 200, { item: store.getRule(user.id, current.id) });
  });

  route("DELETE", "/api/rules/:id", (ctx) => {
    const user = requireUser(ctx);
    const rule = store.getRule(user.id, idParam(ctx));
    if (!rule) throw new UserError(404, t(ctx.locale).errors.notFound);
    store.deleteRule(rule.id);
    d.watcher.markRulesChanged();
    json(ctx, 200, { ok: true });
  });

  // Bildirim kanalları

  const channelAccount = (u: User) => ({ mailer: Boolean(d.mailer), email: u.email, verified: !verifyRequired || u.emailVerifiedAt !== null });

  route("GET", "/api/channels", (ctx) => json(ctx, 200, { items: channelsJson(requireUser(ctx).id) }));

  route("POST", "/api/channels", async (ctx) => {
    const user = requireUser(ctx);
    requireAccess(ctx, user);
    const e = t(ctx.locale).errors;
    if (store.countChannels(user.id) >= settings.maxChannelsPerUser) throw new UserError(403, e.channelLimit(settings.maxChannelsPerUser));
    const c = await validateChannel(await readJson(ctx), ctx.locale, settings, undefined, channelAccount(user));
    const id = store.createChannel(user.id, c);
    json(ctx, 201, { item: channelsJson(user.id).find((x) => x.id === id) });
  });

  route("PATCH", "/api/channels/:id", async (ctx) => {
    const user = requireUser(ctx);
    const current = store.getChannel(user.id, idParam(ctx));
    if (!current) throw new UserError(404, t(ctx.locale).errors.notFound);
    const c = await validateChannel(await readJson(ctx), ctx.locale, settings, current, channelAccount(user));
    store.updateChannel(user.id, current.id, c);
    json(ctx, 200, { item: channelsJson(user.id).find((x) => x.id === current.id) });
  });

  route("DELETE", "/api/channels/:id", (ctx) => {
    const user = requireUser(ctx);
    if (!store.deleteChannel(user.id, idParam(ctx))) throw new UserError(404, t(ctx.locale).errors.notFound);
    json(ctx, 200, { ok: true });
  });

  route("POST", "/api/channels/:id/test", async (ctx) => {
    const user = requireUser(ctx);
    const ch: StoredChannel | null = store.getChannel(user.id, idParam(ctx));
    if (!ch) throw new UserError(404, t(ctx.locale).errors.notFound);
    limited(ctx, testByUser, String(user.id));
    testByUser.hit(String(user.id));
    const m = t(user.locale).notify;
    const alert: Alert = {
      userId: user.id,
      source: "system",
      ruleKey: "test",
      ruleId: "test",
      ruleType: "test",
      severity: "info",
      contractId: "system",
      contractName: "Nöbetçi",
      title: m.testTitle,
      detail: m.testDetail,
      fields: [
        { label: m.testChannel, value: ch.name },
        { label: m.testAccount, value: user.email },
      ],
      txHash: null,
      ledger: null,
      eventId: `test:${Date.now()}`,
      at: new Date(),
    };
    try {
      await notifierFor(ch, user.locale, settings, d.mailer ?? null).send(alert);
      json(ctx, 200, { ok: true });
    } catch (err) {
      const msg = err instanceof DeliveryError || err instanceof Error ? err.message : String(err);
      json(ctx, 502, { ok: false, error: msg });
    }
  });

  route("POST", "/api/telegram/link", (ctx) => {
    const user = requireUser(ctx);
    if (!d.telegram?.username) throw new UserError(400, t(ctx.locale).errors.telegramUnavailable);
    if (store.countChannels(user.id) >= settings.maxChannelsPerUser) {
      throw new UserError(403, t(ctx.locale).errors.channelLimit(settings.maxChannelsPerUser));
    }
    limited(ctx, linkByUser, String(user.id));
    linkByUser.hit(String(user.id));
    const code = newLinkCode();
    const expiresAt = Date.now() + 15 * 60_000;
    store.createTelegramLink(code, user.id, expiresAt);
    json(ctx, 201, { code, expiresAt: new Date(expiresAt).toISOString(), urls: d.telegram.linkUrls(code) });
  });

  // Uyarılar

  route("GET", "/api/alerts", (ctx) => {
    const user = requireUser(ctx);
    const { total, items } = store.queryAlerts(user.id, alertQuery(ctx.url.searchParams, 500));
    const dl = store.deliveriesFor(items.map((x) => x.id));
    json(ctx, 200, { total, items: items.map((x) => alertJson(x, dl.get(x.id) ?? [])) });
  });

  route("GET", "/api/alerts\\.csv", (ctx) => {
    const user = requireUser(ctx);
    const m = t(user.locale).csv;
    const { items } = store.queryAlerts(user.id, { ...alertQuery(ctx.url.searchParams, 10_000), offset: 0, limit: 10_000 });
    const ex = explorer(settings.network);
    const rows = items.map((a) => [
      a.id,
      a.at.replace("T", " ").slice(0, 19),
      m.severity[a.severity],
      m.source[a.source],
      a.contractName,
      a.source === "rule" ? a.contractId : "",
      a.ruleId,
      a.title,
      a.detail,
      a.ledger ?? "",
      a.txHash ?? "",
      a.txHash ? ex.tx(a.txHash) : "",
    ]);
    // Excel'in formül olarak yorumlamaması için hücreler korunur; Türkçe Excel noktalı virgül, İngilizce Excel virgül bekler.
    const sep = user.locale === "tr" ? ";" : ",";
    const cell = (v: unknown) => {
      let s = String(v ?? "");
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[";,\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = "﻿" + [m.header, ...rows].map((r) => r.map(cell).join(sep)).join("\r\n") + "\r\n";
    send(ctx, 200, "text/csv; charset=utf-8", csv, {
      "content-disposition": `attachment; filename="${m.filename}-${new Date().toISOString().slice(0, 10)}.csv"`,
    });
  });

  route("GET", "/api/alerts/:id", (ctx) => {
    const user = requireUser(ctx);
    const a = store.getAlert(user.id, idParam(ctx));
    if (!a) throw new UserError(404, t(ctx.locale).errors.notFound);
    json(ctx, 200, alertJson(a));
  });

  route("POST", "/api/deliveries/retry", async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    let channelId: number | undefined;
    if (body.channelId !== undefined && body.channelId !== null) {
      channelId = Number(body.channelId);
      if (!Number.isSafeInteger(channelId) || !store.getChannel(user.id, channelId)) {
        throw new UserError(400, t(ctx.locale).errors.channelUnknown, "channelId");
      }
    }
    json(ctx, 200, { requeued: d.outbox.retryFailed(user.id, channelId) });
  });

  // İstek işleyici

  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const cookies = parseCookies(req.headers.cookie);
    const forwarded = settings.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() : "";
    const ctx: Ctx = {
      req,
      res,
      url,
      params: [],
      locale: isLocale(cookies.nobetci_lang) ? cookies.nobetci_lang : localeFromHeader(req.headers["accept-language"]),
      ip: forwarded || req.socket.remoteAddress || "unknown",
      user: null,
      sessionHash: null,
    };

    const run = async () => {
      const token = cookies[SESSION_COOKIE];
      if (token && /^[\w-]{20,100}$/.test(token)) {
        const hash = hashToken(token);
        const s = store.sessionUser(hash);
        // Askıya alınan hesabın oturumları silinir; yine de bir oturum kalırsa geçersiz sayılır.
        if (s && s.user.suspendedAt === null) {
          ctx.user = s.user;
          ctx.sessionHash = hash;
          ctx.locale = s.user.locale;
          // Oturum her gün en fazla bir kez uzatılır (her istekte yazmamak için).
          if (Date.now() - s.lastSeenAt > 24 * 3600_000) store.touchSession(hash, Date.now() + SESSION_TTL_MS);
        }
      }

      const method = req.method ?? "GET";
      const path = url.pathname;

      if (method === "GET" || method === "HEAD") {
        const a = ASSETS[path];
        if (a) return send(ctx, 200, a.type, asset(a.file), { "cache-control": "no-cache" });
        if (APP_ROUTES.test(path)) return send(ctx, 200, "text/html; charset=utf-8", asset("index.html"), { "cache-control": "no-cache" });
      }

      const matching = routes.filter(([, re]) => re.test(path));
      if (matching.length === 0) throw new UserError(404, t(ctx.locale).errors.notFound);
      const hit = matching.find(([m]) => m === method || (method === "HEAD" && m === "GET"));
      if (!hit) throw new UserError(405, t(ctx.locale).errors.methodNotAllowed);
      if (method !== "GET" && method !== "HEAD") assertSameOrigin(ctx);
      ctx.params = (hit[1].exec(path) ?? []).slice(1);
      await hit[2](ctx);
    };

    run().catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (e instanceof UserError) return json(ctx, e.status, { error: e.message, field: e.field ?? null });
      log.error(`${req.method} ${url.pathname} isteği başarısız`, e);
      json(ctx, 500, { error: t(ctx.locale).errors.serverError });
    });
  };
}

export function startServer(d: AppDeps): Promise<Server> {
  const server = createServer(createApp(d));
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(d.settings.port, d.settings.host, () => resolve(server));
  });
}
