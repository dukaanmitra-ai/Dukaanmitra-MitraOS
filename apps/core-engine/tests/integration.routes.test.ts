import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { createIntegrationRoutes } from '../src/api/routes/integration.routes';

const SECRET = 'test_integration_secret';

function makeSignedHeaders(role = 'finance', storeId = 'store_1') {
  const encoded = Buffer.from(
    JSON.stringify({
      uid: 'usr_1',
      role,
      shopId: storeId,
      storeId,
      exp: Math.floor(Date.now() / 1000) + 60,
    }),
    'utf8',
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(encoded).digest('hex');
  return {
    'X-Core-Auth-Context': encoded,
    'X-Core-Auth-Signature': sig,
  };
}

describe('integration routes', () => {
  beforeEach(() => {
    process.env.CORE_ENGINE_INTERNAL_SECRET = SECRET;
  });

  it('rejects unauthenticated requests with 401', async () => {
    const route = jest.fn().mockResolvedValue(undefined);
    const app = express();
    app.use(express.json());
    app.use('/api/integration', createIntegrationRoutes({ route } as any));

    const response = await request(app).post('/api/integration/events').send({
      type: 'SALE_ADD',
      payload: { amount: 450, mode: 'CASH', storeId: 'store_1' },
    });

    expect(response.status).toBe(401);
    expect(route).not.toHaveBeenCalled();
  });

  it('accepts and routes a valid signed event', async () => {
    const route = jest.fn().mockResolvedValue(undefined);
    const app = express();
    app.use(express.json());
    app.use('/api/integration', createIntegrationRoutes({ route } as any));

    const response = await request(app)
      .post('/api/integration/events')
      .set(makeSignedHeaders('finance', 'store_1'))
      .send({
        type: 'SALE_ADD',
        payload: { amount: 450, mode: 'CASH', storeId: 'store_1' },
      });

    expect(response.status).toBe(202);
    expect(route).toHaveBeenCalledTimes(1);
  });
});
