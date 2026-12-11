import { adminDb } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { LedgerEntry } from '@/docs/backend-types';
import { AuditService } from '../../audit/services/audit-service';
import { eventBus } from '@/lib/services/domain-event-bus';
import crypto from 'crypto';

const LEDGER_APPROVER_ROLES = new Set(['super_admin', 'finance']);

class LedgerAuthorizationError extends Error {
  public readonly statusCode: number;
  constructor(message: string, statusCode: number = 403) {
    super(message);
    this.statusCode = statusCode;
  }
}

/**
 * LedgerService: The Customer Memory Custodian.
 *
 * Manages the entire lifecycle of a customer transaction and state.
 * Transition: NEW -> REGULAR -> LOYAL (VIP).
 *
 * HARDENED: Commits ledger entries ONLY when a verified super_admin or finance
 * approver resolves a distinct proposer's pending proposal inside a Firestore transaction.
 */
export class LedgerService {
  static async addEntry(
    actor: { id: string; role: string; shopId?: string },
    shopId: string,
    payload: {
      customerPhone: string;
      customerName?: string;
      amount: number;
      item?: string;
      type: 'credit' | 'payment';
      source: LedgerEntry['source'];
      proposalId: string;
    },
    correlationId: string = crypto.randomUUID()
  ) {
    // 1. Role enforcement: only super_admin or finance may commit ledger mutations
    if (!actor?.id || !actor?.role || !LEDGER_APPROVER_ROLES.has(actor.role)) {
      throw new LedgerAuthorizationError(
        `[LedgerService] Forbidden: Role '${actor?.role || 'unknown'}' is not authorized to commit ledger entries. Required: super_admin or finance.`,
        403
      );
    }

    // 2. Tenant isolation: non-super_admin approvers (e.g. finance) must match shopId
    if (actor.role !== 'super_admin' && actor.shopId !== shopId) {
      throw new LedgerAuthorizationError('[LedgerService] Tenant isolation violation.', 403);
    }

    // 3. Mandatory pending proposal reference
    if (!payload?.proposalId || typeof payload.proposalId !== 'string' || !payload.proposalId.trim()) {
      throw new LedgerAuthorizationError(
        '[LedgerService] Forbidden: A pending proposalId is required to commit a ledger entry.',
        403
      );
    }

    if (typeof payload.amount !== 'number' || !Number.isFinite(payload.amount) || payload.amount <= 0) {
      throw new LedgerAuthorizationError('[LedgerService] Amount must be a positive number.', 400);
    }

    const shopRef = adminDb.collection('shops').doc(shopId);
    const proposalRef = shopRef.collection('insights').doc(payload.proposalId.trim());
    const ledgerRef = shopRef.collection('ledger').doc();
    const entryId = ledgerRef.id;

    return await adminDb.runTransaction(async (transaction) => {
      // Firestore requires all reads before writes
      const shopDoc = await transaction.get(shopRef);
      if (!shopDoc.exists) throw new LedgerAuthorizationError('Shop not found', 404);

      const shopData = shopDoc.data()!;
      // Revenue Gate
      if (shopData.status === 'locked' || shopData.status === 'suspended') {
          throw new LedgerAuthorizationError('[LedgerService] Subscription expired or locked.', 403);
      }

      const proposalDoc = await transaction.get(proposalRef);
      if (!proposalDoc.exists) {
          throw new LedgerAuthorizationError('[LedgerService] Pending proposal not found.', 404);
      }

      const proposalData = proposalDoc.data() ?? {};
      if (proposalData.status && proposalData.status !== 'pending_approval') {
          throw new LedgerAuthorizationError(
            `[LedgerService] Proposal '${payload.proposalId}' has already been resolved (${proposalData.status}).`,
            409
          );
      }

      if (proposalData.proposerId && proposalData.proposerId === actor.id) {
          throw new LedgerAuthorizationError(
            '[LedgerService] Forbidden: Proposer cannot self-approve their own ledger proposal.',
            403
          );
      }

      const udhaarImpact = payload.type === 'credit' ? payload.amount : -payload.amount;
      const customerRef = shopRef.collection('customers').doc(payload.customerPhone);
      const customerDoc = await transaction.get(customerRef);

      // 1. Atomically mark proposal as approved
      transaction.update(proposalRef, {
        status: 'approved',
        approvedBy: actor.id,
        approvedByRole: actor.role,
        approvedAt: FieldValue.serverTimestamp(),
        ledgerEntryId: entryId,
        isRead: true,
      });

      // 2. Record the Transaction
      transaction.set(ledgerRef, {
        id: entryId,
        shop_id: shopId,
        actorId: actor.id,
        approvedByRole: actor.role,
        proposalId: payload.proposalId,
        proposerId: proposalData.proposerId ?? null,
        customerPhone: payload.customerPhone,
        customerName: payload.customerName || 'Grahak',
        amount: payload.amount,
        item: payload.item || 'Saman',
        type: payload.type,
        source: payload.source,
        correlationId,
        createdAt: FieldValue.serverTimestamp(),
      });

      // 3. Update the "Customer Memory" (Lifecycle Engine)
      if (!customerDoc.exists) {
          // Arrival: Initial Setup
          transaction.set(customerRef, {
              shop_id: shopId,
              phone: payload.customerPhone,
              name: payload.customerName || `Grahak ${payload.customerPhone.slice(-4)}`,
              totalUdhaar: udhaarImpact,
              total_spent: payload.amount,
              visit_count: 1,
              status: 'NEW',
              first_visit: FieldValue.serverTimestamp(),
              last_visit: FieldValue.serverTimestamp(),
              created_at: FieldValue.serverTimestamp(),
              updated_at: FieldValue.serverTimestamp(),
          });
      } else {
          // Retention: Updating patterns
          const currentVisits = (customerDoc.data()?.visit_count || 0) + 1;
          let newStatus = 'REGULAR';
          if (currentVisits >= 5) newStatus = 'LOYAL'; // VIP Threshold

          transaction.update(customerRef, {
              totalUdhaar: FieldValue.increment(udhaarImpact),
              total_spent: FieldValue.increment(payload.amount),
              visit_count: FieldValue.increment(1),
              status: newStatus,
              last_visit: FieldValue.serverTimestamp(),
              updated_at: FieldValue.serverTimestamp(),
          });
      }

      // 4. Update Shop-level Impact Metrics
      transaction.update(shopRef, {
        lastActive: FieldValue.serverTimestamp(),
        "impact_metrics.total_entries": FieldValue.increment(1),
        "impact_metrics.total_recovery_inr": payload.type === 'payment' ? FieldValue.increment(payload.amount) : FieldValue.increment(0)
      });

      return { entryId };
    }).then(async (result) => {
        // Log for Audit
        await AuditService.log({
          actorId: actor.id,
          actorRole: actor.role,
          action: 'ledger:entry:create',
          targetType: 'ledger',
          targetId: result.entryId,
          shopId: shopId,
          correlationId,
          after: payload
        });

        // Trigger side-effects (e.g. Daily Summaries)
        eventBus.emit('ledger.entry.created', 'ledger', {
            shopId,
            entryId: result.entryId,
            payload
        }, correlationId);

        return result.entryId;
    });
  }
}
