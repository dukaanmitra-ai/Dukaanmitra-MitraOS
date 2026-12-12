import { adminDb } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { LedgerEntry } from '@/docs/backend-types';
import { AuditService } from '../../audit/services/audit-service';
import { eventBus } from '@/lib/services/domain-event-bus';
import {
  canApproveLedger,
  isCanonicalRole,
  isServiceAccountActor,
  verifyLedgerApprovalToken,
  type CanonicalRole,
} from '@/lib/rbac';
import crypto from 'crypto';

export interface LedgerApprovalSignOff {
  approvalId: string;
  approverUid: string;
  approverRole: 'super_admin' | 'finance';
  approvalToken: string;
  approvalSecret?: string;
}

/**
 * LedgerService: The Customer Memory Custodian.
 *
 * Enforces strict 5-tier tenant isolation and mandatory verified
 * `super_admin` or `finance` sign-off before committing any financial
 * ledger mutation.
 */
export class LedgerService {
  static async addEntry(
    actor: { id: string; role: CanonicalRole | string; tenantId?: string; shopId?: string },
    shopId: string,
    payload: {
      customerPhone: string;
      customerName?: string;
      amount: number;
      item?: string;
      type: 'credit' | 'payment';
      source: LedgerEntry['source'];
    },
    approval?: LedgerApprovalSignOff | null,
    correlationId: string = crypto.randomUUID(),
  ) {
    if (!actor?.id || !isCanonicalRole(actor.role)) {
      throw new Error('[LedgerService] Unauthorized: valid 5-tier canonical role required.');
    }

    // Guardrail: AI/n8n/system service accounts can never self-approve or directly commit ledgers.
    if (isServiceAccountActor(actor.id)) {
      throw new Error('[LedgerService] Forbidden: service accounts cannot directly commit financial ledger entries.');
    }

    // Tenant isolation check
    const actorTenant = actor.tenantId ?? actor.shopId;
    if (actor.role !== 'super_admin' && actorTenant !== shopId) {
      throw new Error('[LedgerService] Tenant isolation violation.');
    }

    // Mandatory super_admin or finance sign-off verification
    if (!approval || !approval.approvalToken) {
      throw new Error(
        '[LedgerService] Mandatory super_admin or finance sign-off token required before mutating financial ledgers.',
      );
    }

    if (!canApproveLedger(approval.approverRole, approval.approverUid)) {
      throw new Error(
        '[LedgerService] Forbidden: ledger sign-off must be issued by a non-service super_admin or finance user.',
      );
    }

    const tokenCheck = verifyLedgerApprovalToken(approval.approvalToken, shopId, {
      secret: approval.approvalSecret,
    });
    if (!tokenCheck.valid) {
      throw new Error(`[LedgerService] Invalid ledger sign-off: ${tokenCheck.reason}`);
    }

    if (
      tokenCheck.payload.approverUid !== approval.approverUid ||
      tokenCheck.payload.approverRole !== approval.approverRole
    ) {
      throw new Error('[LedgerService] Sign-off token approver mismatch.');
    }

    const shopRef = adminDb.collection('shops').doc(shopId);
    const ledgerRef = shopRef.collection('ledger').doc();
    const entryId = ledgerRef.id;

    return await adminDb.runTransaction(async (transaction) => {
      const shopDoc = await transaction.get(shopRef);
      if (!shopDoc.exists) throw new Error('Shop not found');

      const shopData = shopDoc.data()!;
      // Revenue Gate
      if (shopData.status === 'locked' || shopData.status === 'suspended') {
        throw new Error('[LedgerService] Subscription expired or locked.');
      }

      const udhaarImpact = payload.type === 'credit' ? payload.amount : -payload.amount;
      const customerRef = shopRef.collection('customers').doc(payload.customerPhone);
      const customerDoc = await transaction.get(customerRef);

      // 1. Record the Transaction with verified sign-off metadata
      transaction.set(ledgerRef, {
        id: entryId,
        shop_id: shopId,
        actorId: actor.id,
        approvedBy: tokenCheck.payload.approverUid,
        approvalRole: tokenCheck.payload.approverRole,
        approvalId: tokenCheck.payload.approvalId,
        customerPhone: payload.customerPhone,
        customerName: payload.customerName || 'Grahak',
        amount: payload.amount,
        item: payload.item || 'Saman',
        type: payload.type,
        source: payload.source,
        correlationId,
        createdAt: FieldValue.serverTimestamp(),
      });

      // 2. Update the "Customer Memory" (Lifecycle Engine)
      if (!customerDoc.exists) {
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
        const currentVisits = (customerDoc.data()?.visit_count || 0) + 1;
        let newStatus = 'REGULAR';
        if (currentVisits >= 5) newStatus = 'LOYAL';

        transaction.update(customerRef, {
          totalUdhaar: FieldValue.increment(udhaarImpact),
          total_spent: FieldValue.increment(payload.amount),
          visit_count: FieldValue.increment(1),
          status: newStatus,
          last_visit: FieldValue.serverTimestamp(),
          updated_at: FieldValue.serverTimestamp(),
        });
      }

      // 3. Update Shop-level Impact Metrics
      transaction.update(shopRef, {
        lastActive: FieldValue.serverTimestamp(),
        'impact_metrics.total_entries': FieldValue.increment(1),
        'impact_metrics.total_recovery_inr':
          payload.type === 'payment'
            ? FieldValue.increment(payload.amount)
            : FieldValue.increment(0),
      });

      return { entryId };
    }).then(async (result) => {
      await AuditService.log({
        actorId: actor.id,
        actorRole: actor.role,
        action: 'ledger:entry:create',
        targetType: 'ledger',
        targetId: result.entryId,
        shopId: shopId,
        correlationId,
        after: {
          ...payload,
          approvedBy: tokenCheck.payload.approverUid,
          approvalRole: tokenCheck.payload.approverRole,
          approvalId: tokenCheck.payload.approvalId,
        },
      });

      eventBus.emit(
        'ledger.entry.created',
        'ledger',
        {
          shopId,
          entryId: result.entryId,
          payload,
        },
        correlationId,
      );

      return result.entryId;
    });
  }
}
