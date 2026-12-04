import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/**
 * Bildirim gönderimindeki hata. `retryable` false ise (ör. yanlış token, silinmiş webhook)
 * aynı istek tekrar denenmez; true ise outbox daha sonra yeniden dener.
 */
export class DeliveryError extends Error {
  readonly retryable: boolean;
  /** Karşı taraf ne kadar beklememizi istedi (429 / Retry-After). */
  readonly retryAfterMs: number | null;
  readonly status: number | null;
  constructor(message: string, opts: { retryable: boolean; retryAfterMs?: number | null; status?: number | null }) {
    super(message);
    this.name = "DeliveryError";
    this.retryable = opts.retryable;
    this.retryAfterMs = opts.retryAfterMs ?? null;
    this.status = opts.status ?? null;
  }
}

function parseRetryAfter(res: Response, body: unknown): number | null {
  const header = res.headers.get("retry-after");
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  if (body && typeof body === "object") {
    const b = body as { retry_after?: unknown; parameters?: { retry_after?: unknown } };
    // Discord: { retry_after: 1.5 } (saniye) · bazı servisler: { parameters: { retry_after: 30 } }
    const secs = Number(b.parameters?.retry_after ?? b.retry_after);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  }
  return null;
}

function describeBody(body: unknown): string {
  if (typeof body === "string") return body.slice(0, 200);
  if (body && typeof body === "object") {
    const b = body as { description?: unknown; message?: unknown; error?: unknown };
    const msg = b.description ?? b.message ?? b.error;
    if (typeof msg === "string") return msg.slice(0, 200);
  }
  return "";
}

/**
 * JSON gövdeyi POST eder. Hata mesajlarına URL eklenmez: webhook adresleri gizli anahtar içerebilir.
 * 408, 429 ve 5xx yanıtları ile ağ hataları tekrar denenebilir sayılır.
 */
export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  timeoutMs = 10_000,
  opts: { blockPrivate?: boolean } = {},
): Promise<unknown> {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  if (opts.blockPrivate && (await pointsToPrivateNetwork(url))) {
    throw new DeliveryError("address resolves to a private or local network", { retryable: false });
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Watchpost/1.0", ...headers },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const reason = (e as Error).name === "TimeoutError" ? `no response within ${timeoutMs / 1000} s` : (e as Error).message;
    throw new DeliveryError(`connection error: ${reason}`, { retryable: true });
  }
  const text = await res.text().catch(() => "");
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* düz metin yanıt */
  }
  if (!res.ok) {
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    const desc = describeBody(parsed);
    throw new DeliveryError(`HTTP ${res.status}${desc ? `: ${desc}` : ""}`, {
      retryable,
      retryAfterMs: parseRetryAfter(res, parsed),
      status: res.status,
    });
  }
  return parsed;
}

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  PRIVATE.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  PRIVATE.addSubnet(net, prefix, "ipv6");
}

/** IP adresi yerel, özel, bağlantı-yerel ya da çok noktaya yayın aralığındaysa true. */
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(d+.d+.d+.d+)$/i.exec(ip);
  if (mapped) return PRIVATE.check(mapped[1]!, "ipv4");
  const family = isIP(ip);
  if (family === 4) return PRIVATE.check(ip, "ipv4");
  if (family === 6) return PRIVATE.check(ip, "ipv6");
  return true;
}

/**
 * Kullanıcının girdiği bir adresin (webhook) sunucunun iç ağına ya da yerel servislere gitmesini önler.
 * Ad çözümlenemezse de engellenir.
 */
export async function pointsToPrivateNetwork(url: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^[|]$/g, "");
  } catch {
    return true;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return true;
  if (isIP(host)) return isPrivateAddress(host);
  try {
    const addrs = await lookup(host, { all: true, verbatim: true });
    return addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address));
  } catch {
    return true;
  }
}
