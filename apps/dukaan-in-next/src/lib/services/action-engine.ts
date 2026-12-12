import { adminDb } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { LedgerService, type LedgerApprovalSignOff } from '../modules/ledger/services/ledger-service';
import {
  canApproveLedger,
  hasPermission,
  isCanonicalRole,
  isServiceAccountActor,
  verifyLedgerApprovalToken,
  type CanonicalRole,
} from '@/lib/rbac';
import crypto from 'crypto';

/**
 * ActionEngine: The Multi-Layer Safety Boundary.
 *
 * AI / Client proposes -> Finance or Super Admin approves -> LedgerService executes.
 */

type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';
type TransactionType = 'credit' | 'payment';

export interface ExecuteActionPayload {
  shopId?: string;
  customerPhone?: string;
  transaction?: {
    customer_name?: string;
    amount?: number;
    items?: string;
    type?: TransactionType;
  };
}

export interface ExecuteActionInput {
  type?: string;
  payload?: Partial<ExecuteActionPayload>;
}

export interface ActionActor {
  id: string;
  role: CanonicalRole;
  tenantId?: string;
  shopId?: string;
}

export interface ExecuteActionOptions {
  approvalToken?: string;
  approvalSecret?: string;
  createProposalFn?: typeof createProposal;
  addLedgerEntryFn?: typeof LedgerService.addEntry;
  checkShopStatusFn?: (shopId: string) => Promise<string | null>;
}

export interface ExecuteActionResult {
  success: boolean;
  status?: 'committed' | 'pending_approval';
  code?: string;
  proposalId?: string;
  entryId?: string;
  message?: string;
}

interface ActionPolicy {
  risk: RiskLevel;
  requiresApproval: boolean;
}

const ACTION_POLICIES: Record<string, ActionPolicy> = {
  ADD_LEDGER_ENTRY: { risk: 'HIGH', requiresApproval: true },
  SEND_REMINDER: { risk: 'LOW', requiresApproval: false },
};

async function defaultCheckShopStatus(shopId: string): Promise<string | null> {
  const shopDoc = await adminDb.collection('shops').doc(shopId).get();
  const shopData = shopDoc.data();
  return typeof shopData?.status === 'string' ? shopData.status : null;
}

export async function executeAction(
  action: ExecuteActionInput | null | undefined,
  actor: Partial<ActionActor> | null | undefined,
  correlationId: string = crypto.randomUUID(),
  options: ExecuteActionOptions = {},
): Promise<ExecuteActionResult> {
  try {
    if (!action?.type || !action?.payload?.shopId || !actor?.id || !actor?.role) {
      return { success: false, code: 'MALFORMED_ACTION', message: 'Malformed action.' };
    }

    if (!isCanonicalRole(actor.role)) {
      return {
        success: false,
        code: 'FORBIDDEN',
        message: `Unrecognized or legacy role "${String(actor.role)}" is not allowed.`,
      };
    }

    const shopId = action.payload.shopId;
    const actorTenant = actor.tenantId ?? actor.shopId;
    if (actor.role !== 'super_admin' && actorTenant !== shopId) {
      return {
        success: false,
        code: 'FORBIDDEN',
        message: 'Cross-tenant action execution denied.',
      };
    }

    const checkStatus = options.checkShopStatusFn ?? defaultCheckShopStatus;
    const shopStatus = await checkStatus(shopId);
    if (shopStatus === 'locked' || shopStatus === 'suspended') {
      return { success: false, code: 'SHOP_LOCKED', message: 'Subscription required.' };
    }

    const policy = ACTION_POLICIES[action.type] || { risk: 'HIGH', requiresApproval: true };

    if (action.type === 'ADD_LEDGER_ENTRY') {
      if (!hasPermission(actor.role, 'ledger:propose')) {
        return {
          success: false,
          code: 'FORBIDDEN',
          message: `Role "${actor.role}" cannot propose or commit ledger entries.`,
        };
      }

      const { customerPhone, transaction } = action.payload;
      const transactionType = transaction?.type;
      const safeAmount =
        typeof transaction?.amount === 'number' && Number.isFinite(transaction.amount)
          ? transaction.amount
          : 0;

      if (
        !customerPhone ||
        !transaction ||
        !transactionType ||
        (transactionType !== 'credit' && transactionType !== 'payment') ||
        safeAmount <= 0
      ) {
        return { success: false, code: 'INVALID_PAYLOAD', message: 'Invalid ledger transaction payload.' };
      }

      // Layer 1: Mandatory human super_admin or finance approval gate.
      // AI/n8n service accounts and non-approver tiers (e.g. client) queue a pending approval instead of mutating directly.
      const isApprover = canApproveLedger(actor.role, actor.id);
      if (policy.requiresApproval) {
        if (!isApprover || !options.approvalToken) {
          if (isServiceAccountActor(actor.id) || actor.role === 'client') {
            const proposalCreator = options.createProposalFn ?? createProposal;
            const proposalId = await proposalCreator(action, actor as ActionActor, correlationId);
            return {
              success: true,
              status: 'pending_approval',
              proposalId,
              message:
                'Ledger entry queued for super_admin or finance sign-off before committing.',
            };
          }
          return {
            success: false,
            code: 'APPROVAL_REQUIRED',
            message: 'Verified super_admin or finance approval token is required before mutating financial ledgers.',
          };
        }

        const tokenCheck = verifyLedgerApprovalToken(options.approvalToken, shopId, {
          secret: options.approvalSecret,
        });
        if (!tokenCheck.valid) {
          return {
            success: false,
            code: 'APPROVAL_REQUIRED',
            message: `Ledger sign-off rejected: ${tokenCheck.reason}`,
          };
        }

        const signOff: LedgerApprovalSignOff = {
          approvalId: tokenCheck.payload.approvalId,
          approverUid: tokenCheck.payload.approverUid,
          approverRole: tokenCheck.payload.approverRole,
          approvalToken: options.approvalToken,
          approvalSecret: options.approvalSecret,
        };

        const addEntry = options.addLedgerEntryFn ?? LedgerService.addEntry;
        const entryId = await addEntry(
          actor as ActionActor,
          shopId,
          {
            customerPhone,
            customerName: transaction.customer_name || undefined,
            amount: safeAmount,
            item: transaction.items || undefined,
            type: transactionType,
            source: isServiceAccountActor(actor.id) ? 'whatsapp-ai' : 'app-ai',
          },
          signOff,
          correlationId,
        );

        return { success: true, status: 'committed', entryId };
      }
    }

    return { success: true, status: 'committed' };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Execution error.';
    console.error('[API_ERROR] Action execution failed', { correlationId, message });
    return { success: false, message };
  }
}

export async function createProposal(
  action: ExecuteActionInput,
  actor: ActionActor,
  correlationId: string,
): Promise<string> {
  try {
    const { shopId, customerPhone, transaction } = action.payload || {};
    if (!shopId) {
      throw new Error('Missing shopId for proposal creation.');
    }
    const insightRef = adminDb.collection('shops').doc(shopId).collection('insights').doc();

    await insightRef.set({
      id: insightRef.id,
      type: 'ACTION_REQUIRED',
      status: 'PENDING_FINANCE_APPROVAL',
      requiredApprovalRoles: ['super_admin', 'finance'],
      proposedByUid: actor.id,
      proposedByRole: actor.role,
      title: `Verify ${transaction?.type || 'transaction'} entry`,
      message: `${transaction?.customer_name || customerPhone || 'Customer'} ke liye ₹${transaction?.amount ?? 0} add karein?`,
      action_label: 'Finance / Super Admin Sign-Off Required',
      action_type: action.type,
      action_payload: action.payload,
      correlationId,
      createdAt: FieldValue.serverTimestamp(),
      isRead: false,
    });

    return insightRef.id;
  } catch (error) {
    console.error('[API_ERROR] createProposal failed', { correlationId, error });
    throw error;
  }
}
