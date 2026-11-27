// bot.js (Updated for Render)
const qrcode = require('qrcode-terminal');
const { default: makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');

require('http')
    .createServer((req, res) => res.end('Bot is running'))
    .listen(process.env.PORT || 3000, '0.0.0.0');
// Use a persistent directory for auth state
const AUTH_DIR = process.env.AUTH_DIR || './auth_info';

// Initialize OpenAI Client
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY || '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'
});

class WhatsAppBot {
  constructor() {
    this.config = {
      ownerNumber: process.env.OWNER_NUMBER || '1234567890@s.whatsapp.net',
      systemPrompt: `You are DeepHat, a senior cybersecurity engineer...` // Same as before
    };
  }

  async initialize() {
    // Ensure auth directory exists
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    this.client = makeWASocket({
      version,
      logger: pino({ level: 'info' }), // Increase log level for debugging
      auth: state,
      generateHighQualityLinkPreview: true,
      printQRInTerminal: true // QR will print to Render logs
    });

    this.client.ev.on('creds.update', saveCreds);

    this.client.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect } = update;
      if (connection === 'open') {
        console.log('✅ Bot Connected and Live');
      } else if (connection === 'close') {
        console.log('❌ Connection closed:', lastDisconnect?.reason);
        // Reconnect logic
        if (lastDisconnect?.error?.output?.statusCode !== 408) {
          setTimeout(() => this.initialize(), 5000);
        }
      }
    });

    this.client.ev.on('messages.upsert', async (upsert) => {
      const messages = upsert.messages;
      for (const msg of messages) {
        await this.processMessage(msg);
      }
    });
  }

  // ... rest of your processMessage, handleCommand, generateAIResponse methods
}

const bot = new WhatsAppBot();
bot.initialize();
