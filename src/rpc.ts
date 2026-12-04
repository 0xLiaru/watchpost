/** Stellar RPC'nin getEvents yanıtındaki ham olay. */
export interface RawEvent {
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  id: string;
  txHash: string;
  topic: string[];
  value: string;
  inSuccessfulContractCall?: boolean;
}

export interface GetEventsRequest {
  /** cursor yoksa bu ledger'dan başlanır. */
  startLedger?: number;
  cursor?: string;
  contractIds: string[];
  limit: number;
}

export interface GetEventsResult {
  events: RawEvent[];
  /** Bir sonraki istekte kaldığımız yerden devam etmek için. */
  cursor: string;
  latestLedger: number;
}

/** İzleme servisinin olay kaynağı. Testlerde sahte bir kaynakla değiştirilir. */
export interface EventSource {
  getLatestLedger(): Promise<number>;
  getEvents(req: GetEventsRequest): Promise<GetEventsResult>;
}

export class RpcError extends Error {
  readonly code: number | undefined;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

/** RPC'nin bir istekte kabul ettiği sınırlar. */
const IDS_PER_FILTER = 5;
const MAX_FILTERS = 5;

export class StellarRpc implements EventSource {
  private readonly url: string;
  private readonly timeoutMs: number;
  private nextId = 1;

  constructor(url: string, timeoutMs = 15_000) {
    this.url = url;
    this.timeoutMs = timeoutMs;
  }

  private async call<T>(method: string, params?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new RpcError(`RPC unreachable (${method}): ${(e as Error).message}`);
    }
    if (!res.ok) throw new RpcError(`RPC returned HTTP ${res.status} (${method})`, res.status);
    const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
    if (body.error) throw new RpcError(`${method}: ${body.error.message ?? "unknown error"}`, body.error.code);
    if (body.result === undefined) throw new RpcError(`${method}: empty response`);
    return body.result;
  }

  async getLatestLedger(): Promise<number> {
    const r = await this.call<{ sequence: number }>("getLatestLedger");
    return r.sequence;
  }

  async getEvents(req: GetEventsRequest): Promise<GetEventsResult> {
    const filters = [];
    for (let i = 0; i < req.contractIds.length; i += IDS_PER_FILTER) {
      filters.push({ type: "contract", contractIds: req.contractIds.slice(i, i + IDS_PER_FILTER) });
    }
    if (filters.length > MAX_FILTERS) {
      throw new RpcError(`At most ${IDS_PER_FILTER * MAX_FILTERS} contracts per request`);
    }
    const params: Record<string, unknown> = {
      filters,
      pagination: req.cursor ? { cursor: req.cursor, limit: req.limit } : { limit: req.limit },
    };
    if (!req.cursor) params.startLedger = req.startLedger;
    const r = await this.call<{ events?: RawEvent[]; cursor: string; latestLedger: number }>("getEvents", params);
    return { events: r.events ?? [], cursor: r.cursor, latestLedger: r.latestLedger };
  }
}
