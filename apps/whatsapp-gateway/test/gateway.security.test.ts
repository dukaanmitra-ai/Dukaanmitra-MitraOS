import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { app, ALLOWED_ORIGINS } from '../src/gateway';

async function request(
  server: http.Server,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const addr = server.address();
  assert(addr && typeof addr === 'object', 'Server must be listening');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function main() {
  // 1. Static guardrail: ensure no wildcard cors() exists in gateway.ts
  const gatewaySrc = fs.readFileSync(path.resolve(__dirname, '../src/gateway.ts'), 'utf8');
  assert(!/\bcors\(\s*\)/.test(gatewaySrc), 'Wildcard cors() is forbidden in whatsapp-gateway');
  assert(ALLOWED_ORIGINS.has('https://dukaanmitra.in'), 'Canonical origin must be allowlisted');
  assert(!ALLOWED_ORIGINS.has('*'), 'Wildcard origin * must never be in ALLOWED_ORIGINS');

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const prevSecret = process.env.GATEWAY_API_SECRET;
  try {
    // 2. Allowed origin receives CORS header
    const okCors = await request(server, '/health', {
      headers: { Origin: 'https://dukaanmitra.in' },
    });
    assert.equal(okCors.status, 200);
    assert.equal(okCors.headers['access-control-allow-origin'], 'https://dukaanmitra.in');

    // 3. Untrusted origin is rejected (no ACAO header and error status)
    const badCors = await request(server, '/health', {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(badCors.headers['access-control-allow-origin'], undefined);
    assert.equal(badCors.status, 500);

    // 4. Fail-closed 503 when GATEWAY_API_SECRET is not configured
    delete process.env.GATEWAY_API_SECRET;
    const unconfigured = await request(server, '/api/sessions/default');
    assert.equal(unconfigured.status, 503);

    // 5. Rejects missing or wrong secret with 401
    process.env.GATEWAY_API_SECRET = 'test-gateway-secret-12345';
    const noAuth = await request(server, '/api/sessions/default');
    assert.equal(noAuth.status, 401);

    const wrongAuth = await request(server, '/api/sessions/default', {
      headers: { 'X-Gateway-Secret': 'wrong-secret' },
    });
    assert.equal(wrongAuth.status, 401);

    // 6. Accepts valid X-Gateway-Secret header
    const validAuth = await request(server, '/api/sessions/default', {
      headers: { 'X-Gateway-Secret': 'test-gateway-secret-12345' },
    });
    assert.equal(validAuth.status, 200);

    console.log('✅ WhatsApp Gateway security verification passed (CORS allowlist + fail-closed secret auth)');
  } finally {
    if (prevSecret === undefined) {
      delete process.env.GATEWAY_API_SECRET;
    } else {
      process.env.GATEWAY_API_SECRET = prevSecret;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('❌ WhatsApp Gateway security verification failed:', err);
  process.exit(1);
});
