import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import * as webpush from 'web-push';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;
const HOST = '0.0.0.0';

app.use(express.json({ limit: '2mb' }));
app.use('/vendor/jspdf', express.static(path.join(__dirname, 'node_modules/jspdf/dist')));
app.use('/vendor/pdf-lib', express.static(path.join(__dirname, 'node_modules/pdf-lib/dist')));
function isMobileUserAgent(ua = '') {
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(String(ua || ''));
}

function sendHtmlFile(res, relPath) {
  const target = path.join(__dirname, relPath);
  if (fs.existsSync(target)) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.sendFile(target);
  }
  return res.status(404).send('Page not found');
}

// In-memory store for incoming Shopee Open Platform webhook events during verification/sandbox
const recentWebhookEvents = [];

// Web Push VAPID setup (env vars take precedence; falls back to auto-generated persisted server keys)
const VAPID_KEYS_FILE = path.join(__dirname, '.vapid-keys.json');
const PUSH_SUBS_FILE = path.join(__dirname, '.push-subs.json');
function loadOrCreateVapidKeys() {
  const envPub = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = String(process.env.VAPID_SUBJECT || 'mailto:admin@nextseller.app').trim();
  if (envPub && envPriv) {
    return { publicKey: envPub, privateKey: envPriv, subject };
  }
  try {
    if (fs.existsSync(VAPID_KEYS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(VAPID_KEYS_FILE, 'utf8'));
      if (parsed?.publicKey && parsed?.privateKey) {
        return { publicKey: parsed.publicKey, privateKey: parsed.privateKey, subject };
      }
    }
  } catch {}
  const generated = webpush.generateVAPIDKeys();
  try {
    fs.writeFileSync(VAPID_KEYS_FILE, JSON.stringify(generated, null, 2), { mode: 0o600 });
  } catch {}
  return { publicKey: generated.publicKey, privateKey: generated.privateKey, subject };
}
const vapidConfig = loadOrCreateVapidKeys();
try {
  webpush.setVapidDetails(vapidConfig.subject, vapidConfig.publicKey, vapidConfig.privateKey);
} catch (e) {
  console.warn('Web Push VAPID setup warning:', e?.message || e);
}

function loadPushSubs() {
  try {
    if (fs.existsSync(PUSH_SUBS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch {}
  return [];
}
function savePushSubs(list) {
  try {
    fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
  } catch {}
}
async function sendPushToUser(uid, payloadObj) {
  const cleanUid = String(uid || '').trim();
  let subs = loadPushSubs();
  const targets = cleanUid ? subs.filter((s) => s.uid === cleanUid) : subs;
  if (targets.length === 0) return { sent: 0, failed: 0, total: 0 };
  const payloadStr = JSON.stringify({
    title: String(payloadObj?.title || 'NextSeller OMS'),
    body: String(payloadObj?.body || ''),
    url: String(payloadObj?.url || '/m/orders'),
    tag: String(payloadObj?.tag || `ns-${Date.now()}`),
  });
  let sent = 0;
  let failed = 0;
  const expiredEndpoints = new Set();
  await Promise.all(targets.map(async (item) => {
    try {
      await webpush.sendNotification(item.subscription, payloadStr, { TTL: 86400 });
      sent++;
    } catch (err) {
      failed++;
      const status = Number(err?.statusCode || 0);
      if (status === 404 || status === 410) {
        expiredEndpoints.add(item.subscription?.endpoint);
      }
    }
  }));
  if (expiredEndpoints.size > 0) {
    subs = subs.filter((s) => !expiredEndpoints.has(s.subscription?.endpoint));
    savePushSubs(subs);
  }
  return { sent, failed, total: targets.length };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, mode: 'production', timestamp: new Date().toISOString() });
});

app.get('/api/runtime-config', (_req, res) => {
  res.json({
    workerUrl: String(process.env.CLOUDFLARE_WORKER_URL || '').trim().replace(/\/+$/, ''),
    vapidPublicKey: vapidConfig.publicKey,
  });
});

app.get('/api/push/public-key', (_req, res) => {
  res.json({ ok: true, publicKey: vapidConfig.publicKey });
});

app.post('/api/push/subscribe', (req, res) => {
  const { uid = '', subscription = null, userAgent = '' } = req.body || {};
  const cleanUid = String(uid || '').trim().slice(0, 128);
  if (!cleanUid || !subscription || typeof subscription.endpoint !== 'string' || !subscription.keys?.p256dh || !subscription.keys?.auth) {
    return res.status(400).json({ ok: false, error: 'Subscription Push tidak valid atau akun belum login.' });
  }
  const subs = loadPushSubs().filter((s) => s.subscription?.endpoint !== subscription.endpoint);
  subs.push({
    id: crypto.createHash('sha256').update(subscription.endpoint).digest('hex').slice(0, 24),
    uid: cleanUid,
    subscription: {
      endpoint: subscription.endpoint,
      expirationTime: subscription.expirationTime ?? null,
      keys: {
        p256dh: String(subscription.keys.p256dh),
        auth: String(subscription.keys.auth),
      },
    },
    userAgent: String(userAgent || req.headers['user-agent'] || '').slice(0, 180),
    createdAt: new Date().toISOString(),
  });
  savePushSubs(subs);
  return res.json({ ok: true, totalDevices: subs.filter((s) => s.uid === cleanUid).length });
});

app.post('/api/push/unsubscribe', (req, res) => {
  const { endpoint = '' } = req.body || {};
  const cleanEp = String(endpoint || '').trim();
  if (!cleanEp) return res.status(400).json({ ok: false, error: 'Endpoint tidak boleh kosong.' });
  const before = loadPushSubs();
  const after = before.filter((s) => s.subscription?.endpoint !== cleanEp);
  savePushSubs(after);
  return res.json({ ok: true, removed: before.length - after.length });
});

app.post('/api/push/test', async (req, res) => {
  const { uid = '', title = 'NextSeller OMS — Tes Notifikasi', body = 'Push notifikasi HP aktif! Notifikasi pesanan dan chat akan masuk meski aplikasi tertutup.', url = '/m/orders' } = req.body || {};
  const cleanUid = String(uid || '').trim().slice(0, 128);
  if (!cleanUid) return res.status(400).json({ ok: false, error: 'Silakan login terlebih dahulu.' });
  const result = await sendPushToUser(cleanUid, { title, body, url, tag: 'nextseller-test' });
  if (result.total === 0) {
    return res.status(404).json({ ok: false, error: 'Belum ada perangkat HP/browser yang mengaktifkan push notifikasi untuk akun ini.', ...result });
  }
  return res.json({ ok: result.sent > 0, ...result });
});

app.post('/api/push/send', async (req, res) => {
  const { uid = '', title = 'NextSeller OMS', body = '', url = '/m/orders', tag = 'nextseller-event' } = req.body || {};
  const result = await sendPushToUser(String(uid || '').trim().slice(0, 128), { title, body, url, tag });
  return res.json({ ok: result.sent > 0 || result.total === 0, ...result });
});

app.get('/api/shopee/events', (_req, res) => {
  res.json({ events: recentWebhookEvents });
});

app.post('/api/shopee/webhook', (req, res) => {
  const payload = req.body || {};
  const event = {
    id: `wh_${Date.now()}`,
    receivedAt: new Date().toISOString(),
    code: payload.code ?? 3,
    shop_id: payload.shop_id ?? null,
    data: payload.data ?? payload,
  };
  recentWebhookEvents.unshift(event);
  if (recentWebhookEvents.length > 50) recentWebhookEvents.length = 50;
  res.status(200).json({ status: 'received', event_id: event.id });
});

app.post('/api/shopee/sign-preview', (req, res) => {
  const { partnerId = '', partnerKey = '', apiPath = '/api/v2/logistics/ship_order', accessToken = '', shopId = '' } = req.body || {};
  const timestamp = Math.floor(Date.now() / 1000);
  const baseString = `${partnerId}${apiPath}${timestamp}${accessToken}${shopId}`;
  const sign = partnerKey
    ? crypto.createHmac('sha256', String(partnerKey)).update(baseString).digest('hex')
    : crypto.createHmac('sha256', 'sandbox_partner_key').update(baseString).digest('hex');

  res.json({
    timestamp,
    baseString,
    sign,
    sandbox: !partnerKey,
  });
});

app.post('/api/ai/shopee-chat-reply', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({
      error: 'GEMINI_API_KEY belum terpasang di server. Silakan periksa panel Settings > Secrets.',
    });
  }

  const {
    buyerMessage = '',
    buyerName = 'Kak',
    orderContext = null,
    catalogSummary = '',
    aiSettings = {},
  } = req.body || {};

  const trimmedMessage = String(buyerMessage).trim();
  if (!trimmedMessage) {
    return res.status(400).json({ error: 'Pesan pembeli tidak boleh kosong.' });
  }

  const keywordsRaw = String(aiSettings.handoffKeywords || '');
  const matchedKeywords = keywordsRaw
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k && trimmedMessage.toLowerCase().includes(k));

  const legacyToneMap = {
    ramah_sopan: 'Gunakan bahasa Indonesia yang ramah, sopan, hangat, dan menyapa pembeli dengan "Kak".',
    cepat_ringkas: 'Gunakan bahasa Indonesia yang singkat, jelas, langsung ke inti jawaban, maksimal 2-3 kalimat.',
    persuasif_promo: 'Gunakan bahasa Indonesia yang antusias, ramah, dan tawarkan rekomendasi checkout hari ini.',
  };
  const rawTone = String(aiSettings.tone || '').trim().slice(0, 600);
  const toneInstruction = legacyToneMap[rawTone]
    || rawTone
    || 'Gunakan bahasa Indonesia yang ramah, sopan, dan profesional.';

  const msgTokens = trimmedMessage.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const rawFaqs = Array.isArray(aiSettings.faqs) ? aiSettings.faqs : [];
  const normalizedFaqs = rawFaqs
    .map((f, idx) => {
      const q = String(f?.question || '').trim().slice(0, 500);
      const a = String(f?.answer || '').trim().slice(0, 2000);
      if (!q && !a) return null;
      const hay = `${q} ${a}`.toLowerCase();
      const score = msgTokens.reduce((s, tok) => s + (hay.includes(tok) ? 1 : 0), 0);
      return { num: idx + 1, q, a, score };
    })
    .filter(Boolean);

  let faqSection = '';
  if (normalizedFaqs.length > 0) {
    const orderedFaqs = [...normalizedFaqs].sort((a, b) => (b.score - a.score) || (a.num - b.num));
    const blocks = [];
    let charCount = 0;
    for (const item of orderedFaqs) {
      const block = `[FAQ ${item.num}]\nPertanyaan / Topik: ${item.q || '-'}\nPanduan Jawaban: ${item.a || '-'}`;
      if (charCount + block.length > 24000 && blocks.length >= 5) break;
      blocks.push(block);
      charCount += block.length + 2;
    }
    faqSection = `Daftar Panduan FAQ Toko (Total ${normalizedFaqs.length} FAQ):\n${blocks.join('\n\n')}`;
  } else if (aiSettings.storeKnowledge) {
    faqSection = `Panduan Toko:\n${String(aiSettings.storeKnowledge).slice(0, 2000)}`;
  }

  const systemInstruction = [
    `Anda adalah ${aiSettings.shopPersona || 'Admin Toko'}, asisten layanan pelanggan toko marketplace Shopee.`,
    `Gaya Bahasa Balasan yang Wajib Diikuti:\n${toneInstruction}`,
    normalizedFaqs.length > 0
      ? 'Tugas Utama Pencocokan FAQ: Analisis pertanyaan pembeli, cocokkan dengan FAQ 1..N di bawah, lalu jawab dengan mengikuti Panduan Jawaban dari FAQ yang paling relevan dan terapkan Gaya Bahasa Balasan di atas. Jika tidak ada FAQ yang cocok, jawab dengan sopan berdasarkan konteks pesanan atau katalog jika tersedia, tanpa mengarang nomor resi atau kebijakan di luar panduan.'
      : 'Jawab berdasarkan panduan toko, status pesanan, dan katalog SKU di bawah. Jangan mengarang nomor resi atau janji diskon di luar panduan toko.',
    faqSection,
    catalogSummary ? `Ringkasan Katalog Produk:\n${String(catalogSummary).slice(0, 1500)}` : '',
    orderContext ? `Konteks Pesanan Pembeli:\n${JSON.stringify(orderContext)}` : '',
    matchedKeywords.length > 0
      ? `Catatan: Pesan mengandung kata eskalasi (${matchedKeywords.join(', ')}). Berikan balasan empatik singkat dan sampaikan bahwa tim admin akan segera mengecek lebih lanjut.`
      : '',
  ].filter(Boolean).join('\n\n');

  const getSdkErrText = (e) => `${String(e?.message || '')} ${typeof e?.body === 'string' ? e.body : ''}`;
  const formatSdkErrMessage = (e) => {
    const rawBody = typeof e?.body === 'string' ? e.body.trim() : '';
    if (rawBody) {
      try {
        const parsedBody = JSON.parse(rawBody);
        const item = Array.isArray(parsedBody) ? parsedBody[0] : parsedBody;
        if (item?.error?.message) return String(item.error.message);
        if (parsedBody?.message) return String(parsedBody.message);
      } catch {}
    }
    let msg = e instanceof Error ? e.message : 'Gagal menghubungi Gemini API';
    if (typeof msg === 'string' && msg.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(msg);
        if (parsed?.error?.message) msg = parsed.error.message;
      } catch {}
    }
    return msg;
  };

  const timeoutCtrl = new AbortController();
  const timeoutTimer = setTimeout(() => timeoutCtrl.abort(), 25000);
  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
        timeout: 25000,
      },
    });

    const withTimeout = (promise, ms = 12000) => {
      let timer;
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(new Error(`Permintaan AI timeout (>${Math.round(ms / 1000)} detik). Silakan coba lagi.`), { status: 504 }));
          }, ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };

    const userPrompt = `Nama Pembeli: ${String(buyerName).slice(0, 80)}\nPesan Pembeli: ${trimmedMessage.slice(0, 1000)}`;
    const extractReply = (interaction) => {
      const direct = typeof interaction?.output_text === 'string' ? interaction.output_text.trim() : '';
      if (direct) return direct;
      if (Array.isArray(interaction?.steps)) {
        let fullOutput = '';
        for (const step of interaction.steps) {
          if (step?.type === 'model_output' && Array.isArray(step.content)) {
            for (const c of step.content) {
              if (c?.type === 'text' && typeof c.text === 'string') {
                fullOutput += c.text;
              }
            }
          }
        }
        return fullOutput.trim();
      }
      return '';
    };

    const modelCandidates = [
      { name: 'gemini-helium', thinking: 'low', timeoutMs: 11000 },
      { name: 'gemini-3.5-flash-lite', thinking: 'minimal', timeoutMs: 11000 },
      { name: 'gemini-4-hydrogen', thinking: 'low', timeoutMs: 11000 },
    ];

    const isRetryableError = (err) => {
      const msg = getSdkErrText(err);
      const code = Number(err?.status || err?.statusCode || 0);
      return (
        code === 404 ||
        code === 429 ||
        code === 500 ||
        code === 502 ||
        code === 503 ||
        code === 504 ||
        /high demand|spikes in demand|overloaded|temporarily unavailable|unavailable|resource_exhausted|quota|not found|unsupported|no longer available|not available|timeout|abort|try again/i.test(msg)
      );
    };

    let interaction = null;
    let usedModel = modelCandidates[0].name;
    let lastErr = null;
    for (const candidate of modelCandidates) {
      usedModel = candidate.name;
      try {
        interaction = await withTimeout(
          ai.interactions.create({
            model: candidate.name,
            input: userPrompt,
            system_instruction: systemInstruction,
            generation_config: { thinking_level: candidate.thinking },
            store: false,
          }),
          candidate.timeoutMs,
        );
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const pMsg = getSdkErrText(err);
        const statusCode = Number(err?.status || err?.statusCode || 0);
        if (statusCode === 400 && /thinking|generation_config/i.test(pMsg)) {
          try {
            interaction = await withTimeout(
              ai.interactions.create({
                model: candidate.name,
                input: userPrompt,
                system_instruction: systemInstruction,
                store: false,
              }),
              candidate.timeoutMs,
            );
            lastErr = null;
            break;
          } catch (retryErr) {
            lastErr = retryErr;
            if (!isRetryableError(retryErr)) throw retryErr;
          }
        } else if (!isRetryableError(err)) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!interaction && lastErr) {
      throw lastErr;
    }

    const replyText = extractReply(interaction);
    return res.json({
      reply: replyText,
      escalateToAdmin: matchedKeywords.length > 0,
      matchedKeywords,
      autoSendEligible: Boolean(aiSettings.enabled) && aiSettings.autoSendMode === 'auto_send' && matchedKeywords.length === 0,
      model: usedModel,
    });
  } catch (err) {
    const status = err?.status || err?.statusCode || err?.code || 500;
    let message = formatSdkErrMessage(err);
    if (/API_KEY_INVALID|API key not valid/i.test(message)) {
      message = 'Gemini API Key tidak valid atau belum terpasang di Settings > Secrets.';
    }
    return res.status(typeof status === 'number' && status >= 400 && status < 600 ? status : 500).json({
      error: message,
    });
  } finally {
    clearTimeout(timeoutTimer);
  }
});

app.get(['/web', '/web/', '/web/orders', '/web/orders/'], (_req, res) => sendHtmlFile(res, 'web/orders/index.html'));
app.get(['/web/home', '/web/home/'], (_req, res) => sendHtmlFile(res, 'web/home/index.html'));
app.get(['/web/products/bulk-edit', '/web/products/bulk-edit/'], (_req, res) => sendHtmlFile(res, 'web/products/bulk-edit/index.html'));
app.get(['/web/products', '/web/products/'], (_req, res) => sendHtmlFile(res, 'web/products/index.html'));
app.get(['/web/marketing', '/web/marketing/'], (_req, res) => sendHtmlFile(res, 'web/marketing/index.html'));
app.get(['/web/chat', '/web/chat/'], (_req, res) => sendHtmlFile(res, 'web/chat/index.html'));
app.get(['/web/setting', '/web/setting/'], (_req, res) => sendHtmlFile(res, 'web/setting/index.html'));
app.get(['/web/integration', '/web/integration/'], (_req, res) => sendHtmlFile(res, 'web/integration/index.html'));
app.get(['/web/service', '/web/service/'], (_req, res) => sendHtmlFile(res, 'web/service/index.html'));

app.get(['/m', '/m/', '/m/orders', '/m/orders/'], (_req, res) => sendHtmlFile(res, 'm/orders/index.html'));
app.get(['/m/home', '/m/home/'], (_req, res) => sendHtmlFile(res, 'm/home/index.html'));
app.get(['/m/products/bulk-edit', '/m/products/bulk-edit/'], (_req, res) => sendHtmlFile(res, 'web/products/bulk-edit/index.html'));
app.get(['/m/products', '/m/products/'], (_req, res) => sendHtmlFile(res, 'm/products/index.html'));
app.get(['/m/marketing', '/m/marketing/'], (_req, res) => sendHtmlFile(res, 'm/marketing/index.html'));
app.get(['/m/chat', '/m/chat/'], (_req, res) => sendHtmlFile(res, 'm/chat/index.html'));
app.get(['/m/mine', '/m/mine/'], (_req, res) => sendHtmlFile(res, 'm/mine/index.html'));
app.get(['/m/setting', '/m/setting/'], (_req, res) => sendHtmlFile(res, 'm/setting/index.html'));
app.get(['/m/integration', '/m/integration/'], (_req, res) => sendHtmlFile(res, 'm/integration/index.html'));
app.get(['/m/service', '/m/service/'], (_req, res) => sendHtmlFile(res, 'm/service/index.html'));

app.get(['/products/bulk-edit', '/products/bulk-edit/'], (req, res) => {
  const rawUrl = String(req.originalUrl || '');
  const qIdx = rawUrl.indexOf('?');
  const suffix = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
  return res.redirect(302, '/web/products/bulk-edit' + suffix);
});

app.get(['/', '/home', '/home/', '/orders', '/orders/', '/products', '/products/', '/marketing', '/marketing/', '/setting', '/setting/', '/integration', '/integration/', '/service', '/service/', '/chat', '/chat/', '/mine', '/mine/'], (req, res) => {
  const cleanTab = String(req.path || '/').replace(/^\/+|\/+$/g, '').toLowerCase() || 'orders';
  const webTab = cleanTab === 'mine' ? 'orders' : cleanTab;
  const rawUrl = String(req.originalUrl || '');
  const qIdx = rawUrl.indexOf('?');
  const suffix = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
  return res.redirect(302, `/web/${webTab}` + suffix);
});

const staticNoCacheOpts = {
  index: false,
  setHeaders(res, filePath) {
    if (/manifest\.json$/i.test(filePath)) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else if (/sw\.js$/i.test(filePath)) {
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else if (/\.(html|js|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  }
};
app.use(express.static(path.join(__dirname, 'public'), staticNoCacheOpts));
app.use(express.static(__dirname, staticNoCacheOpts));

app.listen(PORT, HOST, () => {
  console.log(`Server listening on http://${HOST}:${PORT}`);
});
