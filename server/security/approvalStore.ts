import crypto from "crypto";
import type { Firestore } from "firebase-admin/firestore";
import type { MvpRole } from "../../services/adapters/types";
import { getFirebaseAdmin, ServerSecurityError } from "./firebaseAdmin";

export type ApprovalTicketStatus = "PENDING" | "APPROVED" | "REJECTED";

export interface ApprovalTicket {
  ticketId: string;
  shopId: string;
  toolName: string;
  validatedArgs: Record<string, unknown>;
  requestedByUid: string;
  requestedByRole: MvpRole;
  status: ApprovalTicketStatus;
  createdAt: string;
  expiresAt: string;
  decidedByUid?: string;
  decidedByRole?: MvpRole;
  decidedAt?: string;
  decisionReason?: string;
  executionResult?: unknown;
}

export interface CreateApprovalTicketInput {
  shopId: string;
  toolName: string;
  validatedArgs: Record<string, unknown>;
  requestedByUid: string;
  requestedByRole: MvpRole;
  ttlMs?: number;
}

export interface ResolveApprovalTicketInput {
  shopId: string;
  ticketId: string;
  approverUid: string;
  approverRole: MvpRole;
  decision: "APPROVED" | "REJECTED";
  reason?: string;
}

export interface ApprovalTicketStore {
  createTicket: (input: CreateApprovalTicketInput) => Promise<ApprovalTicket>;
  listTickets: (
    shopId: string,
    options?: { status?: ApprovalTicketStatus; limit?: number },
  ) => Promise<ApprovalTicket[]>;
  resolveTicket: (input: ResolveApprovalTicketInput) => Promise<ApprovalTicket>;
  recordExecutionResult?: (
    shopId: string,
    ticketId: string,
    result: unknown,
  ) => Promise<void>;
}

const DEFAULT_TICKET_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_LIST_LIMIT = 50;

function generateTicketId(): string {
  return `apr_${crypto.randomBytes(12).toString("hex")}`;
}

function validatePendingTicketTransition(
  ticket: ApprovalTicket,
  input: ResolveApprovalTicketInput,
  nowMs: number,
): void {
  if (ticket.shopId !== input.shopId) {
    throw new ServerSecurityError(
      403,
      "CROSS_TENANT_DENIED",
      "You are not authorized to resolve tickets for this shop.",
    );
  }

  if (ticket.status !== "PENDING") {
    throw new ServerSecurityError(
      409,
      "TICKET_ALREADY_RESOLVED",
      `Approval ticket "${input.ticketId}" has already been resolved (${ticket.status}).`,
    );
  }

  const expiresMs = Date.parse(ticket.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
    throw new ServerSecurityError(
      410,
      "TICKET_EXPIRED",
      `Approval ticket "${input.ticketId}" has expired.`,
    );
  }

  if (ticket.requestedByUid === input.approverUid) {
    throw new ServerSecurityError(
      403,
      "SELF_APPROVAL_FORBIDDEN",
      "Maker-checker violation: the requester cannot decide on their own approval ticket.",
    );
  }
}

/**
 * Production Firestore-backed approval ticket store under
 * `shops/{shopId}/aiApprovalTickets/{ticketId}`.
 *
 * Lazily resolves Firebase Admin on first operation so server startup does not
 * fail before credentials are needed, and enforces maker-checker & at-most-once
 * resolution atomically inside a Firestore transaction.
 */
export function createFirestoreApprovalStore(
  options: { db?: Firestore; nowMs?: () => number } = {},
): ApprovalTicketStore {
  const resolveDb = (): Firestore => options.db ?? getFirebaseAdmin().db;
  const nowFn = options.nowMs ?? (() => Date.now());

  return {
    async createTicket(input) {
      const db = resolveDb();
      const ticketId = generateTicketId();
      const now = nowFn();
      const ttlMs = input.ttlMs ?? DEFAULT_TICKET_TTL_MS;
      const ticket: ApprovalTicket = {
        ticketId,
        shopId: input.shopId,
        toolName: input.toolName,
        validatedArgs: { ...input.validatedArgs },
        requestedByUid: input.requestedByUid,
        requestedByRole: input.requestedByRole,
        status: "PENDING",
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      };

      const ref = db
        .collection("shops")
        .doc(input.shopId)
        .collection("aiApprovalTickets")
        .doc(ticketId);
      await ref.set(ticket);
      return ticket;
    },

    async listTickets(shopId, listOptions = {}) {
      const db = resolveDb();
      const maxItems = Math.max(
        1,
        Math.min(listOptions.limit ?? DEFAULT_LIST_LIMIT, 100),
      );
      let queryRef: FirebaseFirestore.Query = db
        .collection("shops")
        .doc(shopId)
        .collection("aiApprovalTickets");

      if (listOptions.status) {
        queryRef = queryRef.where("status", "==", listOptions.status);
      }

      const snap = await queryRef.limit(maxItems).get();
      const tickets = snap.docs.map((doc) => doc.data() as ApprovalTicket);
      tickets.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      return tickets;
    },

    async resolveTicket(input) {
      const db = resolveDb();
      const ref = db
        .collection("shops")
        .doc(input.shopId)
        .collection("aiApprovalTickets")
        .doc(input.ticketId);

      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new ServerSecurityError(
            404,
            "TICKET_NOT_FOUND",
            `Approval ticket "${input.ticketId}" was not found.`,
          );
        }

        const existing = snap.data() as ApprovalTicket;
        const now = nowFn();
        validatePendingTicketTransition(existing, input, now);

        const decidedAt = new Date(now).toISOString();
        const updated: ApprovalTicket = {
          ...existing,
          status: input.decision,
          decidedByUid: input.approverUid,
          decidedByRole: input.approverRole,
          decidedAt,
          ...(input.reason ? { decisionReason: input.reason } : {}),
        };

        tx.update(ref, {
          status: updated.status,
          decidedByUid: updated.decidedByUid,
          decidedByRole: updated.decidedByRole,
          decidedAt: updated.decidedAt,
          ...(updated.decisionReason
            ? { decisionReason: updated.decisionReason }
            : {}),
        });

        return updated;
      });
    },

    async recordExecutionResult(shopId, ticketId, result) {
      const db = resolveDb();
      const ref = db
        .collection("shops")
        .doc(shopId)
        .collection("aiApprovalTickets")
        .doc(ticketId);
      await ref.update({ executionResult: result });
    },
  };
}

/**
 * In-memory approval ticket store for unit and integration tests.
 * Mirrors the exact maker-checker, expiry, and single-resolution invariants of
 * `createFirestoreApprovalStore`.
 */
export function createInMemoryApprovalStore(
  options: { nowMs?: () => number } = {},
): ApprovalTicketStore & { tickets: Map<string, ApprovalTicket> } {
  const tickets = new Map<string, ApprovalTicket>();
  const nowFn = options.nowMs ?? (() => Date.now());

  return {
    tickets,

    async createTicket(input) {
      const ticketId = generateTicketId();
      const now = nowFn();
      const ttlMs = input.ttlMs ?? DEFAULT_TICKET_TTL_MS;
      const ticket: ApprovalTicket = {
        ticketId,
        shopId: input.shopId,
        toolName: input.toolName,
        validatedArgs: { ...input.validatedArgs },
        requestedByUid: input.requestedByUid,
        requestedByRole: input.requestedByRole,
        status: "PENDING",
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      };
      tickets.set(`${input.shopId}:${ticketId}`, ticket);
      return { ...ticket };
    },

    async listTickets(shopId, listOptions = {}) {
      const maxItems = Math.max(
        1,
        Math.min(listOptions.limit ?? DEFAULT_LIST_LIMIT, 100),
      );
      const out: ApprovalTicket[] = [];
      for (const ticket of tickets.values()) {
        if (ticket.shopId !== shopId) continue;
        if (listOptions.status && ticket.status !== listOptions.status) continue;
        out.push({ ...ticket });
      }
      out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      return out.slice(0, maxItems);
    },

    async resolveTicket(input) {
      const key = `${input.shopId}:${input.ticketId}`;
      const existing = tickets.get(key);
      if (!existing) {
        throw new ServerSecurityError(
          404,
          "TICKET_NOT_FOUND",
          `Approval ticket "${input.ticketId}" was not found.`,
        );
      }

      const now = nowFn();
      validatePendingTicketTransition(existing, input, now);

      const updated: ApprovalTicket = {
        ...existing,
        status: input.decision,
        decidedByUid: input.approverUid,
        decidedByRole: input.approverRole,
        decidedAt: new Date(now).toISOString(),
        ...(input.reason ? { decisionReason: input.reason } : {}),
      };
      tickets.set(key, updated);
      return { ...updated };
    },

    async recordExecutionResult(shopId, ticketId, result) {
      const key = `${shopId}:${ticketId}`;
      const existing = tickets.get(key);
      if (existing) {
        tickets.set(key, { ...existing, executionResult: result });
      }
    },
  };
}
