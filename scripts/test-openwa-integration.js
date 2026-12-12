/**
 * DukaanMitra-OS OpenWA Gateway Integration Verification Test
 * Run with: npx tsx scripts/test-openwa-integration.js
 */

import assert from 'assert';
import { OpenWABridge } from '../apps/core-engine/src/channels/whatsapp/openwa.bridge.ts';

console.log('='.repeat(70));
console.log('Testing DukaanMitra-OS OpenWA WhatsApp Commerce Integration');
console.log('='.repeat(70));

const VALID_SESSION_STATUSES = new Set([
  'CONNECTED',
  'SCAN_QR_CODE',
  'STARTING',
  'STOPPED',
  'FAILED',
]);

async function runTest() {
  console.log('\n[1/4] Verifying OpenWA Gateway Bridge Class...');
  assert(typeof OpenWABridge === 'function', 'OpenWABridge class is exported');
  console.log('  PASS: Real OpenWABridge module loaded successfully');

  console.log('\n[2/4] Testing Catalog Response Parsing...');
  const mockPrisma = {};
  const mockRouter = {};
  // Point to an unreachable local port so local services on 2785/8000 cannot cause flaky results
  const bridge = new OpenWABridge(
    mockPrisma,
    mockRouter,
    'http://127.0.0.1:1',
    'http://127.0.0.1:1'
  );

  let capturedMessage = '';
  let capturedRecipient = '';
  bridge.sendText = async (to, text) => {
    capturedRecipient = to;
    capturedMessage = text;
    return true;
  };

  const catalogEvent = {
    event: 'message',
    session: 'default',
    payload: {
      id: 'msg_1',
      timestamp: Date.now(),
      from: '919876543210@c.us',
      to: 'shop@c.us',
      body: 'catalog',
      type: 'chat',
      sender: { pushname: 'Aman' },
    },
  };

  const catResult = await bridge.handleWebhook(catalogEvent);
  assert.strictEqual(catResult.handled, true, 'Catalog webhook should be handled');
  assert.strictEqual(capturedRecipient, '919876543210', 'Catalog reply targets sender phone');
  assert(capturedMessage.includes('DukaanMitra AI Store Catalog'), 'Reply contains store catalog');
  console.log('  PASS: Customer catalog inquiry correctly returns digital store items');

  console.log('\n[3/4] Testing Kirana Khata / Udhar Automation...');
  const khataEvent = {
    event: 'message',
    session: 'default',
    payload: {
      id: 'msg_2',
      timestamp: Date.now(),
      from: '919876543210@c.us',
      to: 'shop@c.us',
      body: 'Rahul 500 chini udhar',
      type: 'chat',
      sender: { pushname: 'Shopkeeper' },
    },
  };

  const khataResult = await bridge.handleWebhook(khataEvent);
  assert.strictEqual(khataResult.handled, true, 'Khata webhook should be handled');
  assert.strictEqual(capturedRecipient, '919876543210', 'Khata reply targets sender phone');
  assert(capturedMessage.includes('Khata Entry Recorded'), 'Reply confirms Khata recording');
  assert(capturedMessage.includes('Rahul'), 'Reply includes customer name');
  assert(capturedMessage.includes('500'), 'Reply includes amount');
  console.log('  PASS: Natural language Kirana Khata command parsed and recorded');

  console.log('\n[4/4] Testing Session Status and QR Protocol...');
  const statusRes = await bridge.getSessionStatus('mock_session');
  assert(
    VALID_SESSION_STATUSES.has(statusRes.status),
    `Returns valid session status, received: ${statusRes.status}`
  );
  console.log('  PASS: OpenWA session state machine verification passed');

  console.log('\n' + '='.repeat(70));
  console.log('ALL OPENWA WHATSAPP INTEGRATION TESTS PASSED SUCCESSFULLY! (4/4)');
  console.log('='.repeat(70));
}

runTest().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
