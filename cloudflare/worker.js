/**
 * SellerHub — Cloudflare Worker (24/7 Free Tier)
 * Handles Shopee Open Platform v2 Webhooks, OAuth Token Auto-Refresh (Cron),
 * and Instant Auto-Arrange Shipment (Drop Off & Pickup) even when browser is closed.
 *
 * Zero npm dependencies: uses standard Web Crypto & Fetch APIs.
 */

const SHOPEE_HOSTS = {
  sandbox: 'https://openplatform.sandbox.test-stable.shopee.sg',
  production: 'https://partner.shopeemobile.com',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function getShopeeHost(env) {
  return env.SHOPEE_ENV === 'production' ? SHOPEE_HOSTS.production : SHOPEE_HOSTS.sandbox;
}

async function signShopeeRequest(env, apiPath, accessToken = '', shopId = '') {
  const timestamp = Math.floor(Date.now() / 1000);
  const partnerId = String(env.SHOPEE_PARTNER_ID || '').trim();
  const partnerKey = String(env.SHOPEE_PARTNER_KEY || '').trim();
  const baseString = `${partnerId}${apiPath}${timestamp}${accessToken}${shopId}`;
  const sign = await hmacSha256Hex(partnerKey, baseString);
  return { timestamp, sign, baseString, partnerId };
}

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeChatEpochSec(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return 0;
  if (typeof rawVal === 'number' || /^\d+(\.\d+)?$/.test(String(rawVal).trim())) {
    const n = Number(rawVal);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n >= 1e17) return Math.floor(n / 1e9); // nanoseconds -> s
    if (n >= 1e14) return Math.floor(n / 1e6); // microseconds -> s
    if (n >= 1e11) return Math.floor(n / 1e3); // milliseconds -> s
    return Math.floor(n);
  }
  const ms = Date.parse(String(rawVal));
  return Number.isNaN(ms) ? 0 : Math.floor(ms / 1000);
}

function getTokenPrefix(env) {
  return env.SHOPEE_ENV === 'production' ? 'token:prod:' : 'token:';
}

function getTokenKey(env, shopId) {
  return `${getTokenPrefix(env)}${String(shopId).trim()}`;
}

function getShopsIndexKey(env) {
  return env.SHOPEE_ENV === 'production' ? 'connected_shops_prod' : 'connected_shops';
}

async function getConnectedShopIds(env, preferredShopId = '') {
  const cleanPreferred = String(preferredShopId || '').trim();
  if (cleanPreferred) {
    return cleanPreferred.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (!env.SHOPEE_KV) return [];

  const idxKey = getShopsIndexKey(env);
  const cachedRaw = await env.SHOPEE_KV.get(idxKey).catch(() => null);
  const cached = safeJsonParse(cachedRaw, null);
  if (Array.isArray(cached) && cached.length > 0) {
    return cached.map((id) => String(id).trim()).filter(Boolean);
  }

  try {
    const prefix = getTokenPrefix(env);
    const tokenKeys = await env.SHOPEE_KV.list({ prefix });
    const ids = (tokenKeys.keys || [])
      .map((k) => k.name.slice(prefix.length))
      .filter((id) => id && !id.includes(':'));
    if (ids.length > 0) {
      await env.SHOPEE_KV.put(idxKey, JSON.stringify(ids)).catch(() => null);
    }
    return ids;
  } catch {
    return [];
  }
}

async function registerConnectedShopId(env, shopId) {
  const cleanId = String(shopId || '').trim();
  if (!cleanId || !env.SHOPEE_KV) return;
  const idxKey = getShopsIndexKey(env);
  const cachedRaw = await env.SHOPEE_KV.get(idxKey).catch(() => null);
  const existing = safeJsonParse(cachedRaw, []);
  const list = Array.isArray(existing) ? existing.map((id) => String(id).trim()).filter(Boolean) : [];
  if (!list.includes(cleanId)) {
    list.push(cleanId);
    await env.SHOPEE_KV.put(idxKey, JSON.stringify(list)).catch(() => null);
  }
}

function getOwnerShopsKey(env, uid) {
  const tag = env.SHOPEE_ENV === 'production' ? 'prod' : 'sandbox';
  return `owner_shops:${tag}:${String(uid || '').trim()}`;
}

async function registerOwnerShopId(env, uid, shopId) {
  const cleanUid = String(uid || '').trim();
  const cleanShop = String(shopId || '').trim();
  if (!cleanUid || !cleanShop || !env.SHOPEE_KV) return;
  const key = getOwnerShopsKey(env, cleanUid);
  const existing = safeJsonParse(await env.SHOPEE_KV.get(key).catch(() => null), []);
  const list = Array.isArray(existing) ? existing.map((id) => String(id).trim()).filter(Boolean) : [];
  if (!list.includes(cleanShop)) {
    list.push(cleanShop);
    await env.SHOPEE_KV.put(key, JSON.stringify(list)).catch(() => null);
  }
}

function getAutoArrangeConfigKey(env) {
  return env.SHOPEE_ENV === 'production' ? 'auto_arrange_config:prod' : 'auto_arrange_config:sandbox';
}

function getOrdersCacheKey(env, shopId) {
  const tag = env.SHOPEE_ENV === 'production' ? 'prod' : 'sandbox';
  return `orders_cache:${tag}:${String(shopId).trim()}`;
}

function getBoostConfigKey(env, shopId) {
  const tag = env.SHOPEE_ENV === 'production' ? 'prod' : 'sandbox';
  return `marketing_boost_cfg:${tag}:${String(shopId).trim()}`;
}

function getRecurringFsKey(env, shopId) {
  const tag = env.SHOPEE_ENV === 'production' ? 'prod' : 'sandbox';
  return `marketing_recurring_fs:${tag}:${String(shopId).trim()}`;
}

// --- Cloudflare R2 Shipping Label Helpers (10GB free, 0 Firestore quota, 24/7 via webhook/cron) ---
const R2_LABEL_DOC_TYPES = ['THERMAL_AIR_WAYBILL', 'NORMAL_AIR_WAYBILL'];
const R2_LABEL_MIN_BYTES = 100;
const R2_LABEL_MAX_BYTES = 1500000;

function isValidR2OrderSn(sn) {
  return typeof sn === 'string' && /^[a-zA-Z0-9_-]{3,64}$/.test(sn.trim());
}

function normalizeR2DocType(raw) {
  return raw === 'NORMAL_AIR_WAYBILL' ? 'NORMAL_AIR_WAYBILL' : 'THERMAL_AIR_WAYBILL';
}

function getR2LabelKey(env, shopId, orderSn, docType = 'THERMAL_AIR_WAYBILL') {
  const tag = env.SHOPEE_ENV === 'production' ? 'prod' : 'sandbox';
  const cleanShop = String(shopId || '0').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || '0';
  const cleanSn = String(orderSn || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const cleanType = normalizeR2DocType(docType);
  return `labels/${tag}/${cleanShop}/${cleanType}/${cleanSn}.pdf`;
}

async function storeLabelPdfInR2(env, shopId, orderSn, docType, buffer) {
  if (!env.LABELS_R2 || !isValidR2OrderSn(orderSn) || !buffer) return false;
  const byteLength = buffer.byteLength || 0;
  if (byteLength < R2_LABEL_MIN_BYTES || byteLength > R2_LABEL_MAX_BYTES) return false;
  const headStr = new TextDecoder().decode(buffer.slice(0, 8));
  if (!headStr.startsWith('%PDF')) return false;
  const key = getR2LabelKey(env, shopId, orderSn, docType);
  await env.LABELS_R2.put(key, buffer, {
    httpMetadata: { contentType: 'application/pdf' },
    customMetadata: {
      orderSn: String(orderSn).trim(),
      shopId: String(shopId || '').trim(),
      docType: normalizeR2DocType(docType),
      savedAt: new Date().toISOString(),
    },
  });
  return true;
}

async function r2ReadJson(env, key, fallback = null) {
  if (!env.LABELS_R2) return fallback;
  try {
    const obj = await env.LABELS_R2.get(key);
    if (!obj) return fallback;
    return await obj.json();
  } catch {
    return fallback;
  }
}

async function r2WriteJson(env, key, data) {
  if (!env.LABELS_R2) return false;
  try {
    await env.LABELS_R2.put(key, JSON.stringify(data), {
      httpMetadata: { contentType: 'application/json' },
    });
    return true;
  } catch {
    return false;
  }
}

async function readRecentEvents(env) {
  if (env.LABELS_R2) {
    const r2List = await r2ReadJson(env, '_meta/recent_events.json', null);
    if (Array.isArray(r2List)) return r2List;
  }
  if (!env.SHOPEE_KV) return [];
  const raw = await env.SHOPEE_KV.get('recent_events').catch(() => null);
  const parsed = safeJsonParse(raw, []);
  return Array.isArray(parsed) ? parsed : [];
}

async function appendRecentEvents(env, newEvents, limit = 50) {
  const items = Array.isArray(newEvents) ? newEvents.filter(Boolean) : [newEvents].filter(Boolean);
  if (!items.length) return;
  const list = await readRecentEvents(env);
  for (const ev of items) list.unshift(ev);
  if (list.length > limit) list.length = limit;
  if (env.LABELS_R2) {
    const saved = await r2WriteJson(env, '_meta/recent_events.json', list);
    if (saved) return;
  }
  if (env.SHOPEE_KV) {
    await env.SHOPEE_KV.put('recent_events', JSON.stringify(list)).catch(() => null);
  }
}

const TO_PICKUP_R2_KEY = '_meta/to_pickup_overrides.json';
const TO_PICKUP_KV_KEY = 'to_pickup_overrides:v1';

async function readToPickupOverrides(env) {
  let raw = null;
  if (env.LABELS_R2) {
    raw = await r2ReadJson(env, TO_PICKUP_R2_KEY, null);
  }
  if (!raw && env.SHOPEE_KV) {
    raw = safeJsonParse(await env.SHOPEE_KV.get(TO_PICKUP_KV_KEY).catch(() => null), null);
  }
  const map = {};
  const nowSec = Math.floor(Date.now() / 1000);
  if (raw && typeof raw === 'object') {
    const src = raw.items && typeof raw.items === 'object' ? raw.items : null;
    if (src) {
      for (const [sn, ts] of Object.entries(src)) {
        const clean = String(sn || '').trim();
        const t = Number(ts || nowSec);
        if (clean && isValidR2OrderSn(clean) && (nowSec - t < 30 * 86400)) {
          map[clean] = t;
        }
      }
    } else if (Array.isArray(raw.orderSns)) {
      for (const sn of raw.orderSns) {
        const clean = String(sn || '').trim();
        if (clean && isValidR2OrderSn(clean)) map[clean] = nowSec;
      }
    }
  }
  return {
    items: map,
    orderSns: Object.keys(map),
    updatedAt: raw?.updatedAt || new Date().toISOString(),
  };
}

async function writeToPickupOverrides(env, itemsMap) {
  const nowSec = Math.floor(Date.now() / 1000);
  const cleanMap = {};
  const entries = Object.entries(itemsMap || {})
    .filter(([sn, ts]) => isValidR2OrderSn(String(sn || '').trim()) && (nowSec - Number(ts || nowSec) < 30 * 86400))
    .slice(-1000);
  for (const [sn, ts] of entries) {
    cleanMap[String(sn).trim()] = Number(ts || nowSec);
  }
  const payload = {
    items: cleanMap,
    orderSns: Object.keys(cleanMap),
    updatedAt: new Date().toISOString(),
  };
  if (env.LABELS_R2) {
    const ok = await r2WriteJson(env, TO_PICKUP_R2_KEY, payload);
    if (ok) return { ok: true, storage: 'r2', ...payload };
  }
  if (env.SHOPEE_KV) {
    try {
      await env.SHOPEE_KV.put(TO_PICKUP_KV_KEY, JSON.stringify(payload));
      return { ok: true, storage: 'kv', ...payload };
    } catch (kvErr) {
      return { ok: false, error: kvErr?.message || 'kv_put_failed' };
    }
  }
  return { ok: false, error: 'LABELS_R2 dan SHOPEE_KV belum terpasang di Worker.' };
}

const AI_AUTOREPLY_CONFIG_R2_KEY = '_meta/ai_autoreply_config.json';
const AI_AUTOREPLY_STATE_R2_KEY = '_meta/ai_autoreply_state.json';
const AI_AUTOREPLY_CONFIG_KV_KEY = 'ai_autoreply_config:v1';
const AI_AUTOREPLY_STATE_KV_KEY = 'ai_autoreply_state:v1';

function normalizeAiAutoReplyConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawFaqs = Array.isArray(src.faqs) ? src.faqs : [];
  const faqs = rawFaqs
    .map((f, idx) => ({
      id: String(f?.id || `faq_${idx + 1}`).slice(0, 64),
      question: String(f?.question || '').trim().slice(0, 500),
      answer: String(f?.answer || '').trim().slice(0, 2000),
    }))
    .filter((f) => f.question || f.answer)
    .slice(0, 100);
  const delayNum = Number(src.replyDelaySeconds);
  return {
    enabled: Boolean(src.enabled),
    autoSendMode: src.autoSendMode === 'draft_only' ? 'draft_only' : 'auto_send',
    tone: String(src.tone || '').trim().slice(0, 600),
    replyDelaySeconds: Number.isFinite(delayNum) ? Math.min(15, Math.max(0, Math.round(delayNum))) : 0,
    shopPersona: String(src.shopPersona || 'Admin Toko').trim().slice(0, 120) || 'Admin Toko',
    handoffKeywords: String(src.handoffKeywords || '').trim().slice(0, 400),
    storeKnowledge: String(src.storeKnowledge || '').trim().slice(0, 2000),
    faqs,
    catalogSummary: String(src.catalogSummary || '').trim().slice(0, 1500),
    updatedAt: src.updatedAt || new Date().toISOString(),
  };
}

async function readAiAutoReplyConfig(env) {
  if (env.LABELS_R2) {
    const r2Cfg = await r2ReadJson(env, AI_AUTOREPLY_CONFIG_R2_KEY, null);
    if (r2Cfg && typeof r2Cfg === 'object') return normalizeAiAutoReplyConfig(r2Cfg);
  }
  if (!env.SHOPEE_KV) return null;
  const raw = await env.SHOPEE_KV.get(AI_AUTOREPLY_CONFIG_KV_KEY).catch(() => null);
  const parsed = safeJsonParse(raw, null);
  return parsed && typeof parsed === 'object' ? normalizeAiAutoReplyConfig(parsed) : null;
}

async function writeAiAutoReplyConfig(env, config) {
  const normalized = normalizeAiAutoReplyConfig({ ...config, updatedAt: new Date().toISOString() });
  if (env.LABELS_R2) {
    const ok = await r2WriteJson(env, AI_AUTOREPLY_CONFIG_R2_KEY, normalized);
    if (ok) return { ok: true, storage: 'r2', config: normalized };
  }
  if (env.SHOPEE_KV) {
    await env.SHOPEE_KV.put(AI_AUTOREPLY_CONFIG_KV_KEY, JSON.stringify(normalized));
    return { ok: true, storage: 'kv', config: normalized };
  }
  return { ok: false, error: 'LABELS_R2 dan SHOPEE_KV belum terpasang di Worker.' };
}

async function readAiAutoReplyState(env) {
  const fallback = { repliedMsgIds: [], lastRepliedAtByConv: {}, recentReplies: [] };
  let parsed = null;
  if (env.LABELS_R2) {
    parsed = await r2ReadJson(env, AI_AUTOREPLY_STATE_R2_KEY, null);
  }
  if (!parsed && env.SHOPEE_KV) {
    parsed = safeJsonParse(await env.SHOPEE_KV.get(AI_AUTOREPLY_STATE_KV_KEY).catch(() => null), null);
  }
  if (!parsed || typeof parsed !== 'object') return fallback;
  return {
    repliedMsgIds: Array.isArray(parsed.repliedMsgIds) ? parsed.repliedMsgIds.slice(-100) : [],
    lastRepliedAtByConv: parsed.lastRepliedAtByConv && typeof parsed.lastRepliedAtByConv === 'object' ? parsed.lastRepliedAtByConv : {},
    recentReplies: Array.isArray(parsed.recentReplies) ? parsed.recentReplies.slice(0, 20) : [],
  };
}

async function writeAiAutoReplyState(env, st) {
  const nowSec = Math.floor(Date.now() / 1000);
  const prunedConv = {};
  for (const [k, ts] of Object.entries(st.lastRepliedAtByConv || {})) {
    if (nowSec - Number(ts || 0) < 86400) prunedConv[k] = Number(ts);
  }
  const clean = {
    repliedMsgIds: Array.from(new Set(st.repliedMsgIds || [])).slice(-100),
    lastRepliedAtByConv: prunedConv,
    recentReplies: (st.recentReplies || []).slice(0, 20),
  };
  if (env.LABELS_R2) {
    const ok = await r2WriteJson(env, AI_AUTOREPLY_STATE_R2_KEY, clean);
    if (ok) return true;
  }
  if (env.SHOPEE_KV) {
    await env.SHOPEE_KV.put(AI_AUTOREPLY_STATE_KV_KEY, JSON.stringify(clean)).catch(() => null);
    return true;
  }
  return false;
}

async function generateShopeeAiReply(env, { buyerMessage, buyerName = 'Kak', orderContext = null, catalogSummary = '', aiSettings = {} }) {
  if (!env.GEMINI_API_KEY) {
    const err = new Error('GEMINI_API_KEY secret belum diset di Cloudflare Worker.');
    err.status = 503;
    throw err;
  }
  const cleanMsg = String(buyerMessage || '').trim();
  const cleanBuyerName = String(buyerName || 'Kak').trim().slice(0, 80) || 'Kak';
  const cleanCatalog = String(catalogSummary || '').slice(0, 1500);
  if (!cleanMsg) {
    const err = new Error('Pesan pembeli tidak boleh kosong.');
    err.status = 400;
    throw err;
  }
  const settings = aiSettings && typeof aiSettings === 'object' ? aiSettings : {};
  const matchedKeywords = String(settings.handoffKeywords || '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k && cleanMsg.toLowerCase().includes(k));

  const legacyToneMap = {
    ramah_sopan: 'Gunakan bahasa Indonesia yang ramah, sopan, hangat, dan menyapa pembeli dengan "Kak".',
    cepat_ringkas: 'Gunakan bahasa Indonesia yang singkat, jelas, langsung ke inti jawaban, maksimal 2-3 kalimat.',
    persuasif_promo: 'Gunakan bahasa Indonesia yang antusias, ramah, dan tawarkan rekomendasi checkout hari ini.',
  };
  const rawTone = String(settings.tone || '').trim().slice(0, 600);
  const toneInstruction = legacyToneMap[rawTone]
    || rawTone
    || 'Gunakan bahasa Indonesia yang ramah, sopan, dan profesional.';

  const msgTokens = cleanMsg.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const rawFaqs = Array.isArray(settings.faqs) ? settings.faqs : [];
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
  } else if (settings.storeKnowledge) {
    faqSection = `Panduan Toko:\n${String(settings.storeKnowledge).slice(0, 2000)}`;
  }

  const systemInstruction = [
    `Anda adalah ${String(settings.shopPersona || 'Admin Toko').slice(0, 120)}, asisten layanan pelanggan toko marketplace Shopee.`,
    `Gaya Bahasa Balasan yang Wajib Diikuti:\n${toneInstruction}`,
    normalizedFaqs.length > 0
      ? 'Tugas Utama Pencocokan FAQ: Analisis pertanyaan pembeli, cocokkan dengan FAQ 1..N di bawah, lalu jawab dengan mengikuti Panduan Jawaban dari FAQ yang paling relevan dan terapkan Gaya Bahasa Balasan di atas. Jika tidak ada FAQ yang cocok, jawab dengan sopan berdasarkan konteks pesanan atau katalog jika tersedia, tanpa mengarang nomor resi atau kebijakan di luar panduan.'
      : 'Jawab berdasarkan panduan toko, status pesanan, dan katalog SKU di bawah. Jangan mengarang nomor resi atau janji diskon di luar panduan toko.',
    faqSection,
    cleanCatalog ? `Ringkasan Katalog Produk:\n${cleanCatalog}` : '',
    orderContext ? `Konteks Pesanan Pembeli:\n${JSON.stringify(orderContext).slice(0, 800)}` : '',
    matchedKeywords.length > 0
      ? `Catatan: Pesan mengandung kata eskalasi (${matchedKeywords.join(', ')}). Berikan balasan empatik singkat dan sampaikan bahwa tim admin akan segera mengecek lebih lanjut.`
      : '',
  ].filter(Boolean).join('\n\n');

  const userPrompt = `Nama Pembeli: ${cleanBuyerName}\nPesan Pembeli: ${cleanMsg.slice(0, 1000)}`;

  const callGeminiInteraction = async (modelName, thinkingLevel = null, apiVer = 'v1', timeoutMs = 11000) => {
    const endpoint = `https://generativelanguage.googleapis.com/${apiVer}/interactions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const payload = {
        model: modelName,
        input: userPrompt,
        system_instruction: systemInstruction,
        store: false,
        ...(thinkingLevel ? { generation_config: { thinking_level: thinkingLevel } } : {}),
      };
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': String(env.GEMINI_API_KEY).trim(),
          'User-Agent': 'aistudio-build',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const rawText = await resp.text();
      return { resp, rawText, parsed: safeJsonParse(rawText, null), modelName };
    } finally {
      clearTimeout(timer);
    }
  };

  const extractInteractionText = (parsed) => {
    if (!parsed || typeof parsed !== 'object') return '';
    if (typeof parsed.output_text === 'string' && parsed.output_text.trim()) {
      return parsed.output_text.trim();
    }
    if (Array.isArray(parsed.outputs)) {
      const txt = parsed.outputs
        .filter((o) => o && typeof o.text === 'string' && o.type !== 'thought')
        .map((o) => o.text)
        .join('')
        .trim();
      if (txt) return txt;
    }
    if (Array.isArray(parsed.steps)) {
      const txt = parsed.steps
        .filter((s) => s?.type === 'model_output')
        .flatMap((s) => s.content || [])
        .filter((c) => c?.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('')
        .trim();
      if (txt) return txt;
    }
    if (Array.isArray(parsed.candidates)) {
      return (
        parsed.candidates[0]?.content?.parts
          ?.filter((p) => !p?.thought && typeof p?.text === 'string')
          .map((p) => p.text)
          .join('') || ''
      ).trim();
    }
    return '';
  };

  const modelCandidates = [
    { name: 'gemini-helium', thinking: 'low', timeoutMs: 11000 },
    { name: 'gemini-3.5-flash-lite', thinking: 'minimal', timeoutMs: 11000 },
    { name: 'gemini-4-hydrogen', thinking: 'low', timeoutMs: 11000 },
  ];
  const isRetryable = (status, text) => (
    status === 404 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504 ||
    /high demand|spikes in demand|overloaded|temporarily unavailable|unavailable|resource_exhausted|quota|not found|unsupported|no longer available|not available|timeout|abort|try again/i.test(String(text || ''))
  );

  let usedModel = modelCandidates[0].name;
  let result = null;
  for (const candidate of modelCandidates) {
    usedModel = candidate.name;
    try {
      result = await callGeminiInteraction(candidate.name, candidate.thinking, 'v1', candidate.timeoutMs);
      if (!result.resp.ok && result.resp.status === 404) {
        result = await callGeminiInteraction(candidate.name, candidate.thinking, 'v1beta', candidate.timeoutMs);
      }
      if (!result.resp.ok && result.resp.status === 400 && /thinking|generation_config/i.test(result.rawText || '')) {
        result = await callGeminiInteraction(candidate.name, null, 'v1', candidate.timeoutMs);
      }
      if (result.resp.ok) break;
      if (!isRetryable(result.resp.status, result.rawText)) break;
    } catch (attemptErr) {
      result = { resp: { ok: false, status: 504 }, rawText: String(attemptErr?.message || 'timeout'), parsed: null, modelName: candidate.name };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!result || !result.resp.ok) {
    const errMsg = result?.parsed?.error?.message || result?.rawText?.slice(0, 220) || `Gemini HTTP ${result?.resp?.status || 502}`;
    const err = new Error(errMsg);
    err.status = result?.resp?.status || 502;
    throw err;
  }
  const replyText = extractInteractionText(result.parsed);
  return {
    reply: replyText,
    escalateToAdmin: matchedKeywords.length > 0,
    matchedKeywords,
    autoSendEligible: Boolean(settings.enabled) && settings.autoSendMode === 'auto_send' && matchedKeywords.length === 0,
    model: usedModel,
  };
}

async function maybeAutoReplyShopeeChat(env, { shopId, convId, convKey, buyerId, buyerName, msgId, msgType, msgText, isSellerMsg }) {
  if (isSellerMsg || !shopId || !convId || !buyerId || msgType !== 'text') return { skipped: 'not_buyer_text' };
  const cleanText = String(msgText || '').trim();
  if (!cleanText || cleanText === '[Pesan Shopee]') return { skipped: 'empty_text' };
  if (!env.GEMINI_API_KEY) return { skipped: 'missing_gemini_key' };

  const cfg = await readAiAutoReplyConfig(env);
  if (!cfg || !cfg.enabled || cfg.autoSendMode !== 'auto_send') {
    return { skipped: 'disabled_or_draft_only' };
  }

  const st = await readAiAutoReplyState(env);
  const msgIdStr = String(msgId || '').trim();
  if (msgIdStr && st.repliedMsgIds.includes(msgIdStr)) {
    return { skipped: 'already_replied' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const lastConvTs = Number(st.lastRepliedAtByConv?.[convKey] || 0);
  if (nowSec - lastConvTs < 10) {
    return { skipped: 'cooldown_10s' };
  }

  // Check handoff keywords before calling Gemini to save quota and keep escalated threads unread
  const matchedKeywords = String(cfg.handoffKeywords || '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k && cleanText.toLowerCase().includes(k));
  if (matchedKeywords.length > 0) {
    if (msgIdStr) st.repliedMsgIds.push(msgIdStr);
    st.recentReplies.unshift({
      at: new Date().toISOString(),
      shopId,
      convId,
      buyerName: buyerName || `Pembeli ${buyerId}`,
      buyerText: cleanText.slice(0, 140),
      replyText: '',
      status: 'escalated',
      reason: `Kata eskalasi: ${matchedKeywords.join(', ')}`,
    });
    await writeAiAutoReplyState(env, st);
    return { skipped: 'escalated', matchedKeywords };
  }

  // Reserve message ID immediately to prevent duplicate webhook races
  if (msgIdStr) st.repliedMsgIds.push(msgIdStr);
  st.lastRepliedAtByConv[convKey] = nowSec;
  await writeAiAutoReplyState(env, st);

  // Best-effort read-only lookup of buyer's latest order from KV cache (0 KV writes)
  let orderContext = null;
  if (env.SHOPEE_KV && buyerName) {
    try {
      const cKey = getOrdersCacheKey(env, shopId);
      const parsedC = safeJsonParse(await env.SHOPEE_KV.get(cKey).catch(() => null), null);
      if (parsedC && Array.isArray(parsedC.orders)) {
        const lowerBuyer = String(buyerName).toLowerCase();
        const found = parsedC.orders.find((o) => String(o?.buyer_username || '').toLowerCase() === lowerBuyer);
        if (found) {
          orderContext = {
            orderSn: found.order_sn,
            status: found.order_status,
            courier: found.shipping_carrier || found.checkout_shipping_carrier || '',
            trackingNumber: found.tracking_number || '',
          };
        }
      }
    } catch {}
  }

  try {
    const delaySec = Math.min(15, Math.max(0, Number(cfg.replyDelaySeconds || 0)));
    if (delaySec > 0) {
      await new Promise((r) => setTimeout(r, delaySec * 1000));
    }
    const aiResult = await generateShopeeAiReply(env, {
      buyerMessage: cleanText,
      buyerName: buyerName || 'Kak',
      orderContext,
      catalogSummary: cfg.catalogSummary || '',
      aiSettings: cfg,
    });
    const replyText = String(aiResult?.reply || '').trim();
    if (!replyText || aiResult?.escalateToAdmin) {
      st.recentReplies.unshift({
        at: new Date().toISOString(),
        shopId,
        convId,
        buyerName: buyerName || `Pembeli ${buyerId}`,
        buyerText: cleanText.slice(0, 140),
        replyText: '',
        status: aiResult?.escalateToAdmin ? 'escalated' : 'empty',
        model: aiResult?.model || '',
      });
      await writeAiAutoReplyState(env, st);
      return { ok: false, skipped: aiResult?.escalateToAdmin ? 'escalated' : 'empty_reply' };
    }

    const sendRes = await shopeeFetchAuth(env, shopId, '/api/v2/sellerchat/send_message', {
      method: 'POST',
      body: {
        to_id: Number(buyerId),
        message_type: 'text',
        content: { text: replyText },
      },
    });
    if (sendRes?.error) {
      st.recentReplies.unshift({
        at: new Date().toISOString(),
        shopId,
        convId,
        buyerName: buyerName || `Pembeli ${buyerId}`,
        buyerText: cleanText.slice(0, 140),
        replyText: replyText.slice(0, 140),
        status: 'error',
        model: aiResult?.model || '',
        error: `${sendRes.error}: ${sendRes.message || ''}`.slice(0, 160),
      });
      await writeAiAutoReplyState(env, st);
      return { ok: false, error: sendRes.error };
    }

    const sentMsgId = String(sendRes?.response?.message_id || `auto_${Math.floor(Date.now() / 1000)}`);
    if (sendRes?.response?.message_id) {
      await shopeeFetchAuth(env, shopId, '/api/v2/sellerchat/read_conversation', {
        method: 'POST',
        body: {
          conversation_id: Number(convId) || convId,
          last_read_message_id: sentMsgId,
        },
      }).catch(() => null);
    }

    // Mirror auto-reply into chat_inbox:v1 so chat history in app stays synced
    if (env.SHOPEE_KV) {
      const inboxRaw = await env.SHOPEE_KV.get('chat_inbox:v1').catch(() => null);
      const inbox = safeJsonParse(inboxRaw, {});
      if (inbox[convKey]) {
        const sentTs = Math.floor(Date.now() / 1000);
        inbox[convKey].unread_count = 0;
        inbox[convKey].latest_message_type = 'text';
        inbox[convKey].latest_message_content = { text: replyText };
        inbox[convKey].last_message_timestamp = sentTs;
        inbox[convKey].messages = Array.isArray(inbox[convKey].messages) ? inbox[convKey].messages : [];
        inbox[convKey].messages.push({
          message_id: sentMsgId,
          isSeller: true,
          source_type: 'seller',
          autoReplied: true,
          message_type: 'text',
          content: { text: replyText },
          created_timestamp: sentTs,
        });
        if (inbox[convKey].messages.length > 40) {
          inbox[convKey].messages.splice(0, inbox[convKey].messages.length - 40);
        }
        await env.SHOPEE_KV.put('chat_inbox:v1', JSON.stringify(inbox)).catch(() => null);
      }
    }

    st.recentReplies.unshift({
      at: new Date().toISOString(),
      shopId,
      convId,
      buyerName: buyerName || `Pembeli ${buyerId}`,
      buyerText: cleanText.slice(0, 140),
      replyText: replyText.slice(0, 140),
      status: 'sent',
      model: aiResult?.model || '',
    });
    await writeAiAutoReplyState(env, st);
    return { ok: true, sentMsgId, model: aiResult?.model || '' };
  } catch (err) {
    st.recentReplies.unshift({
      at: new Date().toISOString(),
      shopId,
      convId,
      buyerName: buyerName || `Pembeli ${buyerId}`,
      buyerText: cleanText.slice(0, 140),
      replyText: '',
      status: 'error',
      error: String(err?.message || 'auto_reply_failed').slice(0, 160),
    });
    await writeAiAutoReplyState(env, st);
    return { ok: false, error: err?.message || 'auto_reply_failed' };
  }
}

async function getLabelPdfFromR2(env, shopId, orderSn, docType) {
  if (!env.LABELS_R2 || !isValidR2OrderSn(orderSn)) return null;
  const key = getR2LabelKey(env, shopId, orderSn, docType);
  const obj = await env.LABELS_R2.get(key).catch(() => null);
  if (!obj) return null;
  const buffer = await obj.arrayBuffer();
  if (!buffer || buffer.byteLength < R2_LABEL_MIN_BYTES) return null;
  return { buffer, docType: normalizeR2DocType(docType), byteSize: buffer.byteLength };
}

async function deleteOrderLabelsFromR2(env, shopId, orderSn) {
  if (!env.LABELS_R2 || !isValidR2OrderSn(orderSn)) return 0;
  let deleted = 0;
  for (const dt of R2_LABEL_DOC_TYPES) {
    const key = getR2LabelKey(env, shopId, orderSn, dt);
    const meta = await env.LABELS_R2.head(key).catch(() => null);
    if (meta) {
      await env.LABELS_R2.delete(key).catch(() => null);
      deleted++;
    }
  }
  return deleted;
}

async function ensureOrderLabelCachedInR2(env, shopId, orderSn, docType = 'THERMAL_AIR_WAYBILL', packageNumber = '') {
  if (!env.LABELS_R2 || !env.SHOPEE_KV || !isValidR2OrderSn(orderSn)) return { ok: false, skipped: true };
  const cleanShop = String(shopId || '').trim();
  const cleanSn = String(orderSn).trim();
  if (!cleanShop) return { ok: false, error: 'missing_shop_id' };

  const targetType = normalizeR2DocType(docType);
  const altType = targetType === 'THERMAL_AIR_WAYBILL' ? 'NORMAL_AIR_WAYBILL' : 'THERMAL_AIR_WAYBILL';

  const [existingTarget, existingAlt] = await Promise.all([
    env.LABELS_R2.head(getR2LabelKey(env, cleanShop, cleanSn, targetType)).catch(() => null),
    env.LABELS_R2.head(getR2LabelKey(env, cleanShop, cleanSn, altType)).catch(() => null),
  ]);
  if (existingTarget) return { ok: true, alreadyCached: true, docType: targetType };
  if (existingAlt) return { ok: true, alreadyCached: true, docType: altType };

  const rawTok = await env.SHOPEE_KV.get(getTokenKey(env, cleanShop)).catch(() => null);
  let tok = safeJsonParse(rawTok, null);
  if (!tok?.access_token) return { ok: false, error: 'token_missing' };

  let pkgNo = String(packageNumber || '').trim();
  if (!pkgNo) {
    const det = await shopeeFetchAuth(env, cleanShop, '/api/v2/order/get_order_detail', {
      method: 'GET',
      query: { order_sn_list: cleanSn, response_optional_fields: 'package_list' },
    }).catch(() => null);
    pkgNo = String(det?.response?.order_list?.[0]?.package_list?.[0]?.package_number || '').trim();
  }

  const orderRef = pkgNo ? { order_sn: cleanSn, package_number: pkgNo } : { order_sn: cleanSn };

  // Check if Shopee ALREADY has either docType READY before creating anything (0 unnecessary wait!)
  const checkStatus = async (dt) => {
    const statusRes = await shopeeFetchAuth(env, cleanShop, '/api/v2/logistics/get_shipping_document_result', {
      method: 'POST',
      body: { shipping_document_type: dt, order_list: [orderRef] },
    }).catch(() => null);
    return String(statusRes?.response?.result_list?.[0]?.status || '').toUpperCase();
  };

  const downloadAndSave = async (dt) => {
    const freshTokRaw = await env.SHOPEE_KV.get(getTokenKey(env, cleanShop)).catch(() => null);
    const freshTok = safeJsonParse(freshTokRaw, tok);
    tok = freshTok?.access_token ? freshTok : tok;
    const dl = await shopeeFetchRaw(env, '/api/v2/logistics/download_shipping_document', {
      method: 'POST',
      accessToken: tok.access_token,
      shopId: cleanShop,
      body: { shipping_document_type: dt, order_list: [orderRef] },
    }).catch(() => null);
    if (!dl?.buffer) return { ok: false, error: 'download_failed' };
    const headStr = new TextDecoder().decode(dl.buffer.slice(0, 8));
    if (!headStr.startsWith('%PDF')) {
      const txt = new TextDecoder().decode(dl.buffer);
      if (/should_print_first|print first/i.test(txt)) {
        return { ok: false, shouldPrintFirst: true, error: 'shipping_document_should_print_first' };
      }
      return { ok: false, error: 'invalid_pdf' };
    }
    const saved = await storeLabelPdfInR2(env, cleanShop, cleanSn, dt, dl.buffer);
    return saved ? { ok: true, docType: dt, byteSize: dl.buffer.byteLength } : { ok: false, error: 'invalid_pdf' };
  };

  let forceCreateTarget = false;
  const [stTarget, stAlt] = await Promise.all([checkStatus(targetType), checkStatus(altType)]);
  if (stTarget === 'READY') {
    const dlRes = await downloadAndSave(targetType);
    if (dlRes.ok) return dlRes;
    if (dlRes.shouldPrintFirst) forceCreateTarget = true;
    else return dlRes;
  }
  // Only fall back to altType when the requested targetType explicitly FAILED
  if (stTarget === 'FAILED' && stAlt === 'READY') {
    const dlAltRes = await downloadAndSave(altType);
    if (dlAltRes.ok) return dlAltRes;
    if (!dlAltRes.shouldPrintFirst) return dlAltRes;
  }

  // Neither is READY yet: prefer targetType unless Shopee explicitly excludes it
  let createType = targetType;
  if (stTarget === 'FAILED' && stAlt !== 'FAILED') {
    createType = altType;
  } else if (stTarget !== 'PROCESSING' && stTarget !== 'READY') {
    const paramRes = await shopeeFetchAuth(env, cleanShop, '/api/v2/logistics/get_shipping_document_parameter', {
      method: 'POST',
      body: { order_list: [orderRef] },
    }).catch(() => null);
    const p = paramRes?.response?.result_list?.[0];
    const selectable = Array.isArray(p?.selectable_shipping_document_type) ? p.selectable_shipping_document_type : [];
    const suggested = String(p?.suggest_shipping_document_type || '').trim();
    if (selectable.length > 0 && !selectable.includes(targetType)) {
      const candidate = (suggested && selectable.includes(suggested)) ? suggested : selectable[0];
      if (candidate === 'NORMAL_AIR_WAYBILL' || candidate === 'THERMAL_AIR_WAYBILL') {
        createType = candidate;
      }
    }
  }

  const currentSt = createType === targetType ? stTarget : stAlt;
  if (forceCreateTarget || (currentSt !== 'PROCESSING' && currentSt !== 'READY')) {
    await shopeeFetchAuth(env, cleanShop, '/api/v2/logistics/create_shipping_document', {
      method: 'POST',
      body: {
        shipping_document_type: createType,
        order_list: [{ ...orderRef, shipping_document_type: createType }],
      },
    }).catch(() => null);
  }

  for (const waitMs of [400, 800, 1100, 1300]) {
    await new Promise((r) => setTimeout(r, waitMs));
    const st = await checkStatus(createType);
    if (st === 'READY') return await downloadAndSave(createType);
    if (st === 'FAILED') break;
  }
  return { ok: false, status: 'PROCESSING', triedDocType: createType };
}

async function runBatchR2BackfillForShop(env, shopId, accessToken, options = {}) {
  if (!env.LABELS_R2 || !accessToken) return { ok: false, skipped: true, reason: 'r2_or_token_missing' };
  const cleanShop = String(shopId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || '0';
  let subLeft = Math.max(8, Math.min(44, Number(options.subrequestsLeft ?? 38)));
  const preferredDocType = normalizeR2DocType(options.preferredDocType || 'THERMAL_AIR_WAYBILL');
  const maxDownloads = Math.max(1, Math.min(10, Number(options.maxDownloads || 8)));
  const maxInspect = Math.max(maxDownloads, Math.min(30, Number(options.maxInspect || 20)));
  const maxTrackingFetch = Math.max(0, Math.min(10, Number(options.maxTrackingFetch ?? 6)));
  const envTag = env.SHOPEE_ENV === 'production' ? 'prod' : 'sandbox';
  const shopPrefix = `labels/${envTag}/${cleanShop}/`;
  const nowSec = Math.floor(Date.now() / 1000);

  const summary = {
    at: new Date().toISOString(),
    shopId: cleanShop,
    preferredDocType,
    totalProcessed: 0,
    alreadyCached: 0,
    alreadyCachedPreferred: 0,
    uncached: 0,
    cursorStart: 0,
    nextCursor: 0,
    inspected: 0,
    withPkg: 0,
    withTracking: 0,
    readyNow: 0,
    saved: 0,
    created: 0,
    deleted: 0,
    subrequestsRemaining: subLeft,
    errors: [],
    savedSns: [],
  };

  const errSeen = new Set();
  const addSampleErr = (msg) => {
    const clean = String(msg || '').trim().slice(0, 140);
    if (!clean || errSeen.has(clean) || summary.errors.length >= 6) return;
    errSeen.add(clean);
    summary.errors.push(clean);
  };

  // 1. Read KV orders_cache (0 KV writes for rotation: deterministic minute slot!)
  let rawCache = null;
  if (env.SHOPEE_KV && subLeft > 4) {
    subLeft--;
    rawCache = await env.SHOPEE_KV.get(getOrdersCacheKey(env, cleanShop)).catch(() => null);
  }
  const cachedOrderBySn = new Map();
  const cacheObj = safeJsonParse(rawCache, null);
  for (const co of (Array.isArray(cacheObj?.orders) ? cacheObj.orders : [])) {
    if (co?.order_sn) cachedOrderBySn.set(String(co.order_sn), co);
  }
  const nowMinute = Math.floor(Date.now() / 60000);

  const cachedKeysBySn = new Map();
  const cachedDocTypesBySn = new Map();
  let r2Cursor = undefined;
  for (let p = 0; p < 3 && subLeft > 5; p++) {
    subLeft--;
    const listed = await env.LABELS_R2.list({ prefix: shopPrefix, limit: 1000, cursor: r2Cursor }).catch((e) => {
      addSampleErr(`r2_list:${e?.message || 'err'}`);
      return null;
    });
    if (!listed) break;
    for (const obj of (listed.objects || [])) {
      const keyStr = String(obj.key || '');
      const parts = keyStr.split('/');
      const dt = parts[3] || '';
      const file = parts[4] || '';
      if (!file.toLowerCase().endsWith('.pdf')) continue;
      const sn = file.slice(0, -4);
      if (!sn) continue;
      if (!cachedKeysBySn.has(sn)) cachedKeysBySn.set(sn, []);
      cachedKeysBySn.get(sn).push(keyStr);
      if (!cachedDocTypesBySn.has(sn)) cachedDocTypesBySn.set(sn, new Set());
      if (dt) cachedDocTypesBySn.get(sn).add(dt);
    }
    if (!listed.truncated || !listed.cursor) break;
    r2Cursor = listed.cursor;
  }

  // 2. List ALL PROCESSED orders from the last 14 days (up to 200 orders in 2 API calls)
  const procSns = [];
  let cursor = '';
  for (let page = 0; page < 2 && subLeft > 5; page++) {
    const query = {
      time_range_field: 'update_time',
      time_from: nowSec - 14 * 86400,
      time_to: nowSec,
      page_size: 100,
      order_status: 'PROCESSED',
    };
    if (cursor) query.cursor = cursor;
    subLeft--;
    const procRes = await shopeeFetch(env, '/api/v2/order/get_order_list', {
      method: 'GET',
      accessToken,
      shopId: cleanShop,
      query,
    }).catch((e) => {
      addSampleErr(`proc_list:${e?.message || 'err'}`);
      return null;
    });
    if (procRes?.error) {
      addSampleErr(`proc_list:${procRes.error}:${procRes.message || ''}`);
      break;
    }
    for (const item of (procRes?.response?.order_list || [])) {
      const sn = String(item?.order_sn || '').trim();
      if (sn && isValidR2OrderSn(sn) && !procSns.includes(sn)) procSns.push(sn);
    }
    if (!procRes?.response?.more || !procRes?.response?.next_cursor) break;
    cursor = String(procRes.response.next_cursor);
  }

  summary.totalProcessed = procSns.length;
  // Prioritize completely uncached orders first, then legacy wrong-format orders (e.g. A4 when Thermal is desired)
  const uncachedAnySns = procSns.filter((sn) => !cachedKeysBySn.has(sn));
  const upgradePrefSns = procSns.filter((sn) => cachedKeysBySn.has(sn) && !cachedDocTypesBySn.get(sn)?.has(preferredDocType));
  const uncachedSns = [...uncachedAnySns, ...upgradePrefSns];
  summary.alreadyCached = procSns.length - uncachedAnySns.length;
  summary.alreadyCachedPreferred = procSns.length - uncachedSns.length;
  summary.uncached = uncachedSns.length;

  // 3. Deterministic minute-based rotation (0 KV writes!) so failing orders NEVER block the queue
  if (uncachedSns.length > 0 && subLeft > 6) {
    const batchCount = Math.min(maxInspect, uncachedSns.length);
    const startIdx = (nowMinute * batchCount) % uncachedSns.length;
    const batchSns = [];
    for (let i = 0; i < batchCount; i++) {
      batchSns.push(uncachedSns[(startIdx + i) % uncachedSns.length]);
    }
    const nextCursor = (startIdx + batchCount) % uncachedSns.length;
    summary.cursorStart = startIdx;
    summary.nextCursor = nextCursor;
    summary.inspected = batchSns.length;

    // 3a. Fill package_number & tracking_number from KV orders_cache first (0 API calls)
    const pkgBySn = new Map();
    const trackingBySn = new Map();
    for (const sn of batchSns) {
      const co = cachedOrderBySn.get(sn);
      if (!co) continue;
      const pkg = String(co.package_number || co.package_list?.[0]?.package_number || '').trim();
      const tn = String(co.tracking_number || '').trim();
      if (pkg) pkgBySn.set(sn, pkg);
      if (tn) trackingBySn.set(sn, tn);
    }

    // Single get_order_detail batch for any missing package_number
    const missingPkgSns = batchSns.filter((sn) => !pkgBySn.has(sn));
    if (missingPkgSns.length > 0 && subLeft > 6) {
      subLeft--;
      const detRes = await shopeeFetch(env, '/api/v2/order/get_order_detail', {
        method: 'GET',
        accessToken,
        shopId: cleanShop,
        query: { order_sn_list: missingPkgSns.join(','), response_optional_fields: 'package_list' },
      }).catch((e) => {
        addSampleErr(`detail:${e?.message || 'err'}`);
        return null;
      });
      if (detRes?.error) {
        addSampleErr(`detail:${detRes.error}`);
      } else {
        for (const ord of (detRes?.response?.order_list || [])) {
          const sn = String(ord?.order_sn || '').trim();
          const pkg = String(ord?.package_list?.[0]?.package_number || '').trim();
          if (sn && pkg) pkgBySn.set(sn, pkg);
        }
      }
    }

    // Fetch missing tracking_number in parallel, strictly preserving budget for result check + download + R2 put
    const trackingBudget = Math.max(0, Math.min(maxTrackingFetch, subLeft - 12));
    const missingTnSns = batchSns.filter((sn) => !trackingBySn.has(sn)).slice(0, trackingBudget);
    if (missingTnSns.length > 0) {
      subLeft -= missingTnSns.length;
      await Promise.all(missingTnSns.map(async (sn) => {
        const q = { order_sn: sn };
        if (pkgBySn.has(sn)) q.package_number = pkgBySn.get(sn);
        const trRes = await shopeeFetch(env, '/api/v2/logistics/get_tracking_number', {
          method: 'GET',
          accessToken,
          shopId: cleanShop,
          query: q,
        }).catch(() => null);
        const tn = String(trRes?.response?.tracking_number || '').trim();
        if (tn) trackingBySn.set(sn, tn);
      }));
    }

    summary.withPkg = pkgBySn.size;
    summary.withTracking = trackingBySn.size;

    const orderRefs = batchSns.map((sn) => (pkgBySn.has(sn) ? { order_sn: sn, package_number: pkgBySn.get(sn) } : { order_sn: sn }));
    const refBySn = new Map(orderRefs.map((r) => [r.order_sn, r]));
    const createRefBySn = new Map(batchSns.map((sn) => [
      sn,
      {
        order_sn: sn,
        ...(pkgBySn.has(sn) ? { package_number: pkgBySn.get(sn) } : {}),
        ...(trackingBySn.has(sn) ? { tracking_number: trackingBySn.get(sn) } : {}),
      },
    ]));

    // 3b. Check THERMAL first (saves 1 subrequest when healthy); check NORMAL only for THERMAL-FAILED orders
    const checkBatch = async (dt, refs = orderRefs) => {
      if (!refs.length || subLeft <= 3) return new Map();
      const tag = dt === 'NORMAL_AIR_WAYBILL' ? 'resN' : 'resT';
      subLeft--;
      const res = await shopeeFetch(env, '/api/v2/logistics/get_shipping_document_result', {
        method: 'POST',
        accessToken,
        shopId: cleanShop,
        body: { shipping_document_type: dt, order_list: refs },
      }).catch(() => null);
      const map = new Map();
      const list = Array.isArray(res?.response?.result_list) ? res.response.result_list : [];
      for (const r of list) {
        const sn = String(r?.order_sn || '').trim();
        if (!sn) continue;
        const st = String(r.status || '').toUpperCase();
        const errTxt = [r.fail_error, r.fail_message].filter(Boolean).join(': ');
        map.set(sn, st || (errTxt ? 'FAILED' : ''));
        if (errTxt) addSampleErr(`${tag}_${errTxt}`);
      }
      if (res?.error && list.length === 0) {
        addSampleErr(`${tag}:${res.error}${res.message ? `:${res.message}` : ''}`);
      }
      return map;
    };

    const stThermal = await checkBatch('THERMAL_AIR_WAYBILL', orderRefs);
    const thermalFailedRefs = orderRefs.filter((r) => stThermal.get(r.order_sn) === 'FAILED');
    const stNormal = thermalFailedRefs.length > 0 ? await checkBatch('NORMAL_AIR_WAYBILL', thermalFailedRefs) : new Map();

    const readyQueue = [];
    const needCreateThermal = [];
    const needCreateNormal = [];

    for (const sn of batchSns) {
      const t = stThermal.get(sn) || '';
      const n = stNormal.get(sn) || '';
      if (t === 'READY') {
        readyQueue.push({ sn, docType: 'THERMAL_AIR_WAYBILL' });
      } else if (t === 'FAILED' && n === 'READY') {
        // Only fall back to NORMAL (A4) when THERMAL explicitly FAILED
        readyQueue.push({ sn, docType: 'NORMAL_AIR_WAYBILL' });
      } else if (t === 'FAILED' && n !== 'PROCESSING' && n !== 'READY') {
        needCreateNormal.push(sn);
      } else if (t !== 'PROCESSING' && t !== 'READY') {
        needCreateThermal.push(sn);
      }
    }

    summary.readyNow = readyQueue.length;

    // 3c. Download & save READY PDFs FIRST so Ready to Print always advances before spending budget on creates
    const dlAllowed = Math.min(maxDownloads, Math.max(0, Math.floor((subLeft - 3) / 2)));
    const shouldPrintFirstItems = [];
    for (const item of readyQueue.slice(0, dlAllowed)) {
      if (subLeft < 3) break;
      const ref = refBySn.get(item.sn);
      subLeft--;
      const dl = await shopeeFetchRaw(env, '/api/v2/logistics/download_shipping_document', {
        method: 'POST',
        accessToken,
        shopId: cleanShop,
        body: { shipping_document_type: item.docType, order_list: [ref] },
      }).catch(() => null);
      if (!dl?.buffer) {
        addSampleErr(`dl_${item.sn}`);
        continue;
      }
      const headStr = new TextDecoder().decode(dl.buffer.slice(0, 8));
      if (!headStr.startsWith('%PDF')) {
        const txt = new TextDecoder().decode(dl.buffer);
        if (/should_print_first|print first/i.test(txt)) {
          // Shopee reports READY but requires create_shipping_document before download is allowed!
          shouldPrintFirstItems.push(item);
          if (item.docType === 'NORMAL_AIR_WAYBILL') {
            if (!needCreateNormal.includes(item.sn)) needCreateNormal.push(item.sn);
          } else {
            if (!needCreateThermal.includes(item.sn)) needCreateThermal.push(item.sn);
          }
          continue;
        }
        addSampleErr(`dl_nonpdf_${item.sn}:${txt.slice(0, 160)}`);
        continue;
      }
      subLeft--;
      const savedOk = await storeLabelPdfInR2(env, cleanShop, item.sn, item.docType, dl.buffer).catch((e) => {
        addSampleErr(`r2put_${item.sn}:${e?.message || 'err'}`);
        return false;
      });
      if (savedOk) {
        summary.saved++;
        summary.savedSns.push(`${item.sn}:${item.docType === 'NORMAL_AIR_WAYBILL' ? 'A4' : 'THERMAL'}`);
        cachedKeysBySn.set(item.sn, [getR2LabelKey(env, cleanShop, item.sn, item.docType)]);
      } else {
        addSampleErr(`r2put_${item.sn}:size_${dl.buffer.byteLength}`);
      }
    }

    // 3d. Batch create documents (with tracking_number!) + auto-fallback THERMAL -> NORMAL only on explicit failure
    const createBatch = async (dt, sns) => {
      if (!sns.length || subLeft <= 2) return { failedSns: [], created: 0 };
      const tag = dt === 'NORMAL_AIR_WAYBILL' ? 'crN' : 'crT';
      subLeft--;
      const cRes = await shopeeFetch(env, '/api/v2/logistics/create_shipping_document', {
        method: 'POST',
        accessToken,
        shopId: cleanShop,
        body: {
          shipping_document_type: dt,
          order_list: sns.map((sn) => ({ ...createRefBySn.get(sn), shipping_document_type: dt })),
        },
      }).catch(() => null);
      const failedSns = [];
      let created = 0;
      const list = Array.isArray(cRes?.response?.result_list) ? cRes.response.result_list : [];
      if (list.length > 0) {
        for (const r of list) {
          const sn = String(r?.order_sn || '').trim();
          if (!sn) continue;
          if (r.fail_error && !/exist|created|ready/i.test(String(r.fail_error))) {
            failedSns.push(sn);
            addSampleErr(`${tag}_${r.fail_error}${r.fail_message ? `:${r.fail_message}` : ''}`);
          } else {
            created++;
          }
        }
      } else if (cRes?.error && !/exist|created|ready/i.test(String(cRes.error))) {
        addSampleErr(`${tag}:${cRes.error}${cRes.message ? `:${cRes.message}` : ''}`);
        return { failedSns: [...sns], created: 0 };
      } else {
        created = sns.length;
      }
      return { failedSns, created };
    };

    const tOut = await createBatch('THERMAL_AIR_WAYBILL', needCreateThermal);
    summary.created += tOut.created;
    const normalQueue = Array.from(new Set([...needCreateNormal, ...tOut.failedSns]));
    const nOut = await createBatch('NORMAL_AIR_WAYBILL', normalQueue);
    summary.created += nOut.created;

    // 3e. Retry downloading items that hit shipping_document_should_print_first right after create_shipping_document
    if (shouldPrintFirstItems.length > 0 && subLeft >= 4) {
      await new Promise((r) => setTimeout(r, 700));
      const failedCreateSet = new Set(tOut.failedSns);
      const retryLimit = Math.min(shouldPrintFirstItems.length, Math.max(0, Math.floor((subLeft - 2) / 2)));
      for (const item of shouldPrintFirstItems.slice(0, retryLimit)) {
        if (subLeft < 3) break;
        const retryDt = (item.docType === 'THERMAL_AIR_WAYBILL' && failedCreateSet.has(item.sn))
          ? 'NORMAL_AIR_WAYBILL'
          : item.docType;
        const ref = refBySn.get(item.sn);
        subLeft--;
        const dl2 = await shopeeFetchRaw(env, '/api/v2/logistics/download_shipping_document', {
          method: 'POST',
          accessToken,
          shopId: cleanShop,
          body: { shipping_document_type: retryDt, order_list: [ref] },
        }).catch(() => null);
        if (!dl2?.buffer) continue;
        const h2 = new TextDecoder().decode(dl2.buffer.slice(0, 8));
        if (!h2.startsWith('%PDF')) {
          const t2 = new TextDecoder().decode(dl2.buffer);
          addSampleErr(`dl_after_create_${item.sn}:${t2.slice(0, 180)}`);
          continue;
        }
        subLeft--;
        const savedOk = await storeLabelPdfInR2(env, cleanShop, item.sn, retryDt, dl2.buffer).catch(() => false);
        if (savedOk) {
          summary.saved++;
          summary.savedSns.push(`${item.sn}:${retryDt === 'NORMAL_AIR_WAYBILL' ? 'A4' : 'THERMAL'}`);
          cachedKeysBySn.set(item.sn, [getR2LabelKey(env, cleanShop, item.sn, retryDt)]);
        }
      }
    }
  }

  // 4. Delete cached R2 keys ONLY when budget allows (prioritize filling uncached labels first)
  const shouldRunPurge = cachedKeysBySn.size > 0 && subLeft >= 6 && (uncachedSns.length === 0 || (nowMinute % 3 === 0));
  if (shouldRunPurge) {
    const purgeFrom = nowSec - 86400;
    for (const purgeStatus of ['SHIPPED', 'CANCELLED']) {
      if (subLeft < 3) break;
      subLeft--;
      const pList = await shopeeFetch(env, '/api/v2/order/get_order_list', {
        method: 'GET',
        accessToken,
        shopId: cleanShop,
        query: {
          time_range_field: 'update_time',
          time_from: purgeFrom,
          time_to: nowSec,
          page_size: 40,
          order_status: purgeStatus,
        },
      }).catch(() => null);
      for (const item of (pList?.response?.order_list || [])) {
        if (subLeft < 2) break;
        const sn = String(item?.order_sn || '').trim();
        const keys = cachedKeysBySn.get(sn);
        if (!keys?.length) continue;
        for (const k of keys) {
          if (subLeft < 2) break;
          subLeft--;
          await env.LABELS_R2.delete(k).catch(() => null);
          summary.deleted++;
        }
      }
    }
  }

  summary.subrequestsRemaining = subLeft;

  // Store status in R2 (_meta/) so cron consumes 0 KV writes/day (fallback KV only if R2 unbound)
  const hasMeaningfulChange = summary.saved > 0 || summary.deleted > 0 || summary.created > 0;
  const shouldWriteDiag = (summary.errors.length > 0 && (nowMinute % 2 === 0)) || (nowMinute % 15 === 0);
  if ((options.forceWriteStatus || hasMeaningfulChange || shouldWriteDiag) && subLeft >= 1) {
    if (env.LABELS_R2) {
      await r2WriteJson(env, '_meta/r2_cron_last_status.json', summary);
    } else if (env.SHOPEE_KV) {
      await env.SHOPEE_KV.put('r2_cron_last_status', JSON.stringify(summary)).catch(() => null);
    }
  }
  return { ok: true, ...summary };
}

async function shopeeFetchAuth(env, shopId, apiPath, options = {}) {
  const rawTok = await env.SHOPEE_KV?.get(getTokenKey(env, shopId)).catch(() => null);
  let tok = safeJsonParse(rawTok, null);
  if (!tok?.access_token) {
    return { error: 'token_missing', message: `Token toko ${shopId} belum tersedia.` };
  }
  let res = await shopeeFetch(env, apiPath, {
    ...options,
    accessToken: tok.access_token,
    shopId,
  });
  if (res?.error && /token|auth/i.test(String(res.error)) && tok.refresh_token) {
    const refreshed = await refreshShopToken(env, shopId, tok);
    if (refreshed?.access_token) {
      tok = refreshed;
      res = await shopeeFetch(env, apiPath, {
        ...options,
        accessToken: tok.access_token,
        shopId,
      });
    }
  }
  return res;
}

async function runAutoBoostForShop(env, shopId, forceImmediate = false) {
  if (!env.SHOPEE_KV) return { ok: false, error: 'SHOPEE_KV belum terpasang.' };
  const cfgKey = getBoostConfigKey(env, shopId);
  const cfg = safeJsonParse(await env.SHOPEE_KV.get(cfgKey).catch(() => null), null);
  if (!cfg || !Array.isArray(cfg.itemIds) || cfg.itemIds.length === 0) {
    return { ok: true, boosted: [], skipped: 'no_items' };
  }
  if (!forceImmediate && !cfg.enabled) {
    return { ok: true, boosted: [], skipped: 'disabled' };
  }

  const boostedRes = await shopeeFetchAuth(env, shopId, '/api/v2/product/get_boosted_list', { method: 'GET' });
  if (boostedRes?.error) {
    return { ok: false, error: boostedRes.error, message: boostedRes.message };
  }
  const activeList = boostedRes?.response?.item_list || [];
  const activeIds = new Set(activeList.map((it) => String(it.item_id)));
  const freeSlots = Math.max(0, 5 - activeIds.size);
  if (freeSlots <= 0) {
    return { ok: true, boosted: [], activeCount: activeIds.size, skipped: 'all_5_slots_busy' };
  }

  const pool = cfg.itemIds.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0);
  if (pool.length === 0) return { ok: true, boosted: [], skipped: 'empty_pool' };

  const cursor = Number(cfg.cursor || 0) % pool.length;
  const pickIds = [];
  for (let i = 0; i < pool.length && pickIds.length < freeSlots; i++) {
    const idx = (cursor + i) % pool.length;
    const idNum = pool[idx];
    if (!activeIds.has(String(idNum)) && !pickIds.includes(idNum)) {
      pickIds.push(idNum);
    }
  }
  if (pickIds.length === 0) {
    return { ok: true, boosted: [], activeCount: activeIds.size, skipped: 'all_selected_already_boosted' };
  }

  const boostRes = await shopeeFetchAuth(env, shopId, '/api/v2/product/boost_item', {
    method: 'POST',
    body: { item_id_list: pickIds },
  });
  if (boostRes?.error) {
    return { ok: false, error: boostRes.error, message: boostRes.message };
  }

  cfg.cursor = (cursor + pickIds.length) % pool.length;
  cfg.lastBoostAt = new Date().toISOString();
  cfg.lastBoostIds = pickIds;
  await env.SHOPEE_KV.put(cfgKey, JSON.stringify(cfg)).catch(() => null);
  return {
    ok: true,
    boosted: boostRes?.response?.success_list || pickIds,
    failure_list: boostRes?.response?.failure_list || [],
    cursor: cfg.cursor,
    lastBoostAt: cfg.lastBoostAt,
  };
}

function getWibDateParts(epochSec) {
  // Indonesia WIB = UTC+7
  const d = new Date((Number(epochSec) + 7 * 3600) * 1000);
  return {
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    dayOfWeek: d.getUTCDay(), // 0=Sun..6=Sat
    dateStr: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`,
  };
}

async function createAndPopulateFlashSale(env, shopId, timeslotId, items = [], autoEnable = true) {
  const createRes = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/create_shop_flash_sale', {
    method: 'POST',
    body: { timeslot_id: Number(timeslotId) },
  });
  if (createRes?.error) {
    return { ok: false, timeslot_id: Number(timeslotId), step: 'create', error: createRes.error, message: createRes.message };
  }
  const flashSaleId = createRes?.response?.flash_sale_id;
  let itemAddRes = null;
  if (flashSaleId && Array.isArray(items) && items.length > 0) {
    const cleanItems = items.map((it) => {
      const entry = {
        item_id: Number(it.item_id),
        purchase_limit: Math.max(0, Number(it.purchase_limit || 0)),
      };
      if (Array.isArray(it.models) && it.models.length > 0) {
        entry.models = it.models.map((m) => ({
          model_id: Number(m.model_id),
          input_promo_price: Number(m.input_promo_price),
          stock: Math.max(1, Number(m.stock || 1)),
        }));
      } else {
        entry.item_input_promo_price = Number(it.item_input_promo_price || 0);
        entry.item_stock = Math.max(1, Number(it.item_stock || 1));
      }
      return entry;
    }).filter((x) => Number.isFinite(x.item_id) && x.item_id > 0);
    if (cleanItems.length > 0) {
      itemAddRes = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/add_shop_flash_sale_items', {
        method: 'POST',
        body: { flash_sale_id: Number(flashSaleId), items: cleanItems },
      });
    }
  }
  let enableRes = null;
  if (flashSaleId && autoEnable && !itemAddRes?.error) {
    enableRes = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/update_shop_flash_sale', {
      method: 'POST',
      body: { flash_sale_id: Number(flashSaleId), status: 1 },
    });
  }
  return {
    ok: !itemAddRes?.error && !enableRes?.error,
    timeslot_id: Number(timeslotId),
    flash_sale_id: flashSaleId,
    item_result: itemAddRes?.response || itemAddRes?.error || null,
    enable_result: enableRes?.response || enableRes?.error || null,
    error: itemAddRes?.error || enableRes?.error || null,
    message: itemAddRes?.message || enableRes?.message || null,
  };
}

async function runRecurringFlashSalesForShop(env, shopId) {
  if (!env.SHOPEE_KV) return { ok: false, created: 0 };
  const key = getRecurringFsKey(env, shopId);
  const rules = safeJsonParse(await env.SHOPEE_KV.get(key).catch(() => null), []);
  if (!Array.isArray(rules) || rules.length === 0) return { ok: true, created: 0 };
  const activeRules = rules.filter((r) => r && r.enabled);
  if (activeRules.length === 0) return { ok: true, created: 0 };

  const nowSec = Math.floor(Date.now() / 1000);
  const endSec = nowSec + 14 * 86400;
  const slotsRes = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/get_time_slot_id', {
    method: 'GET',
    query: { start_time: nowSec + 300, end_time: endSec },
  });
  const slots = slotsRes?.response || [];
  if (!Array.isArray(slots) || slots.length === 0) return { ok: true, created: 0, note: 'no_slots' };

  const existingRes = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/get_shop_flash_sale_list', {
    method: 'GET',
    query: { type: 1, offset: 0, limit: 100 },
  });
  const existingSlots = new Set(
    (existingRes?.response?.flash_sale_list || []).map((fs) => String(fs.timeslot_id)),
  );

  let created = 0;
  for (const rule of activeRules) {
    const startHour = Number(rule.startHour ?? 0);
    const endHour = Number(rule.endHour ?? 23);
    const days = Array.isArray(rule.daysOfWeek) ? rule.daysOfWeek.map(Number) : [0, 1, 2, 3, 4, 5, 6];
    const doneSlots = new Set(Array.isArray(rule.createdSlotIds) ? rule.createdSlotIds.map(String) : []);
    for (const slot of slots) {
      if (created >= 6) break; // safety cap per cron run
      const sid = String(slot.timeslot_id || '');
      if (!sid || existingSlots.has(sid) || doneSlots.has(sid)) continue;
      const wp = getWibDateParts(slot.start_time);
      const hourMatch = startHour <= endHour
        ? (wp.hour >= startHour && wp.hour <= endHour)
        : (wp.hour >= startHour || wp.hour <= endHour);
      if (!days.includes(wp.dayOfWeek) || !hourMatch) continue;
      const res = await createAndPopulateFlashSale(env, shopId, sid, rule.items || [], Boolean(rule.autoEnable !== false));
      if (res.flash_sale_id) {
        created++;
        existingSlots.add(sid);
        doneSlots.add(sid);
        rule.lastRunAt = new Date().toISOString();
      }
    }
    rule.createdSlotIds = Array.from(doneSlots).slice(-120);
  }
  await env.SHOPEE_KV.put(key, JSON.stringify(rules)).catch(() => null);
  return { ok: true, created };
}

// --- Native Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID ES256) on Cloudflare Workers ---
// Zero npm dependencies: runs 24/7 using Web Crypto API & SHOPEE_KV.
const PUSH_VAPID_KV_KEY = 'push:vapid_keys:v1';
const PUSH_SUBS_KV_KEY = 'push:subs:v1';

function bytesToBase64Url(bytes) {
  let binary = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
  const clean = String(str || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function uint32Be(n) {
  return new Uint8Array([
    (n >>> 24) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 8) & 0xff,
    n & 0xff,
  ]);
}

async function hkdfSha256(ikmBytes, saltBytes, infoBytes, lengthBits) {
  const key = await crypto.subtle.importKey('raw', ikmBytes, { name: 'HKDF' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info: infoBytes },
    key,
    lengthBits
  );
  return new Uint8Array(bits);
}

async function getOrCreateVapidKeys(env) {
  const subject = String(env.VAPID_SUBJECT || 'mailto:admin@nextseller.app').trim();
  const envPub = String(env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = String(env.VAPID_PRIVATE_KEY || '').trim();

  if (envPub && envPriv) {
    const pubBytes = base64UrlToBytes(envPub);
    if (pubBytes.length === 65 && pubBytes[0] === 0x04) {
      const x = bytesToBase64Url(pubBytes.slice(1, 33));
      const y = bytesToBase64Url(pubBytes.slice(33, 65));
      const privateJwk = { kty: 'EC', crv: 'P-256', x, y, d: envPriv, ext: true };
      // Quick validation that the JWK imports cleanly for ECDSA P-256 signing
      await crypto.subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
      return { publicKeyB64: envPub, privateJwk, subject, source: 'env' };
    }
  }

  if (!env.SHOPEE_KV) {
    throw new Error('SHOPEE_KV belum terpasang di Cloudflare Worker.');
  }

  const stored = safeJsonParse(await env.SHOPEE_KV.get(PUSH_VAPID_KV_KEY).catch(() => null), null);
  if (stored?.publicKeyB64 && stored?.privateJwk?.d) {
    return {
      publicKeyB64: String(stored.publicKeyB64),
      privateJwk: stored.privateJwk,
      subject,
      source: 'kv',
    };
  }

  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const publicKeyB64 = bytesToBase64Url(rawPub);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  await env.SHOPEE_KV.put(
    PUSH_VAPID_KV_KEY,
    JSON.stringify({ publicKeyB64, privateJwk, createdAt: new Date().toISOString() })
  );
  return { publicKeyB64, privateJwk, subject, source: 'kv' };
}

async function buildVapidAuthHeader(endpoint, vapidKeys) {
  const enc = new TextEncoder();
  const origin = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const headerB64 = bytesToBase64Url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = bytesToBase64Url(enc.encode(JSON.stringify({ aud: origin, exp, sub: vapidKeys.subject })));
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await crypto.subtle.importKey(
    'jwk',
    vapidKeys.privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(signingInput));
  const jwt = `${signingInput}.${bytesToBase64Url(new Uint8Array(sig))}`;
  return `vapid t=${jwt}, k=${vapidKeys.publicKeyB64}`;
}

async function encryptWebPushPayload(payloadString, subscription) {
  const enc = new TextEncoder();
  const uaPubBytes = base64UrlToBytes(subscription?.keys?.p256dh || '');
  const authSecret = base64UrlToBytes(subscription?.keys?.auth || '');
  if (uaPubBytes.length !== 65 || uaPubBytes[0] !== 0x04) {
    throw new Error('Subscription p256dh key tidak valid.');
  }
  if (authSecret.length !== 16) {
    throw new Error('Subscription auth secret tidak valid.');
  }

  const uaPubKey = await crypto.subtle.importKey(
    'raw',
    uaPubBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const asKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const asPubBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPubKey }, asKeyPair.privateKey, 256)
  );

  // RFC 8291 §3.3 & §3.4
  const keyInfo = concatBytes(enc.encode('WebPush: info\0'), uaPubBytes, asPubBytes);
  const ikm = await hkdfSha256(sharedSecret, authSecret, keyInfo, 256);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cekBytes = await hkdfSha256(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 128);
  const nonceBytes = await hkdfSha256(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 96);

  const plainBytes = enc.encode(payloadString);
  const paddedPlain = concatBytes(plainBytes, new Uint8Array([0x02]));
  const cekKey = await crypto.subtle.importKey('raw', cekBytes, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceBytes, tagLength: 128 }, cekKey, paddedPlain)
  );

  // RFC 8188 §2.1 header: salt(16) || rs(4) || idlen(1) || keyid(65) || ciphertext
  return concatBytes(salt, uint32Be(4096), new Uint8Array([asPubBytes.length]), asPubBytes, ciphertext);
}

async function loadPushSubs(env) {
  if (!env.SHOPEE_KV) return [];
  const raw = await env.SHOPEE_KV.get(PUSH_SUBS_KV_KEY).catch(() => null);
  const list = safeJsonParse(raw, []);
  return Array.isArray(list) ? list : [];
}

async function savePushSubs(env, list) {
  if (!env.SHOPEE_KV) return;
  await env.SHOPEE_KV.put(PUSH_SUBS_KV_KEY, JSON.stringify(list.slice(0, 50)));
}

async function sendPushViaWorker(env, payloadObj, uidFilter = '') {
  if (!env.SHOPEE_KV) return { sent: 0, total: 0, removed: 0, failures: [], error: 'SHOPEE_KV belum terpasang.' };
  const allSubs = await loadPushSubs(env);
  if (allSubs.length === 0) return { sent: 0, total: 0, removed: 0, failures: [] };

  const cleanUid = String(uidFilter || '').trim();
  const matched = cleanUid ? allSubs.filter((s) => s.uid === cleanUid) : [];
  const targets = matched.length > 0 ? matched : allSubs;

  const vapidKeys = await getOrCreateVapidKeys(env);
  const safePayload = JSON.stringify({
    title: String(payloadObj?.title || 'NextSeller OMS').slice(0, 120),
    body: String(payloadObj?.body || '').slice(0, 600),
    url: String(payloadObj?.url || '/m/orders').slice(0, 300),
    tag: String(payloadObj?.tag || 'nextseller-event').slice(0, 80),
  });

  let sent = 0;
  const expiredEndpoints = new Set();
  const failures = [];

  await Promise.allSettled(
    targets.map(async (item) => {
      const sub = item?.subscription;
      if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
        if (sub?.endpoint) expiredEndpoints.add(sub.endpoint);
        return;
      }
      try {
        const bodyBytes = await encryptWebPushPayload(safePayload, sub);
        const authHeader = await buildVapidAuthHeader(sub.endpoint, vapidKeys);
        const resp = await fetch(sub.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'aes128gcm',
            'TTL': '86400',
            'Urgency': 'high',
            'Authorization': authHeader,
          },
          body: bodyBytes,
        });
        if (resp.status >= 200 && resp.status < 300) {
          sent++;
        } else if (resp.status === 404 || resp.status === 410) {
          expiredEndpoints.add(sub.endpoint);
        } else {
          const errText = await resp.text().catch(() => '');
          failures.push({ status: resp.status, error: errText.slice(0, 160) });
        }
      } catch (err) {
        failures.push({ status: 0, error: String(err?.message || err).slice(0, 160) });
      }
    })
  );

  if (expiredEndpoints.size > 0) {
    const nextSubs = allSubs.filter((s) => !expiredEndpoints.has(s?.subscription?.endpoint));
    await savePushSubs(env, nextSubs).catch(() => null);
  }

  return { sent, total: targets.length, removed: expiredEndpoints.size, failures };
}

async function notifyPushRelay(env, title, body, urlPath = '/m/orders', tag = 'shopee-event') {
  try {
    await sendPushViaWorker(env, { title, body, url: urlPath, tag });
  } catch {}
  // Optional legacy relay fallback if PUSH_RELAY_URL is still configured
  const relayUrl = String(env.PUSH_RELAY_URL || '').trim().replace(/\/+$/, '');
  if (!relayUrl) return;
  try {
    await fetch(`${relayUrl}/api/push/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, body, url: urlPath, tag }),
    });
  } catch {}
}

async function getAutoArrangeConfig(env) {
  const fallbackEnabled = env.AUTO_ARRANGE_ENABLED !== 'false';
  const fallbackMethod = env.DEFAULT_SHIPPING_METHOD === 'dropoff' ? 'dropoff' : 'pickup';
  const fallbackDatePref = env.PICKUP_DATE_PREF === 'nearest' ? 'nearest' : 'farthest';
  const fallbackTimePref = env.PICKUP_TIME_PREF === 'nearest' ? 'nearest' : 'farthest';
  if (!env.SHOPEE_KV) {
    return {
      enabled: fallbackEnabled,
      defaultMethod: fallbackMethod,
      pickupDatePref: fallbackDatePref,
      pickupTimePref: fallbackTimePref,
    };
  }
  const raw = await env.SHOPEE_KV.get(getAutoArrangeConfigKey(env)).catch(() => null);
  const parsed = safeJsonParse(raw, null);
  if (!parsed || typeof parsed !== 'object') {
    return {
      enabled: fallbackEnabled,
      defaultMethod: fallbackMethod,
      pickupDatePref: fallbackDatePref,
      pickupTimePref: fallbackTimePref,
    };
  }
  return {
    enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : fallbackEnabled,
    defaultMethod: parsed.defaultMethod === 'dropoff' ? 'dropoff' : (parsed.defaultMethod === 'pickup' ? 'pickup' : fallbackMethod),
    pickupDatePref: parsed.pickupDatePref === 'nearest' ? 'nearest' : (parsed.pickupDatePref === 'farthest' ? 'farthest' : fallbackDatePref),
    pickupTimePref: parsed.pickupTimePref === 'nearest' ? 'nearest' : (parsed.pickupTimePref === 'farthest' ? 'farthest' : fallbackTimePref),
    updatedAt: parsed.updatedAt || '',
  };
}

function pickPreferredPickupAddress(addressList) {
  if (!Array.isArray(addressList) || addressList.length === 0) return null;
  const flagged = addressList.find(
    (a) => Array.isArray(a?.address_flag) && a.address_flag.includes('pickup_address')
  );
  return flagged || addressList[0];
}

function extractSlotDateValue(slot, idx) {
  const rawDate = Number(slot?.date || 0);
  if (rawDate > 0) {
    const sec = rawDate > 1e12 ? Math.floor(rawDate / 1000) : rawDate;
    // Group by calendar day in WIB (UTC+7) so slots on the same day always match
    return Math.floor((sec + 7 * 3600) / 86400);
  }
  const rawStart = Number(slot?.start_time || 0);
  if (rawStart > 1e9) {
    const sec = rawStart > 1e12 ? Math.floor(rawStart / 1000) : rawStart;
    return Math.floor((sec + 7 * 3600) / 86400);
  }
  const txt = String(slot?.time_text || '');
  const isoMatch = txt.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    return Number(isoMatch[1]) * 10000 + Number(isoMatch[2]) * 100 + Number(isoMatch[3]);
  }
  const dmyMatch = txt.match(/(\d{1,2})[-/](\d{1,2})(?:[-/](\d{2,4}))?/);
  if (dmyMatch) {
    const yr = dmyMatch[3] ? Number(dmyMatch[3].length === 2 ? `20${dmyMatch[3]}` : dmyMatch[3]) : 2000;
    return yr * 10000 + Number(dmyMatch[2]) * 100 + Number(dmyMatch[1]);
  }
  return idx;
}

function extractSlotTimeBounds(slot, idx) {
  const txt = String(slot?.time_text || '');
  const matches = Array.from(txt.matchAll(/\b(\d{1,2})[:.](\d{2})\b/g)).map(
    (m) => Number(m[1]) * 60 + Number(m[2])
  );
  if (matches.length > 0) {
    return {
      startMin: matches[0],
      endMin: matches[matches.length - 1],
      idx,
    };
  }
  const s = Number(slot?.start_time || 0);
  const e = Number(slot?.end_time || 0);
  if (s > 0 || e > 0) {
    const toMinOfDay = (ts) => {
      if (!ts) return 0;
      const sec = ts > 1e12 ? Math.floor(ts / 1000) : ts;
      return Math.floor(((sec + 7 * 3600) % 86400) / 60);
    };
    const startMin = s > 0 ? toMinOfDay(s) : toMinOfDay(e);
    const endMin = e > 0 ? toMinOfDay(e) : startMin;
    return { startMin, endMin, idx };
  }
  return { startMin: idx, endMin: idx, idx };
}

function selectPickupSlot(timeSlotList, datePref = 'farthest', timePref = 'farthest') {
  if (!Array.isArray(timeSlotList) || timeSlotList.length === 0) return null;
  const enriched = timeSlotList.map((slot, idx) => ({
    slot,
    idx,
    dateVal: extractSlotDateValue(slot, idx),
    time: extractSlotTimeBounds(slot, idx),
  }));

  const targetDateVal = datePref === 'nearest'
    ? Math.min(...enriched.map((x) => x.dateVal))
    : Math.max(...enriched.map((x) => x.dateVal));

  const sameDateSlots = enriched.filter((x) => x.dateVal === targetDateVal);
  const candidates = sameDateSlots.length > 0 ? sameDateSlots : enriched;

  candidates.sort((a, b) => {
    if (timePref === 'nearest') {
      if (a.time.startMin !== b.time.startMin) return a.time.startMin - b.time.startMin;
      if (a.time.endMin !== b.time.endMin) return a.time.endMin - b.time.endMin;
      return a.idx - b.idx;
    }
    if (b.time.endMin !== a.time.endMin) return b.time.endMin - a.time.endMin;
    if (b.time.startMin !== a.time.startMin) return b.time.startMin - a.time.startMin;
    return b.idx - a.idx;
  });

  return candidates[0]?.slot || timeSlotList[0];
}

async function shopeeFetchRaw(env, apiPath, { method = 'GET', accessToken = '', shopId = '', query = null, body = null } = {}) {
  const host = getShopeeHost(env);
  const { timestamp, sign, partnerId } = await signShopeeRequest(env, apiPath, accessToken, shopId);

  const params = new URLSearchParams({
    partner_id: partnerId,
    timestamp: String(timestamp),
    sign,
  });
  if (accessToken) params.set('access_token', accessToken);
  if (shopId) params.set('shop_id', String(shopId));
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
    }
  }

  const url = `${host}${apiPath}?${params.toString()}`;
  const resp = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  const buffer = await resp.arrayBuffer();
  return { resp, contentType, buffer };
}

async function shopeeFetch(env, apiPath, options = {}) {
  const { resp, buffer } = await shopeeFetchRaw(env, apiPath, options);
  const text = new TextDecoder().decode(buffer);
  const parsed = safeJsonParse(text, null);
  if (parsed && typeof parsed === 'object') return parsed;
  return {
    error: `http_${resp.status}`,
    message: text ? text.slice(0, 200) : `Shopee HTTP ${resp.status}`,
  };
}

async function refreshShopToken(env, shopId, saved) {
  if (!saved?.refresh_token || !env.SHOPEE_KV) return null;
  const refreshed = await shopeeFetch(env, '/api/v2/auth/access_token/get', {
    method: 'POST',
    body: {
      refresh_token: saved.refresh_token,
      shop_id: Number(shopId),
      partner_id: Number(String(env.SHOPEE_PARTNER_ID || '').trim()),
    },
  });
  if (refreshed?.access_token) {
    const nextData = {
      ...saved,
      ...refreshed,
      shop_id: Number(shopId),
      saved_at: new Date().toISOString(),
    };
    await env.SHOPEE_KV.put(getTokenKey(env, shopId), JSON.stringify(nextData));
    await registerConnectedShopId(env, shopId);
    return nextData;
  }
  return { error: refreshed?.error || 'refresh_failed', message: refreshed?.message || 'Gagal refresh token' };
}

async function autoArrangeOrder(
  env,
  shopId,
  orderSn,
  preferredOverride = null,
  { skipTracking = false, pickupDatePref = null, pickupTimePref = null } = {}
) {
  if (!env.SHOPEE_KV) {
    return { arranged: false, skipped: true, reason: 'SHOPEE_KV binding not configured yet' };
  }
  const tokenRaw = await env.SHOPEE_KV.get(getTokenKey(env, shopId));
  if (!tokenRaw) {
    return { arranged: false, skipped: true, reason: `No OAuth token stored for shop ${shopId} (${env.SHOPEE_ENV || 'sandbox'})` };
  }
  let tokenData = safeJsonParse(tokenRaw, null);
  if (!tokenData?.access_token) {
    return { arranged: false, skipped: true, reason: `Invalid OAuth token stored for shop ${shopId}` };
  }
  let accessToken = tokenData.access_token;

  // 1. Fetch shipping parameter (valid pickup addresses & time slots, or dropoff support)
  let paramResp = await shopeeFetch(env, '/api/v2/logistics/get_shipping_parameter', {
    method: 'GET',
    accessToken,
    shopId,
    query: { order_sn: orderSn },
  });

  if (paramResp?.error && /token|auth/i.test(String(paramResp.error)) && tokenData.refresh_token) {
    const refreshed = await refreshShopToken(env, shopId, tokenData);
    if (refreshed?.access_token) {
      tokenData = refreshed;
      accessToken = refreshed.access_token;
      paramResp = await shopeeFetch(env, '/api/v2/logistics/get_shipping_parameter', {
        method: 'GET',
        accessToken,
        shopId,
        query: { order_sn: orderSn },
      });
    }
  }

  if (paramResp?.error) {
    return {
      arranged: false,
      step: 'get_shipping_parameter',
      reason: paramResp.message || paramResp.error,
      shopee_response: paramResp,
    };
  }

  const resolvedDatePref = pickupDatePref === 'nearest' ? 'nearest' : 'farthest';
  const resolvedTimePref = pickupTimePref === 'nearest' ? 'nearest' : 'farthest';

  const preferredMethod = preferredOverride === 'dropoff'
    ? 'dropoff'
    : preferredOverride === 'pickup'
      ? 'pickup'
      : (env.DEFAULT_SHIPPING_METHOD === 'dropoff' ? 'dropoff' : 'pickup');

  const info = paramResp?.response || {};
  const shipBody = { order_sn: orderSn };

  if (preferredMethod === 'pickup' && info.pickup?.address_list?.length) {
    const addr = pickPreferredPickupAddress(info.pickup.address_list);
    const slot = selectPickupSlot(addr?.time_slot_list, resolvedDatePref, resolvedTimePref);
    shipBody.pickup = {
      address_id: addr.address_id,
      ...(slot?.pickup_time_id ? { pickup_time_id: slot.pickup_time_id } : {}),
    };
  } else if (preferredMethod === 'dropoff' && info.dropoff) {
    const branchId = info.dropoff?.branch_list?.[0]?.branch_id;
    shipBody.dropoff = branchId ? { branch_id: branchId } : {};
  } else if (info.pickup?.address_list?.length) {
    const addr = pickPreferredPickupAddress(info.pickup.address_list);
    const slot = selectPickupSlot(addr?.time_slot_list, resolvedDatePref, resolvedTimePref);
    shipBody.pickup = {
      address_id: addr.address_id,
      ...(slot?.pickup_time_id ? { pickup_time_id: slot.pickup_time_id } : {}),
    };
  } else if (info.dropoff) {
    const branchId = info.dropoff?.branch_list?.[0]?.branch_id;
    shipBody.dropoff = branchId ? { branch_id: branchId } : {};
  } else {
    shipBody.dropoff = {};
  }

  // 2. Call ship_order immediately
  const shipRes = await shopeeFetch(env, '/api/v2/logistics/ship_order', {
    method: 'POST',
    accessToken,
    shopId,
    body: shipBody,
  });

  let trackingNumber = '';
  if (!shipRes.error && !skipTracking) {
    const trRes = await shopeeFetch(env, '/api/v2/logistics/get_tracking_number', {
      method: 'GET',
      accessToken,
      shopId,
      query: { order_sn: orderSn },
    }).catch(() => null);
    trackingNumber = trRes?.response?.tracking_number || '';
  }

  return {
    arranged: !shipRes.error,
    method: shipBody.pickup ? 'pickup' : 'dropoff',
    tracking_number: trackingNumber,
    request: shipBody,
    shopee_response: shipRes,
  };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return jsonResponse({ ok: true });
    }

    try {
    const url = new URL(request.url);

    if (url.pathname === '/api/health') {
      const autoCfg = await getAutoArrangeConfig(env);
      return jsonResponse({
        ok: true,
        runtime: 'cloudflare-workers',
        env: env.SHOPEE_ENV || 'sandbox',
        autoArrange: autoCfg.enabled,
        defaultShippingMethod: autoCfg.defaultMethod,
        pickupDatePref: autoCfg.pickupDatePref,
        pickupTimePref: autoCfg.pickupTimePref,
        r2Bound: Boolean(env.LABELS_R2),
        webhookUrl: `${url.origin}/api/shopee/webhook`,
        cron: '* * * * *',
        timestamp: new Date().toISOString(),
      });
    }

    // --- Cloudflare R2 Shipping Label Endpoints ---
    if (url.pathname === '/api/r2/label-get' && request.method === 'POST') {
      if (!env.LABELS_R2) {
        return jsonResponse({ ok: false, bound: false, error: 'LABELS_R2 belum di-bind di Worker.' }, 404);
      }
      const body = await request.json().catch(() => ({}));
      const orderSn = String(body.orderSn || body.order_sn || '').trim();
      let shopId = String(body.shopId || body.shop_id || '').trim();
      const docType = normalizeR2DocType(body.documentType || body.docType);
      if (!isValidR2OrderSn(orderSn)) {
        return jsonResponse({ ok: false, error: 'orderSn tidak valid.' }, 400);
      }
      if (!shopId && env.SHOPEE_KV) {
        const shopIds = await getConnectedShopIds(env);
        shopId = shopIds[0] || '';
      }
      const hit = await getLabelPdfFromR2(env, shopId, orderSn, docType);
      if (!hit) {
        return new Response(JSON.stringify({ ok: false, bound: true, found: false }), {
          status: 404,
          headers: {
            'Content-Type': 'application/json',
            'X-R2-Bound': '1',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Expose-Headers': 'X-R2-Bound, X-Label-Source, X-Shopee-Doc-Type',
          },
        });
      }
      return new Response(hit.buffer, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="resi-${orderSn}.pdf"`,
          'X-R2-Bound': '1',
          'X-Label-Source': 'cloudflare-r2',
          'X-Shopee-Doc-Type': hit.docType,
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Expose-Headers': 'X-R2-Bound, X-Label-Source, X-Shopee-Doc-Type',
        },
      });
    }

    if (url.pathname === '/api/r2/label-status' && request.method === 'POST') {
      if (!env.LABELS_R2) {
        return jsonResponse({ ok: true, bound: false, cached: {}, cachedAny: {} });
      }
      const body = await request.json().catch(() => ({}));
      const shopId = String(body.shopId || body.shop_id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || '0';
      const docType = normalizeR2DocType(body.documentType || body.docType);
      const tag = env.SHOPEE_ENV === 'production' ? 'prod' : 'sandbox';
      const prefix = `labels/${tag}/${shopId}/`;
      const cached = {};
      const cachedAny = {};
      let cursor = undefined;
      for (let page = 0; page < 5; page++) {
        const listed = await env.LABELS_R2.list({ prefix, limit: 1000, cursor }).catch(() => null);
        if (!listed) break;
        for (const obj of (listed.objects || [])) {
          const parts = String(obj.key || '').split('/');
          const dt = parts[3] || '';
          const file = parts[4] || '';
          const sn = file.replace(/\.pdf$/i, '');
          if (!sn || !isValidR2OrderSn(sn)) continue;
          if (!cachedAny[sn] || dt === docType) cachedAny[sn] = dt;
          if (dt === docType) cached[sn] = true;
        }
        if (!listed.truncated || !listed.cursor) break;
        cursor = listed.cursor;
      }
      return jsonResponse({ ok: true, bound: true, cached, cachedAny, count: Object.keys(cachedAny).length });
    }

    if (url.pathname === '/api/r2/label-delete' && request.method === 'POST') {
      if (!env.LABELS_R2) {
        return jsonResponse({ ok: true, bound: false, deleted: 0 });
      }
      const body = await request.json().catch(() => ({}));
      const shopId = String(body.shopId || body.shop_id || '').trim();
      const rawSns = Array.isArray(body.orderSns) ? body.orderSns.slice(0, 50) : (body.orderSn ? [body.orderSn] : []);
      let deleted = 0;
      await Promise.all(rawSns.map(async (rawSn) => {
        const sn = String(rawSn || '').trim();
        if (!isValidR2OrderSn(sn)) return;
        deleted += await deleteOrderLabelsFromR2(env, shopId, sn);
      }));
      return jsonResponse({ ok: true, bound: true, deleted });
    }

    if (url.pathname === '/api/r2/list' && request.method === 'GET') {
      if (!env.LABELS_R2) {
        return jsonResponse({ ok: true, bound: false, count: 0, byDocType: {}, sample: [], lastBackfill: null });
      }
      const tag = env.SHOPEE_ENV === 'production' ? 'prod' : 'sandbox';
      const [listed, r2Status, lastStatusRaw] = await Promise.all([
        env.LABELS_R2.list({ prefix: `labels/${tag}/`, limit: 500 }).catch(() => null),
        r2ReadJson(env, '_meta/r2_cron_last_status.json', null),
        env.SHOPEE_KV ? env.SHOPEE_KV.get('r2_cron_last_status').catch(() => null) : Promise.resolve(null),
      ]);
      const objs = listed?.objects || [];
      const byDocType = {};
      for (const o of objs) {
        const parts = String(o.key || '').split('/');
        const dt = parts[3] || 'unknown';
        byDocType[dt] = (byDocType[dt] || 0) + 1;
      }
      return jsonResponse({
        ok: true,
        bound: true,
        count: objs.length,
        truncated: Boolean(listed?.truncated),
        byDocType,
        lastBackfill: r2Status || safeJsonParse(lastStatusRaw, null),
        sample: objs.slice(0, 15).map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded })),
      });
    }

    if (url.pathname === '/api/r2/backfill' && (request.method === 'POST' || request.method === 'GET')) {
      if (!env.LABELS_R2 || !env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'LABELS_R2 atau SHOPEE_KV belum terpasang.' }, 400);
      }
      const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
      const requestedShop = String(body.shopId || url.searchParams.get('shopId') || '').trim();
      const preferredDocType = normalizeR2DocType(body.documentType || body.docType || url.searchParams.get('documentType') || 'THERMAL_AIR_WAYBILL');
      const shopIds = requestedShop ? [requestedShop] : await getConnectedShopIds(env);
      const results = [];
      let bfSubLeft = 42;
      for (const sid of shopIds.slice(0, 2)) {
        if (bfSubLeft < 10) break;
        bfSubLeft--;
        const raw = await env.SHOPEE_KV.get(getTokenKey(env, sid)).catch(() => null);
        const saved = safeJsonParse(raw, null);
        if (!saved?.access_token) continue;
        const budget = Math.min(36, bfSubLeft - 2);
        const r = await runBatchR2BackfillForShop(env, String(saved.shop_id || sid), saved.access_token, {
          preferredDocType,
          maxDownloads: 10,
          maxInspect: 25,
          subrequestsLeft: budget,
          forceWriteStatus: true,
        });
        if (typeof r?.subrequestsRemaining === 'number') {
          bfSubLeft = Math.max(0, bfSubLeft - Math.max(0, budget - r.subrequestsRemaining));
        } else {
          bfSubLeft = Math.max(0, bfSubLeft - budget);
        }
        results.push(r);
      }
      return jsonResponse({ ok: true, results });
    }

    if (url.pathname === '/api/shopee/auto-arrange-config') {
      if (request.method === 'GET') {
        const autoCfg = await getAutoArrangeConfig(env);
        return jsonResponse({ ok: true, ...autoCfg });
      }
      if (request.method === 'POST') {
        if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
        const body = await request.json().catch(() => ({}));
        const current = await getAutoArrangeConfig(env);
        const nextCfg = {
          enabled: typeof body.enabled === 'boolean' ? body.enabled : current.enabled,
          defaultMethod: body.defaultMethod === 'dropoff' ? 'dropoff' : (body.defaultMethod === 'pickup' ? 'pickup' : current.defaultMethod),
          pickupDatePref: body.pickupDatePref === 'nearest' ? 'nearest' : (body.pickupDatePref === 'farthest' ? 'farthest' : current.pickupDatePref),
          pickupTimePref: body.pickupTimePref === 'nearest' ? 'nearest' : (body.pickupTimePref === 'farthest' ? 'farthest' : current.pickupTimePref),
          updatedAt: new Date().toISOString(),
        };
        await env.SHOPEE_KV.put(getAutoArrangeConfigKey(env), JSON.stringify(nextCfg));
        return jsonResponse({ ok: true, ...nextCfg });
      }
    }

    // 1. Shopee OAuth Authorization URL generator (add ?open=1 to redirect immediately)
    if (url.pathname === '/api/shopee/auth-url' && request.method === 'GET') {
      const apiPath = '/api/v2/shop/auth_partner';
      const uid = (url.searchParams.get('uid') || '').trim();
      const returnTo = (url.searchParams.get('return_to') || '').trim();
      const cbParams = new URLSearchParams();
      if (uid) cbParams.set('uid', uid);
      if (returnTo && /^https?:\/\//i.test(returnTo)) cbParams.set('return_to', returnTo);
      const redirectUrl = `${url.origin}/api/shopee/callback${cbParams.toString() ? `?${cbParams.toString()}` : ''}`;
      const { timestamp, sign, partnerId } = await signShopeeRequest(env, apiPath);
      const authUrl = `${getShopeeHost(env)}${apiPath}?partner_id=${partnerId}&timestamp=${timestamp}&sign=${sign}&redirect=${encodeURIComponent(redirectUrl)}`;
      if (url.searchParams.get('open') === '1') {
        return Response.redirect(authUrl, 302);
      }
      return jsonResponse({ authUrl, redirectUrl, timestamp });
    }

    // 2. Shopee OAuth Callback -> Exchange code, fetch Shop Info automatically, save to KV, redirect cleanly
    if (url.pathname === '/api/shopee/callback' && request.method === 'GET') {
      const code = url.searchParams.get('code');
      const shopId = url.searchParams.get('shop_id');
      const uid = (url.searchParams.get('uid') || '').trim();
      const returnTo = (url.searchParams.get('return_to') || '').trim();
      if (!code || !shopId) {
        return jsonResponse({ error: 'Missing code or shop_id' }, 400);
      }
      const tokenRes = await shopeeFetch(env, '/api/v2/auth/token/get', {
        method: 'POST',
        body: {
          code,
          shop_id: Number(shopId),
          partner_id: Number(String(env.SHOPEE_PARTNER_ID || '').trim()),
        },
      });

      let shopName = '';
      let region = 'ID';
      if (tokenRes.access_token) {
        const infoRes = await shopeeFetch(env, '/api/v2/shop/get_shop_info', {
          method: 'GET',
          accessToken: tokenRes.access_token,
          shopId,
        }).catch(() => null);
        shopName = String(infoRes?.response?.shop_name || infoRes?.shop_name || '').trim();
        region = String(infoRes?.response?.region || infoRes?.region || 'ID').trim() || 'ID';
      }

      if (env.SHOPEE_KV && tokenRes.access_token) {
        try {
          await env.SHOPEE_KV.put(getTokenKey(env, shopId), JSON.stringify({
            ...tokenRes,
            shop_id: Number(shopId),
            shop_name: shopName,
            region,
            owner_uid: uid,
            shopee_env: env.SHOPEE_ENV || 'sandbox',
            saved_at: new Date().toISOString(),
          }));
          await registerConnectedShopId(env, shopId);
          if (uid) await registerOwnerShopId(env, uid, shopId);
        } catch (kvErr) {
          const msg = String(kvErr?.message || kvErr || '');
          if (/limit exceeded/i.test(msg)) {
            return jsonResponse({
              ok: false,
              error: 'Batas tulis Cloudflare KV gratis (1.000/hari) sudah habis untuk hari ini. Kuota otomatis reset pukul 00:00 UTC (07:00 WIB), lalu silakan ulangi otorisasi toko.',
              detail: msg,
            }, 429);
          }
          throw kvErr;
        }
      }

      if (tokenRes.access_token && returnTo && /^https?:\/\//i.test(returnTo) && url.searchParams.get('format') !== 'json') {
        const cleanBase = returnTo.split('#')[0].split('?')[0].replace(/\/(home|orders|setting|integration|service)\/?$/i, '') + '/setting';
        const qp = new URLSearchParams({
          shopee_connected: '1',
          shop_id: String(shopId),
          shop_name: shopName,
          region,
        });
        return Response.redirect(`${cleanBase}?${qp.toString()}`, 302);
      }

      if (url.searchParams.get('format') !== 'json') {
        const statusHtml = tokenRes.access_token
          ? `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Shopee Terhubung</title></head><body style="font-family:Inter,Arial,sans-serif;background:#F3F4F6;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"><div style="background:#fff;padding:28px 32px;border-radius:10px;border:1px solid #E5E7EB;max-width:440px;text-align:center;"><h2 style="margin:0 0 8px;color:#059669;">Toko Shopee Berhasil Terhubung</h2><p style="margin:0 0 14px;color:#374151;font-size:14px;"><strong>${shopName || `Shop #${shopId}`}</strong> (Shop ID: ${shopId} · ${region})</p><p style="margin:0;color:#6B7280;font-size:13px;">Silakan tutup tab ini dan kembali ke NextSeller, toko Anda sudah otomatis tersinkron.</p></div></body></html>`
          : `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Gagal Otorisasi Shopee</title></head><body style="font-family:Inter,Arial,sans-serif;background:#F3F4F6;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"><div style="background:#fff;padding:28px 32px;border-radius:10px;border:1px solid #E5E7EB;max-width:440px;text-align:center;"><h2 style="margin:0 0 8px;color:#DC2626;">Otorisasi Shopee Gagal</h2><p style="margin:0;color:#374151;font-size:13px;">${tokenRes.message || tokenRes.error || 'Terjadi kesalahan saat menukar token.'}</p></div></body></html>`;
        return new Response(statusHtml, {
          status: tokenRes.access_token ? 200 : 400,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      return jsonResponse({
        ok: Boolean(tokenRes.access_token),
        env: env.SHOPEE_ENV || 'sandbox',
        shop_id: shopId,
        shop_name: shopName,
        region,
        token_saved: Boolean(tokenRes.access_token),
        error: tokenRes.error || '',
        message: tokenRes.message || '',
      }, tokenRes.access_token ? 200 : 400);
    }

    // 3. Shopee Push Webhook Receiver (24/7 Sub-Second Auto-Arrange)
    if (url.pathname === '/api/shopee/webhook' && request.method === 'POST') {
      const rawBody = await request.text();
      const authHeader = (request.headers.get('Authorization') || '').trim().toLowerCase();

      const candidateKeys = [
        String(env.SHOPEE_PUSH_PARTNER_KEY || '').trim(),
        String(env.SHOPEE_PARTNER_KEY || '').trim(),
      ].filter(Boolean);

      if (candidateKeys.length > 0 && authHeader) {
        const candidateMessages = [
          `${url.href}|${rawBody}`,
          `https://${url.host}${url.pathname}${url.search}|${rawBody}`,
          `${url.origin}${url.pathname}|${rawBody}`,
        ];
        let signatureValid = false;
        for (const k of candidateKeys) {
          for (const msg of candidateMessages) {
            const expected = await hmacSha256Hex(k, msg);
            if (authHeader === expected) {
              signatureValid = true;
              break;
            }
          }
          if (signatureValid) break;
        }
        if (!signatureValid) {
          if (env.SHOPEE_KV) {
            const errRecord = {
              id: `wh_err_${Date.now()}`,
              receivedAt: new Date().toISOString(),
              code: 'signature_mismatch',
              data: { rawPreview: rawBody.slice(0, 120) },
              autoArrangeResult: { arranged: false, reason: 'Invalid webhook signature (cek SHOPEE_PUSH_PARTNER_KEY)' },
            };
            const saveErrPromise = appendRecentEvents(env, errRecord, 50).catch(() => null);
            if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(saveErrPromise);
          }
          return jsonResponse({ error: 'Invalid webhook signature' }, 401);
        }
      }

      const payload = safeJsonParse(rawBody || '{}', null);
      if (!payload || typeof payload !== 'object') {
        return jsonResponse({ error: 'Invalid JSON payload' }, 400);
      }

      const orderSn = payload.data?.ordersn || payload.data?.order_sn;
      const orderStatus = String(payload.data?.status || '').toUpperCase();
      const shopId = payload.shop_id ? String(payload.shop_id) : '';

      const eventRecord = {
        id: `wh_${Date.now()}`,
        receivedAt: new Date().toISOString(),
        code: payload.code,
        shop_id: payload.shop_id,
        data: payload.data,
        autoArrangeResult: null,
      };

      // code 3 = ORDER_STATUS_UPDATE (auto-pack, auto-cache PDF in R2 on PROCESSED, auto-delete on SHIPPED/CANCELLED)
      const autoCfg = await getAutoArrangeConfig(env);
      if (Number(payload.code) === 3 && orderSn) {
        let targetShopId = shopId;
        if (!targetShopId && env.SHOPEE_KV) {
          const shopIds = await getConnectedShopIds(env);
          targetShopId = shopIds[0] || '';
        }
        if (targetShopId) {
          if (autoCfg.enabled && orderStatus === 'READY_TO_SHIP') {
            eventRecord.autoArrangeResult = await autoArrangeOrder(
              env,
              targetShopId,
              orderSn,
              autoCfg.defaultMethod,
              {
                skipTracking: true,
                pickupDatePref: autoCfg.pickupDatePref,
                pickupTimePref: autoCfg.pickupTimePref,
              }
            );
            if (env.LABELS_R2 && eventRecord.autoArrangeResult?.arranged && ctx && typeof ctx.waitUntil === 'function') {
              ctx.waitUntil(
                ensureOrderLabelCachedInR2(env, targetShopId, orderSn, 'THERMAL_AIR_WAYBILL').catch(() => null)
              );
            }
          } else if (env.LABELS_R2 && orderStatus === 'PROCESSED' && ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(
              ensureOrderLabelCachedInR2(env, targetShopId, orderSn, 'THERMAL_AIR_WAYBILL').catch(() => null)
            );
          } else if (env.LABELS_R2 && (orderStatus === 'SHIPPED' || orderStatus === 'CANCELLED') && ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(
              deleteOrderLabelsFromR2(env, targetShopId, orderSn).catch(() => null)
            );
          }
        }
      }

      if (env.SHOPEE_KV || env.LABELS_R2) {
        const saveEventPromise = (async () => {
          await appendRecentEvents(env, eventRecord, 50);
          // Also archive Shopee Webchat Push events (code 10 = webchat_push, or chat payload)
          const chatPayload = payload.data?.content?.conversation_id
            ? payload.data.content
            : (payload.data?.message?.conversation_id
              ? payload.data.message
              : (payload.data?.conversation_id ? payload.data : null));
          if (Number(payload.code) === 10 || Number(payload.code) === 11 || chatPayload) {
            const chatRaw = await env.SHOPEE_KV.get('recent_chat_events');
            const chatList = safeJsonParse(chatRaw, []);
            chatList.unshift(eventRecord);
            if (chatList.length > 40) chatList.length = 40;
            await env.SHOPEE_KV.put('recent_chat_events', JSON.stringify(chatList));

            if (chatPayload && chatPayload.conversation_id) {
              const inboxRaw = await env.SHOPEE_KV.get('chat_inbox:v1');
              const inbox = safeJsonParse(inboxRaw, {});
              const cShopId = String(chatPayload.shop_id || shopId || '').trim();
              const convId = String(chatPayload.conversation_id);
              const convKey = `${cShopId}:${convId}`;
              const existingConv = inbox[convKey] || {
                conversation_id: convId,
                shop_id: cShopId,
                shop_name: cShopId ? `Shopee #${cShopId}` : 'Shopee',
                to_id: 0,
                to_name: '',
                unread_count: 0,
                messages: [],
              };
              const fromShopId = Number(chatPayload.from_shop_id || 0);
              const isSellerMsg = Boolean(
                (cShopId && fromShopId > 0 && String(fromShopId) === cShopId) ||
                (cShopId && String(chatPayload.from_id || '') === cShopId) ||
                (existingConv.to_id && Number(chatPayload.from_id || 0) > 0 && String(chatPayload.from_id) !== String(existingConv.to_id))
              );
              const buyerId = Number(isSellerMsg ? (chatPayload.to_id || existingConv.to_id || 0) : (chatPayload.from_id || existingConv.to_id || 0));
              const buyerName = String(
                isSellerMsg
                  ? (chatPayload.to_user_name || existingConv.to_name || `Pembeli ${buyerId || ''}`)
                  : (chatPayload.from_user_name || existingConv.to_name || `Pembeli ${buyerId || ''}`)
              ).trim();
              const msgTs = normalizeChatEpochSec(chatPayload.created_timestamp || payload.timestamp) || Math.floor(Date.now() / 1000);
              const msgType = String(chatPayload.message_type || 'text');
              const msgText = chatPayload.content?.text || chatPayload.text || chatPayload.message?.text || (msgType !== 'text' ? `[${msgType}]` : '[Pesan Shopee]');

              if (buyerId) existingConv.to_id = buyerId;
              if (buyerName) existingConv.to_name = buyerName;
              existingConv.latest_message_type = msgType;
              existingConv.latest_message_content = { text: msgText };
              existingConv.last_message_timestamp = msgTs;
              existingConv.source = 'webchat_push';
              if (!isSellerMsg) existingConv.unread_count = Number(existingConv.unread_count || 0) + 1;

              const msgs = Array.isArray(existingConv.messages) ? existingConv.messages : [];
              const newMsg = {
                message_id: String(chatPayload.message_id || `push_${msgTs}`),
                from_id: chatPayload.from_id,
                to_id: chatPayload.to_id,
                isSeller: isSellerMsg,
                source_type: isSellerMsg ? 'seller' : 'buyer',
                message_type: msgType,
                content: chatPayload.content || { text: msgText },
                created_timestamp: msgTs,
              };
              if (!msgs.some((m) => String(m.message_id) === newMsg.message_id)) {
                msgs.push(newMsg);
                if (msgs.length > 40) msgs.splice(0, msgs.length - 40);
              }
              existingConv.messages = msgs;
              inbox[convKey] = existingConv;

              // Keep max 50 most recent conversations in KV
              const entries = Object.entries(inbox)
                .sort((a, b) => Number(b[1]?.last_message_timestamp || 0) - Number(a[1]?.last_message_timestamp || 0))
                .slice(0, 50);
              await env.SHOPEE_KV.put('chat_inbox:v1', JSON.stringify(Object.fromEntries(entries)));

              // 24/7 AI Auto-Reply (runs inside ctx.waitUntil after buyer message is persisted)
              await maybeAutoReplyShopeeChat(env, {
                shopId: cShopId,
                convId,
                convKey,
                buyerId,
                buyerName,
                msgId: newMsg.message_id,
                msgType,
                msgText,
                isSellerMsg,
              }).catch(() => null);
            }
          }

          // Instant cache update for order_status_push (code 3) so IN_CANCEL / CANCELLED / status changes reflect immediately
          if (Number(payload.code) === 3 && shopId && orderSn && orderStatus) {
            const validStatuses = new Set([
              'UNPAID', 'READY_TO_SHIP', 'PROCESSED', 'RETRY_SHIP',
              'SHIPPED', 'TO_CONFIRM_RECEIVE', 'COMPLETED', 'IN_CANCEL',
              'CANCELLED', 'TO_RETURN', 'INVOICE_PENDING',
            ]);
            if (validStatuses.has(orderStatus)) {
              const cKey = getOrdersCacheKey(env, shopId);
              const rawC = await env.SHOPEE_KV.get(cKey).catch(() => null);
              const parsedC = safeJsonParse(rawC, null);
              if (parsedC && Array.isArray(parsedC.orders)) {
                let touched = false;
                for (const co of parsedC.orders) {
                  if (co?.order_sn === orderSn) {
                    co.order_status = orderStatus;
                    co.in_cancel = orderStatus === 'IN_CANCEL';
                    touched = true;
                  }
                }
                if (touched) {
                  await env.SHOPEE_KV.put(cKey, JSON.stringify(parsedC)).catch(() => null);
                }
              }
            }
          }

          // Instant cache update for return_updates_push (code 29)
          if (Number(payload.code) === 29 && shopId && payload.data?.order_sn) {
            const retOrderSn = String(payload.data.order_sn).trim();
            const retSn = String(payload.data.return_sn || '').trim();
            const retStatus = String(payload.data.status || '').toUpperCase();
            if (retOrderSn && retStatus && retStatus !== 'CANCELLED') {
              const cKey = getOrdersCacheKey(env, shopId);
              const rawC = await env.SHOPEE_KV.get(cKey).catch(() => null);
              const parsedC = safeJsonParse(rawC, null);
              if (parsedC && Array.isArray(parsedC.orders)) {
                let touched = false;
                for (const co of parsedC.orders) {
                  if (co?.order_sn === retOrderSn) {
                    co.order_status = 'TO_RETURN';
                    if (retSn) co.return_sn = retSn;
                    co.return_status = retStatus;
                    touched = true;
                  }
                }
                if (touched) {
                  await env.SHOPEE_KV.put(cKey, JSON.stringify(parsedC)).catch(() => null);
                }
              }
            }
          }
          // Send background push notification relay if configured in Worker env
          if (Number(payload.code) === 3 && orderSn) {
            await notifyPushRelay(
              env,
              `Pesanan Shopee ${orderStatus || 'Update'}`,
              `Order #${orderSn} diperbarui${eventRecord.autoArrangeResult?.arranged ? ' (Auto-Pack aktif)' : ''}.`,
              '/m/orders',
              `order-${orderSn}`,
            );
          } else if (Number(payload.code) === 10 || String(payload.msg_type || '').toLowerCase().includes('chat')) {
            const msgTxt = String(payload.data?.content?.text || payload.data?.text || 'Pesan baru dari pembeli').slice(0, 120);
            await notifyPushRelay(env, 'Chat Baru Shopee', msgTxt, '/m/chat', `chat-${shopId || 'all'}`);
          } else if (Number(payload.code) === 29) {
            await notifyPushRelay(env, 'Retur / Pengembalian Shopee', `Order #${payload.data?.order_sn || '-'} ada update retur.`, '/m/orders', `retur-${payload.data?.order_sn || 'x'}`);
          }
        })().catch(() => null);
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(saveEventPromise);
        } else {
          await saveEventPromise;
        }
      }

      return jsonResponse({ status: 'received', event: eventRecord });
    }

    // 3b. Inspect or Activate Shopee App Push Config (v2.push.get_app_push_config / set_app_push_config)
    if (url.pathname === '/api/shopee/push-config' && request.method === 'GET') {
      const res = await shopeeFetch(env, '/api/v2/push/get_app_push_config', { method: 'GET' });
      return jsonResponse({
        ok: !res.error,
        env: env.SHOPEE_ENV || 'sandbox',
        webhookUrl: `${url.origin}/api/shopee/webhook`,
        shopee_response: res,
      });
    }

    if (url.pathname === '/api/shopee/push-config' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const callbackUrl = String(body.callback_url || `${url.origin}/api/shopee/webhook`).trim();
      const pushOn = Array.isArray(body.set_push_config_on) && body.set_push_config_on.length
        ? body.set_push_config_on
        : [1, 2, 3, 4, 10, 15, 29, 30, 50];
      const reqPayload = {
        callback_url: callbackUrl,
        set_push_config_on: pushOn,
      };
      if (Array.isArray(body.set_push_config_off) && body.set_push_config_off.length) {
        reqPayload.set_push_config_off = body.set_push_config_off;
      }
      const res = await shopeeFetch(env, '/api/v2/push/set_app_push_config', {
        method: 'POST',
        body: reqPayload,
      });
      return jsonResponse({
        ok: !res.error,
        env: env.SHOPEE_ENV || 'sandbox',
        callback_url: callbackUrl,
        set_push_config_on: pushOn,
        shopee_response: res,
      });
    }

    // 4. Recent webhook events
    if (url.pathname === '/api/shopee/events' && request.method === 'GET') {
      const events = await readRecentEvents(env);
      return jsonResponse({ events });
    }

    // 4a. Cross-device To Pickup status overrides (stored in R2 _meta/, 0 KV writes, 0 Firestore quota)
    if (url.pathname === '/api/orders/to-pickup') {
      if (request.method === 'GET') {
        const st = await readToPickupOverrides(env);
        return jsonResponse({
          ok: true,
          storage: env.LABELS_R2 ? 'r2' : (env.SHOPEE_KV ? 'kv' : 'none'),
          orderSns: st.orderSns,
          updatedAt: st.updatedAt,
        });
      }
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const nowSec = Math.floor(Date.now() / 1000);
        let nextMap = {};
        if (Array.isArray(body.replace)) {
          for (const rawSn of body.replace) {
            const sn = String(rawSn || '').trim();
            if (isValidR2OrderSn(sn)) nextMap[sn] = nowSec;
          }
        } else {
          const current = await readToPickupOverrides(env);
          nextMap = { ...current.items };
          if (Array.isArray(body.add)) {
            for (const rawSn of body.add) {
              const sn = String(rawSn || '').trim();
              if (isValidR2OrderSn(sn)) nextMap[sn] = nowSec;
            }
          }
          if (Array.isArray(body.remove)) {
            for (const rawSn of body.remove) {
              const sn = String(rawSn || '').trim();
              if (sn) delete nextMap[sn];
            }
          }
        }
        const saved = await writeToPickupOverrides(env, nextMap);
        if (!saved.ok) {
          return jsonResponse({ ok: false, error: saved.error || 'save_failed' }, 500);
        }
        return jsonResponse({
          ok: true,
          storage: saved.storage,
          orderSns: saved.orderSns,
          updatedAt: saved.updatedAt,
        });
      }
    }

    // 4b. Fetch orders from connected Shopee shops in KV (supports fast incremental delta sync + KV cache)
    if (url.pathname === '/api/shopee/orders' && (request.method === 'GET' || request.method === 'POST')) {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ error: 'SHOPEE_KV belum terpasang di Worker.', orders: [], events: [] }, 200);
      }
      const postBody = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
      const targetShop = String(postBody.shop_id || url.searchParams.get('shop_id') || '').trim();
      const autoCfg = await getAutoArrangeConfig(env);
      const autoPackFlag = postBody.auto_pack ?? url.searchParams.get('auto_pack');
      const shouldAutoPack = autoPackFlag === '1' || autoPackFlag === true ? autoCfg.enabled : false;
      const includeEvents = (postBody.include_events ?? url.searchParams.get('include_events')) !== '0' && postBody.include_events !== false;
      const daysParam = Math.min(90, Math.max(1, Number(postBody.days || url.searchParams.get('days') || 30) || 30));
      const sinceParam = Math.max(0, Number(postBody.since ?? url.searchParams.get('since') ?? 0) || 0);
      const forceFull = postBody.full === true || postBody.full === '1' || url.searchParams.get('full') === '1';
      const verifySnsRaw = postBody.verify_sns || null;
      const activeSnsRaw = postBody.active_sns || null;
      const skipTrackingRaw = postBody.skip_tracking ?? url.searchParams.get('skip_tracking') ?? '';
      const skipTrackingSet = new Set(
        Array.isArray(skipTrackingRaw)
          ? skipTrackingRaw.map((s) => String(s).trim()).filter(Boolean)
          : String(skipTrackingRaw).split(',').map((s) => s.trim()).filter(Boolean)
      );

      const shopIds = await getConnectedShopIds(env, targetShop);
      const nowSec = Math.floor(Date.now() / 1000);
      const maxDeltaWindowSec = 14 * 86400;
      const oldestSec = nowSec - daysParam * 86400;
      const chunkSpanSec = 15 * 86400;
      const fullWindows = [];
      for (let wEnd = nowSec; wEnd > oldestSec && fullWindows.length < 4; wEnd -= chunkSpanSec) {
        const wStart = Math.max(oldestSec, wEnd - chunkSpanSec);
        fullWindows.push({ time_from: wStart, time_to: wEnd });
      }

      const fetchedOrders = [];
      const autoPackResults = [];
      const activeShops = [];
      const errors = [];
      let subrequestBudget = 42;
      let allShopsIncrementalForClient = shopIds.length > 0 && !forceFull && sinceParam > (nowSec - maxDeltaWindowSec);
      let usedWorkerCache = false;
      const kvWritePromises = [];

      for (let shopIdx = 0; shopIdx < shopIds.length; shopIdx++) {
        const shopId = shopIds[shopIdx];
        const remainingShops = shopIds.length - shopIdx;
        const allocatedForShop = remainingShops > 1
          ? Math.max(8, Math.floor(subrequestBudget / remainingShops))
          : subrequestBudget;
        const savedBudgetAfterShop = Math.max(0, subrequestBudget - allocatedForShop);
        subrequestBudget = allocatedForShop;
        try {
        const cacheKey = getOrdersCacheKey(env, shopId);
        const [rawTok, rawCache] = await Promise.all([
          env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null),
          env.SHOPEE_KV.get(cacheKey).catch(() => null),
        ]);
        if (!rawTok) continue;
        let tok = safeJsonParse(rawTok, null);
        if (!tok?.access_token) continue;
        activeShops.push(shopId);

        const cacheObj = safeJsonParse(rawCache, null);
        const cachedOrders = Array.isArray(cacheObj?.orders) ? cacheObj.orders : [];
        const cachedBySn = new Map();
        for (const co of cachedOrders) {
          if (co?.order_sn) cachedBySn.set(co.order_sn, co);
        }
        if (subrequestBudget <= 4) {
          allShopsIncrementalForClient = false;
          if (cachedOrders.length > 0) {
            usedWorkerCache = true;
            for (const co of cachedOrders) fetchedOrders.push(co);
          }
          continue;
        }

        if (!tok.shop_name && subrequestBudget > 6) {
          subrequestBudget--;
          const infoRes = await shopeeFetch(env, '/api/v2/shop/get_shop_info', {
            method: 'GET',
            accessToken: tok.access_token,
            shopId,
          }).catch(() => null);
          const fetchedName = String(infoRes?.response?.shop_name || infoRes?.shop_name || '').trim();
          const fetchedRegion = String(infoRes?.response?.region || infoRes?.region || tok.region || 'ID').trim() || 'ID';
          if (fetchedName) {
            tok = { ...tok, shop_name: fetchedName, region: fetchedRegion };
            kvWritePromises.push(env.SHOPEE_KV.put(getTokenKey(env, shopId), JSON.stringify(tok)).catch(() => null));
          }
        }
        if (targetShop) {
          const cachedRaw = await env.SHOPEE_KV.get(getShopsIndexKey(env)).catch(() => null);
          const cachedList = safeJsonParse(cachedRaw, []);
          if (!Array.isArray(cachedList) || !cachedList.includes(shopId)) {
            await registerConnectedShopId(env, shopId);
          }
        }

        const canClientDelta = !forceFull && sinceParam > (nowSec - maxDeltaWindowSec);
        const canCacheDelta = !forceFull && cachedOrders.length > 0 && Number(cacheObj?.lastSyncSec || 0) > (nowSec - maxDeltaWindowSec);
        const useDeltaMode = canClientDelta || canCacheDelta;

        const deltaSinceSec = canClientDelta
          ? Math.max(sinceParam - 120, nowSec - maxDeltaWindowSec)
          : Math.max(Number(cacheObj?.lastSyncSec || 0) - 120, nowSec - maxDeltaWindowSec);

        const snSeen = new Set();
        const snList = [];
        const liveActiveQueueSet = new Set();
        const liveInCancelSet = new Set();
        let shopAuthFailed = false;
        let activeQueueAuthoritative = true;

        // Helper for calling get_order_list with automatic token refresh
        const fetchOrderListWithRefresh = async (query) => {
          subrequestBudget--;
          let listRes = await shopeeFetch(env, '/api/v2/order/get_order_list', {
            method: 'GET',
            accessToken: tok.access_token,
            shopId,
            query,
          });
          if (listRes.error && /token|auth/i.test(String(listRes.error)) && tok.refresh_token && subrequestBudget > 3) {
            subrequestBudget--;
            const refreshed = await refreshShopToken(env, shopId, tok);
            if (refreshed?.access_token) {
              tok = refreshed;
              subrequestBudget--;
              listRes = await shopeeFetch(env, '/api/v2/order/get_order_list', {
                method: 'GET',
                accessToken: tok.access_token,
                shopId,
                query,
              });
            } else {
              errors.push({
                shop_id: shopId,
                step: 'refresh_token',
                error: refreshed?.error || listRes.error,
                message: `${refreshed?.message || listRes.message} — Silakan otorisasi ulang lewat /api/shopee/auth-url?open=1`,
              });
              shopAuthFailed = true;
              return null;
            }
          }
          return listRes;
        };

        // Step A: Authoritative live active queues on Shopee (READY_TO_SHIP, PROCESSED, IN_CANCEL)
        // Ensures Worker & clients immediately detect orders that left active queues (preventing 91 vs 37 mismatch).
        const activeStatuses = ['READY_TO_SHIP', 'PROCESSED', 'IN_CANCEL'];
        for (const activeSt of activeStatuses) {
          if (shopAuthFailed || subrequestBudget <= 6) {
            activeQueueAuthoritative = false;
            break;
          }
          let cursor = '';
          let pageGuard = 0;
          do {
            if (subrequestBudget <= 6 || pageGuard >= 5) {
              activeQueueAuthoritative = false;
              break;
            }
            pageGuard++;
            const listRes = await fetchOrderListWithRefresh({
              time_range_field: 'update_time',
              time_from: nowSec - maxDeltaWindowSec,
              time_to: nowSec,
              page_size: 100,
              order_status: activeSt,
              ...(cursor ? { cursor } : {}),
            });
            if (!listRes) break;
            if (listRes.error) {
              activeQueueAuthoritative = false;
              errors.push({ shop_id: shopId, step: 'get_order_list_active', order_status: activeSt, error: listRes.error, message: listRes.message });
              break;
            }
            const pageOrders = listRes.response?.order_list || [];
            for (const o of pageOrders) {
              const sn = o?.order_sn;
              if (sn) {
                liveActiveQueueSet.add(sn);
                if (activeSt === 'IN_CANCEL') liveInCancelSet.add(sn);
                const cachedOrd = cachedBySn.get(sn);
                const cachedSt = String(cachedOrd?.order_status || '').toUpperCase();
                const shouldFetchDetail = (
                  activeSt === 'IN_CANCEL' ||
                  forceFull ||
                  !cachedOrd ||
                  cachedOrd.message_to_seller === undefined ||
                  !useDeltaMode ||
                  cachedSt !== activeSt
                );
                if (!snSeen.has(sn) && shouldFetchDetail && snList.length < 750) {
                  snSeen.add(sn);
                  snList.push(sn);
                }
              }
            }
            const hasMore = Boolean(listRes.response?.more);
            const nextCursor = String(listRes.response?.next_cursor || '').trim();
            if (hasMore && pageGuard >= 5) activeQueueAuthoritative = false;
            cursor = hasMore && nextCursor ? nextCursor : '';
          } while (cursor);
        }

        if (shopAuthFailed) continue;

        // Step A2: Sync Shopee Returns (/api/v2/returns/get_return_list) so Retur Order tab stays accurate
        const returnInfoMap = new Map();
        const returnWindows = [
          { create_time_from: nowSec - maxDeltaWindowSec, create_time_to: nowSec },
        ];
        if (forceFull && daysParam > 15 && subrequestBudget > 10) {
          returnWindows.push({ create_time_from: nowSec - 28 * 86400, create_time_to: nowSec - maxDeltaWindowSec });
        }
        for (const rWin of returnWindows) {
          if (shopAuthFailed || subrequestBudget <= 6) break;
          for (let rPage = 0; rPage < 3 && subrequestBudget > 6; rPage++) {
            subrequestBudget--;
            let retRes = await shopeeFetch(env, '/api/v2/returns/get_return_list', {
              method: 'GET',
              accessToken: tok.access_token,
              shopId,
              query: {
                page_no: rPage,
                page_size: 100,
                create_time_from: rWin.create_time_from,
                create_time_to: rWin.create_time_to,
              },
            }).catch(() => null);
            if (retRes?.error && /token|auth/i.test(String(retRes.error)) && tok.refresh_token && subrequestBudget > 3) {
              subrequestBudget--;
              const refreshed = await refreshShopToken(env, shopId, tok);
              if (refreshed?.access_token) {
                tok = refreshed;
                subrequestBudget--;
                retRes = await shopeeFetch(env, '/api/v2/returns/get_return_list', {
                  method: 'GET',
                  accessToken: tok.access_token,
                  shopId,
                  query: {
                    page_no: rPage,
                    page_size: 100,
                    create_time_from: rWin.create_time_from,
                    create_time_to: rWin.create_time_to,
                  },
                }).catch(() => null);
              }
            }
            if (!retRes || retRes.error) {
              if (retRes?.error && !/not_support|permission|scope/i.test(String(retRes.error))) {
                errors.push({ shop_id: shopId, step: 'get_return_list', error: retRes.error, message: retRes.message });
              }
              break;
            }
            const retList = retRes.response?.return || retRes.response?.return_list || [];
            for (const r of retList) {
              const rOrderSn = String(r?.order_sn || '').trim();
              if (!rOrderSn) continue;
              const rStatus = String(r?.status || r?.return_status || '').toUpperCase();
              const rSn = String(r?.return_sn || '').trim();
              const rReason = String(r?.reason || r?.text_reason || '').trim();
              returnInfoMap.set(rOrderSn, {
                return_sn: rSn,
                return_status: rStatus,
                return_reason: rReason,
              });
              const shouldQueueReturn = forceFull || !cachedBySn.has(rOrderSn) || (rStatus !== 'CANCELLED' && cachedBySn.get(rOrderSn)?.order_status !== 'TO_RETURN');
              if (shouldQueueReturn && !snSeen.has(rOrderSn) && snList.length < 750) {
                snSeen.add(rOrderSn);
                snList.push(rOrderSn);
              }
            }
            if (!retRes.response?.more) break;
          }
        }

        // Step B: Reconcile any cached/client active orders missing from Shopee's live active queue
        // MUST be queued before delta/historical backfill so stale orders always get refreshed cleanly.
        const rawShopActive = activeSnsRaw && typeof activeSnsRaw === 'object' && !Array.isArray(activeSnsRaw)
          ? (activeSnsRaw[shopId] || [])
          : (Array.isArray(activeSnsRaw) ? activeSnsRaw : []);
        const rawShopVerify = verifySnsRaw && typeof verifySnsRaw === 'object' && !Array.isArray(verifySnsRaw)
          ? (verifySnsRaw[shopId] || [])
          : (Array.isArray(verifySnsRaw) ? verifySnsRaw : []);

        if (activeQueueAuthoritative) {
          for (const co of cachedOrders) {
            if (
              co?.order_sn &&
              ['READY_TO_SHIP', 'PROCESSED', 'IN_CANCEL', 'RETRY_SHIP'].includes(String(co.order_status || '').toUpperCase()) &&
              !liveActiveQueueSet.has(co.order_sn) &&
              !snSeen.has(co.order_sn) &&
              snList.length < 750
            ) {
              snSeen.add(co.order_sn);
              snList.push(co.order_sn);
            }
          }
          for (const aSnRaw of rawShopActive) {
            const aSn = String(aSnRaw || '').trim();
            if (aSn && !liveActiveQueueSet.has(aSn) && !snSeen.has(aSn) && snList.length < 750) {
              snSeen.add(aSn);
              snList.push(aSn);
            }
          }
        }
        for (const vSnRaw of rawShopVerify) {
          const vSn = String(vSnRaw || '').trim();
          if (vSn && !snSeen.has(vSn) && snList.length < 750) {
            snSeen.add(vSn);
            snList.push(vSn);
          }
        }

        // Step C: Incremental update_time delta (and historical create_time windows on forceFull)
        const windows = useDeltaMode
          ? [{ time_from: deltaSinceSec, time_to: nowSec, time_range_field: 'update_time' }]
          : [
              { time_from: nowSec - maxDeltaWindowSec, time_to: nowSec, time_range_field: 'update_time' },
              ...fullWindows.map((w) => ({ ...w, time_range_field: 'create_time' })),
            ];

        if (!canClientDelta) {
          allShopsIncrementalForClient = false;
        }

        // Reserve enough budget for get_order_detail calls for already-queued priority SNs
        const reservedDetailCalls = Math.ceil(snList.length / 50) + 1;
        for (const win of windows) {
          if (shopAuthFailed || subrequestBudget <= reservedDetailCalls + 2 || snList.length >= 750) break;
          let cursor = '';
          let pageGuard = 0;
          do {
            if (subrequestBudget <= reservedDetailCalls + 2 || pageGuard >= 8 || snList.length >= 750) break;
            pageGuard++;
            const listRes = await fetchOrderListWithRefresh({
              time_range_field: win.time_range_field,
              time_from: win.time_from,
              time_to: win.time_to,
              page_size: 100,
              ...(cursor ? { cursor } : {}),
            });
            if (!listRes) break;
            if (listRes.error) {
              errors.push({ shop_id: shopId, step: 'get_order_list', error: listRes.error, message: listRes.message });
              break;
            }
            const pageOrders = listRes.response?.order_list || [];
            for (const o of pageOrders) {
              const sn = o?.order_sn;
              if (sn && !snSeen.has(sn) && snList.length < 750) {
                snSeen.add(sn);
                snList.push(sn);
              }
            }
            const hasMore = Boolean(listRes.response?.more);
            const nextCursor = String(listRes.response?.next_cursor || '').trim();
            cursor = hasMore && nextCursor ? nextCursor : '';
          } while (cursor);
        }

        if (shopAuthFailed) continue;

        const orderDetails = [];
        if (snList.length > 0) {
          const detailBatches = [];
          for (let i = 0; i < snList.length && subrequestBudget > 0; i += 50) {
            subrequestBudget--;
            detailBatches.push(snList.slice(i, i + 50));
          }

          for (let b = 0; b < detailBatches.length; b += 3) {
            const group = detailBatches.slice(b, b + 3);
            const groupResults = await Promise.all(
              group.map((batchSns) =>
                shopeeFetch(env, '/api/v2/order/get_order_detail', {
                  method: 'GET',
                  accessToken: tok.access_token,
                  shopId,
                  query: {
                    order_sn_list: batchSns.join(','),
                    response_optional_fields: 'buyer_user_id,buyer_username,recipient_address,estimated_shipping_fee,actual_shipping_fee,message_to_seller,note,cancel_by,cancel_reason,buyer_cancel_reason,item_list,pay_time,payment_method,shipping_carrier,total_amount,package_list',
                  },
                }).catch((e) => ({ error: 'detail_fetch_error', message: e?.message || 'Detail fetch failed' }))
              )
            );
            for (const detailRes of groupResults) {
              if (detailRes.error) {
                errors.push({ shop_id: shopId, step: 'get_order_detail', error: detailRes.error, message: detailRes.message });
                continue;
              }
              for (const d of (detailRes.response?.order_list || [])) orderDetails.push(d);
            }
          }
        }

        const trackingMap = new Map();
        const statusOverrideMap = new Map();

        // Pre-populate known tracking numbers from Worker KV cache
        for (const ord of orderDetails) {
          const cachedOrd = cachedBySn.get(ord.order_sn);
          if (cachedOrd?.tracking_number) {
            trackingMap.set(ord.order_sn, cachedOrd.tracking_number);
          }
        }

        // Also check cached READY_TO_SHIP orders when auto-pack is active
        if (shouldAutoPack && subrequestBudget > 4) {
          const detailBySn = new Set(orderDetails.map((o) => o.order_sn));
          const extraCachedReady = cachedOrders.filter(
            (co) => co.order_status === 'READY_TO_SHIP' && liveActiveQueueSet.has(co.order_sn) && !detailBySn.has(co.order_sn)
          ).slice(0, 4);
          for (const co of extraCachedReady) {
            orderDetails.push(co);
          }

          const readyToPack = orderDetails.filter((o) => o.order_status === 'READY_TO_SHIP').slice(0, 6);
          for (let p = 0; p < readyToPack.length && subrequestBudget > 4; p += 3) {
            const group = readyToPack.slice(p, p + 3);
            subrequestBudget -= group.length * 2;
            const packGroup = await Promise.all(
              group.map(async (ord) => {
                const packRes = await autoArrangeOrder(env, shopId, ord.order_sn, autoCfg.defaultMethod, {
                  pickupDatePref: autoCfg.pickupDatePref,
                  pickupTimePref: autoCfg.pickupTimePref,
                }).catch((e) => ({
                  arranged: false,
                  reason: e?.message || 'auto_pack_error',
                }));
                return { ord, packRes };
              })
            );
            for (const { ord, packRes } of packGroup) {
              autoPackResults.push({ shop_id: shopId, order_sn: ord.order_sn, ...packRes });
              if (packRes.arranged) {
                statusOverrideMap.set(ord.order_sn, 'PROCESSED');
                if (packRes.tracking_number) trackingMap.set(ord.order_sn, packRes.tracking_number);
              } else {
                errors.push({
                  shop_id: shopId,
                  step: 'auto_pack',
                  order_sn: ord.order_sn,
                  error: packRes.shopee_response?.error || packRes.step || 'auto_pack_failed',
                  message: packRes.shopee_response?.message || packRes.reason || 'Gagal auto-pack',
                });
              }
            }
          }
        }

        const needTrackingOrders = orderDetails.filter((ord) => {
          const st = statusOverrideMap.get(ord.order_sn) || ord.order_status;
          return (
            !trackingMap.has(ord.order_sn) &&
            !skipTrackingSet.has(ord.order_sn) &&
            (st === 'PROCESSED' || st === 'SHIPPED' || st === 'TO_CONFIRM_RECEIVE')
          );
        }).slice(0, Math.min(8, Math.max(0, subrequestBudget - 1)));

        for (let t = 0; t < needTrackingOrders.length && subrequestBudget > 1; t += 4) {
          const group = needTrackingOrders.slice(t, t + 4);
          subrequestBudget -= group.length;
          const trGroup = await Promise.all(
            group.map(async (ord) => {
              const trRes = await shopeeFetch(env, '/api/v2/logistics/get_tracking_number', {
                method: 'GET',
                accessToken: tok.access_token,
                shopId,
                query: { order_sn: ord.order_sn },
              }).catch(() => null);
              return { order_sn: ord.order_sn, tracking: trRes?.response?.tracking_number || '' };
            })
          );
          for (const item of trGroup) {
            if (item.tracking) trackingMap.set(item.order_sn, item.tracking);
          }
        }

        const shopDeltaOrders = [];
        for (const ord of orderDetails) {
          const cachedMeta = cachedBySn.get(ord.order_sn);
          const retMeta = returnInfoMap.get(ord.order_sn) || (
            cachedMeta?.return_status && cachedMeta.return_status !== 'CANCELLED'
              ? { return_sn: cachedMeta.return_sn || '', return_status: cachedMeta.return_status, return_reason: cachedMeta.return_reason || '' }
              : null
          );
          const rawDetailStatus = String(ord.order_status || '').toUpperCase();
          let orderStatus = statusOverrideMap.get(ord.order_sn) || rawDetailStatus;
          if (liveInCancelSet.has(ord.order_sn) && !['CANCELLED', 'COMPLETED', 'TO_RETURN'].includes(orderStatus)) {
            orderStatus = 'IN_CANCEL';
          }
          if (!statusOverrideMap.has(ord.order_sn) && retMeta && retMeta.return_status !== 'CANCELLED') {
            orderStatus = 'TO_RETURN';
          }
          const formatted = {
            shop_id: shopId,
            shop_name: tok.shop_name || '',
            region: tok.region || 'ID',
            package_number: ord.package_list?.[0]?.package_number || ord.package_number || '',
            tracking_number: trackingMap.get(ord.order_sn) || ord.tracking_number || '',
            ...(retMeta ? retMeta : {}),
            ...ord,
            message_to_seller: String(ord.message_to_seller || '').trim(),
            note: String(ord.note || '').trim(),
            order_status: orderStatus,
            in_cancel: orderStatus === 'IN_CANCEL',
          };
          shopDeltaOrders.push(formatted);
        }

        // Update KV orders_cache cleanly
        let mergedShopOrders = shopDeltaOrders;
        if (useDeltaMode && cachedOrders.length > 0) {
          const mergedMap = new Map(cachedBySn);
          for (const dOrd of shopDeltaOrders) {
            mergedMap.set(dOrd.order_sn, dOrd);
          }
          mergedShopOrders = Array.from(mergedMap.values())
            .sort((a, b) => Number(b.create_time || 0) - Number(a.create_time || 0))
            .slice(0, 800);
        } else {
          mergedShopOrders = shopDeltaOrders
            .sort((a, b) => Number(b.create_time || 0) - Number(a.create_time || 0))
            .slice(0, 800);
        }

        if (!useDeltaMode || shopDeltaOrders.length > 0) {
          kvWritePromises.push(
            env.SHOPEE_KV.put(
              cacheKey,
              JSON.stringify({ lastSyncSec: nowSec, orders: mergedShopOrders })
            ).catch(() => null)
          );
        }

        if (canClientDelta) {
          for (const dOrd of shopDeltaOrders) fetchedOrders.push(dOrd);
        } else {
          if (canCacheDelta) usedWorkerCache = true;
          for (const mOrd of mergedShopOrders) fetchedOrders.push(mOrd);
        }
        } finally {
          subrequestBudget = savedBudgetAfterShop + Math.max(0, subrequestBudget);
        }
      }

      if (kvWritePromises.length > 0) {
        const writeTask = Promise.all(kvWritePromises);
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(writeTask);
        else await writeTask;
      }

      const [events, toPickupState] = await Promise.all([
        includeEvents ? readRecentEvents(env) : Promise.resolve([]),
        readToPickupOverrides(env).catch(() => ({ orderSns: [], updatedAt: '' })),
      ]);
      return jsonResponse({
        ok: true,
        incremental: allShopsIncrementalForClient,
        cached_from_worker: usedWorkerCache,
        last_sync_sec: nowSec,
        auto_arrange_enabled: autoCfg.enabled,
        default_shipping_method: autoCfg.defaultMethod,
        connected_shops: activeShops.length ? activeShops : shopIds,
        orders: fetchedOrders,
        to_pickup_sns: Array.isArray(toPickupState?.orderSns) ? toPickupState.orderSns : [],
        to_pickup_updated_at: toPickupState?.updatedAt || '',
        auto_pack_results: autoPackResults,
        events,
        errors,
      });
    }

    // 4b2. List authorized Shopee shops (with shop_name & region from get_shop_info)
    if (url.pathname === '/api/shopee/shops' && request.method === 'GET') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, shops: [], error: 'SHOPEE_KV belum terpasang di Worker.' }, 200);
      }
      const uid = (url.searchParams.get('uid') || '').trim();
      const forceRefresh = url.searchParams.get('refresh') === '1';
      let shopIds = [];
      if (uid) {
        const ownerRaw = await env.SHOPEE_KV.get(getOwnerShopsKey(env, uid)).catch(() => null);
        const ownerList = safeJsonParse(ownerRaw, null);
        if (Array.isArray(ownerList)) shopIds = ownerList.map((id) => String(id).trim()).filter(Boolean);
        const allConnected = await getConnectedShopIds(env);
        for (const cid of allConnected) {
          if (shopIds.includes(cid)) continue;
          const rawC = await env.SHOPEE_KV.get(getTokenKey(env, cid)).catch(() => null);
          const tokC = safeJsonParse(rawC, null);
          if (tokC?.access_token && (!tokC.owner_uid || tokC.owner_uid === uid)) {
            shopIds.push(cid);
            await registerOwnerShopId(env, uid, cid);
          }
        }
      } else {
        shopIds = await getConnectedShopIds(env);
      }

      const shops = [];
      for (const shopId of shopIds) {
        const rawTok = await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null);
        const tok = safeJsonParse(rawTok, null);
        if (!tok?.access_token) continue;
        let shopName = String(tok.shop_name || '').trim();
        let region = String(tok.region || 'ID').trim() || 'ID';
        if (!shopName || forceRefresh) {
          const infoRes = await shopeeFetch(env, '/api/v2/shop/get_shop_info', {
            method: 'GET',
            accessToken: tok.access_token,
            shopId,
          }).catch(() => null);
          const fetchedName = String(infoRes?.response?.shop_name || infoRes?.shop_name || '').trim();
          const fetchedRegion = String(infoRes?.response?.region || infoRes?.region || region).trim() || 'ID';
          if (fetchedName) {
            shopName = fetchedName;
            region = fetchedRegion;
            await env.SHOPEE_KV.put(getTokenKey(env, shopId), JSON.stringify({
              ...tok,
              shop_name: shopName,
              region,
            })).catch(() => null);
          }
        }
        shops.push({
          marketplace: 'Shopee',
          shop_id: String(shopId),
          shop_name: shopName || `Shopee #${shopId}`,
          region,
          status: 'Connected',
          shopee_env: tok.shopee_env || env.SHOPEE_ENV || 'sandbox',
          saved_at: tok.saved_at || '',
        });
      }
      return jsonResponse({ ok: true, env: env.SHOPEE_ENV || 'sandbox', shops });
    }

    // 4b3. Disconnect a connected Shopee shop
    if (url.pathname === '/api/shopee/disconnect-shop' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      const shopId = String(body.shopId || body.shop_id || '').trim();
      const uid = String(body.uid || '').trim();
      if (!shopId) return jsonResponse({ ok: false, error: 'shopId wajib diisi.' }, 400);

      await env.SHOPEE_KV.delete(getTokenKey(env, shopId)).catch(() => null);
      const idxKey = getShopsIndexKey(env);
      const existingIdx = safeJsonParse(await env.SHOPEE_KV.get(idxKey).catch(() => null), []);
      if (Array.isArray(existingIdx)) {
        await env.SHOPEE_KV.put(idxKey, JSON.stringify(existingIdx.filter((id) => String(id) !== shopId))).catch(() => null);
      }
      if (uid) {
        const ownerKey = getOwnerShopsKey(env, uid);
        const ownerIdx = safeJsonParse(await env.SHOPEE_KV.get(ownerKey).catch(() => null), []);
        if (Array.isArray(ownerIdx)) {
          await env.SHOPEE_KV.put(ownerKey, JSON.stringify(ownerIdx.filter((id) => String(id) !== shopId))).catch(() => null);
        }
      }
      return jsonResponse({ ok: true, shop_id: shopId, disconnected: true });
    }

    // 4b4. Official Shopee Shipping Document PDF (matches Shopee Seller Center label 100%)
    if (url.pathname === '/api/shopee/shipping-document' && request.method === 'POST') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Worker.' }, 400);
      }
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      const rawOrdersInput = Array.isArray(body.orderList) && body.orderList.length
        ? body.orderList
        : (body.orderSn || body.order_sn ? [{ order_sn: body.orderSn || body.order_sn, package_number: body.packageNumber || body.package_number || '', tracking_number: body.trackingNumber || body.tracking_number || '' }] : []);
      if (!rawOrdersInput.length) {
        return jsonResponse({ ok: false, error: 'orderList atau orderSn wajib diisi.' }, 400);
      }
      if (!shopId) {
        const shopIds = await getConnectedShopIds(env);
        shopId = shopIds[0] || '';
      }
      if (!shopId) {
        return jsonResponse({ ok: false, error: 'shopId tidak ditemukan di KV.' }, 400);
      }

      // Deduplicate and respect Shopee Open Platform max 50 orders per API call
      const dedupMap = new Map();
      for (const o of rawOrdersInput) {
        const sn = String(o.order_sn || o.orderSn || '').trim();
        if (!sn || dedupMap.has(sn)) continue;
        dedupMap.set(sn, {
          order_sn: sn,
          package_number: String(o.package_number || o.packageNumber || '').trim(),
          tracking_number: String(o.tracking_number || o.trackingNumber || '').trim(),
        });
        if (dedupMap.size >= 50) break;
      }
      const rawOrders = Array.from(dedupMap.values());
      const overflowSns = rawOrdersInput
        .map((o) => String(o.order_sn || o.orderSn || '').trim())
        .filter((sn) => sn && !dedupMap.has(sn));

      // Track subrequests to stay safely within Cloudflare Workers Free plan (50 subrequests/invocation)
      let subrequestsLeft = 46;

      // Read token & cached orders in parallel (2 KV subrequests total)
      subrequestsLeft -= 2;
      const [rawTok, rawCache] = await Promise.all([
        env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null),
        env.SHOPEE_KV.get(getOrdersCacheKey(env, shopId)).catch(() => null),
      ]);
      let tok = safeJsonParse(rawTok, null);
      if (!tok?.access_token) {
        return jsonResponse({ ok: false, error: `Token toko ${shopId} belum tersimpan. Hubungkan toko Shopee terlebih dahulu.` }, 401);
      }

      const ensureFreshToken = async (resObj) => {
        if (subrequestsLeft > 3 && resObj?.error && /token|auth/i.test(String(resObj.error)) && tok.refresh_token) {
          subrequestsLeft--;
          const refreshed = await refreshShopToken(env, shopId, tok);
          if (refreshed?.access_token) {
            tok = refreshed;
            return true;
          }
        }
        return false;
      };

      // Backfill package_number & tracking_number from KV orders_cache first (0 Shopee API calls!)
      const cacheObj = safeJsonParse(rawCache, null);
      const cachedBySn = new Map();
      for (const co of (Array.isArray(cacheObj?.orders) ? cacheObj.orders : [])) {
        if (co?.order_sn) cachedBySn.set(String(co.order_sn), co);
      }
      for (const o of rawOrders) {
        const co = cachedBySn.get(o.order_sn);
        if (!co) continue;
        if (!o.package_number) {
          o.package_number = String(co.package_number || co.package_list?.[0]?.package_number || '').trim();
        }
        if (!o.tracking_number) {
          o.tracking_number = String(co.tracking_number || '').trim();
        }
      }

      // Batch-fetch missing package_number in ONE single get_order_detail call
      const missingPkgSns = rawOrders.filter((o) => !o.package_number).map((o) => o.order_sn);
      if (missingPkgSns.length > 0 && subrequestsLeft > 5) {
        subrequestsLeft--;
        let det = await shopeeFetch(env, '/api/v2/order/get_order_detail', {
          method: 'GET',
          accessToken: tok.access_token,
          shopId,
          query: { order_sn_list: missingPkgSns.slice(0, 50).join(','), response_optional_fields: 'package_list' },
        }).catch(() => null);
        if (await ensureFreshToken(det) && subrequestsLeft > 5) {
          subrequestsLeft--;
          det = await shopeeFetch(env, '/api/v2/order/get_order_detail', {
            method: 'GET',
            accessToken: tok.access_token,
            shopId,
            query: { order_sn_list: missingPkgSns.slice(0, 50).join(','), response_optional_fields: 'package_list' },
          }).catch(() => null);
        }
        const pkgMap = new Map();
        for (const od of (det?.response?.order_list || [])) {
          const pkgNo = String(od.package_list?.[0]?.package_number || '').trim();
          if (od.order_sn && pkgNo) pkgMap.set(od.order_sn, pkgNo);
        }
        for (const o of rawOrders) {
          if (!o.package_number && pkgMap.has(o.order_sn)) o.package_number = pkgMap.get(o.order_sn);
        }
      }

      // Fetch missing tracking_number in PARALLEL while preserving subrequest budget for polling & download
      const maxTrackingLookups = Math.max(0, Math.min(20, subrequestsLeft - 14));
      const missingTrackingOrders = rawOrders.filter((o) => !o.tracking_number).slice(0, maxTrackingLookups);
      if (missingTrackingOrders.length > 0) {
        const concurrency = 6;
        for (let i = 0; i < missingTrackingOrders.length; i += concurrency) {
          const slice = missingTrackingOrders.slice(i, i + concurrency);
          subrequestsLeft -= slice.length;
          await Promise.all(slice.map(async (o) => {
            const trRes = await shopeeFetch(env, '/api/v2/logistics/get_tracking_number', {
              method: 'GET',
              accessToken: tok.access_token,
              shopId,
              query: { order_sn: o.order_sn, ...(o.package_number ? { package_number: o.package_number } : {}) },
            }).catch(() => null);
            const tn = String(trRes?.response?.tracking_number || '').trim();
            if (tn) o.tracking_number = tn;
          }));
        }
      }

      const orderList = rawOrders.map((o) => ({
        order_sn: o.order_sn,
        ...(o.package_number ? { package_number: o.package_number } : {}),
        ...(o.tracking_number ? { tracking_number: o.tracking_number } : {}),
      }));
      const baseRefBySn = new Map();
      const baseOrderRefs = orderList.map((o) => {
        const ref = {
          order_sn: o.order_sn,
          ...(o.package_number ? { package_number: o.package_number } : {}),
        };
        baseRefBySn.set(o.order_sn, ref);
        return ref;
      });
      const orderObjBySn = new Map(orderList.map((o) => [o.order_sn, o]));

      const requireAll = body.requireAll !== false;
      const strictDocType = body.strictDocType !== false;
      const requestedDocType = body.documentType === 'NORMAL_AIR_WAYBILL' ? 'NORMAL_AIR_WAYBILL' : 'THERMAL_AIR_WAYBILL';
      const fallbackDocType = requestedDocType === 'NORMAL_AIR_WAYBILL' ? 'THERMAL_AIR_WAYBILL' : 'NORMAL_AIR_WAYBILL';
      const exposeHeaders = 'X-R2-Bound, X-R2-Saved, X-Shopee-Doc-Type, X-Shopee-Included-Count, X-Shopee-Included-Sns, X-Shopee-Missing-Sns, X-Shopee-Failed-Sns, X-Shopee-Failed-Reasons, X-Shopee-Alt-Doc-Type, X-Shopee-Alt-Doc-Sns';

      const buildPdfResponse = async (buffer, docType, includedSns, missingSns, failedSns, reasonBySn = null, altDocType = '', altDocSns = []) => {
        const cleanInc = Array.from(new Set(includedSns.filter(Boolean)));
        // Await R2 save before responding so Cloudflare Workers never cancels the upload!
        let r2Saved = false;
        if (env.LABELS_R2 && cleanInc.length === 1 && buffer) {
          r2Saved = await storeLabelPdfInR2(env, shopId, cleanInc[0], docType, buffer).catch(() => false);
        }
        const cleanAlt = Array.from(new Set((altDocSns || []).filter((sn) => sn && !cleanInc.includes(sn))));
        const cleanMiss = Array.from(new Set([...missingSns, ...overflowSns].filter((sn) => sn && !cleanInc.includes(sn) && !cleanAlt.includes(sn))));
        const cleanFail = Array.from(new Set(failedSns.filter((sn) => sn && !cleanInc.includes(sn) && !cleanAlt.includes(sn))));
        const reasonsArr = [];
        if (reasonBySn && reasonBySn.size > 0) {
          for (const [sn, msg] of reasonBySn.entries()) {
            if (cleanInc.includes(sn)) continue;
            reasonsArr.push(`${sn}: ${String(msg || '').slice(0, 70)}`);
            if (reasonsArr.length >= 6) break;
          }
        }
        const encodedReasons = reasonsArr.length ? encodeURIComponent(reasonsArr.join(' | ')).slice(0, 1200) : '';
        return new Response(buffer, {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `inline; filename="resi-shopee-${cleanInc[0] || 'label'}.pdf"`,
            'X-R2-Bound': env.LABELS_R2 ? '1' : '0',
            'X-R2-Saved': r2Saved ? '1' : '0',
            'X-Shopee-Doc-Type': docType,
            'X-Shopee-Included-Count': String(cleanInc.length),
            'X-Shopee-Included-Sns': cleanInc.join(','),
            'X-Shopee-Missing-Sns': cleanMiss.join(','),
            'X-Shopee-Failed-Sns': cleanFail.join(','),
            'X-Shopee-Failed-Reasons': encodedReasons,
            'X-Shopee-Alt-Doc-Type': altDocType || '',
            'X-Shopee-Alt-Doc-Sns': cleanAlt.join(','),
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Expose-Headers': exposeHeaders,
          },
        });
      };

      const fetchPdfForDocType = async (docType, allowCreate = true) => {
        if (subrequestsLeft <= 3) {
          return {
            ok: false,
            retryable: true,
            still_processing: true,
            step: 'subrequest_continuation',
            error: 'still_processing',
            message: 'Melanjutkan pengambilan resi Shopee...',
            ready_count: 0,
            total_count: baseOrderRefs.length,
            missing_sns: baseOrderRefs.map((r) => r.order_sn),
            failed_sns: [],
            failed_reasons: [],
          };
        }

        // FAST-PATH: check if documents are ALREADY READY on Shopee before calling create_shipping_document
        subrequestsLeft--;
        let firstCheck = await shopeeFetch(env, '/api/v2/logistics/get_shipping_document_result', {
          method: 'POST',
          accessToken: tok.access_token,
          shopId,
          body: { shipping_document_type: docType, order_list: baseOrderRefs },
        }).catch(() => null);
        if (await ensureFreshToken(firstCheck) && subrequestsLeft > 3) {
          subrequestsLeft--;
          firstCheck = await shopeeFetch(env, '/api/v2/logistics/get_shipping_document_result', {
            method: 'POST',
            accessToken: tok.access_token,
            shopId,
            body: { shipping_document_type: docType, order_list: baseOrderRefs },
          }).catch(() => null);
        }

        const statusBySn = new Map();
        const readyRefsMap = new Map();
        const failedSnSet = new Set();
        const reasonBySn = new Map();
        let lastErrObj = null;

        const recordResults = (results) => {
          for (const r of (results || [])) {
            const sn = String(r?.order_sn || '').trim();
            if (!sn) continue;
            const st = String(r?.status || '').toUpperCase();
            statusBySn.set(sn, st);
            if (st === 'READY') {
              readyRefsMap.set(sn, {
                order_sn: sn,
                ...(r.package_number || baseRefBySn.get(sn)?.package_number ? { package_number: r.package_number || baseRefBySn.get(sn).package_number } : {}),
              });
              failedSnSet.delete(sn);
              reasonBySn.delete(sn);
            } else if (st === 'FAILED') {
              failedSnSet.add(sn);
              const reasonText = String(r.fail_message || r.fail_error || 'document_failed').trim();
              reasonBySn.set(sn, reasonText);
              if (!lastErrObj) {
                lastErrObj = { error: r.fail_error || 'document_failed', message: r.fail_message || 'Dokumen resi gagal dibuat oleh Shopee.' };
              }
            }
          }
        };

        recordResults(firstCheck?.response?.result_list);

        // If every single order is already READY, skip create_shipping_document & jump straight to download!
        const allInitiallyReady = baseOrderRefs.length > 0 && readyRefsMap.size === baseOrderRefs.length;
        if (!allInitiallyReady && allowCreate && subrequestsLeft > 3) {
          // Only create documents for orders NOT already READY and NOT already PROCESSING
          const needCreate = baseOrderRefs
            .filter((ref) => {
              const st = statusBySn.get(ref.order_sn) || '';
              return st !== 'READY' && st !== 'PROCESSING';
            })
            .map((ref) => ({
              ...(orderObjBySn.get(ref.order_sn) || ref),
              shipping_document_type: docType,
            }));

          if (needCreate.length > 0) {
            subrequestsLeft--;
            const createRes = await shopeeFetch(env, '/api/v2/logistics/create_shipping_document', {
              method: 'POST',
              accessToken: tok.access_token,
              shopId,
              body: { shipping_document_type: docType, order_list: needCreate },
            }).catch(() => null);

            if (createRes?.error && !/exist|created|ready/i.test(String(createRes.error))) {
              lastErrObj = { error: createRes.error, message: createRes.message || 'Gagal membuat dokumen pengiriman Shopee.' };
              for (const nc of needCreate) {
                reasonBySn.set(nc.order_sn, `${createRes.error}: ${createRes.message || ''}`.trim());
              }
              const hasActiveOrReady = readyRefsMap.size > 0 || Array.from(statusBySn.values()).some((st) => st === 'PROCESSING');
              if (!hasActiveOrReady) {
                return { ok: false, step: 'create_shipping_document', ...lastErrObj, reasonBySn };
              }
            } else {
              for (const r of (createRes?.response?.result_list || [])) {
                const sn = String(r?.order_sn || '').trim();
                if (!sn) continue;
                if (r.fail_error && !/exist|created|ready/i.test(String(r.fail_error))) {
                  failedSnSet.add(sn);
                  reasonBySn.set(sn, `${r.fail_error}${r.fail_message ? `: ${r.fail_message}` : ''}`);
                  if (!lastErrObj) {
                    lastErrObj = { error: r.fail_error, message: r.fail_message || 'Sebagian dokumen gagal dibuat.' };
                  }
                } else {
                  failedSnSet.delete(sn);
                  reasonBySn.delete(sn);
                  if (statusBySn.get(sn) !== 'READY') statusBySn.set(sn, 'PROCESSING');
                }
              }
            }
          }
        }

        // Poll until ALL non-failed orders are READY with NO premature wall-clock cutoff.
        // Only stops early if subrequestBudget nears limit (returns 409 continuation so client resumes seamlessly).
        const getPollDelayMs = (attempt) => (attempt < 2 ? 400 : attempt < 5 ? 700 : attempt < 9 ? 1100 : attempt < 15 ? 1600 : 2200);
        let attempt = 0;
        let probedStuckParams = false;
        let nudgedStuckCreate = false;
        const stuckAltDocMap = new Map();
        while (subrequestsLeft > 3) {
          const pendingRefs = baseOrderRefs.filter((ref) => !readyRefsMap.has(ref.order_sn) && !failedSnSet.has(ref.order_sn));
          if (pendingRefs.length === 0) break;
          await new Promise((r) => setTimeout(r, getPollDelayMs(attempt++)));
          subrequestsLeft--;
          const resCheck = await shopeeFetch(env, '/api/v2/logistics/get_shipping_document_result', {
            method: 'POST',
            accessToken: tok.access_token,
            shopId,
            body: { shipping_document_type: docType, order_list: pendingRefs },
          }).catch(() => null);
          const results = resCheck?.response?.result_list || [];
          if (results.length > 0) recordResults(results);

          // If Anteraja/SPX orders appear stuck in PROCESSING/UNPROCESSED, verify supported docType once
          const stillNow = baseOrderRefs.filter((ref) => !readyRefsMap.has(ref.order_sn) && !failedSnSet.has(ref.order_sn));
          if (stillNow.length > 0 && !probedStuckParams && attempt >= 5 && subrequestsLeft > 5) {
            probedStuckParams = true;
            subrequestsLeft--;
            const pRes = await shopeeFetch(env, '/api/v2/logistics/get_shipping_document_parameter', {
              method: 'POST',
              accessToken: tok.access_token,
              shopId,
              body: { order_list: stillNow },
            }).catch(() => null);
            for (const p of (pRes?.response?.result_list || [])) {
              const sn = String(p?.order_sn || '').trim();
              if (!sn) continue;
              const selectable = Array.isArray(p?.selectable_shipping_document_type) ? p.selectable_shipping_document_type : [];
              const suggested = String(p?.suggest_shipping_document_type || '').trim();
              if (selectable.length > 0 && !selectable.includes(docType)) {
                const candidate = (suggested && suggested !== docType) ? suggested : selectable[0];
                if (candidate && candidate !== docType) {
                  stuckAltDocMap.set(sn, candidate);
                  failedSnSet.add(sn);
                  reasonBySn.set(sn, `Tipe dokumen ${docType} tidak didukung, pakai ${candidate}`);
                }
              }
            }
          }

          // One gentle re-create nudge for orders reported UNPROCESSED or missing from result_list
          if (stillNow.length > 0 && !nudgedStuckCreate && attempt >= 8 && subrequestsLeft > 5) {
            const needNudge = stillNow
              .filter((ref) => {
                const st = statusBySn.get(ref.order_sn) || '';
                return !st || st === 'UNPROCESSED';
              })
              .map((ref) => ({
                ...(orderObjBySn.get(ref.order_sn) || ref),
                shipping_document_type: docType,
              }));
            if (needNudge.length > 0) {
              nudgedStuckCreate = true;
              subrequestsLeft--;
              await shopeeFetch(env, '/api/v2/logistics/create_shipping_document', {
                method: 'POST',
                accessToken: tok.access_token,
                shopId,
                body: { shipping_document_type: docType, order_list: needNudge },
              }).catch(() => null);
            }
          }
        }

        const readyRefs = baseOrderRefs
          .filter((ref) => readyRefsMap.has(ref.order_sn))
          .map((ref) => readyRefsMap.get(ref.order_sn));
        const stillProcessing = baseOrderRefs
          .filter((ref) => !readyRefsMap.has(ref.order_sn) && !failedSnSet.has(ref.order_sn))
          .map((ref) => ref.order_sn);

        // Collect any alternate docType discovered during stuck-order probing
        let probedAltDocType = '';
        const probedAltDocSns = [];
        for (const [sn, cand] of stuckAltDocMap.entries()) {
          if (!readyRefsMap.has(sn)) {
            if (!probedAltDocType) probedAltDocType = cand;
            if (cand === probedAltDocType) probedAltDocSns.push(sn);
          }
        }

        // CRITICAL: Never return a partial/truncated PDF while any order is still PROCESSING.
        // Return 409 continuation so the client immediately resumes polling until 100% are READY!
        if ((requireAll && stillProcessing.length > 0) || readyRefs.length === 0) {
          for (const sn of stillProcessing) {
            if (!reasonBySn.has(sn)) reasonBySn.set(sn, `status_${statusBySn.get(sn) || 'PROCESSING'}`);
          }
          return {
            ok: false,
            retryable: stillProcessing.length > 0,
            still_processing: stillProcessing.length > 0,
            step: 'get_shipping_document_result',
            error: stillProcessing.length > 0 ? 'still_processing' : (lastErrObj?.error || 'document_failed'),
            message: stillProcessing.length > 0
              ? `Shopee masih menyiapkan resi (${readyRefs.length}/${baseOrderRefs.length} siap). Menunggu seluruh resi selesai...`
              : (lastErrObj?.message || 'Dokumen resi gagal dibuat oleh Shopee.'),
            ready_count: readyRefs.length,
            total_count: baseOrderRefs.length,
            ready_sns: readyRefs.map((r) => r.order_sn),
            missing_sns: stillProcessing,
            failed_sns: Array.from(failedSnSet),
            failed_reasons: Array.from(reasonBySn.entries()).slice(0, 6).map(([sn, m]) => `${sn}: ${String(m).slice(0, 70)}`),
            reasonBySn,
          };
        }

        // For any orders that failed with this docType (excluding ones already probed above), check alternate docType once
        let altDocType = probedAltDocType;
        const altDocSns = [...probedAltDocSns];
        const unprobedFailedRefs = baseOrderRefs.filter((ref) => failedSnSet.has(ref.order_sn) && !stuckAltDocMap.has(ref.order_sn));
        if (unprobedFailedRefs.length > 0 && subrequestsLeft > 1) {
          subrequestsLeft--;
          const paramRes = await shopeeFetch(env, '/api/v2/logistics/get_shipping_document_parameter', {
            method: 'POST',
            accessToken: tok.access_token,
            shopId,
            body: { order_list: unprobedFailedRefs },
          }).catch(() => null);
          for (const p of (paramRes?.response?.result_list || [])) {
            const sn = String(p?.order_sn || '').trim();
            if (!sn) continue;
            const suggested = String(p?.suggest_shipping_document_type || '').trim();
            const selectable = Array.isArray(p?.selectable_shipping_document_type) ? p.selectable_shipping_document_type : [];
            // Only suggest altDocType when Shopee explicitly does NOT support the requested docType
            const unsupported = selectable.length > 0 && !selectable.includes(docType);
            const candidate = (unsupported || !strictDocType)
              ? ((suggested && suggested !== docType && (!selectable.length || selectable.includes(suggested)))
                ? suggested
                : (selectable.find((t) => t !== docType) || ''))
              : '';
            if (candidate) {
              if (!altDocType) altDocType = candidate;
              if (candidate === altDocType && !altDocSns.includes(sn)) altDocSns.push(sn);
            }
          }
        }

        subrequestsLeft--;
        const dl = await shopeeFetchRaw(env, '/api/v2/logistics/download_shipping_document', {
          method: 'POST',
          accessToken: tok.access_token,
          shopId,
          body: { shipping_document_type: docType, order_list: readyRefs },
        });

        const headStr = new TextDecoder().decode(dl.buffer.slice(0, 8));
        if (dl.contentType.includes('pdf') || headStr.startsWith('%PDF')) {
          const includedSns = readyRefs.map((r) => r.order_sn);
          const missingSns = baseOrderRefs
            .filter((r) => !readyRefsMap.has(r.order_sn))
            .map((r) => r.order_sn);
          for (const sn of missingSns) {
            if (!reasonBySn.has(sn)) reasonBySn.set(sn, `status_${statusBySn.get(sn) || 'PROCESSING'}`);
          }
          return {
            ok: true,
            docType,
            buffer: dl.buffer,
            includedSns,
            missingSns,
            failedSns: Array.from(failedSnSet),
            reasonBySn,
            altDocType,
            altDocSns,
          };
        }

        const dlText = new TextDecoder().decode(dl.buffer);
        const dlJson = safeJsonParse(dlText, null);
        // Handle Shopee's logistics.shipping_document_should_print_first even when status reported READY
        if (/should_print_first|print first/i.test(dlText) && allowCreate && subrequestsLeft > 4) {
          subrequestsLeft--;
          await shopeeFetch(env, '/api/v2/logistics/create_shipping_document', {
            method: 'POST',
            accessToken: tok.access_token,
            shopId,
            body: {
              shipping_document_type: docType,
              order_list: readyRefs.map((ref) => ({
                ...(orderObjBySn.get(ref.order_sn) || ref),
                shipping_document_type: docType,
              })),
            },
          }).catch(() => null);
          await new Promise((r) => setTimeout(r, 700));
          subrequestsLeft--;
          const dlRetry = await shopeeFetchRaw(env, '/api/v2/logistics/download_shipping_document', {
            method: 'POST',
            accessToken: tok.access_token,
            shopId,
            body: { shipping_document_type: docType, order_list: readyRefs },
          }).catch(() => null);
          if (dlRetry?.buffer) {
            const hRetry = new TextDecoder().decode(dlRetry.buffer.slice(0, 8));
            if (dlRetry.contentType.includes('pdf') || hRetry.startsWith('%PDF')) {
              const includedSns = readyRefs.map((r) => r.order_sn);
              const missingSns = baseOrderRefs
                .filter((r) => !readyRefsMap.has(r.order_sn))
                .map((r) => r.order_sn);
              for (const sn of missingSns) {
                if (!reasonBySn.has(sn)) reasonBySn.set(sn, `status_${statusBySn.get(sn) || 'PROCESSING'}`);
              }
              return {
                ok: true,
                docType,
                buffer: dlRetry.buffer,
                includedSns,
                missingSns,
                failedSns: Array.from(failedSnSet),
                reasonBySn,
                altDocType,
                altDocSns,
              };
            }
          }
        }
        return {
          ok: false,
          retryable: true,
          still_processing: true,
          step: 'download_shipping_document',
          error: dlJson?.error || `http_${dl.resp.status}`,
          message: dlJson?.message || dlText.slice(0, 220) || 'Shopee belum mengembalikan file PDF resi.',
          ready_count: 0,
          total_count: baseOrderRefs.length,
          missing_sns: readyRefs.map((r) => r.order_sn),
        };
      };

      // Primary attempt with requested docType (no extra get_shipping_document_parameter round-trip!)
      const primary = await fetchPdfForDocType(requestedDocType, true);
      if (primary.ok) {
        return await buildPdfResponse(
          primary.buffer,
          primary.docType,
          primary.includedSns,
          primary.missingSns,
          primary.failedSns,
          primary.reasonBySn,
          primary.altDocType,
          primary.altDocSns
        );
      }

      // NEVER silently fall back to NORMAL_AIR_WAYBILL (A4) while requested THERMAL_AIR_WAYBILL is still PROCESSING.
      // Only check alternate docType if requestedDocType hard-failed AND Shopee explicitly excludes it.
      if (!primary.retryable && subrequestsLeft > 4) {
        subrequestsLeft--;
        const paramRes = await shopeeFetch(env, '/api/v2/logistics/get_shipping_document_parameter', {
          method: 'POST',
          accessToken: tok.access_token,
          shopId,
          body: { order_list: baseOrderRefs },
        }).catch(() => null);
        const paramList = paramRes?.response?.result_list || [];
        const selectable = Array.isArray(paramList[0]?.selectable_shipping_document_type)
          ? paramList[0].selectable_shipping_document_type
          : [];
        const suggested = String(paramList[0]?.suggest_shipping_document_type || '').trim();
        const requestedUnsupported = selectable.length > 0 && !selectable.includes(requestedDocType);
        const altType = (requestedUnsupported || !strictDocType)
          ? ((suggested && suggested !== requestedDocType && (!selectable.length || selectable.includes(suggested)))
            ? suggested
            : (selectable.find((t) => t !== requestedDocType) || (!strictDocType ? fallbackDocType : '')))
          : '';

        if (altType && altType !== requestedDocType) {
          const fallback = await fetchPdfForDocType(altType, true);
          if (fallback.ok) {
            return await buildPdfResponse(
              fallback.buffer,
              fallback.docType,
              fallback.includedSns,
              fallback.missingSns,
              fallback.failedSns,
              fallback.reasonBySn,
              fallback.altDocType,
              fallback.altDocSns
            );
          }
          return jsonResponse(fallback, fallback.retryable ? 409 : 400);
        }
      }

      return jsonResponse(primary, primary.retryable ? 409 : 400);
    }

    // 4c. Arrange Shopee Shipment (Pack -> ship_order)
    if (url.pathname === '/api/shopee/ship-order' && request.method === 'POST') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Worker.' }, 400);
      }
      const body = await request.json().catch(() => ({}));
      const orderSn = String(body.orderSn || body.order_sn || '').trim();
      let shopId = String(body.shopId || body.shop_id || '').trim();
      const shippingMethod = body.shippingMethod === 'dropoff' ? 'dropoff' : body.shippingMethod === 'pickup' ? 'pickup' : null;
      if (!orderSn) {
        return jsonResponse({ ok: false, error: 'orderSn wajib diisi.' }, 400);
      }
      if (!shopId) {
        const shopIds = await getConnectedShopIds(env);
        shopId = shopIds[0] || '';
      }
      if (!shopId) {
        return jsonResponse({ ok: false, error: 'shopId tidak ditemukan di KV.' }, 400);
      }
      const autoCfg = await getAutoArrangeConfig(env);
      const pickupDatePref = body.pickupDatePref === 'nearest' ? 'nearest' : (body.pickupDatePref === 'farthest' ? 'farthest' : autoCfg.pickupDatePref);
      const pickupTimePref = body.pickupTimePref === 'nearest' ? 'nearest' : (body.pickupTimePref === 'farthest' ? 'farthest' : autoCfg.pickupTimePref);
      const result = await autoArrangeOrder(env, shopId, orderSn, shippingMethod, {
        pickupDatePref,
        pickupTimePref,
      });
      return jsonResponse({ ok: Boolean(result.arranged), shop_id: shopId, order_sn: orderSn, ...result });
    }

    // 4c2. Handle Shopee Buyer Cancellation Request (ACCEPT or REJECT)
    if (url.pathname === '/api/shopee/handle-cancellation' && request.method === 'POST') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Worker.' }, 400);
      }
      const body = await request.json().catch(() => ({}));
      const orderSn = String(body.orderSn || body.order_sn || '').trim();
      let shopId = String(body.shopId || body.shop_id || '').trim();
      const opRaw = String(body.operation || body.action || '').trim().toUpperCase();
      const operation = opRaw === 'ACCEPT' ? 'ACCEPT' : (opRaw === 'REJECT' || opRaw === 'REFUSE' ? 'REJECT' : '');

      if (!orderSn) {
        return jsonResponse({ ok: false, error: 'orderSn wajib diisi.' }, 400);
      }
      if (!operation) {
        return jsonResponse({ ok: false, error: 'operation wajib ACCEPT atau REJECT.' }, 400);
      }
      if (!shopId) {
        const shopIds = await getConnectedShopIds(env);
        shopId = shopIds[0] || '';
      }
      if (!shopId) {
        return jsonResponse({ ok: false, error: 'shopId tidak ditemukan di KV.' }, 400);
      }

      const rawTok = await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null);
      let tok = safeJsonParse(rawTok, null);
      if (!tok?.access_token) {
        return jsonResponse({ ok: false, error: `Token toko ${shopId} belum tersimpan. Hubungkan toko Shopee terlebih dahulu.` }, 401);
      }

      let res = await shopeeFetch(env, '/api/v2/order/handle_buyer_cancellation', {
        method: 'POST',
        accessToken: tok.access_token,
        shopId,
        body: { order_sn: orderSn, operation },
      });

      if (res.error && /token|auth/i.test(String(res.error)) && tok.refresh_token) {
        const refreshed = await refreshShopToken(env, shopId, tok);
        if (refreshed?.access_token) {
          tok = refreshed;
          res = await shopeeFetch(env, '/api/v2/order/handle_buyer_cancellation', {
            method: 'POST',
            accessToken: tok.access_token,
            shopId,
            body: { order_sn: orderSn, operation },
          });
        }
      }

      if (res.error) {
        return jsonResponse({
          ok: false,
          shop_id: shopId,
          order_sn: orderSn,
          operation,
          error: res.error,
          message: res.message || `Gagal ${operation} pembatalan di Shopee.`,
          shopee_response: res,
        }, 400);
      }

      // Check updated order_status from Shopee so UI moves the order to the exact real status
      let newOrderStatus = operation === 'ACCEPT' ? 'CANCELLED' : '';
      try {
        const detRes = await shopeeFetch(env, '/api/v2/order/get_order_detail', {
          method: 'GET',
          accessToken: tok.access_token,
          shopId,
          query: { order_sn_list: orderSn },
        });
        const detOrder = detRes?.response?.order_list?.[0];
        if (detOrder?.order_status) newOrderStatus = String(detOrder.order_status).toUpperCase();
      } catch {}

      return jsonResponse({
        ok: true,
        shop_id: shopId,
        order_sn: orderSn,
        operation,
        new_order_status: newOrderStatus,
        shopee_response: res,
      });
    }

    // 4d. Fetch real products & SKU variations from connected Shopee shops in KV (backward-compatible + rich catalog mode)
    if (url.pathname === '/api/shopee/products' && request.method === 'GET') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ error: 'SHOPEE_KV belum terpasang di Worker.', products: [], items: [], errors: [] }, 200);
      }
      const targetShop = (url.searchParams.get('shop_id') || '').trim();
      const statusParam = String(url.searchParams.get('status') || 'NORMAL').trim().toUpperCase();
      const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);
      const pageSize = Math.min(50, Math.max(1, Number(url.searchParams.get('page_size') || 50) || 50));
      const richMode = url.searchParams.get('rich') === '1';
      const includeModels = url.searchParams.get('include_models') !== '0';
      const statusList = statusParam === 'ALL'
        ? ['NORMAL', 'UNLIST']
        : statusParam.split(',').map((s) => s.trim()).filter((s) => ['NORMAL', 'UNLIST', 'BANNED', 'REVIEWING'].includes(s));
      const effectiveStatuses = statusList.length > 0 ? statusList : ['NORMAL'];

      const shopIds = await getConnectedShopIds(env, targetShop);
      const fetchedProducts = [];
      const fetchedItems = [];
      const activeShops = [];
      const errors = [];
      const byShop = {};
      let anyHasNext = false;
      let subrequestBudget = 40;

      const extractDescription = (item) => {
        const direct = String(item?.description || '').trim();
        if (direct) return direct;
        const ext = item?.description_info?.extended_description?.field_list;
        if (Array.isArray(ext)) {
          return ext
            .filter((f) => f?.field_type === 'text' && f?.text)
            .map((f) => String(f.text).trim())
            .filter(Boolean)
            .join('\n\n');
        }
        return '';
      };

      const extractStock = (obj) => Number(
        obj?.stock_info_v2?.summary_info?.total_available_stock ??
        obj?.stock_info_v2?.summary_info?.total_reserved_stock ??
        obj?.stock_info_v2?.seller_stock?.[0]?.stock ??
        obj?.stock_info?.[0]?.current_stock ??
        0
      );

      for (const shopId of shopIds) {
        if (subrequestBudget < 2) break;
        const rawTok = await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null);
        if (!rawTok) continue;
        let tok = safeJsonParse(rawTok, null);
        if (!tok?.access_token) continue;
        activeShops.push(shopId);
        const shopName = String(tok.shop_name || tok.merchant_name || `Shopee ${shopId}`).trim();
        const region = String(tok.region || 'ID').trim();
        const perShopMeta = { total_count: 0, has_next_page: false, next_offset: offset };

        for (const itemStatus of effectiveStatuses) {
          if (subrequestBudget < 2) break;
          subrequestBudget--;
          let listRes = await shopeeFetch(env, '/api/v2/product/get_item_list', {
            method: 'GET',
            accessToken: tok.access_token,
            shopId,
            query: { offset, page_size: pageSize, item_status: itemStatus },
          });

          if (listRes.error && /token|auth/i.test(String(listRes.error)) && tok.refresh_token && subrequestBudget >= 2) {
            subrequestBudget--;
            const refreshed = await refreshShopToken(env, shopId, tok);
            if (refreshed?.access_token) {
              tok = refreshed;
              subrequestBudget--;
              listRes = await shopeeFetch(env, '/api/v2/product/get_item_list', {
                method: 'GET',
                accessToken: tok.access_token,
                shopId,
                query: { offset, page_size: pageSize, item_status: itemStatus },
              });
            } else {
              errors.push({
                shop_id: shopId,
                step: 'refresh_token',
                error: refreshed?.error || listRes.error,
                message: refreshed?.message || listRes.message,
              });
              break;
            }
          }

          if (listRes.error) {
            errors.push({ shop_id: shopId, step: 'get_item_list', status: itemStatus, error: listRes.error, message: listRes.message });
            continue;
          }

          const resp = listRes.response || {};
          perShopMeta.total_count += Number(resp.total_count || 0);
          if (resp.has_next_page) {
            perShopMeta.has_next_page = true;
            perShopMeta.next_offset = Number(resp.next_offset ?? (offset + pageSize));
            anyHasNext = true;
          }

          const itemIds = (resp.item || []).map((it) => it.item_id).filter(Boolean);
          if (itemIds.length === 0) continue;

          subrequestBudget--;
          const baseRes = await shopeeFetch(env, '/api/v2/product/get_item_base_info', {
            method: 'GET',
            accessToken: tok.access_token,
            shopId,
            query: {
              item_id_list: itemIds.slice(0, 50).join(','),
              need_tax_info: 'false',
              need_complaint_policy: 'false',
            },
          });

          if (baseRes.error) {
            errors.push({ shop_id: shopId, step: 'get_item_base_info', status: itemStatus, error: baseRes.error, message: baseRes.message });
            continue;
          }

          const itemList = baseRes.response?.item_list || [];
          let modelCalls = 0;
          const maxModelCalls = richMode ? Math.min(20, subrequestBudget) : 12;

          for (const item of itemList) {
            const imageUrls = Array.isArray(item.image?.image_url_list) ? item.image.image_url_list.map((u) => String(u || '').trim()).filter(Boolean) : [];
            const imageIds = Array.isArray(item.image?.image_id_list) ? item.image.image_id_list.map((u) => String(u || '').trim()).filter(Boolean) : [];
            const itemImg = imageUrls[0] || '';
            const basePrice = Number(item.price_info?.[0]?.current_price ?? item.price_info?.[0]?.original_price ?? 0);
            const origPrice = Number(item.price_info?.[0]?.original_price ?? basePrice);
            const baseStock = extractStock(item);
            let modelsOut = [];
            let tierVariation = [];

            if (includeModels && item.has_model && modelCalls < maxModelCalls && subrequestBudget >= 1) {
              modelCalls++;
              subrequestBudget--;
              const modelRes = await shopeeFetch(env, '/api/v2/product/get_model_list', {
                method: 'GET',
                accessToken: tok.access_token,
                shopId,
                query: { item_id: item.item_id },
              }).catch(() => null);
              const models = modelRes?.response?.model || [];
              tierVariation = Array.isArray(modelRes?.response?.tier_variation) ? modelRes.response.tier_variation : [];
              if (models.length > 0) {
                modelsOut = models.map((mod) => {
                  const modPrice = Number(mod.price_info?.[0]?.current_price ?? mod.price_info?.[0]?.original_price ?? basePrice);
                  const modOrig = Number(mod.price_info?.[0]?.original_price ?? modPrice);
                  const modStock = extractStock(mod);
                  return {
                    model_id: mod.model_id,
                    model_name: mod.model_name || '-',
                    model_sku: mod.model_sku || '',
                    price: modPrice,
                    original_price: modOrig,
                    stock: modStock,
                    tier_index: Array.isArray(mod.tier_index) ? mod.tier_index : [],
                    image_url: mod.model_image?.image_url || '',
                  };
                });
                for (const mod of modelsOut) {
                  fetchedProducts.push({
                    shop_id: shopId,
                    shop_name: shopName,
                    item_id: item.item_id,
                    model_id: mod.model_id,
                    sku: mod.model_sku || item.item_sku || String(item.item_id),
                    name: item.item_name || `Item #${item.item_id}`,
                    variation: mod.model_name || '-',
                    price: mod.price,
                    original_price: mod.original_price,
                    stock: mod.stock,
                    image_url: mod.image_url || itemImg,
                    status: item.item_status || itemStatus,
                  });
                }
              }
            }

            if (modelsOut.length === 0) {
              fetchedProducts.push({
                shop_id: shopId,
                shop_name: shopName,
                item_id: item.item_id,
                model_id: null,
                sku: item.item_sku || String(item.item_id),
                name: item.item_name || `Item #${item.item_id}`,
                variation: '-',
                price: basePrice,
                original_price: origPrice,
                stock: baseStock,
                image_url: itemImg,
                status: item.item_status || itemStatus,
              });
            }

            if (richMode) {
              const effectivePrice = modelsOut.length > 0
                ? Math.min(...modelsOut.map((m) => Number(m.price || 0)).filter((n) => n >= 0))
                : basePrice;
              const effectiveOrigPrice = modelsOut.length > 0
                ? Math.max(...modelsOut.map((m) => Number(m.original_price || 0)))
                : origPrice;
              const effectiveStock = modelsOut.length > 0
                ? modelsOut.reduce((s, m) => s + Number(m.stock || 0), 0)
                : baseStock;
              fetchedItems.push({
                id: `shopee_${shopId}_${item.item_id}`,
                source: 'shopee_live',
                marketplace: 'Shopee',
                shop_id: String(shopId),
                shop_name: shopName,
                region,
                item_id: String(item.item_id),
                item_sku: String(item.item_sku || ''),
                name: String(item.item_name || `Item #${item.item_id}`),
                description: extractDescription(item),
                category_id: item.category_id ? String(item.category_id) : '',
                category_name: '',
                brand: item.brand ? { brand_id: Number(item.brand.brand_id || 0), original_brand_name: String(item.brand.original_brand_name || '') } : { brand_id: 0, original_brand_name: '' },
                attribute_list: Array.isArray(item.attribute_list) ? item.attribute_list : [],
                image_url_list: imageUrls,
                image_id_list: imageIds,
                image_url: itemImg,
                price: Number.isFinite(effectivePrice) ? effectivePrice : basePrice,
                original_price: effectiveOrigPrice,
                stock: effectiveStock,
                weight: Number(item.weight || 0),
                dimension: {
                  package_length: Number(item.dimension?.package_length || 0),
                  package_width: Number(item.dimension?.package_width || 0),
                  package_height: Number(item.dimension?.package_height || 0),
                },
                pre_order: {
                  is_pre_order: Boolean(item.pre_order?.is_pre_order),
                  days_to_ship: Number(item.pre_order?.days_to_ship || 0),
                },
                logistic_info: Array.isArray(item.logistic_info) ? item.logistic_info : [],
                condition: String(item.condition || 'NEW'),
                has_model: Boolean(item.has_model),
                models_loaded: !item.has_model || modelsOut.length > 0,
                tier_variation: tierVariation,
                models: modelsOut,
                status: String(item.item_status || itemStatus),
                create_time: Number(item.create_time || 0),
                update_time: Number(item.update_time || 0),
              });
            }
          }
        }
        byShop[shopId] = perShopMeta;
      }

      return jsonResponse({
        ok: true,
        connected_shops: activeShops.length ? activeShops : shopIds,
        products: fetchedProducts,
        items: richMode ? fetchedItems : undefined,
        pagination: {
          offset,
          page_size: pageSize,
          has_next_page: anyHasNext,
          next_offset: offset + pageSize,
          by_shop: byShop,
        },
        errors,
      });
    }

    // 4d-1. Single Shopee item full detail (description, attributes, models)
    if (url.pathname === '/api/shopee/products/detail' && request.method === 'GET') {
      const shopId = (url.searchParams.get('shop_id') || '').trim();
      const itemId = Number(url.searchParams.get('item_id') || 0);
      if (!shopId || !itemId) {
        return jsonResponse({ ok: false, error: 'shop_id dan item_id wajib diisi.' }, 400);
      }
      const baseRes = await shopeeFetchAuth(env, shopId, '/api/v2/product/get_item_base_info', {
        method: 'GET',
        query: { item_id_list: String(itemId), need_tax_info: 'false', need_complaint_policy: 'false' },
      });
      if (baseRes?.error) {
        return jsonResponse({ ok: false, error: baseRes.error, message: baseRes.message }, 400);
      }
      const item = baseRes?.response?.item_list?.[0];
      if (!item) {
        return jsonResponse({ ok: false, error: 'Produk tidak ditemukan di Shopee.' }, 404);
      }
      let models = [];
      let tierVariation = [];
      if (item.has_model) {
        const modRes = await shopeeFetchAuth(env, shopId, '/api/v2/product/get_model_list', {
          method: 'GET',
          query: { item_id: itemId },
        }).catch(() => null);
        tierVariation = Array.isArray(modRes?.response?.tier_variation) ? modRes.response.tier_variation : [];
        models = (modRes?.response?.model || []).map((mod) => ({
          model_id: mod.model_id,
          model_name: mod.model_name || '-',
          model_sku: mod.model_sku || '',
          price: Number(mod.price_info?.[0]?.current_price ?? mod.price_info?.[0]?.original_price ?? 0),
          original_price: Number(mod.price_info?.[0]?.original_price ?? mod.price_info?.[0]?.current_price ?? 0),
          stock: Number(
            mod?.stock_info_v2?.summary_info?.total_available_stock ??
            mod?.stock_info_v2?.seller_stock?.[0]?.stock ??
            mod?.stock_info?.[0]?.current_stock ?? 0
          ),
          tier_index: Array.isArray(mod.tier_index) ? mod.tier_index : [],
        }));
      }
      return jsonResponse({
        ok: true,
        item: {
          ...item,
          models,
          tier_variation: tierVariation,
        },
      });
    }

    // 4d-2. Shopee Product Categories
    if (url.pathname === '/api/shopee/categories' && request.method === 'GET') {
      const targetShop = (url.searchParams.get('shop_id') || '').trim();
      const language = (url.searchParams.get('language') || 'id').trim();
      const shopIds = await getConnectedShopIds(env, targetShop);
      const shopId = shopIds[0] || '';
      if (!shopId) return jsonResponse({ ok: false, error: 'Belum ada toko Shopee terhubung.', categories: [] }, 200);
      const res = await shopeeFetchAuth(env, shopId, '/api/v2/product/get_category', {
        method: 'GET',
        query: { language },
      });
      if (res?.error) {
        return jsonResponse({ ok: false, error: res.error, message: res.message, categories: [] }, 200);
      }
      const list = Array.isArray(res?.response?.category_list) ? res.response.category_list : [];
      return jsonResponse({ ok: true, shop_id: shopId, categories: list });
    }

    // 4d-3. Shopee Category Attributes
    if (url.pathname === '/api/shopee/category-attributes' && request.method === 'GET') {
      const targetShop = (url.searchParams.get('shop_id') || '').trim();
      const categoryId = Number(url.searchParams.get('category_id') || 0);
      const language = (url.searchParams.get('language') || 'id').trim();
      const shopIds = await getConnectedShopIds(env, targetShop);
      const shopId = shopIds[0] || '';
      if (!shopId || !categoryId) {
        return jsonResponse({ ok: false, error: 'shop_id dan category_id wajib diisi.', attributes: [] }, 400);
      }
      let res = await shopeeFetchAuth(env, shopId, '/api/v2/product/get_attribute_tree', {
        method: 'GET',
        query: { category_id_list: String(categoryId), language },
      });
      if (!res?.error && Array.isArray(res?.response?.list)) {
        const node = res.response.list.find((l) => Number(l.category_id) === categoryId) || res.response.list[0];
        return jsonResponse({ ok: true, attributes: node?.attribute_tree || [] });
      }
      res = await shopeeFetchAuth(env, shopId, '/api/v2/product/get_attributes', {
        method: 'GET',
        query: { category_id: String(categoryId), language },
      });
      if (res?.error) {
        return jsonResponse({ ok: false, error: res.error, message: res.message, attributes: [] }, 200);
      }
      return jsonResponse({ ok: true, attributes: res?.response?.attribute_list || [] });
    }

    // 4d-4. Shopee Media Space Image Upload (from URL or base64 data)
    if (url.pathname === '/api/shopee/products/upload-image' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const shopId = String(body.shop_id || '').trim();
      const imageUrl = String(body.image_url || '').trim();
      const imageBase64 = String(body.image_base64 || '').trim();
      const fileName = String(body.filename || 'product.jpg').replace(/[^a-zA-Z0-9._-]/g, '_');
      if (!shopId) return jsonResponse({ ok: false, error: 'shop_id wajib diisi.' }, 400);

      let imgBytes = null;
      let mimeType = String(body.mime_type || 'image/jpeg').trim();
      if (imageBase64) {
        const m = imageBase64.match(/^data:([^;]+);base64,(.+)$/);
        const rawB64 = m ? m[2] : imageBase64;
        if (m && m[1]) mimeType = m[1];
        const bin = atob(rawB64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        imgBytes = arr;
      } else if (imageUrl && /^https?:\/\//i.test(imageUrl)) {
        const imgResp = await fetch(imageUrl).catch(() => null);
        if (!imgResp || !imgResp.ok) {
          return jsonResponse({ ok: false, error: 'Gagal mengunduh gambar dari URL.' }, 400);
        }
        mimeType = imgResp.headers.get('content-type') || mimeType;
        imgBytes = new Uint8Array(await imgResp.arrayBuffer());
      } else {
        return jsonResponse({ ok: false, error: 'Berikan image_url atau image_base64 yang valid.' }, 400);
      }

      const rawTok = await env.SHOPEE_KV?.get(getTokenKey(env, shopId)).catch(() => null);
      const tok = safeJsonParse(rawTok, null);
      const apiPath = '/api/v2/media_space/upload_image';
      const { timestamp, sign, partnerId } = await signShopeeRequest(env, apiPath, tok?.access_token || '', shopId);
      const uploadUrl = new URL(`${getShopeeHost(env)}${apiPath}`);
      uploadUrl.searchParams.set('partner_id', partnerId);
      uploadUrl.searchParams.set('timestamp', String(timestamp));
      uploadUrl.searchParams.set('sign', sign);
      if (tok?.access_token) uploadUrl.searchParams.set('access_token', tok.access_token);
      if (shopId) uploadUrl.searchParams.set('shop_id', shopId);

      const form = new FormData();
      form.append('image', new Blob([imgBytes], { type: mimeType }), fileName);
      form.append('scene', 'normal');
      const upResp = await fetch(uploadUrl.toString(), { method: 'POST', body: form });
      const upJson = await upResp.json().catch(() => ({}));
      if (upJson?.error) {
        return jsonResponse({ ok: false, error: upJson.error, message: upJson.message || 'Gagal upload gambar ke Shopee.' }, 400);
      }
      const info = upJson?.response?.image_info || {};
      const firstUrl = info.image_url_list?.[0]?.image_url || '';
      return jsonResponse({ ok: true, image_id: info.image_id || '', image_url: firstUrl, raw: upJson });
    }

    // 4d-5. Create Shopee Product
    if (url.pathname === '/api/shopee/products/create' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const shopId = String(body.shop_id || '').trim();
      const item = body.item || {};
      if (!shopId) return jsonResponse({ ok: false, error: 'shop_id wajib diisi.' }, 400);

      const payload = {
        original_price: Math.max(100, Number(item.original_price || item.price || 1000)),
        description: String(item.description || '').trim() || String(item.name || 'Produk'),
        weight: Math.max(0.01, Number(item.weight || 100) / 1000),
        item_name: String(item.name || '').trim().slice(0, 120),
        item_status: item.status === 'UNLIST' ? 'UNLIST' : 'NORMAL',
        category_id: Number(item.category_id || 0),
        item_sku: String(item.item_sku || '').trim().slice(0, 100),
        condition: item.condition || 'NEW',
        seller_stock: [{ stock: Math.max(0, Math.floor(Number(item.stock ?? 0))) }],
      };
      if (Array.isArray(item.image_id_list) && item.image_id_list.length > 0) {
        payload.image = { image_id_list: item.image_id_list.slice(0, 9) };
      }
      if (item.dimension && (Number(item.dimension.package_length) > 0 || Number(item.dimension.package_width) > 0 || Number(item.dimension.package_height) > 0)) {
        payload.dimension = {
          package_length: Math.max(1, Math.round(Number(item.dimension.package_length || 1))),
          package_width: Math.max(1, Math.round(Number(item.dimension.package_width || 1))),
          package_height: Math.max(1, Math.round(Number(item.dimension.package_height || 1))),
        };
      }
      if (Array.isArray(item.logistic_info) && item.logistic_info.length > 0) {
        payload.logistic_info = item.logistic_info;
      }
      if (item.brand && Number(item.brand.brand_id || 0) >= 0) {
        payload.brand = {
          brand_id: Number(item.brand.brand_id || 0),
          original_brand_name: String(item.brand.original_brand_name || 'NoBrand'),
        };
      }
      if (Array.isArray(item.attribute_list) && item.attribute_list.length > 0) {
        payload.attribute_list = item.attribute_list;
      }
      if (item.pre_order && item.pre_order.is_pre_order) {
        payload.pre_order = { is_pre_order: true, days_to_ship: Math.max(3, Math.min(30, Number(item.pre_order.days_to_ship || 7))) };
      } else {
        payload.pre_order = { is_pre_order: false, days_to_ship: 2 };
      }

      const addRes = await shopeeFetchAuth(env, shopId, '/api/v2/product/add_item', {
        method: 'POST',
        body: payload,
      });
      if (addRes?.error) {
        return jsonResponse({ ok: false, error: addRes.error, message: addRes.message || 'Gagal menambah produk di Shopee.', raw: addRes }, 400);
      }
      const newItemId = addRes?.response?.item_id;
      let modelRes = null;
      if (newItemId && Array.isArray(item.models) && item.models.length > 0 && Array.isArray(item.tier_variation) && item.tier_variation.length > 0) {
        modelRes = await shopeeFetchAuth(env, shopId, '/api/v2/product/init_tier_variation', {
          method: 'POST',
          body: {
            item_id: Number(newItemId),
            tier_variation: item.tier_variation,
            model: item.models.map((m) => ({
              tier_index: Array.isArray(m.tier_index) ? m.tier_index : [0],
              original_price: Math.max(100, Number(m.original_price || m.price || payload.original_price)),
              model_sku: String(m.model_sku || '').trim(),
              seller_stock: [{ stock: Math.max(0, Math.floor(Number(m.stock ?? 0))) }],
            })),
          },
        }).catch(() => null);
      }
      return jsonResponse({ ok: true, item_id: newItemId, shopee_response: addRes, model_response: modelRes });
    }

    // 4d-6. Update Shopee Product (supports selective field updates & bulk edit)
    if (url.pathname === '/api/shopee/products/update' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const shopId = String(body.shop_id || '').trim();
      const itemId = Number(body.item_id || 0);
      const changes = body.changes || {};
      if (!shopId || !itemId) return jsonResponse({ ok: false, error: 'shop_id dan item_id wajib diisi.' }, 400);

      const results = {};
      const stepErrors = [];

      // 1. Metadata update_item
      const itemPatch = { item_id: itemId };
      let hasMetaPatch = false;
      if (changes.name !== undefined) { itemPatch.item_name = String(changes.name).trim().slice(0, 120); hasMetaPatch = true; }
      if (changes.description !== undefined) { itemPatch.description = String(changes.description); hasMetaPatch = true; }
      if (changes.item_sku !== undefined) { itemPatch.item_sku = String(changes.item_sku).trim().slice(0, 100); hasMetaPatch = true; }
      if (changes.category_id !== undefined && Number(changes.category_id) > 0) { itemPatch.category_id = Number(changes.category_id); hasMetaPatch = true; }
      if (changes.weight !== undefined && Number(changes.weight) > 0) { itemPatch.weight = Math.max(0.01, Number(changes.weight) / 1000); hasMetaPatch = true; }
      if (changes.dimension && typeof changes.dimension === 'object') {
        const l = Math.round(Number(changes.dimension.package_length || 0));
        const w = Math.round(Number(changes.dimension.package_width || 0));
        const h = Math.round(Number(changes.dimension.package_height || 0));
        if (l > 0 && w > 0 && h > 0) {
          itemPatch.dimension = { package_length: l, package_width: w, package_height: h };
          hasMetaPatch = true;
        }
      }
      if (Array.isArray(changes.image_id_list) && changes.image_id_list.length > 0) {
        itemPatch.image = { image_id_list: changes.image_id_list.slice(0, 9) };
        hasMetaPatch = true;
      }
      if (Array.isArray(changes.attribute_list)) {
        itemPatch.attribute_list = changes.attribute_list;
        hasMetaPatch = true;
      }
      if (changes.brand && typeof changes.brand === 'object') {
        itemPatch.brand = {
          brand_id: Number(changes.brand.brand_id || 0),
          original_brand_name: String(changes.brand.original_brand_name || 'NoBrand'),
        };
        hasMetaPatch = true;
      }
      if (changes.pre_order && typeof changes.pre_order === 'object') {
        itemPatch.pre_order = {
          is_pre_order: Boolean(changes.pre_order.is_pre_order),
          days_to_ship: changes.pre_order.is_pre_order
            ? Math.max(3, Math.min(30, Number(changes.pre_order.days_to_ship || 7)))
            : 2,
        };
        hasMetaPatch = true;
      }
      if (Array.isArray(changes.logistic_info) && changes.logistic_info.length > 0) {
        itemPatch.logistic_info = changes.logistic_info;
        hasMetaPatch = true;
      }
      if (hasMetaPatch) {
        const r = await shopeeFetchAuth(env, shopId, '/api/v2/product/update_item', { method: 'POST', body: itemPatch });
        results.update_item = r;
        if (r?.error) stepErrors.push(`update_item: ${r.message || r.error}`);
      }

      // 2. Price update
      if (Array.isArray(changes.price_list) && changes.price_list.length > 0) {
        const r = await shopeeFetchAuth(env, shopId, '/api/v2/product/update_price', {
          method: 'POST',
          body: {
            item_id: itemId,
            price_list: changes.price_list.map((p) => ({
              model_id: Number(p.model_id || 0),
              original_price: Math.max(100, Number(p.original_price || p.price || 100)),
            })),
          },
        });
        results.update_price = r;
        if (r?.error) stepErrors.push(`update_price: ${r.message || r.error}`);
      }

      // 3. Stock update
      if (Array.isArray(changes.stock_list) && changes.stock_list.length > 0) {
        const r = await shopeeFetchAuth(env, shopId, '/api/v2/product/update_stock', {
          method: 'POST',
          body: {
            item_id: itemId,
            stock_list: changes.stock_list.map((s) => ({
              model_id: Number(s.model_id || 0),
              seller_stock: [{ stock: Math.max(0, Math.floor(Number(s.stock ?? 0))) }],
            })),
          },
        });
        results.update_stock = r;
        if (r?.error) stepErrors.push(`update_stock: ${r.message || r.error}`);
      }

      // 4. Model SKU updates
      if (Array.isArray(changes.model_list) && changes.model_list.length > 0) {
        const r = await shopeeFetchAuth(env, shopId, '/api/v2/product/update_model', {
          method: 'POST',
          body: {
            item_id: itemId,
            model: changes.model_list.map((m) => ({
              model_id: Number(m.model_id),
              model_sku: String(m.model_sku || '').trim().slice(0, 100),
            })),
          },
        });
        results.update_model = r;
        if (r?.error) stepErrors.push(`update_model: ${r.message || r.error}`);
      }

      // 5. Unlist / Relist toggle
      if (changes.status === 'UNLIST' || changes.status === 'NORMAL') {
        const r = await shopeeFetchAuth(env, shopId, '/api/v2/product/unlist_item', {
          method: 'POST',
          body: {
            item_list: [{ item_id: itemId, unlist: changes.status === 'UNLIST' }],
          },
        });
        results.unlist_item = r;
        if (r?.error) stepErrors.push(`unlist_item: ${r.message || r.error}`);
      }

      return jsonResponse({
        ok: stepErrors.length === 0,
        item_id: itemId,
        results,
        errors: stepErrors,
        error: stepErrors.length > 0 ? stepErrors.join(' | ') : undefined,
      }, stepErrors.length === 0 ? 200 : 200);
    }

    // 4d-7. Delete Shopee Product
    if (url.pathname === '/api/shopee/products/delete' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const shopId = String(body.shop_id || '').trim();
      const itemId = Number(body.item_id || 0);
      if (!shopId || !itemId) return jsonResponse({ ok: false, error: 'shop_id dan item_id wajib diisi.' }, 400);
      const r = await shopeeFetchAuth(env, shopId, '/api/v2/product/delete_item', {
        method: 'POST',
        body: { item_id: itemId },
      });
      if (r?.error) {
        return jsonResponse({ ok: false, error: r.error, message: r.message || 'Gagal menghapus produk di Shopee.' }, 400);
      }
      return jsonResponse({ ok: true, item_id: itemId, shopee_response: r });
    }

    // 4d-8. Cross-Marketplace Product Catalog Storage (Cloudflare R2 with KV fallback, zero Firestore quota)
    if (url.pathname === '/api/products/catalog' && (request.method === 'GET' || request.method === 'POST')) {
      const body = request.method === 'POST' ? await request.json().catch(() => ({})) : null;
      const uidRaw = (request.method === 'GET' ? url.searchParams.get('uid') : body?.uid) || 'default';
      const safeUid = String(uidRaw).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'default';
      const r2Key = `_meta/products_catalog_${safeUid}.json`;
      const kvKey = `products_catalog:${safeUid}`;

      if (request.method === 'GET') {
        let data = null;
        if (env.LABELS_R2) data = await r2ReadJson(env, r2Key, null);
        if (!data && env.SHOPEE_KV) {
          const raw = await env.SHOPEE_KV.get(kvKey).catch(() => null);
          data = safeJsonParse(raw, null);
        }
        return jsonResponse({
          ok: true,
          storage: env.LABELS_R2 ? 'r2' : (env.SHOPEE_KV ? 'kv' : 'none'),
          items: Array.isArray(data?.items) ? data.items : [],
          deletedIds: Array.isArray(data?.deletedIds) ? data.deletedIds : [],
          updatedAt: data?.updatedAt || 0,
        });
      }

      const payload = {
        items: Array.isArray(body?.items) ? body.items.slice(0, 2000) : [],
        deletedIds: Array.isArray(body?.deletedIds) ? body.deletedIds.slice(0, 2000) : [],
        updatedAt: Date.now(),
      };
      let saved = false;
      if (env.LABELS_R2) saved = await r2WriteJson(env, r2Key, payload);
      if (!saved && env.SHOPEE_KV) {
        await env.SHOPEE_KV.put(kvKey, JSON.stringify(payload)).catch(() => null);
        saved = true;
      }
      return jsonResponse({ ok: saved, storage: env.LABELS_R2 ? 'r2' : (env.SHOPEE_KV ? 'kv' : 'none'), count: payload.items.length, updatedAt: payload.updatedAt });
    }

    // 4e. Shopee Seller Chat Conversations (Inbox)
    if (url.pathname === '/api/shopee/chat/conversations' && request.method === 'GET') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Worker.', conversations: [], errors: [] }, 200);
      }
      const targetShop = (url.searchParams.get('shop_id') || '').trim();
      const type = (url.searchParams.get('type') || 'all').trim();
      const pageSize = Math.min(50, Math.max(1, Number(url.searchParams.get('page_size') || 25) || 25));
      const shopIds = await getConnectedShopIds(env, targetShop);
      const conversations = [];
      const activeShops = [];
      const errors = [];
      let needsChatPermission = false;

      for (const shopId of shopIds) {
        const rawTok = await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null);
        if (!rawTok) continue;
        let tok = safeJsonParse(rawTok, null);
        if (!tok?.access_token) continue;
        activeShops.push(shopId);

        const typeCandidates = type && type !== 'all' ? [type] : ['all'];
        let shopConvs = [];
        let lastChatErr = null;

        const fetchChatListWithRefresh = async (queryObj) => {
          let r = await shopeeFetch(env, '/api/v2/sellerchat/get_conversation_list', {
            method: 'GET',
            accessToken: tok.access_token,
            shopId,
            query: queryObj,
          });
          if (r.error && /token|auth/i.test(String(r.error)) && tok.refresh_token) {
            const refreshed = await refreshShopToken(env, shopId, tok);
            if (refreshed?.access_token) {
              tok = refreshed;
              r = await shopeeFetch(env, '/api/v2/sellerchat/get_conversation_list', {
                method: 'GET',
                accessToken: tok.access_token,
                shopId,
                query: queryObj,
              });
            }
          }
          return r;
        };

        // IMPORTANT: In Shopee v2.sellerchat.get_conversation_list, `direction=latest` without a cursor
        // starts at timestamp 0 (returning the OLDEST chats, e.g. Jan 2025). `direction=older` fetches newest-first.
        const reqPageSize = Math.min(50, Math.max(pageSize, 30));
        let res = await fetchChatListWithRefresh({
          direction: 'older',
          type: typeCandidates[0],
          page_size: reqPageSize,
        });

        // Fallback if Shopee requires explicit next_timestamp_nano cursor
        if (res.error && /next_timestamp|timestamp|param|cursor/i.test(`${res.error} ${res.message || ''}`)) {
          res = await fetchChatListWithRefresh({
            direction: 'older',
            type: typeCandidates[0],
            page_size: reqPageSize,
            next_timestamp_nano: String(Math.floor((Date.now() + 60000) * 1e6)),
          });
        }

        if (res.error) {
          lastChatErr = res;
        } else {
          const list = res.response?.conversations || res.response?.conversation_list || [];
          shopConvs.push(...list);

          // Walk backward 1 more page if caller asked for larger inbox or cursor provided
          const nextCursorNano = res.response?.page_result?.next_cursor?.next_message_time_nano;
          if (res.response?.page_result?.more && nextCursorNano && shopConvs.length < 60) {
            const page2 = await fetchChatListWithRefresh({
              direction: 'older',
              type: typeCandidates[0],
              page_size: 30,
              next_timestamp_nano: String(nextCursorNano),
            }).catch(() => null);
            if (page2 && !page2.error) {
              shopConvs.push(...(page2.response?.conversations || page2.response?.conversation_list || []));
            }
          }
        }

        // Safety check: if newest item returned is >14 days old or empty, also probe forward from (now - 45d) with direction=latest
        const maxFoundSec = shopConvs.reduce((mx, c) => {
          const s = normalizeChatEpochSec(c.last_message_timestamp || c.latest_message_timestamp || c.last_message_time || c.update_time);
          return s > mx ? s : mx;
        }, 0);
        const nowSec = Math.floor(Date.now() / 1000);
        if (!lastChatErr && (shopConvs.length === 0 || maxFoundSec < nowSec - 14 * 86400)) {
          let cursorNano = String(Math.max(0, Math.floor((Date.now() - 45 * 86400 * 1000) * 1e6)));
          for (let hop = 0; hop < 3; hop++) {
            const fwdRes = await fetchChatListWithRefresh({
              direction: 'latest',
              type: typeCandidates[0],
              page_size: 50,
              next_timestamp_nano: cursorNano,
            }).catch(() => null);
            if (!fwdRes || fwdRes.error) break;
            const fwdList = fwdRes.response?.conversations || fwdRes.response?.conversation_list || [];
            if (fwdList.length === 0) break;
            shopConvs.push(...fwdList);
            const nextFwd = fwdRes.response?.page_result?.next_cursor?.next_message_time_nano;
            if (!fwdRes.response?.page_result?.more || !nextFwd || String(nextFwd) === cursorNano) break;
            cursorNano = String(nextFwd);
          }
        }

        if (lastChatErr && shopConvs.length === 0) {
          const errStr = `${lastChatErr.error} ${lastChatErr.message || ''}`;
          if (/permission|scope|auth|forbidden|chat|not_support|error_param/i.test(errStr)) {
            needsChatPermission = true;
          }
          errors.push({ shop_id: shopId, shop_name: tok.shop_name || `Shopee #${shopId}`, error: lastChatErr.error, message: lastChatErr.message });
          continue;
        }

        const dedupShopMap = new Map();
        for (const c of shopConvs) {
          const cid = String(c.conversation_id || '');
          if (!cid) continue;
          const normSec = normalizeChatEpochSec(c.last_message_timestamp || c.latest_message_timestamp || c.last_message_time || c.update_time);
          const item = {
            ...c,
            last_message_timestamp: normSec,
            conversation_id: cid,
            shop_id: shopId,
            shop_name: tok.shop_name || `Shopee #${shopId}`,
          };
          const prev = dedupShopMap.get(cid);
          if (!prev || item.last_message_timestamp >= prev.last_message_timestamp) {
            dedupShopMap.set(cid, item);
          }
        }
        conversations.push(...dedupShopMap.values());
      }

      const inboxRaw = await env.SHOPEE_KV.get('chat_inbox:v1').catch(() => null);
      const inbox = safeJsonParse(inboxRaw, {});
      const convByKey = new Map(conversations.map((c) => [`${c.shop_id}:${c.conversation_id}`, c]));
      for (const [k, pushConv] of Object.entries(inbox)) {
        if (!pushConv || !pushConv.conversation_id) continue;
        if (targetShop && String(pushConv.shop_id || '') !== targetShop) continue;
        const pushTs = normalizeChatEpochSec(pushConv.last_message_timestamp);
        const existing = convByKey.get(k);
        if (!existing || pushTs > existing.last_message_timestamp) {
          const { messages: _omitted, ...summary } = pushConv;
          summary.last_message_timestamp = pushTs;
          convByKey.set(k, existing ? { ...existing, ...summary } : summary);
        }
      }

      const finalConversations = Array.from(convByKey.values())
        .sort((a, b) => normalizeChatEpochSec(b.last_message_timestamp) - normalizeChatEpochSec(a.last_message_timestamp))
        .slice(0, Math.max(pageSize, 50));
      const chatEvRaw = await env.SHOPEE_KV.get('recent_chat_events').catch(() => null);
      return jsonResponse({
        ok: errors.length === 0 || finalConversations.length > 0,
        connected_shops: activeShops.length ? activeShops : shopIds,
        conversations: finalConversations,
        recent_chat_events: safeJsonParse(chatEvRaw, []),
        needs_chat_permission: needsChatPermission,
        errors,
      });
    }

    // 4f. Shopee Seller Chat Messages (Thread)
    if (url.pathname === '/api/shopee/chat/messages' && request.method === 'GET') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Worker.', messages: [] }, 400);
      }
      const conversationId = (url.searchParams.get('conversation_id') || '').trim();
      let shopId = (url.searchParams.get('shop_id') || '').trim();
      const buyerIdParam = (url.searchParams.get('to_id') || '').trim();
      const pageSize = Math.min(60, Math.max(1, Number(url.searchParams.get('page_size') || 30) || 30));
      const offsetParam = (url.searchParams.get('offset') || '').trim();
      if (!conversationId) {
        return jsonResponse({ ok: false, error: 'conversation_id wajib diisi.', messages: [] }, 400);
      }
      if (!shopId) {
        const shopIds = await getConnectedShopIds(env);
        shopId = shopIds[0] || '';
      }
      const rawTok = shopId ? await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null) : null;
      let tok = safeJsonParse(rawTok, null);
      if (!tok?.access_token) {
        return jsonResponse({ ok: false, error: `Token toko ${shopId} belum tersedia.`, messages: [] }, 401);
      }

      const msgQuery = {
        conversation_id: conversationId,
        page_size: pageSize,
        ...(offsetParam ? { offset: offsetParam } : {}),
      };

      let msgRes = await shopeeFetch(env, '/api/v2/sellerchat/get_message', {
        method: 'GET',
        accessToken: tok.access_token,
        shopId,
        query: msgQuery,
      });

      if (msgRes.error && /token|auth/i.test(String(msgRes.error)) && tok.refresh_token) {
        const refreshed = await refreshShopToken(env, shopId, tok);
        if (refreshed?.access_token) {
          tok = refreshed;
          msgRes = await shopeeFetch(env, '/api/v2/sellerchat/get_message', {
            method: 'GET',
            accessToken: tok.access_token,
            shopId,
            query: msgQuery,
          });
        }
      }

      const inboxRaw = await env.SHOPEE_KV.get('chat_inbox:v1').catch(() => null);
      const inbox = safeJsonParse(inboxRaw, {});
      const cachedConv = inbox[`${shopId}:${conversationId}`] || Object.values(inbox).find((c) => String(c.conversation_id) === conversationId);
      const resolvedBuyerId = buyerIdParam || String(cachedConv?.to_id || '').trim();

      const normalizeChatMsg = (m) => {
        const fromId = String(m.from_id || '').trim();
        const toId = String(m.to_id || '').trim();
        const fromShopId = String(m.from_shop_id || '').trim();
        const isSeller = Boolean(
          m.isSeller ||
          String(m.source_type || '').toLowerCase() === 'seller' ||
          (shopId && fromShopId && Number(fromShopId) > 0 && fromShopId === shopId) ||
          (shopId && fromId && fromId === shopId) ||
          (resolvedBuyerId && Number(resolvedBuyerId) > 0 && fromId !== resolvedBuyerId && (toId === resolvedBuyerId || (fromId && Number(fromId) > 0)))
        );
        return {
          ...m,
          isSeller,
          source_type: isSeller ? 'seller' : 'buyer',
          created_timestamp: normalizeChatEpochSec(m.created_timestamp || m.message_timestamp || m.timestamp),
        };
      };

      if (msgRes.error) {
        if (cachedConv && Array.isArray(cachedConv.messages) && cachedConv.messages.length > 0) {
          cachedConv.unread_count = 0;
          await env.SHOPEE_KV.put('chat_inbox:v1', JSON.stringify(inbox)).catch(() => null);
          return jsonResponse({
            ok: true,
            source: 'webchat_push',
            shop_id: shopId || cachedConv.shop_id,
            shop_name: tok.shop_name || cachedConv.shop_name || `Shopee #${shopId}`,
            conversation_id: conversationId,
            messages: cachedConv.messages
              .map(normalizeChatMsg)
              .sort((a, b) => Number(a.created_timestamp || 0) - Number(b.created_timestamp || 0)),
          });
        }
        return jsonResponse({
          ok: false,
          shop_id: shopId,
          error: msgRes.error,
          message: msgRes.message || 'Gagal memuat pesan chat Shopee.',
          messages: [],
        }, 400);
      }

      const rawMsgs = msgRes.response?.messages || msgRes.response?.message_list || [];
      const messages = rawMsgs
        .map(normalizeChatMsg)
        .sort((a, b) => Number(a.created_timestamp || 0) - Number(b.created_timestamp || 0));
      return jsonResponse({
        ok: true,
        shop_id: shopId,
        shop_name: tok.shop_name || `Shopee #${shopId}`,
        conversation_id: conversationId,
        messages,
      });
    }

    // 4g. Send Shopee Seller Chat Reply
    if (url.pathname === '/api/shopee/chat/send' && request.method === 'POST') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Worker.' }, 400);
      }
      const body = await request.json().catch(() => ({}));
      const toId = Number(body.toId || body.to_id || 0);
      const text = String(body.text || body.message || '').trim();
      let shopId = String(body.shopId || body.shop_id || '').trim();
      const conversationId = String(body.conversationId || body.conversation_id || '').trim();

      if (!toId || !text) {
        return jsonResponse({ ok: false, error: 'toId pembeli dan isi pesan wajib diisi.' }, 400);
      }
      if (!shopId) {
        const shopIds = await getConnectedShopIds(env);
        shopId = shopIds[0] || '';
      }
      const rawTok = shopId ? await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null) : null;
      let tok = safeJsonParse(rawTok, null);
      if (!tok?.access_token) {
        return jsonResponse({ ok: false, error: `Token toko ${shopId} belum tersedia.` }, 401);
      }

      const sendPayload = {
        to_id: toId,
        message_type: 'text',
        content: { text },
      };

      let sendRes = await shopeeFetch(env, '/api/v2/sellerchat/send_message', {
        method: 'POST',
        accessToken: tok.access_token,
        shopId,
        body: sendPayload,
      });

      if (sendRes.error && /token|auth/i.test(String(sendRes.error)) && tok.refresh_token) {
        const refreshed = await refreshShopToken(env, shopId, tok);
        if (refreshed?.access_token) {
          tok = refreshed;
          sendRes = await shopeeFetch(env, '/api/v2/sellerchat/send_message', {
            method: 'POST',
            accessToken: tok.access_token,
            shopId,
            body: sendPayload,
          });
        }
      }

      if (sendRes.error) {
        return jsonResponse({
          ok: false,
          shop_id: shopId,
          error: sendRes.error,
          message: sendRes.message || 'Gagal mengirim pesan chat ke Shopee.',
          shopee_response: sendRes,
        }, 400);
      }

      if (conversationId) {
        if (sendRes.response?.message_id) {
          await shopeeFetch(env, '/api/v2/sellerchat/read_conversation', {
            method: 'POST',
            accessToken: tok.access_token,
            shopId,
            body: {
              conversation_id: Number(conversationId) || conversationId,
              last_read_message_id: String(sendRes.response.message_id),
            },
          }).catch(() => null);
        }
        const inboxRaw = await env.SHOPEE_KV.get('chat_inbox:v1').catch(() => null);
        const inbox = safeJsonParse(inboxRaw, {});
        const convKey = `${shopId}:${conversationId}`;
        if (inbox[convKey]) {
          const sentTs = Math.floor(Date.now() / 1000);
          inbox[convKey].unread_count = 0;
          inbox[convKey].latest_message_type = 'text';
          inbox[convKey].latest_message_content = { text };
          inbox[convKey].last_message_timestamp = sentTs;
          inbox[convKey].messages = Array.isArray(inbox[convKey].messages) ? inbox[convKey].messages : [];
          inbox[convKey].messages.push({
            message_id: String(sendRes.response?.message_id || `sent_${sentTs}`),
            isSeller: true,
            source_type: 'seller',
            message_type: 'text',
            content: { text },
            created_timestamp: sentTs,
          });
          await env.SHOPEE_KV.put('chat_inbox:v1', JSON.stringify(inbox)).catch(() => null);
        }
      }

      return jsonResponse({
        ok: true,
        shop_id: shopId,
        message: sendRes.response || null,
      });
    }

    // 4h. Shopee Marketing APIs (Discount, Shop Flash Sale Single/Bulk/Recurring, Auto-Boost Product)
    if (url.pathname === '/api/shopee/marketing/discounts' && request.method === 'GET') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      let shopId = (url.searchParams.get('shop_id') || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      if (!shopId) return jsonResponse({ ok: false, error: 'Belum ada toko Shopee terhubung.', discounts: [] }, 400);
      const status = (url.searchParams.get('status') || 'all').toLowerCase();
      const res = await shopeeFetchAuth(env, shopId, '/api/v2/discount/get_discount_list', {
        method: 'GET',
        query: { discount_status: status, page_no: 1, page_size: 50 },
      });
      if (res?.error) return jsonResponse({ ok: false, shop_id: shopId, error: res.error, message: res.message, discounts: [] }, 400);
      return jsonResponse({ ok: true, shop_id: shopId, discounts: res?.response?.discount_list || [], more: Boolean(res?.response?.more) });
    }

    if (url.pathname === '/api/shopee/marketing/discounts/create' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      const discountName = String(body.discountName || body.discount_name || '').trim().slice(0, 150);
      const startTime = Number(body.startTime || body.start_time || 0);
      const endTime = Number(body.endTime || body.end_time || 0);
      if (!shopId || !discountName || !startTime || !endTime || endTime <= startTime) {
        return jsonResponse({ ok: false, error: 'Nama diskon, waktu mulai, dan waktu selesai wajib valid.' }, 400);
      }
      const createRes = await shopeeFetchAuth(env, shopId, '/api/v2/discount/add_discount', {
        method: 'POST',
        body: { discount_name: discountName, start_time: Math.floor(startTime), end_time: Math.floor(endTime) },
      });
      if (createRes?.error) {
        return jsonResponse({ ok: false, error: createRes.error, message: createRes.message }, 400);
      }
      const discountId = createRes?.response?.discount_id;
      let itemResult = null;
      if (discountId && Array.isArray(body.items) && body.items.length > 0) {
        const itemList = body.items.map((it) => {
          const entry = {
            item_id: Number(it.item_id),
            purchase_limit: Math.max(0, Number(it.purchase_limit || 0)),
          };
          if (Array.isArray(it.model_list) && it.model_list.length > 0) {
            entry.model_list = it.model_list.map((m) => ({
              model_id: Number(m.model_id),
              model_promotion_price: Number(m.promotion_price || m.model_promotion_price),
            }));
          } else {
            entry.item_promotion_price = Number(it.promotion_price || it.item_promotion_price || 0);
          }
          return entry;
        }).filter((x) => Number.isFinite(x.item_id) && x.item_id > 0);
        if (itemList.length > 0) {
          itemResult = await shopeeFetchAuth(env, shopId, '/api/v2/discount/add_discount_item', {
            method: 'POST',
            body: { discount_id: Number(discountId), item_list: itemList },
          });
        }
      }
      return jsonResponse({
        ok: true,
        shop_id: shopId,
        discount_id: discountId,
        item_result: itemResult?.response || itemResult?.error || null,
        item_error: itemResult?.message || itemResult?.error || null,
      });
    }

    if (url.pathname === '/api/shopee/marketing/discounts/end' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      const discountId = Number(body.discountId || body.discount_id || 0);
      if (!shopId || !discountId) return jsonResponse({ ok: false, error: 'discountId wajib diisi.' }, 400);
      const res = await shopeeFetchAuth(env, shopId, '/api/v2/discount/end_discount', {
        method: 'POST',
        body: { discount_id: discountId },
      });
      if (res?.error) return jsonResponse({ ok: false, error: res.error, message: res.message }, 400);
      return jsonResponse({ ok: true, shop_id: shopId, discount_id: discountId, response: res?.response || null });
    }

    if (url.pathname === '/api/shopee/marketing/discounts/detail' && request.method === 'GET') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      let shopId = (url.searchParams.get('shop_id') || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      const discountId = Number(url.searchParams.get('discount_id') || 0);
      if (!shopId || !discountId) return jsonResponse({ ok: false, error: 'shop_id dan discount_id wajib diisi.' }, 400);
      const res = await shopeeFetchAuth(env, shopId, '/api/v2/discount/get_discount', {
        method: 'GET',
        query: { discount_id: discountId, page_no: 1, page_size: 100 },
      });
      if (res?.error) return jsonResponse({ ok: false, shop_id: shopId, error: res.error, message: res.message }, 400);
      return jsonResponse({
        ok: true,
        shop_id: shopId,
        discount: res?.response || null,
        items: res?.response?.item_list || [],
      });
    }

    if (url.pathname === '/api/shopee/marketing/discounts/update' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      const discountId = Number(body.discountId || body.discount_id || 0);
      if (!shopId || !discountId) return jsonResponse({ ok: false, error: 'discount_id wajib diisi.' }, 400);

      let infoResult = null;
      const updatePayload = { discount_id: discountId };
      if (body.discount_name || body.discountName) updatePayload.discount_name = String(body.discount_name || body.discountName).trim().slice(0, 150);
      if (body.start_time || body.startTime) updatePayload.start_time = Math.floor(Number(body.start_time || body.startTime));
      if (body.end_time || body.endTime) updatePayload.end_time = Math.floor(Number(body.end_time || body.endTime));
      if (Object.keys(updatePayload).length > 1) {
        infoResult = await shopeeFetchAuth(env, shopId, '/api/v2/discount/update_discount', {
          method: 'POST',
          body: updatePayload,
        });
        if (infoResult?.error) {
          return jsonResponse({ ok: false, step: 'update_discount', error: infoResult.error, message: infoResult.message }, 400);
        }
      }

      const normalizeDiscItems = (arr) => (Array.isArray(arr) ? arr : []).map((it) => {
        const entry = {
          item_id: Number(it.item_id),
          purchase_limit: Math.max(0, Number(it.purchase_limit || 0)),
        };
        if (Array.isArray(it.model_list) && it.model_list.length > 0) {
          entry.model_list = it.model_list.map((m) => ({
            model_id: Number(m.model_id),
            model_promotion_price: Number(m.promotion_price || m.model_promotion_price),
          }));
        } else if (it.promotion_price || it.item_promotion_price) {
          entry.item_promotion_price = Number(it.promotion_price || it.item_promotion_price || 0);
        }
        return entry;
      }).filter((x) => Number.isFinite(x.item_id) && x.item_id > 0);

      let itemResult = null;
      const updItems = normalizeDiscItems(body.items);
      if (updItems.length > 0) {
        itemResult = await shopeeFetchAuth(env, shopId, '/api/v2/discount/update_discount_item', {
          method: 'POST',
          body: { discount_id: discountId, item_list: updItems },
        });
      }
      let addResult = null;
      const addItems = normalizeDiscItems(body.addItems);
      if (addItems.length > 0) {
        addResult = await shopeeFetchAuth(env, shopId, '/api/v2/discount/add_discount_item', {
          method: 'POST',
          body: { discount_id: discountId, item_list: addItems },
        });
      }
      if (itemResult?.error) {
        return jsonResponse({ ok: false, step: 'update_discount_item', error: itemResult.error, message: itemResult.message }, 400);
      }
      return jsonResponse({
        ok: true,
        shop_id: shopId,
        discount_id: discountId,
        info_result: infoResult?.response || null,
        item_result: itemResult?.response || null,
        add_result: addResult?.response || addResult?.error || null,
      });
    }

    if (url.pathname === '/api/shopee/marketing/flash-sale/slots' && request.method === 'GET') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      let shopId = (url.searchParams.get('shop_id') || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      if (!shopId) return jsonResponse({ ok: false, error: 'Belum ada toko Shopee terhubung.', slots: [] }, 400);
      const nowSec = Math.floor(Date.now() / 1000);
      const startTime = Number(url.searchParams.get('start_time') || nowSec + 60);
      const endTime = Number(url.searchParams.get('end_time') || nowSec + 14 * 86400);
      const res = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/get_time_slot_id', {
        method: 'GET',
        query: { start_time: Math.floor(startTime), end_time: Math.floor(endTime) },
      });
      if (res?.error) return jsonResponse({ ok: false, shop_id: shopId, error: res.error, message: res.message, slots: [] }, 400);
      return jsonResponse({ ok: true, shop_id: shopId, slots: Array.isArray(res?.response) ? res.response : [] });
    }

    if (url.pathname === '/api/shopee/marketing/flash-sale/list' && request.method === 'GET') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      let shopId = (url.searchParams.get('shop_id') || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      if (!shopId) return jsonResponse({ ok: false, error: 'Belum ada toko Shopee terhubung.', flashSales: [] }, 400);
      const typeVal = Number(url.searchParams.get('type') ?? 0); // 0=all, 1=upcoming, 2=ongoing, 3=expired
      const res = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/get_shop_flash_sale_list', {
        method: 'GET',
        query: { type: typeVal, offset: 0, limit: 50 },
      });
      if (res?.error) return jsonResponse({ ok: false, shop_id: shopId, error: res.error, message: res.message, flashSales: [] }, 400);
      return jsonResponse({ ok: true, shop_id: shopId, flashSales: res?.response?.flash_sale_list || [] });
    }

    if (url.pathname === '/api/shopee/marketing/flash-sale/create' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      const timeslotId = Number(body.timeslotId || body.timeslot_id || 0);
      if (!shopId || !timeslotId) return jsonResponse({ ok: false, error: 'timeslotId wajib dipilih.' }, 400);
      const out = await createAndPopulateFlashSale(env, shopId, timeslotId, body.items || [], body.autoEnable !== false);
      return jsonResponse({ ...out, shop_id: shopId }, out.ok || out.flash_sale_id ? 200 : 400);
    }

    if (url.pathname === '/api/shopee/marketing/flash-sale/detail' && request.method === 'GET') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      let shopId = (url.searchParams.get('shop_id') || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      const flashSaleId = Number(url.searchParams.get('flash_sale_id') || 0);
      if (!shopId || !flashSaleId) return jsonResponse({ ok: false, error: 'shop_id dan flash_sale_id wajib diisi.' }, 400);
      const [infoRes, itemsRes] = await Promise.all([
        shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/get_shop_flash_sale', {
          method: 'GET',
          query: { flash_sale_id: flashSaleId },
        }),
        shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/get_shop_flash_sale_items', {
          method: 'GET',
          query: { flash_sale_id: flashSaleId, offset: 0, limit: 100 },
        }),
      ]);
      if (infoRes?.error && itemsRes?.error) {
        return jsonResponse({ ok: false, error: infoRes.error, message: infoRes.message }, 400);
      }
      return jsonResponse({
        ok: true,
        shop_id: shopId,
        flash_sale_id: flashSaleId,
        info: infoRes?.response || null,
        items: itemsRes?.response?.item_info || itemsRes?.response?.items || [],
        models: itemsRes?.response?.models || [],
        item_error: itemsRes?.error ? (itemsRes.message || itemsRes.error) : null,
      });
    }

    if (url.pathname === '/api/shopee/marketing/flash-sale/update' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      const flashSaleId = Number(body.flashSaleId || body.flash_sale_id || 0);
      if (!shopId || !flashSaleId) return jsonResponse({ ok: false, error: 'flash_sale_id wajib diisi.' }, 400);

      let statusRes = null;
      if (body.status === 1 || body.status === 2) {
        statusRes = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/update_shop_flash_sale', {
          method: 'POST',
          body: { flash_sale_id: flashSaleId, status: Number(body.status) },
        });
        if (statusRes?.error) {
          return jsonResponse({ ok: false, step: 'update_status', error: statusRes.error, message: statusRes.message }, 400);
        }
      }

      const itemsInput = Array.isArray(body.items) ? body.items : [];
      let itemRes = null;
      if (itemsInput.length > 0) {
        const cleanItems = itemsInput.map((it) => {
          const entry = {
            item_id: Number(it.item_id),
            purchase_limit: Math.max(0, Number(it.purchase_limit || 0)),
          };
          if (Array.isArray(it.models) && it.models.length > 0) {
            entry.models = it.models.map((m) => ({
              model_id: Number(m.model_id),
              status: m.status === 0 ? 0 : 1,
              input_promo_price: Number(m.input_promo_price),
              stock: Math.max(1, Number(m.stock || 1)),
            }));
          } else {
            entry.item_input_promo_price = Number(it.item_input_promo_price || 0);
            entry.item_stock = Math.max(1, Number(it.item_stock || 1));
          }
          return entry;
        }).filter((x) => Number.isFinite(x.item_id) && x.item_id > 0);
        if (cleanItems.length > 0) {
          itemRes = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/update_shop_flash_sale_items', {
            method: 'POST',
            body: { flash_sale_id: flashSaleId, items: cleanItems },
          });
          if (itemRes?.error) {
            return jsonResponse({ ok: false, step: 'update_items', error: itemRes.error, message: itemRes.message }, 400);
          }
        }
      }
      return jsonResponse({
        ok: true,
        shop_id: shopId,
        flash_sale_id: flashSaleId,
        status_result: statusRes?.response || null,
        item_result: itemRes?.response || null,
      });
    }

    if (url.pathname === '/api/shopee/marketing/flash-sale/delete' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      const flashSaleId = Number(body.flashSaleId || body.flash_sale_id || 0);
      if (!shopId || !flashSaleId) return jsonResponse({ ok: false, error: 'flash_sale_id wajib diisi.' }, 400);
      const res = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/delete_shop_flash_sale', {
        method: 'POST',
        body: { flash_sale_id: flashSaleId },
      });
      if (res?.error) {
        const msg = String(res.message || res.error || '');
        const friendly = /ongoing|started|cannot delete|status/i.test(msg)
          ? `Flash Sale yang sedang berjalan tidak dapat dihapus oleh Shopee. Nonaktifkan lewat tombol Edit dulu. (${msg})`
          : msg;
        return jsonResponse({ ok: false, error: res.error, message: friendly }, 400);
      }
      return jsonResponse({ ok: true, shop_id: shopId, flash_sale_id: flashSaleId, response: res?.response || null });
    }

    if (url.pathname === '/api/shopee/marketing/flash-sale/bulk' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      const startTime = Number(body.startTime || 0);
      const endTime = Number(body.endTime || 0);
      const startHour = Number(body.startHour ?? 0);
      const endHour = Number(body.endHour ?? 23);
      if (!shopId || !startTime || !endTime || endTime <= startTime) {
        return jsonResponse({ ok: false, error: 'Rentang tanggal mulai dan selesai wajib valid.' }, 400);
      }
      const slotsRes = await shopeeFetchAuth(env, shopId, '/api/v2/shop_flash_sale/get_time_slot_id', {
        method: 'GET',
        query: { start_time: Math.floor(startTime), end_time: Math.floor(endTime) },
      });
      if (slotsRes?.error) return jsonResponse({ ok: false, error: slotsRes.error, message: slotsRes.message }, 400);
      const allSlots = Array.isArray(slotsRes?.response) ? slotsRes.response : [];
      const matched = allSlots.filter((s) => {
        const wp = getWibDateParts(s.start_time);
        return startHour <= endHour
          ? (wp.hour >= startHour && wp.hour <= endHour)
          : (wp.hour >= startHour || wp.hour <= endHour);
      }).slice(0, 20);
      const results = [];
      for (const s of matched) {
        results.push(await createAndPopulateFlashSale(env, shopId, s.timeslot_id, body.items || [], body.autoEnable !== false));
      }
      return jsonResponse({
        ok: true,
        shop_id: shopId,
        matchedCount: matched.length,
        createdCount: results.filter((r) => r.flash_sale_id).length,
        results,
      });
    }

    if (url.pathname === '/api/shopee/marketing/flash-sale/recurring') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      let shopId = (url.searchParams.get('shop_id') || '').trim();
      if (request.method === 'GET') {
        if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
        const rules = shopId ? safeJsonParse(await env.SHOPEE_KV.get(getRecurringFsKey(env, shopId)).catch(() => null), []) : [];
        return jsonResponse({ ok: true, shop_id: shopId, rules: Array.isArray(rules) ? rules : [] });
      }
      const body = await request.json().catch(() => ({}));
      if (!shopId) shopId = String(body.shopId || body.shop_id || '').trim() || (await getConnectedShopIds(env))[0] || '';
      if (!shopId) return jsonResponse({ ok: false, error: 'Belum ada toko Shopee terhubung.' }, 400);
      const key = getRecurringFsKey(env, shopId);
      const rules = safeJsonParse(await env.SHOPEE_KV.get(key).catch(() => null), []);
      const list = Array.isArray(rules) ? rules : [];
      if (request.method === 'POST') {
        const ruleId = String(body.id || `rfs_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
        const entry = {
          id: ruleId,
          name: String(body.name || 'Flash Sale Rutin').slice(0, 120),
          enabled: body.enabled !== false,
          startHour: Math.max(0, Math.min(23, Number(body.startHour ?? 0))),
          endHour: Math.max(0, Math.min(23, Number(body.endHour ?? 23))),
          daysOfWeek: Array.isArray(body.daysOfWeek) && body.daysOfWeek.length ? body.daysOfWeek.map(Number) : [0, 1, 2, 3, 4, 5, 6],
          items: Array.isArray(body.items) ? body.items : [],
          autoEnable: body.autoEnable !== false,
          createdSlotIds: [],
          updatedAt: new Date().toISOString(),
        };
        const existingIdx = list.findIndex((r) => r.id === ruleId);
        if (existingIdx >= 0) {
          entry.createdSlotIds = list[existingIdx].createdSlotIds || [];
          list[existingIdx] = entry;
        } else {
          list.unshift(entry);
        }
        await env.SHOPEE_KV.put(key, JSON.stringify(list.slice(0, 30)));
        const runNow = body.runNow ? await runRecurringFlashSalesForShop(env, shopId) : null;
        return jsonResponse({ ok: true, shop_id: shopId, rules: list.slice(0, 30), runNow });
      }
      if (request.method === 'DELETE') {
        const delId = String(body.id || url.searchParams.get('id') || '').trim();
        const next = list.filter((r) => String(r.id) !== delId);
        try {
          await env.SHOPEE_KV.put(key, JSON.stringify(next));
        } catch (kvErr) {
          const msg = String(kvErr?.message || kvErr || '');
          return jsonResponse({
            ok: false,
            error: /limit exceeded/i.test(msg)
              ? 'Batas tulis Cloudflare KV harian (1.000/hari) sedang habis. Coba hapus lagi setelah reset pukul 07:00 WIB.'
              : msg,
          }, 429);
        }
        return jsonResponse({ ok: true, shop_id: shopId, rules: next });
      }
    }

    if (url.pathname === '/api/shopee/marketing/boost/status' && request.method === 'GET') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      let shopId = (url.searchParams.get('shop_id') || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      if (!shopId) return jsonResponse({ ok: false, error: 'Belum ada toko Shopee terhubung.' }, 400);
      const [boostRes, cfgRaw] = await Promise.all([
        shopeeFetchAuth(env, shopId, '/api/v2/product/get_boosted_list', { method: 'GET' }),
        env.SHOPEE_KV.get(getBoostConfigKey(env, shopId)).catch(() => null),
      ]);
      const cfg = safeJsonParse(cfgRaw, { enabled: false, itemIds: [], cursor: 0 });
      return jsonResponse({
        ok: !boostRes?.error,
        shop_id: shopId,
        boostedList: boostRes?.response?.item_list || [],
        config: cfg,
        error: boostRes?.error || null,
        message: boostRes?.message || null,
      });
    }

    if (url.pathname === '/api/shopee/marketing/boost/config' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      if (!shopId) return jsonResponse({ ok: false, error: 'Belum ada toko Shopee terhubung.' }, 400);
      const key = getBoostConfigKey(env, shopId);
      const prev = safeJsonParse(await env.SHOPEE_KV.get(key).catch(() => null), {});
      const itemIds = Array.isArray(body.itemIds)
        ? [...new Set(body.itemIds.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 100)
        : (prev.itemIds || []);
      const next = {
        enabled: Boolean(body.enabled),
        itemIds,
        cursor: Number(prev.cursor || 0) % Math.max(1, itemIds.length),
        lastBoostAt: prev.lastBoostAt || null,
        lastBoostIds: prev.lastBoostIds || [],
        updatedAt: new Date().toISOString(),
      };
      await env.SHOPEE_KV.put(key, JSON.stringify(next));
      return jsonResponse({ ok: true, shop_id: shopId, config: next });
    }

    if (url.pathname === '/api/shopee/marketing/boost/now' && request.method === 'POST') {
      if (!env.SHOPEE_KV) return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang.' }, 400);
      const body = await request.json().catch(() => ({}));
      let shopId = String(body.shopId || body.shop_id || '').trim();
      if (!shopId) shopId = (await getConnectedShopIds(env))[0] || '';
      if (!shopId) return jsonResponse({ ok: false, error: 'Belum ada toko Shopee terhubung.' }, 400);
      if (Array.isArray(body.itemIds) && body.itemIds.length > 0) {
        const directIds = body.itemIds.map(Number).filter((n) => Number.isFinite(n) && n > 0).slice(0, 5);
        const boostRes = await shopeeFetchAuth(env, shopId, '/api/v2/product/boost_item', {
          method: 'POST',
          body: { item_id_list: directIds },
        });
        if (boostRes?.error) return jsonResponse({ ok: false, error: boostRes.error, message: boostRes.message }, 400);
        return jsonResponse({ ok: true, shop_id: shopId, boosted: boostRes?.response?.success_list || directIds, failure_list: boostRes?.response?.failure_list || [] });
      }
      const out = await runAutoBoostForShop(env, shopId, true);
      return jsonResponse({ ...out, shop_id: shopId }, out.ok ? 200 : 400);
    }

    // 5. Signature Preview
    if (url.pathname === '/api/shopee/sign-preview' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const partnerId = String(body.partnerId || env.SHOPEE_PARTNER_ID || '');
      const partnerKey = String(body.partnerKey || env.SHOPEE_PARTNER_KEY || 'sandbox_partner_key');
      const apiPath = String(body.apiPath || '/api/v2/logistics/ship_order');
      const accessToken = String(body.accessToken || '');
      const shopId = String(body.shopId || '');
      const timestamp = Math.floor(Date.now() / 1000);
      const baseString = `${partnerId}${apiPath}${timestamp}${accessToken}${shopId}`;
      const sign = await hmacSha256Hex(partnerKey, baseString);
      return jsonResponse({ timestamp, baseString, sign, sandbox: !body.partnerKey && !env.SHOPEE_PARTNER_KEY });
    }

    // 5b. AI Auto-Reply 24/7 Settings Sync (stored in R2 to save KV write quota)
    if (url.pathname === '/api/ai/settings' && request.method === 'GET') {
      const [config, st] = await Promise.all([
        readAiAutoReplyConfig(env),
        readAiAutoReplyState(env),
      ]);
      return jsonResponse({
        ok: true,
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        r2Bound: Boolean(env.LABELS_R2),
        config,
        recentReplies: (st?.recentReplies || []).slice(0, 10),
      });
    }

    if (url.pathname === '/api/ai/settings' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const rawCfg = body.aiSettings && typeof body.aiSettings === 'object' ? body.aiSettings : body;
      const saved = await writeAiAutoReplyConfig(env, {
        ...rawCfg,
        catalogSummary: body.catalogSummary ?? rawCfg.catalogSummary ?? '',
      });
      if (!saved.ok) {
        return jsonResponse({ ok: false, error: saved.error }, 400);
      }
      return jsonResponse({
        ok: true,
        storage: saved.storage,
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        config: saved.config,
      });
    }

    // 6. AI Shopee Chat Reply (Cloudflare Worker + Gemini Interactions API)
    if (url.pathname === '/api/ai/shopee-chat-reply' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      try {
        const result = await generateShopeeAiReply(env, {
          buyerMessage: body.buyerMessage,
          buyerName: body.buyerName,
          orderContext: body.orderContext && typeof body.orderContext === 'object' ? body.orderContext : null,
          catalogSummary: body.catalogSummary || '',
          aiSettings: body.aiSettings && typeof body.aiSettings === 'object' ? body.aiSettings : {},
        });
        return jsonResponse(result);
      } catch (aiErr) {
        const status = Number(aiErr?.status) || 502;
        const isAbort = aiErr?.name === 'AbortError' || /abort|timeout/i.test(String(aiErr?.message || ''));
        return jsonResponse({
          error: isAbort
            ? 'Permintaan AI timeout. Silakan coba lagi atau ringkas katalog/info toko.'
            : (aiErr?.message || 'Gagal menghubungi Gemini API dari Worker.'),
        }, isAbort ? 504 : status);
      }
    }

    // 7. Native Web Push Endpoints (24/7 on Cloudflare Worker + SHOPEE_KV — no PUSH_RELAY_URL needed)
    if (url.pathname === '/api/push/public-key' && request.method === 'GET') {
      try {
        const keys = await getOrCreateVapidKeys(env);
        return jsonResponse({ ok: true, publicKey: keys.publicKeyB64, source: keys.source, engine: 'cloudflare-worker' });
      } catch (pushErr) {
        return jsonResponse({ ok: false, error: pushErr?.message || 'Gagal menyiapkan VAPID key di Worker.' }, 500);
      }
    }

    if (url.pathname === '/api/push/status' && request.method === 'GET') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Cloudflare Worker.', count: 0 }, 400);
      }
      const subs = await loadPushSubs(env);
      const uid = String(url.searchParams.get('uid') || '').trim();
      const matchedCount = uid ? subs.filter((s) => s.uid === uid).length : subs.length;
      return jsonResponse({ ok: true, count: subs.length, matchedCount, engine: 'cloudflare-worker' });
    }

    if (url.pathname === '/api/push/subscribe' && request.method === 'POST') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Cloudflare Worker.' }, 400);
      }
      const body = await request.json().catch(() => ({}));
      const sub = body?.subscription;
      if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
        return jsonResponse({ ok: false, error: 'Data subscription Web Push tidak lengkap.' }, 400);
      }
      const uid = String(body?.uid || '').trim().slice(0, 128);
      const userAgent = String(request.headers.get('User-Agent') || '').slice(0, 180);
      const list = await loadPushSubs(env);
      const next = list.filter((s) => s?.subscription?.endpoint !== sub.endpoint);
      next.unshift({
        uid,
        subscription: {
          endpoint: String(sub.endpoint),
          expirationTime: sub.expirationTime ?? null,
          keys: {
            p256dh: String(sub.keys.p256dh),
            auth: String(sub.keys.auth),
          },
        },
        userAgent,
        updatedAt: new Date().toISOString(),
      });
      await savePushSubs(env, next);
      return jsonResponse({ ok: true, total: Math.min(next.length, 50), engine: 'cloudflare-worker' });
    }

    if (url.pathname === '/api/push/unsubscribe' && request.method === 'POST') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Cloudflare Worker.' }, 400);
      }
      const body = await request.json().catch(() => ({}));
      const endpoint = String(body?.endpoint || '').trim();
      const list = await loadPushSubs(env);
      const next = endpoint ? list.filter((s) => s?.subscription?.endpoint !== endpoint) : list;
      if (next.length !== list.length) {
        await savePushSubs(env, next);
      }
      return jsonResponse({ ok: true, total: next.length, engine: 'cloudflare-worker' });
    }

    if (url.pathname === '/api/push/test' && request.method === 'POST') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Cloudflare Worker.' }, 400);
      }
      const body = await request.json().catch(() => ({}));
      const uid = String(body?.uid || '').trim().slice(0, 128);
      const result = await sendPushViaWorker(
        env,
        {
          title: body?.title || 'NextSeller OMS',
          body: body?.body || 'Tes push notifikasi 24/7 dari Cloudflare Worker berhasil!',
          url: body?.url || '/m/orders',
          tag: 'nextseller-test',
        },
        uid
      );
      if (result.total === 0) {
        return jsonResponse({ ok: false, error: 'Belum ada perangkat yang terdaftar. Aktifkan toggle Push Notifikasi terlebih dahulu.', ...result }, 404);
      }
      return jsonResponse({ ok: result.sent > 0, engine: 'cloudflare-worker', ...result }, result.sent > 0 ? 200 : 502);
    }

    if (url.pathname === '/api/push/send' && request.method === 'POST') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ ok: false, error: 'SHOPEE_KV belum terpasang di Cloudflare Worker.' }, 400);
      }
      const body = await request.json().catch(() => ({}));
      const uid = String(body?.uid || '').trim().slice(0, 128);
      const result = await sendPushViaWorker(
        env,
        {
          title: body?.title || 'NextSeller OMS',
          body: body?.body || '',
          url: body?.url || '/m/orders',
          tag: body?.tag || 'nextseller-event',
        },
        uid
      );
      return jsonResponse({ ok: result.sent > 0 || result.total === 0, engine: 'cloudflare-worker', ...result });
    }

    return jsonResponse({ service: 'SellerHub Shopee Worker', status: 'running' });
    } catch (err) {
      return jsonResponse({ error: err?.message || 'Internal Worker Error' }, 500);
    }
  },

  // Cron Trigger: refresh Shopee access_token (>= 2h old), auto-pack READY_TO_SHIP, and backfill R2 labels within 50-subrequest Free Plan cap
  async scheduled(_event, env) {
    if (!env.SHOPEE_KV || !env.SHOPEE_PARTNER_ID || !env.SHOPEE_PARTNER_KEY) return;
    let cronSubLeft = 45;
    const nowMinute = Math.floor(Date.now() / 60000);
    cronSubLeft -= 2;
    const [autoCfg, shopIds] = await Promise.all([
      getAutoArrangeConfig(env),
      getConnectedShopIds(env),
    ]);
    if (!shopIds.length) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const fromSec = nowSec - 14 * 86400;
    const cronEvents = [];

    // Rotate starting shop each minute so multi-shop setups share the 50-subrequest Cron budget fairly
    const startShopIdx = nowMinute % shopIds.length;
    const rotatedShopIds = shopIds.map((_, i) => shopIds[(startShopIdx + i) % shopIds.length]);

    for (const shopId of rotatedShopIds) {
      if (cronSubLeft < 8) break;
      try {
        cronSubLeft--;
        const raw = await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null);
        if (!raw) continue;
        let saved = safeJsonParse(raw, null);
        if (!saved?.refresh_token || !saved?.access_token) continue;

        const targetShopId = String(saved.shop_id || shopId);
        const savedAgeMs = Date.now() - Date.parse(saved.saved_at || 0);
        if ((!saved.saved_at || Number.isNaN(savedAgeMs) || savedAgeMs > 2 * 3600 * 1000) && cronSubLeft >= 6) {
          cronSubLeft -= 2;
          const refreshed = await refreshShopToken(env, targetShopId, saved);
          if (refreshed?.access_token) saved = refreshed;
        }

        // Keep at least 26 subrequests reserved for R2 label backfill when LABELS_R2 is bound
        const reserveForR2 = env.LABELS_R2 ? 26 : 0;
        if (autoCfg.enabled && saved.access_token && cronSubLeft > reserveForR2 + 3) {
          const listQuery = {
            time_range_field: 'update_time',
            time_from: fromSec,
            time_to: nowSec,
            page_size: 20,
            order_status: 'READY_TO_SHIP',
          };
          cronSubLeft--;
          let listRes = await shopeeFetch(env, '/api/v2/order/get_order_list', {
            method: 'GET',
            accessToken: saved.access_token,
            shopId: targetShopId,
            query: listQuery,
          }).catch(() => null);

          if (listRes?.error && /token|auth/i.test(String(listRes.error)) && saved.refresh_token && cronSubLeft > reserveForR2 + 5) {
            cronSubLeft -= 2;
            const refreshed = await refreshShopToken(env, targetShopId, saved);
            if (refreshed?.access_token) {
              saved = refreshed;
              cronSubLeft--;
              listRes = await shopeeFetch(env, '/api/v2/order/get_order_list', {
                method: 'GET',
                accessToken: saved.access_token,
                shopId: targetShopId,
                query: listQuery,
              }).catch(() => null);
            }
          }

          const maxPackBudget = Math.max(0, Math.min(6, Math.floor((cronSubLeft - reserveForR2) / 3)));
          const readyOrders = (listRes?.response?.order_list || []).slice(0, maxPackBudget);
          for (const o of readyOrders) {
            if (!o?.order_sn || cronSubLeft <= reserveForR2 + 2) break;
            cronSubLeft -= 3; // token read + get_shipping_parameter + ship_order
            const res = await autoArrangeOrder(env, targetShopId, o.order_sn, autoCfg.defaultMethod, {
              skipTracking: true,
              pickupDatePref: autoCfg.pickupDatePref,
              pickupTimePref: autoCfg.pickupTimePref,
            }).catch((e) => ({
              arranged: false,
              reason: e?.message || 'cron_auto_pack_error',
            }));
            cronEvents.push({
              id: `cron_${Date.now()}_${o.order_sn}`,
              receivedAt: new Date().toISOString(),
              code: 'cron_auto_pack',
              shop_id: targetShopId,
              data: { order_sn: o.order_sn, method: autoCfg.defaultMethod },
              autoArrangeResult: res,
            });
          }
        }

        // 24/7 R2 Shipping Label Auto-Backfill (PROCESSED, last 14 days) & Auto-Delete (SHIPPED/CANCELLED)
        if (env.LABELS_R2 && saved.access_token && cronSubLeft >= 10) {
          const backfillBudget = Math.min(34, cronSubLeft - 2);
          const bf = await runBatchR2BackfillForShop(env, targetShopId, saved.access_token, {
            maxDownloads: 6,
            maxInspect: 20,
            subrequestsLeft: backfillBudget,
          }).catch(() => null);
          if (bf && typeof bf.subrequestsRemaining === 'number') {
            const spent = Math.max(0, backfillBudget - bf.subrequestsRemaining);
            cronSubLeft = Math.max(0, cronSubLeft - spent);
          } else {
            cronSubLeft = Math.max(0, cronSubLeft - backfillBudget);
          }
        }

        // Stagger Marketing automation so it never starves R2 shipping label backfill
        if (saved.access_token && cronSubLeft >= 8 && (nowMinute % 5 === 0)) {
          cronSubLeft -= 4;
          const boostOut = await runAutoBoostForShop(env, targetShopId, false).catch(() => null);
          if (boostOut?.boosted?.length) {
            cronEvents.push({
              id: `cron_boost_${Date.now()}_${targetShopId}`,
              receivedAt: new Date().toISOString(),
              code: 'cron_auto_boost',
              shop_id: targetShopId,
              data: { boosted: boostOut.boosted },
            });
          }
        }
        if (saved.access_token && cronSubLeft >= 10 && (nowMinute % 15 === 0)) {
          cronSubLeft -= 6;
          const fsOut = await runRecurringFlashSalesForShop(env, targetShopId).catch(() => null);
          if (fsOut?.created > 0) {
            cronEvents.push({
              id: `cron_fs_${Date.now()}_${targetShopId}`,
              receivedAt: new Date().toISOString(),
              code: 'cron_recurring_flash_sale',
              shop_id: targetShopId,
              data: { created: fsOut.created },
            });
          }
        }
      } catch {
        // Isolate per-shop errors in cron
      }
    }

    if (cronEvents.length > 0 && cronSubLeft >= 2 && (env.LABELS_R2 || env.SHOPEE_KV)) {
      await appendRecentEvents(env, cronEvents, 50).catch(() => null);
    }
  },
};
