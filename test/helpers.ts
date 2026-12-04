import { randomBytes } from "node:crypto";
import { Keypair, StrKey, nativeToScVal, type xdr } from "@stellar/stellar-sdk";
import type { Locale } from "../src/i18n.ts";
import type { Logger } from "../src/log.ts";
import type { Notifier } from "../src/notify/index.ts";
import { toRuleConfig, validateRule } from "../src/rule-schema.ts";
import type { RuleBinding } from "../src/rules.ts";
import type { EventSource, GetEventsRequest, GetEventsResult, RawEvent } from "../src/rpc.ts";
import { loadSettings, type Settings } from "../src/settings.ts";
import type { Store } from "../src/store.ts";
import type { Alert } from "../src/types.ts";

export const account = (): string => Keypair.random().publicKey();
export const contract = (): string => StrKey.encodeContract(randomBytes(32));

export const sym = (s: string): xdr.ScVal => nativeToScVal(s, { type: "symbol" });
export const str = (s: string): xdr.ScVal => nativeToScVal(s, { type: "string" });
export const addr = (a: string): xdr.ScVal => nativeToScVal(a, { type: "address" });
export const i128 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });

let seq = 0;

export function rawEvent(opts: {
  contractId: string;
  topics: xdr.ScVal[];
  value: xdr.ScVal;
  ledger?: number;
  closedAt?: string;
  id?: string;
  txHash?: string;
}): RawEvent {
  seq++;
  return {
    type: "contract",
    ledger: opts.ledger ?? 1000 + seq,
    ledgerClosedAt: opts.closedAt ?? "2026-12-04T10:00:00Z",
    contractId: opts.contractId,
    id: opts.id ?? `ev-${seq}`,
    txHash: opts.txHash ?? `tx${seq}`,
    topic: opts.topics.map((t) => t.toXDR("base64")),
    value: opts.value.toXDR("base64"),
  };
}

/** SAC-style transfer event: topics = transfer, from, to, asset. */
export function transferEvent(contractId: string, from: string, to: string, amountStroops: bigint, extra: Partial<RawEvent> = {}): RawEvent {
  return {
    ...rawEvent({ contractId, topics: [sym("transfer"), addr(from), addr(to), str("native")], value: i128(amountStroops) }),
    ...extra,
  };
}

let ruleSeq = 0;

/** Builds a rule binding the same way the service does: validated input → stored rule → engine config. */
export function binding(
  address: string,
  input: Record<string, unknown>,
  opts: { userId?: number; locale?: Locale; contractName?: string; id?: string } = {},
): RuleBinding {
  const locale = opts.locale ?? "en";
  const valid = validateRule({ name: `rule-${++ruleSeq}`, severity: "critical", ...input }, locale);
  return {
    rule: toRuleConfig(opts.id ?? String(ruleSeq), valid),
    ruleName: valid.name,
    userId: opts.userId ?? 1,
    locale,
    contractAddress: address,
    contractName: opts.contractName ?? "Test",
  };
}

export const silentLog: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Records what it was asked to send. `failWith` holds errors thrown in order. */
export class SpyNotifier implements Notifier {
  readonly name: string;
  readonly supportsDigest: boolean;
  readonly sent: Alert[] = [];
  readonly digests: Alert[][] = [];
  failWith: Error[] = [];
  constructor(name = "spy", supportsDigest = true) {
    this.name = name;
    this.supportsDigest = supportsDigest;
  }
  async send(a: Alert): Promise<void> {
    const e = this.failWith.shift();
    if (e) throw e;
    this.sent.push(a);
  }
  async sendDigest(alerts: Alert[]): Promise<void> {
    const e = this.failWith.shift();
    if (e) throw e;
    this.digests.push(alerts);
  }
}

/** A notifier factory that hands out one SpyNotifier per channel id. */
export function spyFactory(): { factory: (ch: { id: number; name: string }) => SpyNotifier; spies: Map<number, SpyNotifier> } {
  const spies = new Map<number, SpyNotifier>();
  return {
    spies,
    factory: (ch) => {
      let s = spies.get(ch.id);
      if (!s) {
        s = new SpyNotifier(ch.name);
        spies.set(ch.id, s);
      }
      return s;
    },
  };
}

export function makeAlert(over: Partial<Alert> = {}): Alert {
  seq++;
  return {
    userId: 1,
    source: "rule",
    ruleKey: "1",
    ruleId: "large",
    ruleType: "large_transfer",
    severity: "critical",
    contractId: contract(),
    contractName: "Vault",
    title: "Large transfer",
    detail: "5,000 XLM (GABC…WXYZ → GDEF…QRST)",
    fields: [
      { label: "Amount", value: "5,000 XLM" },
      { label: "Sender", value: account(), kind: "address" },
    ],
    txHash: "abc123",
    ledger: 42,
    eventId: `ev-${seq}`,
    at: new Date("2026-12-04T10:00:00Z"),
    ...over,
  };
}

/** Creates a user with a channel; returns their ids. */
export function seedUser(store: Store, email: string, locale: Locale = "en"): { userId: number; channelId: number } {
  const userId = store.createUser({ email, name: email.split("@")[0]!, passwordHash: "x", locale })!;
  const channelId = store.createChannel(userId, { type: "webhook", name: `hook-${userId}`, minSeverity: "info", config: { url: "https://example.com/h" } });
  return { userId, channelId };
}

export function testSettings(over: Partial<Settings> = {}): Settings {
  return { ...loadSettings({ DB_PATH: ":memory:" }), ...over };
}

/** Fake RPC that serves events page by page. cursor = index of the next event. */
export class FakeSource implements EventSource {
  events: RawEvent[] = [];
  latest = 5000;
  calls: GetEventsRequest[] = [];
  failNext: Error | null = null;

  async getLatestLedger(): Promise<number> {
    return this.latest;
  }

  async getEvents(req: GetEventsRequest): Promise<GetEventsResult> {
    this.calls.push(req);
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    const start = req.cursor ? Number(req.cursor) : this.events.findIndex((e) => e.ledger >= (req.startLedger ?? 0));
    const from = start < 0 ? this.events.length : start;
    const page = this.events.slice(from, from + req.limit).filter((e) => req.contractIds.includes(e.contractId));
    return { events: page, cursor: String(Math.min(from + req.limit, this.events.length)), latestLedger: this.latest };
  }
}
