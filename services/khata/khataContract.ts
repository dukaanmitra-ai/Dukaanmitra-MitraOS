import { z } from "zod";
import type { LedgerSource, MvpRole } from "../adapters/types";

/**
 * Unified Khata & Historical Ledger API Contracts
 *
 * Shared across:
 * - Backend APIs (Express `server/apiRouter.ts`, Next.js `apps/dukaan-in-next`, FastAPI `apps/ai-services`)
 * - Studio OS Web Workspace (`studio_web`)
 * - Desktop (.exe) Client (`desktop_exe`)
 * - Consumer App (`consumer_app`)
 */

export const KHATA_SURFACES = [
  "studio_web",
  "desktop_exe",
  "consumer_app",
  "whatsapp",
  "api",
] as const;

export type KhataSurface = (typeof KHATA_SURFACES)[number];

export const KHATA_TRANSACTION_TYPES = ["udhaar", "payment"] as const;
export type KhataTransactionType = (typeof KHATA_TRANSACTION_TYPES)[number];
export type KhataWireType = "credit" | "payment";

export const MAX_KHATA_TEXT_LENGTH = 1000;
export const MAX_KHATA_AMOUNT_INR = 10_000_000;

export const KhataSurfaceSchema = z.enum(KHATA_SURFACES);

/**
 * Accepts canonical ("udhaar" | "payment") and legacy wire ("credit" | "payment")
 * transaction types and normalizes them to canonical KhataTransactionType.
 */
export const KhataTransactionTypeSchema = z
  .enum(["udhaar", "credit", "payment"])
  .transform((val): KhataTransactionType => (val === "credit" ? "udhaar" : val));

export const KhataParseRequestSchema = z
  .object({
    shopId: z.string().trim().min(2).max(128),
    rawText: z.string().trim().min(1).max(MAX_KHATA_TEXT_LENGTH),
    surface: KhataSurfaceSchema.optional().default("studio_web"),
    defaultCustomerPhone: z.string().trim().max(20).optional(),
    defaultCustomerName: z.string().trim().max(120).optional(),
  })
  .strict();

export type KhataParseRequest = z.infer<typeof KhataParseRequestSchema>;

export interface KhataParsePreview {
  shopId: string;
  surface: KhataSurface;
  rawText: string;
  normalizedText: string;
  customerName: string;
  customerPhone: string | null;
  amount: number;
  items: string;
  /** Canonical domain type: 'udhaar' (credit given) or 'payment' (jama/recovery) */
  type: KhataTransactionType;
  /** Wire compatibility type for Firestore/legacy clients */
  wireType: KhataWireType;
  confidence: number;
  requiresConfirmation: boolean;
  warnings: string[];
  suggestedIdempotencyKey: string;
  hindiSummary: string;
}

export const KhataEntryCreateRequestSchema = z
  .object({
    shopId: z.string().trim().min(2).max(128),
    customerPhone: z.string().trim().min(7).max(20),
    customerName: z.string().trim().min(1).max(120).optional(),
    amount: z
      .number()
      .finite()
      .positive("Amount must be greater than zero.")
      .max(MAX_KHATA_AMOUNT_INR, `Amount cannot exceed ₹${MAX_KHATA_AMOUNT_INR}.`),
    items: z.string().trim().min(1).max(240).optional().default("Saman"),
    type: KhataTransactionTypeSchema,
    surface: KhataSurfaceSchema.optional().default("studio_web"),
    source: z
      .enum([
        "whatsapp",
        "app",
        "manual",
        "app-ai",
        "whatsapp-ai",
        "studio_web",
        "desktop_exe",
        "consumer_app",
        "api",
      ])
      .optional(),
    rawText: z.string().trim().max(MAX_KHATA_TEXT_LENGTH).optional(),
    parseConfidence: z.number().min(0).max(1).optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
    correlationId: z.string().trim().min(4).max(128).optional(),
    confirmed: z.boolean().optional().default(true),
  })
  .strict();

export type KhataEntryCreateRequest = z.input<typeof KhataEntryCreateRequestSchema>;
export type NormalizedKhataEntryCreateRequest = z.output<typeof KhataEntryCreateRequestSchema>;

export interface DurableKhataEntry {
  id: string;
  shopId: string;
  sequenceNumber: number;
  syncVersion: number;
  customerPhone: string;
  customerName: string;
  amount: number;
  items: string;
  type: KhataTransactionType;
  wireType: KhataWireType;
  surface: KhataSurface;
  source: LedgerSource;
  rawText?: string;
  parseConfidence?: number;
  runningBalanceAfter: number;
  idempotencyKey: string;
  correlationId: string;
  actorId: string;
  actorRole: MvpRole;
  createdAtMs: number;
}

export interface KhataCustomerSummary {
  shopId: string;
  customerPhone: string;
  customerName: string;
  balance: number;
  totalUdhaar: number;
  totalPayment: number;
  entryCount: number;
  lastEntryAtMs: number;
}

export interface KhataEntryCreateResponse {
  ok: true;
  idempotentReplay: boolean;
  entry: DurableKhataEntry;
  customerSummary: KhataCustomerSummary;
  syncVersion: number;
}

export interface MerchantLedgerHistoryResponse {
  ok: true;
  shopId: string;
  entries: DurableKhataEntry[];
  customers: KhataCustomerSummary[];
  totalCount: number;
  hasMore: boolean;
  syncVersion: number;
  summary: {
    totalOutstandingUdhaar: number;
    totalRecordedUdhaar: number;
    totalRecoveredPayments: number;
    customerCount: number;
  };
}

export interface ConsumerLedgerHistoryResponse {
  ok: true;
  consumerPhone: string;
  entries: DurableKhataEntry[];
  shopBalances: Array<{
    shopId: string;
    balance: number;
    totalUdhaar: number;
    totalPayment: number;
    entryCount: number;
    lastEntryAtMs: number;
  }>;
  totalCount: number;
  hasMore: boolean;
  totalOutstandingBalance: number;
}

export interface KhataSyncDeltaResponse {
  ok: true;
  shopId: string;
  surface: KhataSurface;
  sinceVersion: number;
  latestSyncVersion: number;
  entries: DurableKhataEntry[];
  customers: KhataCustomerSummary[];
}

export interface KhataErrorEnvelope {
  ok: false;
  error: {
    code: string;
    message: string;
    fieldErrors?: Record<string, string>;
    correlationId?: string;
  };
}

export function mapKhataTypeToWire(type: KhataTransactionType): KhataWireType {
  return type === "udhaar" ? "credit" : "payment";
}

export function mapWireTypeToKhata(type: string): KhataTransactionType {
  return type === "payment" ? "payment" : "udhaar";
}
