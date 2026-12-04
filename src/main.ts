import { readFileSync } from "node:fs";
import { BillingReminders, PaymentWatcher } from "./billing.ts";
import { HealthMonitor } from "./health.ts";
import { log } from "./log.ts";
import { Backups } from "./backup.ts";
import { createMailer, opsEmail, paymentReceivedEmail } from "./mailer.ts";
import { formatDuration } from "./notify/format.ts";
import { t } from "./i18n.ts";
import { createClaudeResponder } from "./support-ai.ts";
import { createFaqResponder } from "./support-faq.ts";
import { Outbox, explorer, notifierFor } from "./notify/index.ts";
import { toRuleConfig } from "./rule-schema.ts";
import { RuleEngine, type RuleBinding } from "./rules.ts";
import { StellarRpc } from "./rpc.ts";
import { startServer } from "./server.ts";
import { SettingsError, loadSettings } from "./settings.ts";
import { Store } from "./store.ts";
import { TelegramBot } from "./telegram-bot.ts";
import { Watcher } from "./watcher.ts";

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

async function main(): Promise<void> {
  const settings = loadSettings();
  const store = new Store(settings.dbPath);
  const mailer = createMailer(settings, log);
  const outbox = new Outbox(store, (ch) => notifierFor(ch, store.userById(ch.userId)?.locale ?? "en", settings, mailer), log);


  const loadRules = (): RuleBinding[] =>
    // Ödeme sistemi açıksa yalnızca deneme ya da abonelik süresi devam eden hesapların kuralları çalışır.
    store.activeRules(settings.billing.enabled ? Date.now() : undefined).map((r) => ({
      rule: toRuleConfig(String(r.ruleId), r),
      ruleName: r.ruleName,
      userId: r.userId,
      locale: r.locale,
      contractAddress: r.address,
      contractName: r.contractName,
    }));

  const watcher = new Watcher({
    source: new StellarRpc(settings.rpcUrl),
    store,
    engine: new RuleEngine(),
    outbox,
    loadRules,
    startFromLedgersAgo: settings.startFromLedgersAgo,
    log,
  });
  /** Yöneticilere (ADMIN_EMAILS) işletim e-postası; e-posta ayarlı değilse yalnızca günlüğe yazılır. */
  const notifyAdmins = (build: (m: ReturnType<typeof t>["mail"], locale: "en" | "tr") => { subject: string; body: string }) => {
    for (const to of settings.adminEmails) {
      const locale = store.userByEmail(to)?.locale ?? "en";
      const { subject, body } = build(t(locale).mail, locale);
      mailer?.send(opsEmail(locale, to, subject, body, `${settings.publicUrl}/admin`)).catch((e: unknown) => log.error("Yönetici e-postası gönderilemedi", e));
    }
  };

  const health = new HealthMonitor({
    onChange: (e) =>
      notifyAdmins((m, l) =>
        e.down
          ? { subject: m.opsDownSubject, body: m.opsDownBody(formatDuration(e.now - e.since, l), e.lastError ?? "–") }
          : { subject: m.opsUpSubject, body: m.opsUpBody(formatDuration(e.now - e.since, l)) },
      ),
    status: watcher.status,
    outbox,
    users: () => store.usersWithContracts(settings.billing.enabled ? Date.now() : undefined),
    thresholdSeconds: settings.healthAlertAfterSeconds,
    log,
  });

  let telegram: TelegramBot | null = null;
  if (settings.telegramBotToken) {
    telegram = new TelegramBot({ token: settings.telegramBotToken, apiBase: settings.telegramApiBase, store, log });
    try {
      log.info(`Telegram botu: @${await telegram.init()}`);
    } catch (e) {
      log.error("Telegram botu başlatılamadı; Telegram kanalları kullanılamayacak. TELEGRAM_BOT_TOKEN değerini kontrol edin.", e);
      telegram = null;
    }
  } else {
    log.warn("TELEGRAM_BOT_TOKEN tanımlı değil; kullanıcılar Telegram kanalı ekleyemez (Discord, Slack ve webhook çalışır).");
  }

  if (settings.mail.transport === "none") log.warn("SMTP_HOST tanımlı değil; şifre sıfırlama e-postası gönderilemez (giriş sayfasında bağlantı gizlenir).");
  else if (settings.mail.transport === "log") log.warn("MAIL_TRANSPORT=log: e-postalar gönderilmez, sunucu günlüğüne yazılır (yalnızca geliştirme için).");
  else log.info(`E-posta: SMTP ${settings.mail.smtpHost}:${settings.mail.smtpPort}`);

  if (!settings.operator.email || !settings.operator.address) log.warn("OPERATOR_NAME / OPERATOR_EMAIL / OPERATOR_ADDRESS eksik; yasal sayfalarda hizmeti sunanın bilgileri tam görünmez.");
  const billing = settings.billing;
  let payments: PaymentWatcher | null = null;
  let reminders: BillingReminders | null = null;
  if (billing.enabled) {
    payments = new PaymentWatcher({
      billing,
      store,
      log,
      onPayment: (outcome) => {
        if (outcome.kind !== "paid") return;
        watcher.markRulesChanged();
        const tx = store.invoicePayments(outcome.invoice.id).at(-1)?.txHash ?? null;
        mailer
          ?.send(
            paymentReceivedEmail(
              outcome.user.locale,
              outcome.user,
              {
                amount: outcome.invoice.amount,
                assetCode: outcome.invoice.assetCode,
                plan: outcome.invoice.plan,
                periodEnd: new Date(outcome.invoice.periodEnd!),
                txHash: tx,
                txUrl: tx ? explorer(settings.network).tx(tx) : null,
              },
              `${settings.publicUrl}/billing`,
            ),
          )
          .catch((e: unknown) => log.error("Ödeme makbuzu gönderilemedi", e));
      },
    });
    reminders = new BillingReminders({ billing, store, mailer, publicUrl: settings.publicUrl, log, onExpired: () => watcher.markRulesChanged() });
    log.info(`Ödeme: ${billing.assetCode} → ${billing.address} · deneme ${billing.trialDays} gün · aylık ${billing.plans.monthly.price}, yıllık ${billing.plans.yearly.price}`);
  } else {
    log.warn("PAYMENT_ADDRESS tanımlı değil; ödeme sistemi kapalı, tüm hesaplar süresiz kullanır.");
  }

  const supportMode = settings.support.mode;
  const support =
    supportMode === "claude"
      ? createClaudeResponder({ settings, log, model: settings.support.model, effort: settings.support.effort })
      : supportMode === "faq"
        ? createFaqResponder()
        : null;
  log.info(
    supportMode === "claude"
      ? `Destek: ilk yanıtları Claude yazıyor (${settings.support.model})`
      : supportMode === "faq"
        ? "Destek: ilk yanıtları ücretsiz SSS asistanı veriyor"
        : "Destek: otomatik yanıt kapalı, talepler doğrudan ekibe",
  );
  const server = await startServer({ settings, store, outbox, watcher, telegram, mailer, payments, support, supportMode, log, version: VERSION });
  log.info(`Nöbetçi ${VERSION} · ağ: ${settings.network} · ${store.countUsers()} hesap`);
  log.info(`Panel: ${settings.publicUrl} (dinlenen adres ${settings.host}:${settings.port})`);

  const stop = new AbortController();
  const shutdown = () => {
    if (stop.signal.aborted) return;
    log.info("Kapatılıyor…");
    stop.abort();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const healthTimer = setInterval(() => health.check(), 15_000);
  const purgeTimer = setInterval(() => store.purgeExpired(), 3600_000);
  let backupTimer: NodeJS.Timeout | undefined;
  if (settings.backup.intervalHours > 0 && settings.dbPath !== ":memory:") {
    let lastFailMail = 0;
    const backups = new Backups({
      store,
      dir: settings.backup.dir,
      keep: settings.backup.keep,
      log,
      onError: (err) => {
        // En fazla günde bir e-posta.
        if (Date.now() - lastFailMail < 86_400_000) return;
        lastFailMail = Date.now();
        notifyAdmins((m) => ({ subject: m.opsBackupSubject, body: m.opsBackupBody(err instanceof Error ? err.message : String(err)) }));
      },
    });
    const newest = backups.list()[0];
    const due = () => {
      const last = backups.list()[0];
      const at = last ? Date.parse(last.replace(/^nobetci-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.db$/, "$1-$2-$3T$4:$5:$6Z")) : 0;
      return Number.isNaN(at) || Date.now() - at >= settings.backup.intervalHours * 3600_000;
    };
    if (!newest || due()) backups.run();
    backupTimer = setInterval(() => due() && backups.run(), 15 * 60_000);
    log.info(`Yedekleme: ${settings.backup.dir} · her ${settings.backup.intervalHours} saatte · son ${settings.backup.keep} yedek saklanır`);
  } else {
    log.warn("Otomatik yedekleme kapalı (BACKUP_INTERVAL_HOURS=0).");
  }
  store.purgeExpired();
  const reminderTimer = setInterval(() => reminders?.check(), 5 * 60_000);
  reminders?.check();

  await Promise.all([
    watcher.run(settings.pollIntervalSeconds * 1000, stop.signal),
    outbox.run(5_000, stop.signal),
    telegram ? telegram.run(stop.signal) : Promise.resolve(),
    payments ? payments.run(10_000, stop.signal) : Promise.resolve(),
  ]);

  clearInterval(healthTimer);
  clearInterval(backupTimer);
  clearInterval(purgeTimer);
  clearInterval(reminderTimer);
  await outbox.flush().catch(() => undefined);
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  store.close();
}

main().catch((e) => {
  if (e instanceof SettingsError) {
    log.error(`Ayar hatası: ${e.message}`);
  } else {
    log.error("Beklenmeyen hata", e);
  }
  process.exit(1);
});
