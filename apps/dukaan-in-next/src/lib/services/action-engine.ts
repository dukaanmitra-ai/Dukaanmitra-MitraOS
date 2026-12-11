import { adminDb } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { LedgerService } from '../modules/ledger/services/ledger-service';
import crypto from 'crypto';

/**
 * ActionEngine: The Multi-Layer Safety Boundary.
 *
 * Automated/shop actor proposes -> Verified super_admin or finance approves -> LedgerService commits atomically.
 */

type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';
type TransactionType = 'credit' | 'payment';

const LEDGER_APPROVER_ROLES = new Set(['super_admin', 'finance']);

interface ExecuteActionPayload {
    shopId?: string;
    customerPhone?: string;
    transaction?: {
        customer_name?: string;
        amount?: number;
        items?: string;
        type?: TransactionType;
    };
}

interface ExecuteActionInput {
    type?: string;
    payload?: Partial<ExecuteActionPayload>;
}

interface ActionActor {
  id: string;
  role: string;
  shopId?: string;
}

interface ActionPolicy {
    risk: RiskLevel;
    requiresApproval: boolean;
}

const ACTION_POLICIES: Record<string, ActionPolicy> = {
    'ADD_LEDGER_ENTRY': { risk: 'HIGH', requiresApproval: true },
    'SEND_REMINDER': { risk: 'LOW', requiresApproval: false },
};

export interface ExecuteActionResult {
  success: boolean;
  message?: string;
  status?: 'pending_approval' | 'approved';
  proposalId?: string;
  entryId?: string;
  statusCode?: number;
}

export async function executeAction(
  action: ExecuteActionInput | null | undefined,
  actor: Partial<ActionActor> | null | undefined,
  correlationId: string = crypto.randomUUID(),
  proposalId?: string
): Promise<ExecuteActionResult> {
  try {
    if (!action?.type || !action?.payload?.shopId || !actor?.id || !actor?.role) {
      return { success: false, statusCode: 400, message: "Malformed action." };
    }

    const shopId = action.payload.shopId;
    const shopDoc = await adminDb.collection('shops').doc(shopId).get();
    const shopData = shopDoc.data();

    if (shopData?.status === 'locked' || shopData?.status === 'suspended') {
        return { success: false, statusCode: 403, message: "Subscription required." };
    }

    const policy = ACTION_POLICIES[action.type] || { risk: 'HIGH', requiresApproval: true };

    // Layer 1: Proposal Creation (whenever no pending proposal is being approved)
    if (policy.requiresApproval && !proposalId) {
        const createdProposalId = await createProposal(action, actor as ActionActor, correlationId);
        return {
            success: true,
            status: 'pending_approval',
            proposalId: createdProposalId,
            message: "Aapka entry super_admin ya finance approval ke liye dashboard par bhej diya gaya hai. 👍"
        };
    }

    // Layer 2: Domain Execution (requires verified super_admin or finance resolving a distinct proposer's pending proposal)
    if (action.type === 'ADD_LEDGER_ENTRY') {
        if (!LEDGER_APPROVER_ROLES.has(actor.role)) {
            return {
                success: false,
                statusCode: 403,
                message: `Forbidden: Role '${actor.role}' cannot approve ledger entries. Required: super_admin or finance.`
            };
        }

        if (!proposalId) {
            return {
                success: false,
                statusCode: 403,
                message: 'Forbidden: A pending proposalId is required to commit a ledger entry.'
            };
        }

        const { customerPhone, transaction } = action.payload;
        const transactionType = transaction?.type;
        const safeAmount = typeof transaction?.amount === 'number' && Number.isFinite(transaction.amount) ? transaction.amount : 0;
        if (!customerPhone || !transaction || !transactionType || (transactionType !== 'credit' && transactionType !== 'payment') || safeAmount <= 0) {
          return { success: false, statusCode: 400, message: 'Invalid ledger transaction payload.' };
        }

        const proposalRef = adminDb.collection('shops').doc(shopId).collection('insights').doc(proposalId);
        const proposalSnap = await proposalRef.get();
        if (!proposalSnap.exists) {
            return { success: false, statusCode: 404, message: 'Pending proposal not found.' };
        }

        const proposalData = proposalSnap.data() ?? {};
        if (proposalData.status && proposalData.status !== 'pending_approval') {
            return { success: false, statusCode: 409, message: `Proposal is already ${proposalData.status}.` };
        }

        if (proposalData.proposerId && proposalData.proposerId === actor.id) {
            return {
                success: false,
                statusCode: 403,
                message: 'Forbidden: Proposer cannot self-approve their own ledger proposal.'
            };
        }

        const entryId = await LedgerService.addEntry(actor as ActionActor, shopId, {
            customerPhone,
            customerName: transaction.customer_name || undefined,
            amount: safeAmount,
            item: transaction.items || undefined,
            type: transactionType,
            source: 'app-ai',
            proposalId,
        }, correlationId);

        return {
            success: true,
            status: 'approved',
            proposalId,
            entryId,
            message: 'Proposal approved and ledger entry committed.'
        };
    }

    return { success: true };

  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Execution error.";
    const statusCode =
      typeof error === 'object' && error !== null && 'statusCode' in error && typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : message.includes('Forbidden') || message.includes('Tenant isolation') || message.includes('self-approve')
          ? 403
          : 500;
    console.error('[API_ERROR] Action execution failed', { correlationId, message });
    return { success: false, statusCode, message };
  }
}

async function createProposal(
  action: ExecuteActionInput,
  actor: ActionActor,
  correlationId: string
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
          status: 'pending_approval',
          proposerId: actor.id,
          proposerRole: actor.role,
          title: `Verify ${transaction?.type || 'transaction'} entry`,
          message: `${transaction?.customer_name || customerPhone || 'Customer'} ke liye ₹${transaction?.amount ?? 0} add karein?`,
          action_label: "Approve & Add",
          action_type: action.type,
          action_payload: action.payload,
          correlationId,
          createdAt: FieldValue.serverTimestamp(),
          isRead: false
      });
      return insightRef.id;
    } catch (error) {
      console.error('[API_ERROR] createProposal failed', { correlationId, error });
      throw error;
    }
}
