'use strict';

const http = require('http');
const fs = require('fs');
const pino = require('pino');
const QRCode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');
const OpenAI = require('openai');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
} = require('@whiskeysockets/baileys');

// ---------------------------------------------------------------------------
// Config (everything comes from environment variables, no secrets in code)
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 10000; // Render injects PORT
const AUTH_DIR = process.env.AUTH_DIR || './auth_info'; // use /data/auth_info with a Render disk
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''; // protects the /qr page
const OWNER_NUMBER = (process.env.OWNER_NUMBER || '').replace(/\D/g, ''); // digits only, e.g. 2348012345678
const ALLOWED_NUMBERS = (process.env.ALLOWED_NUMBERS || '')
  .split(',')
  .map((n) => n.replace(/\D/g, ''))
  .filter(Boolean); // empty = everyone can chat with the bot
const AI_MODEL = process.env.AI_MODEL || 'openai/gpt-4o-mini';
const MAX_HISTORY = parseInt(process.env.MAX_HISTORY || '10', 10); // message pairs kept per chat
const COOLDOWN_MS = parseInt(process.env.COOLDOWN_MS || '2000', 10);

const SYSTEM_PROMPT =
  process.env.SYSTEM_PROMPT ||
  `You are DeepHat, a senior cybersecurity engineer. You help with defensive security, ` +
    `secure coding, hardening, incident response, networking and sysadmin questions. ` +
    `Give clear, practical, accurate answers. Keep replies concise and suitable for a chat app. ` +
    `Refuse to help with attacking systems the user does not own or have permission to test.`;

if (!process.env.OPENAI_API_KEY) {
  console.error('❌ OPENAI_API_KEY is not set. Add it in Render → Environment.');
  process.exit(1);
}

const ai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  // Your old key was an OpenRouter key (sk-or-...), so default to OpenRouter.
  // For real OpenAI keys set OPENAI_BASE_URL=https://api.openai.com/v1
  baseURL: process.env.OPENAI_BASE_URL || 'https://openrouter.ai/api/v1',
});

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let sock = null;
let status = 'starting'; // starting | waiting_for_qr | connected | disconnected
let lastQrDataUrl = null;
let starting = false;
const histories = new Map(); // jid -> [{role, content}]
const lastSeen = new Map(); // jid -> timestamp (rate limit)

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

// ---------------------------------------------------------------------------
// HTTP server (Render needs a port to be open, also serves QR + health check)
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }

  if (url.pathname === '/qr') {
    if (ADMIN_TOKEN && url.searchParams.get('token') !== ADMIN_TOKEN) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      return res.end('Unauthorized');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    let body;
    if (status === 'connected') {
      body = '<h2>✅ Bot is connected to WhatsApp</h2>';
    } else if (lastQrDataUrl) {
      body = `<h2>Scan with WhatsApp → Linked devices</h2><img src="${lastQrDataUrl}" width="320" height="320" />`;
    } else {
      body = `<h2>Status: ${status}</h2><p>Waiting for a QR code…</p>`;
    }
    return res.end(
      `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5">` +
        `<meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>WhatsApp Bot</title></head>` +
        `<body style="font-family:sans-serif;text-align:center;padding:2rem">${body}</body></html>`
    );
  }

  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`WhatsApp AI bot is running. Status: ${status}`);
});

server.listen(PORT, () => console.log(`🌐 HTTP server listening on port ${PORT}`));

// ---------------------------------------------------------------------------
// WhatsApp connection
// ---------------------------------------------------------------------------
async function startBot() {
  if (starting) return;
  starting = true;

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      logger,
      auth: state,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        status = 'waiting_for_qr';
        console.log('📱 Scan this QR code (or open /qr on your Render URL):');
        qrcodeTerminal.generate(qr, { small: true });
        try {
          lastQrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
        } catch (e) {
          console.error('QR render failed:', e.message);
        }
      }

      if (connection === 'open') {
        status = 'connected';
        lastQrDataUrl = null;
        console.log('✅ Bot connected and live');
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        status = 'disconnected';
        console.log('❌ Connection closed, code:', code);

        if (code === DisconnectReason.loggedOut) {
          // Session was revoked from the phone: wipe it and request a fresh QR
          console.log('Logged out. Clearing session and generating a new QR…');
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        }

        starting = false;
        setTimeout(startBot, 5000);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        try {
          await handleMessage(msg);
        } catch (err) {
          console.error('Message handler error:', err);
        }
      }
    });
  } catch (err) {
    console.error('Failed to start bot:', err);
    starting = false;
    setTimeout(startBot, 10000);
    return;
  }

  // allow reconnect logic to run again after a successful start
  starting = false;
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------
function extractText(msg) {
  const m = msg.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

function isOwner(jid) {
  return !!OWNER_NUMBER && jid.split('@')[0].split(':')[0] === OWNER_NUMBER;
}

function isAllowed(jid) {
  if (ALLOWED_NUMBERS.length === 0) return true;
  const num = jid.split('@')[0].split(':')[0];
  return isOwner(jid) || ALLOWED_NUMBERS.includes(num);
}

async function handleMessage(msg) {
  if (!msg.message || msg.key.fromMe) return;

  const jid = msg.key.remoteJid;
  // Private chats only (skip groups, status updates and broadcasts)
  if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@broadcast')) return;

  const text = extractText(msg);
  if (!text) return;

  if (!isAllowed(jid)) return;

  // Simple per-chat rate limit
  const now = Date.now();
  if (now - (lastSeen.get(jid) || 0) < COOLDOWN_MS) return;
  lastSeen.set(jid, now);

  if (text.startsWith('!')) {
    const reply = await handleCommand(text, jid);
    if (reply) await send(jid, reply, msg);
    return;
  }

  await sock.sendPresenceUpdate('composing', jid).catch(() => {});
  const answer = await generateAIResponse(jid, text);
  await sock.sendPresenceUpdate('paused', jid).catch(() => {});
  await send(jid, answer, msg);
}

async function handleCommand(text, jid) {
  const [cmd] = text.slice(1).split(/\s+/);

  switch (cmd.toLowerCase()) {
    case 'help':
      return (
        '*Commands*\n' +
        '!help – show this message\n' +
        '!ping – check the bot is alive\n' +
        '!reset – clear our conversation history\n' +
        (isOwner(jid) ? '!status – bot status (owner only)\n' : '') +
        '\nAnything else is sent to the AI.'
      );
    case 'ping':
      return '🏓 pong';
    case 'reset':
      histories.delete(jid);
      return '🧹 Conversation history cleared.';
    case 'status':
      if (!isOwner(jid)) return '⛔ Owner only.';
      return `Status: ${status}\nModel: ${AI_MODEL}\nActive chats: ${histories.size}\nUptime: ${Math.round(process.uptime() / 60)} min`;
    default:
      return `Unknown command. Send !help for the list.`;
  }
}

async function generateAIResponse(jid, userText) {
  const history = histories.get(jid) || [];
  history.push({ role: 'user', content: userText });

  try {
    const completion = await ai.chat.completions.create({
      model: AI_MODEL,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...history],
      max_tokens: 800,
      temperature: 0.7,
    });

    const answer = completion.choices?.[0]?.message?.content?.trim() || "I couldn't come up with a reply.";
    history.push({ role: 'assistant', content: answer });

    // keep only the last N pairs
    histories.set(jid, history.slice(-MAX_HISTORY * 2));
    return answer;
  } catch (err) {
    console.error('AI error:', err.status || '', err.message);
    history.pop(); // don't keep the failed user message
    return '⚠️ Sorry, the AI service had a problem. Please try again in a moment.';
  }
}

async function send(jid, text, quoted) {
  // WhatsApp handles long messages, but chunking keeps things readable
  const chunks = text.match(/[\s\S]{1,3500}/g) || [text];
  for (const chunk of chunks) {
    await sock.sendMessage(jid, { text: chunk }, { quoted });
  }
}

// ---------------------------------------------------------------------------
// Graceful shutdown (Render sends SIGTERM on deploys)
// ---------------------------------------------------------------------------
function shutdown() {
  console.log('Shutting down…');
  try {
    sock?.end(undefined);
  } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));

startBot();
