/**
 * DukaanMitra-OS - OpenWA (WhatsApp HTTP API) Gateway Bridge
 * Bridges OpenWA / Baileys self-hosted WhatsApp sessions with DukaanMitra Event Engine & AI Services
 */

import axios from 'axios';
import { PrismaClient } from '@prisma/client';
import { EventRouter } from '../../core/events/event-router';
import { EventType, EventSource } from '../../core/events/types';

export interface OpenWAMessagePayload {
  id: string;
  timestamp: number;
  from: string; // e.g., '919876543210@c.us'
  to: string;
  body: string;
  type: 'chat' | 'audio' | 'voice' | 'image' | 'video' | 'document' | 'location';
  hasMedia?: boolean;
  mediaUrl?: string;
  sender?: {
    pushname?: string;
    verifiedName?: string;
  };
}

export class OpenWABridge {
  private openWaUrl: string;
  private aiServicesUrl: string;
  private prisma: PrismaClient;
  private eventRouter: EventRouter;
  private defaultSession: string;
  private aiServicesToken: string;
  private defaultBusinessId: string;

  constructor(
    prisma: PrismaClient,
    eventRouter: EventRouter,
    openWaUrl: string = process.env.OPENWA_URL || 'http://localhost:2785',
    aiServicesUrl: string = process.env.AI_SERVICES_URL || 'http://localhost:8000',
    defaultSession: string = 'default',
    aiServicesToken: string = process.env.AI_SERVICES_TOKEN || '',
    defaultBusinessId: string = process.env.DEFAULT_BUSINESS_ID || ''
  ) {
    this.prisma = prisma;
    this.eventRouter = eventRouter;
    this.openWaUrl = openWaUrl;
    this.aiServicesUrl = aiServicesUrl;
    this.defaultSession = defaultSession;
    this.aiServicesToken = aiServicesToken;
    this.defaultBusinessId = defaultBusinessId;
  }

  /**
   * Check connection status of the WhatsApp session
   */
  async getSessionStatus(session: string = this.defaultSession): Promise<{
    status: 'CONNECTED' | 'SCAN_QR_CODE' | 'STARTING' | 'STOPPED' | 'FAILED';
    qrCode?: string;
  }> {
    try {
      const res = await axios.get(`${this.openWaUrl}/api/sessions/${session}`);
      const status = res.data?.status || 'STOPPED';

      if (status === 'SCAN_QR_CODE') {
        const qrRes = await axios.get(`${this.openWaUrl}/api/${session}/auth/qr`, {
          params: { format: 'image' },
          responseType: 'arraybuffer',
        });
        const base64 = Buffer.from(qrRes.data, 'binary').toString('base64');
        return {
          status: 'SCAN_QR_CODE',
          qrCode: `data:image/png;base64,${base64}`,
        };
      }

      return { status };
    } catch (error: any) {
      // Fallback if session is starting or endpoint differs
      return { status: 'STOPPED' };
    }
  }

  /**
   * Send outbound text message to customer via OpenWA
   */
  async sendText(to: string, message: string, session: string = this.defaultSession): Promise<boolean> {
    try {
      const chatId = to.includes('@c.us') ? to : `${to.replace(/\+/g, '')}@c.us`;
      await axios.post(`${this.openWaUrl}/api/sendText`, {
        chatId,
        text: message,
        session,
      });
      return true;
    } catch (err: any) {
      console.error(`[OpenWABridge] Failed to send WhatsApp message to ${to}:`, err.message);
      return false;
    }
  }

  /**
   * Handle incoming OpenWA webhook event
   */
  async handleWebhook(event: { event: string; session: string; payload: any }): Promise<{ handled: boolean; reply?: string }> {
    const { event: eventName, payload, session } = event;

    if (eventName !== 'message' && eventName !== 'message.any') {
      return { handled: false };
    }

    const msg: OpenWAMessagePayload = payload;
    const fromPhone = (msg.from || '').split('@')[0];
    const customerName = msg.sender?.pushname || 'Valued Customer';
    const messageType = msg.type;
    const bodyText = (msg.body || '').trim();

    console.log(`[OpenWA Webhook] Received ${messageType} from ${fromPhone} (${customerName}): "${bodyText}"`);

    // 1. Check for Customer Voice Note (Multi-modal Voice Ordering)
    if (messageType === 'voice' || messageType === 'audio') {
      return await this.handleVoiceOrder(fromPhone, customerName, msg.mediaUrl, session);
    }

    // 2. Check for Bill / Handwritten Slip Photo (Multi-modal OCR)
    if (messageType === 'image' && msg.hasMedia) {
      return await this.handleImageBill(fromPhone, customerName, msg.mediaUrl, session);
    }

    // 3. Process Text Commands (Conversational Kirana Commerce)
    return await this.handleTextCommerce(fromPhone, customerName, bodyText, session);
  }

  /**
   * Process Conversational Kirana Commerce Text
   */
  private async handleTextCommerce(
    fromPhone: string,
    customerName: string,
    text: string,
    session: string
  ): Promise<{ handled: boolean; reply?: string }> {
    const lower = text.toLowerCase();

    // 1. Catalog / Menu query
    if (lower === 'catalog' || lower === 'menu' || lower === 'list' || lower.includes('kya kya hai')) {
      const catalogReply = `🏪 *DukaanMitra AI Store Catalog*\n\n` +
        `1. Amul Taza Milk (500ml) - ₹27\n` +
        `2. Aashirvaad Atta (5kg) - ₹240\n` +
        `3. Tata Salt (1kg) - ₹28\n` +
        `4. Fortune Mustard Oil (1L) - ₹145\n` +
        `5. Maggi 2-Minute Noodles - ₹14\n\n` +
        `👉 *Order karne ke liye type karein ya voice note bhejein:*\n` +
        `"2 packet amul milk aur 1 atta bhej do"`;

      await this.sendText(fromPhone, catalogReply, session);
      return { handled: true, reply: catalogReply };
    }

    // 2. Kirana Khata / Udhar / Jama entry (e.g., "Rahul 500 chini", "Mishra ji ne 500 rupaye udhaar li")
    const khataMatch = text.match(/^([a-zA-Z]+)\s+(\d+(?:\.\d+)?)\s*(.*)$/);
    const isKhataCommand =
      lower.includes('udhar') ||
      lower.includes('udhaar') ||
      lower.includes('udhari') ||
      lower.includes('jama') ||
      (khataMatch !== null && khataMatch[1].length > 2);

    if (isKhataCommand) {
      if (!this.aiServicesToken || !this.defaultBusinessId) {
        const unconfiguredReply =
          `⚠️ *Khata Proposal Service Unavailable*\n\n` +
          `Khata staging authentication ya business ID configure nahi hai. Koi bhi khata entry save nahi hui hai.`;
        await this.sendText(fromPhone, unconfiguredReply, session);
        return { handled: true, reply: unconfiguredReply };
      }

      let voiceText = text;
      if (
        khataMatch &&
        !lower.includes('udhar') &&
        !lower.includes('udhaar') &&
        !lower.includes('udhari') &&
        !lower.includes('jama')
      ) {
        const person = khataMatch[1];
        const amount = khataMatch[2];
        const note = (khataMatch[3] || '').trim();
        voiceText = note
          ? `${person} ne ${amount} rupaye ${note} udhaar li`
          : `${person} ne ${amount} rupaye udhaar li`;
      }

      try {
        const stageRes = await axios.post(
          `${this.aiServicesUrl}/api/v1/core-brain/voice-bookkeeping/${encodeURIComponent(this.defaultBusinessId)}`,
          { voice_text: voiceText },
          {
            headers: {
              Authorization: `Bearer ${this.aiServicesToken}`,
              'Content-Type': 'application/json',
            },
          }
        );

        const data = stageRes.data || {};
        if (data.status === 'pending_approval' && data.proposal_id) {
          const entryLabel = data.entry_type === 'credit' ? 'Jama (Payment)' : 'Udhaar (Credit)';
          const proposalReply =
            `📝 *Khata Proposal Ready for Approval*\n\n` +
            `🆔 Proposal ID: *${data.proposal_id}*\n` +
            `👤 Customer: *${data.customer_name}*\n` +
            `📋 Type: *${entryLabel}*\n` +
            `💰 Amount: *₹${data.amount}*\n` +
            `📊 Balance: ₹${data.current_balance} → ₹${data.projected_balance}\n\n` +
            `⚠️ Abhi khate mein save nahi hua hai.\n` +
            `Kripya dashboard/API se is proposal ko *Approve* ya *Reject* karein.`;

          await this.sendText(fromPhone, proposalReply, session);
          return { handled: true, reply: proposalReply };
        }

        const clarificationReply =
          data.reply ||
          `❓ Khata entry samajh nahi aayi ya jankari adhoori hai. Kripya sahi grahak naam aur exact rakam batayein. Koi entry save nahi hui hai.`;
        await this.sendText(fromPhone, clarificationReply, session);
        return { handled: true, reply: clarificationReply };
      } catch (err: any) {
        console.error(`[OpenWABridge] Failed to stage khata proposal:`, err?.message || err);
        const errorReply =
          `⚠️ *Khata Service Unavailable*\n\n` +
          `Is samay khata proposal create nahi ho saka. Koi bhi khata entry record nahi hui hai. Kripya thodi der baad dubara koshish karein.`;
        await this.sendText(fromPhone, errorReply, session);
        return { handled: true, reply: errorReply };
      }
    }

    // Default friendly assistant fallback
    const defaultReply = `🙏 Namaste ${customerName}!\n` +
      `Main aapka *DukaanMitra AI Assistant* hoon.\n\n` +
      `Aap yahan se seedhe shopping ya dukaan manage kar sakte hain:\n` +
      `• *Catalog dekhne ke liye:* "catalog" likhein\n` +
      `• *Khata proposal banane ke liye:* "Rahul 500 chini" ya "Mishra ji ne 500 rupaye udhaar li" likhein`;

    await this.sendText(fromPhone, defaultReply, session);
    return { handled: true, reply: defaultReply };
  }

  /**
   * Handle Voice Note Order (Speech-to-Text not configured on this bridge)
   */
  private async handleVoiceOrder(
    fromPhone: string,
    _customerName: string,
    _mediaUrl?: string,
    session?: string
  ): Promise<{ handled: boolean; reply?: string }> {
    const unsupportedReply =
      `🎙️ *Voice Transcription Currently Unavailable*\n\n` +
      `Is samay voice note transcription configure nahi hai, isliye koi order ya khata entry record nahi hui hai.\n` +
      `Kripya apna sandesh text mein bhejein (udaharan: "Mishra ji ne 500 rupaye udhaar li").`;
    await this.sendText(fromPhone, unsupportedReply, session);
    return { handled: true, reply: unsupportedReply };
  }

  /**
   * Handle Photo Bill / Handwritten Slip (Bill OCR not configured on this bridge)
   */
  private async handleImageBill(
    fromPhone: string,
    _customerName: string,
    _mediaUrl?: string,
    session?: string
  ): Promise<{ handled: boolean; reply?: string }> {
    const unsupportedReply =
      `📸 *Bill Photo OCR Currently Unavailable*\n\n` +
      `Is samay bill/parchi photo OCR configure nahi hai, isliye khata ya inventory mein koi badlav nahi hua hai.\n` +
      `Kripya khata entry text mein bhejein ya dashboard se darj karein.`;
    await this.sendText(fromPhone, unsupportedReply, session);
    return { handled: true, reply: unsupportedReply };
  }
}
