import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nativeToScVal } from "@stellar/stellar-sdk";
import { decodeEvent } from "../src/decode.ts";
import { UserError } from "../src/i18n.ts";
import { tokenStarterRules, validateRule } from "../src/rule-schema.ts";
import { RuleEngine } from "../src/rules.ts";
import { account, addr, binding, contract, i128, rawEvent, str, sym, transferEvent } from "./helpers.ts";

const XLM = 10_000_000n; // 1 XLM = 10^7 stroops

describe("large_transfer", () => {
  const token = contract();
  const rule = (over: Record<string, unknown> = {}, locale: "en" | "tr" = "en") =>
    binding(token, { type: "large_transfer", params: { minAmount: "1000", symbol: "XLM", ...over } }, { locale, contractName: "XLM" });
  const engine = (locale: "en" | "tr" = "en") => new RuleEngine([rule({}, locale)]);

  it("alerts on a transfer above the threshold, in the owner's language", () => {
    const [en] = engine("en").evaluate(decodeEvent(transferEvent(token, account(), account(), 2500n * XLM)));
    assert.equal(en?.severity, "critical");
    assert.equal(en?.title, "Large transfer");
    assert.match(en!.detail, /^2,500 XLM \(/);
    const [tr] = engine("tr").evaluate(decodeEvent(transferEvent(token, account(), account(), 2500n * XLM)));
    assert.equal(tr?.title, "Büyük transfer");
    assert.match(tr!.detail, /^2\.500 XLM \(/);
  });

  it("carries the owner, the rule key and the display name", () => {
    const e = new RuleEngine([binding(token, { type: "large_transfer", params: { minAmount: "1" } }, { userId: 7, id: "42" })]);
    const [a] = e.evaluate(decodeEvent(transferEvent(token, account(), account(), 5n * XLM)));
    assert.equal(a?.userId, 7);
    assert.equal(a?.ruleKey, "42");
    assert.match(a!.ruleId, /^rule-/);
  });

  it("fires at exactly the threshold, not below", () => {
    const e = engine();
    assert.equal(e.evaluate(decodeEvent(transferEvent(token, account(), account(), 1000n * XLM))).length, 1);
    assert.equal(e.evaluate(decodeEvent(transferEvent(token, account(), account(), 1000n * XLM - 1n))).length, 0);
  });

  it("the from filter only catches funds leaving the protected address", () => {
    const vault = contract();
    const e = new RuleEngine([rule({ minAmount: "10", from: [vault] })]);
    assert.equal(e.evaluate(decodeEvent(transferEvent(token, account(), vault, 50n * XLM))).length, 0, "into the vault");
    assert.equal(e.evaluate(decodeEvent(transferEvent(token, vault, account(), 50n * XLM))).length, 1, "out of the vault");
  });

  it("reads CAP-67 muxed transfer values ({ amount, to_muxed_id })", () => {
    const value = nativeToScVal({ amount: 5000n * XLM, to_muxed_id: 7n }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } });
    const raw = rawEvent({ contractId: token, topics: [sym("transfer"), addr(account()), addr(account()), str("native")], value });
    assert.equal(engine().evaluate(decodeEvent(raw)).length, 1);
  });

  it("also catches burn and clawback", () => {
    const victim = account();
    const burn = rawEvent({ contractId: token, topics: [sym("burn"), addr(victim), str("native")], value: i128(2000n * XLM) });
    const claw = rawEvent({ contractId: token, topics: [sym("clawback"), addr(account()), addr(victim)], value: i128(2000n * XLM) });
    const e = engine();
    const [b] = e.evaluate(decodeEvent(burn));
    const [c] = e.evaluate(decodeEvent(claw));
    assert.equal(b?.title, "Large burn");
    assert.equal(c?.title, "Large clawback");
    assert.ok(c?.detail.includes(victim.slice(0, 4)), "clawback source must be the account, not the admin");
  });

  it("ignores contracts nobody watches", () => {
    assert.equal(engine().evaluate(decodeEvent(transferEvent(contract(), account(), account(), 9999n * XLM))).length, 0);
  });

  it("evaluates rules of different users on the same contract independently", () => {
    const e = new RuleEngine([
      binding(token, { type: "large_transfer", params: { minAmount: "100" } }, { userId: 1, locale: "en" }),
      binding(token, { type: "large_transfer", params: { minAmount: "1000" } }, { userId: 2, locale: "tr" }),
    ]);
    const small = e.evaluate(decodeEvent(transferEvent(token, account(), account(), 500n * XLM)));
    assert.deepEqual(small.map((a) => a.userId), [1]);
    const big = e.evaluate(decodeEvent(transferEvent(token, account(), account(), 5000n * XLM)));
    assert.deepEqual(big.map((a) => [a.userId, a.title]), [[1, "Large transfer"], [2, "Büyük transfer"]]);
  });
});

describe("admin_change and event_watch", () => {
  const c = contract();

  it("catches the default privileged events", () => {
    const e = new RuleEngine([binding(c, { type: "admin_change" })]);
    const raw = rawEvent({ contractId: c, topics: [sym("set_admin"), addr(account())], value: addr(account()) });
    const [a] = e.evaluate(decodeEvent(raw));
    assert.equal(a?.title, "Privileged change");
    assert.equal(a?.ruleType, "admin_change");
  });

  it("event_watch only fires for listed events", () => {
    const e = new RuleEngine([binding(c, { type: "event_watch", severity: "warning", params: { eventNames: "withdraw" } })]);
    const w = rawEvent({ contractId: c, topics: [sym("withdraw"), addr(account())], value: i128(5n) });
    const d = rawEvent({ contractId: c, topics: [sym("deposit"), addr(account())], value: i128(5n) });
    assert.equal(e.evaluate(decodeEvent(w))[0]?.severity, "warning");
    assert.equal(e.evaluate(decodeEvent(d)).length, 0);
  });
});

describe("volume_spike and cooldown", () => {
  const c = contract();
  const at = (sec: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, sec)).toISOString();
  const ev = (sec: number) => decodeEvent(transferEvent(c, account(), account(), 1n, { ledgerClosedAt: at(sec) }));

  it("fires once when the window threshold is exceeded, then stays quiet for the cooldown", () => {
    const e = new RuleEngine([binding(c, { type: "volume_spike", params: { windowSeconds: 10, maxEvents: 3 } })]);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map((s) => e.evaluate(ev(s)).length), [0, 0, 0, 1, 0, 0]);
  });

  it("the counter resets when events fall out of the window", () => {
    const e = new RuleEngine([binding(c, { type: "volume_spike", params: { windowSeconds: 10, maxEvents: 2 } })]);
    assert.deepEqual([0, 1, 20, 21].map((s) => e.evaluate(ev(s)).length), [0, 0, 0, 0]);
  });

  it("cooldownSeconds suppresses repeats of the same rule", () => {
    const e = new RuleEngine([binding(c, { type: "large_transfer", cooldownSeconds: 30, params: { minAmount: "0.0000001" } })]);
    assert.deepEqual([0, 10, 31].map((s) => e.evaluate(ev(s)).length), [1, 0, 1]);
  });

  it("reloading unchanged rules keeps the cooldown; editing a rule resets it", () => {
    const b = binding(c, { type: "large_transfer", cooldownSeconds: 60, params: { minAmount: "0.0000001" } }, { id: "cd" });
    const e = new RuleEngine([b]);
    assert.equal(e.evaluate(ev(0)).length, 1);
    e.setRules([b]);
    assert.equal(e.evaluate(ev(5)).length, 0, "same rule reloaded: still cooling down");
    e.setRules([{ ...b, rule: { ...b.rule, cooldownSeconds: 61 } }]);
    assert.equal(e.evaluate(ev(6)).length, 1, "edited rule starts fresh");
    e.setRules([]);
    assert.deepEqual(e.contractAddresses, []);
  });
});

describe("validateRule", () => {
  const fieldOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      assert.ok(e instanceof UserError);
      return [e.field, e.message];
    }
    assert.fail("expected an error");
  };

  it("applies defaults", () => {
    const r = validateRule({ name: "big", type: "large_transfer", params: { minAmount: "0010.50" } }, "en");
    assert.equal(r.severity, "critical");
    assert.equal(r.enabled, true);
    assert.deepEqual(r.params, { minAmount: "10.50", decimals: 7, symbol: null, eventNames: ["transfer", "burn", "clawback"], from: null, to: null });
    const v = validateRule({ name: "spike", type: "volume_spike", params: { windowSeconds: "120", maxEvents: "50" } }, "en");
    assert.equal(v.severity, "warning");
    assert.equal(v.cooldownSeconds, 120, "volume spike cooldown defaults to its window");
  });

  it("accepts comma separated lists and Unicode names", () => {
    const r = validateRule({ name: "çekim_uyarısı", type: "event_watch", params: { eventNames: "withdraw, liquidate withdraw" } }, "tr");
    assert.deepEqual((r.params as { eventNames: string[] }).eventNames, ["withdraw", "liquidate"]);
  });

  it("rejects bad input with the field name and a localized message", () => {
    assert.deepEqual(fieldOf(() => validateRule({ name: "a b", type: "admin_change" }, "en"))[0], "name");
    assert.deepEqual(fieldOf(() => validateRule({ name: "x", type: "nope" }, "en"))[0], "type");
    assert.deepEqual(fieldOf(() => validateRule({ name: "x", type: "large_transfer", params: { minAmount: "1.2.3" } }, "en"))[0], "minAmount");
    assert.deepEqual(fieldOf(() => validateRule({ name: "x", type: "large_transfer", params: { minAmount: "0" } }, "en"))[0], "minAmount");
    assert.deepEqual(fieldOf(() => validateRule({ name: "x", type: "large_transfer", params: { minAmount: "1", decimals: 19 } }, "en"))[0], "decimals");
    assert.deepEqual(fieldOf(() => validateRule({ name: "x", type: "large_transfer", params: { minAmount: "1", from: "GABC" } }, "en"))[0], "from");
    assert.deepEqual(fieldOf(() => validateRule({ name: "x", type: "event_watch" }, "en"))[0], "eventNames");
    assert.deepEqual(fieldOf(() => validateRule({ name: "x", type: "event_watch", params: { eventNames: "bad-name" } }, "en"))[0], "eventNames");
    assert.deepEqual(fieldOf(() => validateRule({ name: "x", type: "volume_spike", params: { windowSeconds: 5, maxEvents: 1 } }, "en"))[0], "windowSeconds");
    assert.deepEqual(fieldOf(() => validateRule({ name: "x", type: "admin_change", cooldownSeconds: -1 }, "en"))[0], "cooldownSeconds");
    const [, en] = fieldOf(() => validateRule({ name: "", type: "admin_change" }, "en"));
    const [, tr] = fieldOf(() => validateRule({ name: "", type: "admin_change" }, "tr"));
    assert.notEqual(en, tr);
  });

  it("editing keeps fields that are not sent", () => {
    const current = validateRule({ name: "big", type: "large_transfer", cooldownSeconds: 90, params: { minAmount: "5", symbol: "USDC" } }, "en");
    const next = validateRule({ enabled: false }, "en", current);
    assert.equal(next.name, "big");
    assert.equal(next.enabled, false);
    assert.equal(next.cooldownSeconds, 90);
    assert.deepEqual(next.params, current.params);
  });

  it("token starter rules", () => {
    const rules = tokenStarterRules("10000", 7, "USDC", "en");
    assert.deepEqual(rules.map((r) => r.type), ["large_transfer", "admin_change"]);
  });
});
