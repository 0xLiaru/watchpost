import { scValToNative, xdr } from "@stellar/stellar-sdk";
import type { RawEvent } from "./rpc.ts";
import type { ContractEvent } from "./types.ts";

export function decodeScVal(b64: string): unknown {
  return scValToNative(xdr.ScVal.fromXDR(b64, "base64"));
}

/** Ham RPC olayını, topic ve değerleri JavaScript değerlerine çevrilmiş hale getirir. */
export function decodeEvent(raw: RawEvent): ContractEvent {
  const topics = raw.topic.map(decodeScVal);
  const first = topics[0];
  return {
    id: raw.id,
    ledger: raw.ledger,
    closedAt: new Date(raw.ledgerClosedAt),
    contractId: raw.contractId,
    txHash: raw.txHash ?? "",
    name: typeof first === "string" ? first : null,
    topics,
    value: decodeScVal(raw.value),
  };
}
