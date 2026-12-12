/**
 * Tests for OpenWABridge proposal staging and honest media handling.
 * Verifies that OpenWABridge never sends fake "Khata Entry Recorded!" confirmations
 * or hardcoded ₹50/₹120 demo fallbacks when no database write occurred.
 */
import assert from 'assert';
import axios from 'axios';
import { OpenWABridge } from '../src/channels/whatsapp/openwa.bridge';

async function runTests() {
  console.log('\n🧪 Starting OpenWABridge Proposal Staging Test Suite...\n');

  const sentMessages: Array<{ to: string; text: string }> = [];
  const axiosCalls: Array<{ url: string; data: any; config: any }> = [];

  const originalPost = axios.post;

  try {
    // Mock axios.post
    (axios as any).post = async (url: string, data: any, config?: any) => {
      axiosCalls.push({ url, data, config });
      if (url.includes('/api/sendText')) {
        sentMessages.push({ to: data.chatId, text: data.text });
        return { data: { ok: true } };
      }
      if (url.includes('/api/v1/core-brain/voice-bookkeeping/biz_test_1')) {
        return {
          data: {
            status: 'pending_approval',
            proposal_id: 'prop_wa_12345',
            customer_name: 'Rahul ji',
            entry_type: 'debit',
            amount: 500,
            current_balance: 100,
            projected_balance: 600,
          },
        };
      }
      throw new Error(`Unexpected URL called: ${url}`);
    };

    const bridge = new OpenWABridge(
      {} as any,
      {} as any,
      'http://localhost:2785',
      'http://localhost:8000',
      'default',
      'test-bearer-token',
      'biz_test_1'
    );

    // 1. Khata message stages a proposal via authenticated API and asks for approval
    const khataRes = await bridge.handleWebhook({
      event: 'message',
      session: 'default',
      payload: {
        id: 'msg_1',
        timestamp: Date.now(),
        from: '919876543210@c.us',
        to: 'shop@c.us',
        body: 'Rahul 500 chini',
        type: 'chat',
        sender: { pushname: 'Merchant' },
      },
    });

    assert.strictEqual(khataRes.handled, true);
    assert.ok(khataRes.reply && khataRes.reply.includes('prop_wa_12345'), 'Reply must include proposal_id');
    assert.ok(!khataRes.reply!.includes('Khata Entry Recorded!'), 'Must never send fake Khata Entry Recorded!');
    assert.ok(khataRes.reply!.toLowerCase().includes('approve'), 'Reply must ask merchant to approve or reject');

    const stageCall = axiosCalls.find((c) => c.url.includes('/api/v1/core-brain/voice-bookkeeping/biz_test_1'));
    assert.ok(stageCall, 'Must call authenticated voice-bookkeeping proposal-staging endpoint');
    assert.strictEqual(stageCall!.config?.headers?.Authorization, 'Bearer test-bearer-token');
    console.log('✓ 1. Khata message calls authenticated proposal-staging API and returns proposal preview');

    // 2. Voice note does NOT call /api/v1/voice/transcribe or fabricate demo text
    axiosCalls.length = 0;
    const voiceRes = await bridge.handleWebhook({
      event: 'message',
      session: 'default',
      payload: {
        id: 'msg_2',
        timestamp: Date.now(),
        from: '919876543210@c.us',
        to: 'shop@c.us',
        body: '',
        type: 'voice',
        hasMedia: true,
        mediaUrl: 'http://example.com/note.ogg',
      },
    });

    assert.strictEqual(voiceRes.handled, true);
    assert.ok(!axiosCalls.some((c) => c.url.includes('/api/v1/voice/transcribe')), 'Must not call nonexistent transcribe endpoint');
    assert.ok(!voiceRes.reply!.includes('2 packet doodh'), 'Must not contain hardcoded demo fallback');
    assert.ok(!voiceRes.reply!.includes('record ho gaya hai'), 'Must not claim voice order was recorded');
    console.log('✓ 2. Voice note returns honest unavailable notice without fake confirmation');

    // 3. Bill image does NOT call /api/v1/ocr/parse-bill or fabricate ₹50/₹120
    axiosCalls.length = 0;
    const imgRes = await bridge.handleWebhook({
      event: 'message',
      session: 'default',
      payload: {
        id: 'msg_3',
        timestamp: Date.now(),
        from: '919876543210@c.us',
        to: 'shop@c.us',
        body: '',
        type: 'image',
        hasMedia: true,
        mediaUrl: 'http://example.com/bill.jpg',
      },
    });

    assert.strictEqual(imgRes.handled, true);
    assert.ok(!axiosCalls.some((c) => c.url.includes('/api/v1/ocr/parse-bill')), 'Must not call nonexistent OCR endpoint');
    assert.ok(!imgRes.reply!.includes('₹50') && !imgRes.reply!.includes('₹120'), 'Must not return hardcoded ₹50/₹120');
    assert.ok(!imgRes.reply!.includes('Khata and Inventory updated automatically'), 'Must not claim khata updated');
    console.log('✓ 3. Bill photo returns honest unavailable notice without ₹50/₹120 fallback');

    // 4. Unconfigured bridge does NOT send fake khata confirmation
    const unconfBridge = new OpenWABridge({} as any, {} as any, 'http://localhost:2785', 'http://localhost:8000', 'default', '', '');
    const unconfRes = await unconfBridge.handleWebhook({
      event: 'message',
      session: 'default',
      payload: {
        id: 'msg_4',
        timestamp: Date.now(),
        from: '919876543210@c.us',
        to: 'shop@c.us',
        body: 'Rahul 500 chini',
        type: 'chat',
      },
    });
    assert.strictEqual(unconfRes.handled, true);
    assert.ok(!unconfRes.reply!.includes('Khata Entry Recorded!'), 'Unconfigured bridge must not send fake confirmation');
    console.log('✓ 4. Unconfigured bridge returns honest unavailable notice');

    console.log('\n🎉 ALL OPENWA BRIDGE PROPOSAL STAGING TESTS PASSED!\n');
  } finally {
    (axios as any).post = originalPost;
  }
}

runTests().catch((err) => {
  console.error('❌ OpenWABridge test failed:', err);
  process.exit(1);
});
