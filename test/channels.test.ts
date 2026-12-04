import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { UserError } from "../src/i18n.ts";
import {
  DeliveryError,
  SEVERITY_COLOR,
  DiscordNotifier,
  SlackNotifier,
  TelegramNotifier,
  WebhookNotifier,
  formatDuration,
  isPrivateAddress,
  plainText,
  pointsToPrivateNetwork,
  publicChannelConfig,
  renderDiscord,
  renderSlack,
  renderTelegram,
  renderTelegramDigest,
  signWebhook,
  validateChannel,
  webhookPayload,
} from "../src/notify/index.ts";
import type { StoredChannel } from "../src/store.ts";
import { makeAlert } from "./helpers.ts";

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Local HTTP server that records requests and replies with queued responses. */
class MockServer {
  received: Received[] = [];
  responses: { status: number; body?: unknown; headers?: Record<string, string> }[] = [];
  private server!: Server;
  base = "";
  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        this.received.push({ path: req.url ?? "", headers: req.headers, body });
        const r = this.responses.shift() ?? { status: 200, body: { ok: true } };
        res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
        res.end(r.body === undefined ? "" : JSON.stringify(r.body));
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  last(): any {
    return JSON.parse(this.received.at(-1)!.body);
  }
  stop(): void {
    this.server.close();
  }
}

const EN = { network: "testnet" as const, locale: "en" as const };
const TR = { network: "testnet" as const, locale: "tr" as const };

describe("rendering", () => {
  it("Telegram: HTML escaping, address links, buttons, in both languages", () => {
    const a = makeAlert({ contractName: "Vault <script>", title: "Large & transfer" });
    const m = renderTelegram(a, EN);
    assert.match(m.text, /^<b>CRITICAL · Large &amp; transfer<\/b>/);
    assert.ok(m.text.includes("Vault &lt;script&gt;"));
    assert.ok(!m.text.includes("<script>"));
    const addr = a.fields[1]!.value;
    assert.ok(m.text.includes(`<a href="https://stellar.expert/explorer/testnet/account/${addr}">${addr.slice(0, 4)}…`));
    const buttons = (m.reply_markup as any).inline_keyboard[0];
    assert.deepEqual(buttons.map((b: any) => b.text), ["View transaction", "Contract"]);
    assert.match(buttons[1].url, /\/contract\/C/);
    assert.match(renderTelegram(a, TR).text, /^<b>KRİTİK · /);
  });

  it("Telegram: no contract button for system alerts, never longer than 4096 characters", () => {
    const sys = renderTelegram(makeAlert({ source: "system", txHash: null, ledger: null, contractName: "Nöbetçi" }), EN);
    assert.equal(sys.reply_markup, undefined);
    const long = renderTelegram(makeAlert({ fields: [{ label: "Value", value: "x".repeat(10_000) }] }), EN);
    assert.ok(long.text.length <= 4096);
  });

  it("Telegram digest: headline, critical count, first 15 alerts and the remainder", () => {
    const alerts = Array.from({ length: 20 }, (_, i) => makeAlert({ severity: i < 3 ? "critical" : "warning" }));
    const en = renderTelegramDigest(alerts, EN);
    assert.match(en, /20 new alerts \(3 critical\)/);
    assert.match(en, /…and 5 more/);
    assert.match(renderTelegramDigest(alerts, TR), /20 yeni uyarı \(3 kritik\)/);
  });

  it("Discord: colour, fields, links, markdown escaping", () => {
    const e = renderDiscord(makeAlert({ severity: "warning", contractName: "Vault_*" }), { network: "mainnet", locale: "en" }) as any;
    assert.equal(e.color, SEVERITY_COLOR.warning);
    assert.match(e.title, /WARNING · Large transfer/);
    assert.equal(e.url, "https://stellar.expert/explorer/public/tx/abc123");
    const names = e.fields.map((f: any) => f.name);
    assert.deepEqual(names.slice(0, 3), ["Contract", "Rule", "Ledger"]);
    assert.ok(names.includes("Amount") && names.includes("Sender") && names.includes("Links"));
    assert.ok(e.fields[0].value.startsWith("[Vault\\_\\*]"));
    assert.equal(e.footer.text, "Nöbetçi · mainnet");
  });

  it("Slack: Block Kit header, fields and a red button for critical alerts", () => {
    const m = renderSlack(makeAlert(), EN) as any;
    assert.deepEqual(m.blocks.map((b: any) => b.type), ["header", "section", "section", "context", "actions"]);
    assert.equal(m.blocks[4].elements[0].style, "danger");
    assert.match(m.text, /CRITICAL · Large transfer/);
  });

  it("webhook payload is versioned, carries a stable id and no internal fields", () => {
    const a = makeAlert({ ruleKey: "17" });
    const p = webhookPayload(a, "testnet") as any;
    assert.equal(p.version, 1);
    assert.equal(p.type, "alert");
    assert.equal(p.id, `${a.eventId}:17`);
    assert.equal(p.alert.at, "2026-12-04T10:00:00.000Z");
    assert.equal(p.alert.userId, undefined);
    assert.equal(p.alert.ruleKey, undefined);
    assert.match(p.links.tx, /\/tx\/abc123$/);
  });

  it("plain text and durations per language", () => {
    const en = plainText(makeAlert(), "testnet", "en");
    assert.match(en, /^CRITICAL · Large transfer\nVault · rule: large\nAmount: 5,000 XLM/);
    assert.match(en, /Ledger 42 · 2026-12-04 10:00:00 UTC/);
    assert.match(plainText(makeAlert(), "testnet", "tr"), /Ledger 42 · 04\.12\.2026 10:00:00 UTC/);
    assert.equal(formatDuration(200_000, "en"), "3 min 20 s");
    assert.equal(formatDuration(200_000, "tr"), "3 dk 20 sn");
    assert.equal(formatDuration(0, "en"), "0 s");
    assert.equal(formatDuration(90_061_000, "tr"), "1 gün 1 sa");
  });
});

describe("channels over real HTTP", () => {
  const srv = new MockServer();
  before(() => srv.start());
  after(() => srv.stop());

  it("Telegram: correct endpoint, HTML mode, info alerts are silent", async () => {
    const tg = new TelegramNotifier({ ...EN, botToken: "123:ABC", chatId: "-100", threadId: "7", apiBase: srv.base });
    await tg.send(makeAlert({ severity: "info" }));
    assert.equal(srv.received.at(-1)!.path, "/bot123:ABC/sendMessage");
    const b = srv.last();
    assert.equal(b.parse_mode, "HTML");
    assert.equal(b.chat_id, "-100");
    assert.equal(b.message_thread_id, 7);
    assert.equal(b.disable_notification, true);
    await tg.send(makeAlert({ severity: "critical" }));
    assert.equal(srv.last().disable_notification, false);
  });

  it("Telegram 429: reads retry_after and never leaks the token", async () => {
    srv.responses.push({ status: 429, body: { ok: false, description: "Too Many Requests: retry after 17", parameters: { retry_after: 17 } } });
    const tg = new TelegramNotifier({ ...EN, botToken: "999:SECRET", chatId: "1", apiBase: srv.base });
    const err = await tg.send(makeAlert()).catch((e) => e);
    assert.ok(err instanceof DeliveryError);
    assert.equal(err.retryable, true);
    assert.equal(err.retryAfterMs, 17_000);
    assert.ok(!err.message.includes("SECRET"));
  });

  it("Telegram 401 is permanent", async () => {
    srv.responses.push({ status: 401, body: { ok: false, description: "Unauthorized" } });
    const tg = new TelegramNotifier({ ...EN, botToken: "x", chatId: "1", apiBase: srv.base });
    const err = await tg.send(makeAlert()).catch((e) => e);
    assert.equal(err.retryable, false);
    assert.equal(err.message, "HTTP 401: Unauthorized");
  });

  it("Discord: mention only on critical alerts; digest headline", async () => {
    const d = new DiscordNotifier({ ...EN, webhookUrl: srv.base + "/discord", criticalMention: "<@&55>" });
    await d.send(makeAlert({ severity: "critical" }));
    assert.equal(srv.last().content, "<@&55>");
    assert.deepEqual(srv.last().allowed_mentions.parse, ["everyone", "roles", "users"]);
    await d.send(makeAlert({ severity: "warning" }));
    assert.equal(srv.last().content, undefined);
    assert.deepEqual(srv.last().allowed_mentions.parse, []);
    await d.sendDigest([makeAlert(), makeAlert({ severity: "info" })]);
    assert.match(srv.last().embeds[0].title, /2 new alerts \(1 critical\)/);
  });

  it("Discord 429: reads the Retry-After header", async () => {
    srv.responses.push({ status: 429, body: { message: "You are being rate limited." }, headers: { "retry-after": "3" } });
    const d = new DiscordNotifier({ ...EN, webhookUrl: srv.base + "/discord" });
    const err = await d.send(makeAlert()).catch((e) => e);
    assert.equal(err.retryAfterMs, 3000);
  });

  it("Slack: sends a Block Kit payload", async () => {
    await new SlackNotifier({ ...EN, webhookUrl: srv.base + "/slack" }).send(makeAlert());
    assert.equal(srv.last().blocks[0].type, "header");
  });

  it("webhook: signature headers that verify", async () => {
    await new WebhookNotifier({ ...EN, url: srv.base + "/hook", secret: "s3cret", allowPrivate: true }).send(makeAlert());
    const r = srv.received.at(-1)!;
    const ts = r.headers["x-nobetci-timestamp"] as string;
    assert.equal(r.headers["x-nobetci-signature"], signWebhook("s3cret", ts, r.body));
    assert.equal(r.headers["x-nobetci-event"], "alert");
    assert.match(r.headers["user-agent"] as string, /^Nobetci\//);
  });

  it("webhook: refuses to deliver to a private address unless allowed", async () => {
    const before = srv.received.length;
    const err = await new WebhookNotifier({ ...EN, url: srv.base + "/hook", secret: null, allowPrivate: false }).send(makeAlert()).catch((e) => e);
    assert.ok(err instanceof DeliveryError && !err.retryable);
    assert.equal(srv.received.length, before, "no request was made");
  });

  it("5xx is retryable; an unreachable server is a connection error", async () => {
    srv.responses.push({ status: 503 });
    const err = await new WebhookNotifier({ ...EN, url: srv.base + "/hook", secret: null, allowPrivate: true }).send(makeAlert()).catch((e) => e);
    assert.equal(err.retryable, true);
    const down = await new WebhookNotifier({ ...EN, url: "http://127.0.0.1:1/x", secret: null, allowPrivate: true }).send(makeAlert()).catch((e) => e);
    assert.ok(down instanceof DeliveryError && down.retryable && /connection error/.test(down.message));
  });
});

describe("validateChannel", () => {
  const settings = { telegramBotToken: "t", allowPrivateWebhooks: false };
  const field = async (p: Promise<unknown>) => {
    const e = await p.catch((x) => x);
    assert.ok(e instanceof UserError, String(e));
    return e.field;
  };
  const stored = (over: Partial<StoredChannel>): StoredChannel => ({
    id: 1,
    userId: 1,
    type: "webhook",
    name: "Hook",
    minSeverity: "info",
    config: {},
    enabled: true,
    createdAt: "",
    updatedAt: "",
    ...over,
  });

  it("accepts valid configurations and fills the default name", async () => {
    const d = await validateChannel({ type: "discord", config: { webhookUrl: "https://discord.com/api/webhooks/123/abc-DEF_1" } }, "en", settings);
    assert.equal(d.name, "Discord");
    assert.equal(d.minSeverity, "info");
    const s = await validateChannel({ type: "slack", name: "Ops", minSeverity: "critical", config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } }, "en", settings);
    assert.equal(s.minSeverity, "critical");
    const tg = await validateChannel({ type: "telegram", config: { chatId: "-1001234", threadId: "5" } }, "en", settings);
    assert.deepEqual(tg.config, { chatId: "-1001234", threadId: "5" });
  });

  it("rejects malformed targets with the offending field", async () => {
    assert.equal(await field(validateChannel({ type: "fax" }, "en", settings)), "type");
    assert.equal(await field(validateChannel({ type: "discord", config: { webhookUrl: "https://evil.example/api/webhooks/1/x" } }, "en", settings)), "webhookUrl");
    assert.equal(await field(validateChannel({ type: "discord", config: { webhookUrl: "https://discord.com/api/webhooks/1/x", criticalMention: "hi" } }, "en", settings)), "criticalMention");
    assert.equal(await field(validateChannel({ type: "slack", config: { webhookUrl: "https://hooks.slack.com.evil/x" } }, "en", settings)), "webhookUrl");
    assert.equal(await field(validateChannel({ type: "telegram", config: { chatId: "@group" } }, "en", settings)), "chatId");
    assert.equal(await field(validateChannel({ type: "telegram", config: { chatId: "1" } }, "en", { ...settings, telegramBotToken: null })), "type");
    assert.equal(await field(validateChannel({ type: "webhook", config: { url: "http://example.com/x" } }, "en", settings)), "url");
    assert.equal(await field(validateChannel({ type: "webhook", config: { url: "https://user:pw@example.com/x" } }, "en", settings)), "url");
    assert.equal(await field(validateChannel({ type: "webhook", minSeverity: "loud", config: { url: "https://example.com/x" } }, "en", settings)), "minSeverity");
  });

  it("blocks webhooks that point to local or private networks (SSRF)", async () => {
    for (const url of ["https://127.0.0.1/x", "https://10.1.2.3/x", "https://[::1]/x", "https://localhost/x", "https://169.254.169.254/latest", "https://printer.local/x"]) {
      assert.equal(await field(validateChannel({ type: "webhook", config: { url } }, "en", settings)), "url", url);
    }
    assert.equal(isPrivateAddress("192.168.1.1"), true);
    assert.equal(isPrivateAddress("100.64.0.1"), true);
    assert.equal(isPrivateAddress("fd00::1"), true);
    assert.equal(isPrivateAddress("8.8.8.8"), false);
    assert.equal(await pointsToPrivateNetwork("https://93.184.215.14/"), false);
  });

  it("editing keeps secrets that are left blank and can clear them", async () => {
    const current = stored({ config: { url: "https://example.com/a", secret: "keep-me" } });
    const kept = await validateChannel({ name: "Renamed", config: { url: "", secret: "" } }, "en", settings, current);
    assert.deepEqual(kept.config, { url: "https://example.com/a", secret: "keep-me" });
    assert.equal(kept.name, "Renamed");
    const cleared = await validateChannel({ clearSecret: true, config: {} }, "en", settings, current);
    assert.deepEqual(cleared.config, { url: "https://example.com/a" });
  });

  it("the browser only ever sees masked targets", () => {
    const d = publicChannelConfig(stored({ type: "discord", config: { webhookUrl: "https://discord.com/api/webhooks/123/supersecrettoken" } }));
    assert.equal(d.target, "discord.com/api/webhooks/123/••••oken");
    const w = publicChannelConfig(stored({ config: { url: "https://example.com/hook?token=abc", secret: "s" } }));
    assert.deepEqual(w, { target: "example.com/hook", hasSecret: true });
    const s = publicChannelConfig(stored({ type: "slack", config: { webhookUrl: "https://hooks.slack.com/services/T1/B2/XYZSECRET" } }));
    assert.ok(!String(s.target).includes("XYZSECRET"));
  });
});
