export type Severity = "info" | "warning" | "critical";

export const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };

/** Stellar RPC'den gelen ve XDR'ı çözülmüş bir contract olayı. */
export interface ContractEvent {
  id: string;
  ledger: number;
  closedAt: Date;
  contractId: string;
  txHash: string;
  /** İlk topic bir Symbol/String ise olayın adı (ör. "transfer"). */
  name: string | null;
  topics: unknown[];
  value: unknown;
}

/**
 * Uyarının yapılandırılmış bir ayrıntısı. `kind: "address"` olan alanlar kanallarda
 * explorer bağlantısı olarak gösterilir.
 */
export interface AlertField {
  label: string;
  value: string;
  kind?: "address" | "text";
}

/** Bir kuralın (ya da servisin kendi sağlık denetiminin) ürettiği uyarı. */
export interface Alert {
  /** Uyarının sahibi olan kullanıcı. */
  userId: number;
  /** "rule": contract olayından; "system": Watchpost'un kendi durumu (ör. RPC kesintisi). */
  source: "rule" | "system";
  /** Kuralın veritabanı kimliği (sistem uyarılarında "system"); aynı uyarının iki kez üretilmesini önler. */
  ruleKey: string;
  /** Kuralın kullanıcıya görünen adı. */
  ruleId: string;
  ruleType: string;
  severity: Severity;
  contractId: string;
  contractName: string;
  title: string;
  /** Tek satırlık özet; kısa bildirimlerde ve listelerde kullanılır. */
  detail: string;
  fields: AlertField[];
  txHash: string | null;
  ledger: number | null;
  /** Uyarıyı tetikleyen olayın kimliği; aynı uyarının iki kez üretilmesini önler. */
  eventId: string;
  at: Date;
}
