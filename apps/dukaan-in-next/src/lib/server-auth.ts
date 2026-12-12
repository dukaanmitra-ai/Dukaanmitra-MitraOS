import crypto from 'crypto';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth } from '@/lib/firebase-admin';
import {
  verifyClaimsPayload,
  type AccountStatus,
  type CanonicalRole,
} from '@/lib/rbac';

export interface NextServerAuthContext {
  readonly uid: string;
  readonly email: string;
  readonly role: CanonicalRole;
  readonly status: AccountStatus;
  readonly tenantId: string | null;
  readonly shopId: string | null;
  readonly consumerPhone?: string | null;
  readonly tierVersion: number;
  readonly authTimeMs: number;
}

export class NextAuthError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface NextAuthVerifierDeps {
  verifyIdToken: (idToken: string, checkRevoked: boolean) => Promise<DecodedIdToken>;
  nowMs?: () => number;
}

export function timingSafeEqualText(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifySharedSecretHeader(
  provided: string | null | undefined,
  envSecret: string | undefined,
): boolean {
  const expected = envSecret?.trim() ?? '';
  const actual = provided?.trim() ?? '';
  if (!expected || !actual) return false;
  return timingSafeEqualText(actual, expected);
}

function getDefaultVerifierDeps(): NextAuthVerifierDeps {
  return {
    verifyIdToken: (idToken, checkRevoked) => adminAuth.verifyIdToken(idToken, checkRevoked),
  };
}

/**
 * Verifies a Bearer Firebase ID token with revocation checking and validates
 * signed 5-tier custom claims (`role`, `tenantId`, `status`, `tierVersion`).
 * Denies by default if the token is missing, expired, revoked, or lacks valid
 * 5-tier role claims. Never trusts client-supplied role/shopId fields.
 */
export async function verifyNextRequestAuth(
  request: Request,
  deps: NextAuthVerifierDeps = getDefaultVerifierDeps(),
): Promise<NextServerAuthContext> {
  const authHeader = request.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    throw new NextAuthError(401, 'UNAUTHENTICATED', 'Authentication required.');
  }

  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken || idToken.length > 8192) {
    throw new NextAuthError(401, 'INVALID_TOKEN', 'Invalid authentication token.');
  }

  let decoded: DecodedIdToken;
  try {
    decoded = await deps.verifyIdToken(idToken, true);
  } catch (error) {
    const code = (error as { code?: string })?.code ?? '';
    if (code === 'auth/id-token-revoked') {
      throw new NextAuthError(401, 'TOKEN_REVOKED', 'Session token has been revoked.');
    }
    if (code === 'auth/id-token-expired') {
      throw new NextAuthError(401, 'TOKEN_EXPIRED', 'Session token has expired.');
    }
    throw new NextAuthError(401, 'INVALID_TOKEN', 'Invalid or revoked authentication token.');
  }

  if (!decoded?.uid || typeof decoded.uid !== 'string') {
    throw new NextAuthError(401, 'INVALID_TOKEN', 'Token is missing subject identity.');
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  if (typeof decoded.exp === 'number' && decoded.exp * 1000 <= nowMs) {
    throw new NextAuthError(401, 'TOKEN_EXPIRED', 'Session token has expired.');
  }

  const claimsCheck = verifyClaimsPayload({
    role: decoded.role,
    tenantId: decoded.tenantId ?? null,
    status: decoded.status,
    tierVersion: decoded.tierVersion,
  });

  if (!claimsCheck.valid) {
    throw new NextAuthError(403, 'INVALID_CLAIMS', claimsCheck.reason);
  }

  const { role, tenantId, status, tierVersion } = claimsCheck.claims;
  if (status !== 'active') {
    throw new NextAuthError(
      403,
      status === 'suspended' ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_INACTIVE',
      'Account is not active.',
    );
  }

  const authTimeMs = typeof decoded.auth_time === 'number' ? decoded.auth_time * 1000 : 0;

  const consumerPhone =
    typeof decoded.phone_number === 'string' && decoded.phone_number.trim().length > 0
      ? decoded.phone_number.trim()
      : null;

  return Object.freeze({
    uid: decoded.uid,
    email: typeof decoded.email === 'string' ? decoded.email : '',
    role,
    status,
    tenantId,
    shopId: tenantId,
    consumerPhone,
    tierVersion,
    authTimeMs,
  });
}
