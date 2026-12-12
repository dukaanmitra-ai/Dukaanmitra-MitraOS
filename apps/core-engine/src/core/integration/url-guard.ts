const LOCALHOST_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
]);

export interface UrlValidationOptions {
  nodeEnv?: string;
}

/**
 * Validates an external service URL configured via environment variable.
 * - Rejects malformed URLs or non-http(s) protocols.
 * - Rejects localhost/loopback targets when NODE_ENV=production.
 * Returns normalized URL without trailing slash.
 */
export function validateExternalServiceUrl(
  envName: string,
  rawUrl: string,
  options: UrlValidationOptions = {},
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(`${envName} must not be empty.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${envName} is not a valid URL: "${trimmed}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `${envName} must use http: or https: protocol (received "${parsed.protocol}").`,
    );
  }

  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  const hostname = parsed.hostname.toLowerCase();
  const isLocalhost =
    LOCALHOST_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost');

  if (nodeEnv === 'production' && isLocalhost) {
    throw new Error(
      `${envName} cannot target localhost ("${hostname}") when NODE_ENV=production.`,
    );
  }

  return trimmed.replace(/\/+$/, '');
}
