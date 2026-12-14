/**
 * SellerHub — Cloudflare Worker (24/7 Free Tier)
 * Handles Shopee Open Platform v2 Webhooks, OAuth Token Auto-Refresh (Cron),
 * and Instant Auto-Arrange Shipment (Drop Off & Pickup) even when browser is closed.
 *
 * Zero npm dependencies: uses standard Web Crypto & Fetch APIs.
 */

const SHOPEE_HOSTS = {
  sandbox: 'https://partner.test-stable.shopeemobile.com',
  production: 'https://partner.shopeemobile.com',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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
  const partnerId = String(env.SHOPEE_PARTNER_ID || '');
  const partnerKey = String(env.SHOPEE_PARTNER_KEY || '');
  const baseString = `${partnerId}${apiPath}${timestamp}${accessToken}${shopId}`;
  const sign = await hmacSha256Hex(partnerKey, baseString);
  return { timestamp, sign, baseString };
}

async function shopeeFetch(env, apiPath, { method = 'GET', accessToken = '', shopId = '', body = null } = {}) {
  const host = getShopeeHost(env);
  const partnerId = String(env.SHOPEE_PARTNER_ID || '');
  const { timestamp, sign } = await signShopeeRequest(env, apiPath, accessToken, shopId);

  const params = new URLSearchParams({
    partner_id: partnerId,
    timestamp: String(timestamp),
    sign,
  });
  if (accessToken) params.set('access_token', accessToken);
  if (shopId) params.set('shop_id', String(shopId));

  const url = `${host}${apiPath}?${params.toString()}`;
  const resp = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return resp.json();
}

async function autoArrangeOrder(env, shopId, orderSn) {
  if (!env.SHOPEE_KV) {
    return { skipped: true, reason: 'SHOPEE_KV binding not configured yet' };
  }
  const tokenRaw = await env.SHOPEE_KV.get(`token:${shopId}`);
  if (!tokenRaw) {
    return { skipped: true, reason: `No OAuth token stored for shop ${shopId}` };
  }
  const tokenData = JSON.parse(tokenRaw);
  const accessToken = tokenData.access_token;

  // 1. Fetch shipping parameter (valid pickup addresses & time slots, or dropoff support)
  const paramRes = await shopeeFetch(
    env,
    '/api/v2/logistics/get_shipping_parameter',
    { method: 'GET', accessToken, shopId }
  );

  // Note: get_shipping_parameter requires order_sn query param in v2
  const host = getShopeeHost(env);
  const apiPath = '/api/v2/logistics/get_shipping_parameter';
  const { timestamp, sign } = await signShopeeRequest(env, apiPath, accessToken, shopId);
  const q = new URLSearchParams({
    partner_id: String(env.SHOPEE_PARTNER_ID),
    timestamp: String(timestamp),
    sign,
    access_token: accessToken,
    shop_id: String(shopId),
    order_sn: orderSn,
  });
  const paramResp = await fetch(`${host}${apiPath}?${q.toString()}`).then((r) => r.json()).catch(() => paramRes);

  const preferredMethod = env.DEFAULT_SHIPPING_METHOD === 'dropoff' ? 'dropoff' : 'pickup';
  const info = paramResp?.response || {};
  let shipBody = { order_sn: orderSn };

  if (preferredMethod === 'pickup' && info.pickup?.address_list?.length) {
    const addr = info.pickup.address_list[0];
    const slot = addr.time_slot_list?.[0];
    shipBody.pickup = {
      address_id: addr.address_id,
      ...(slot?.pickup_time_id ? { pickup_time_id: slot.pickup_time_id } : {}),
    };
  } else if (info.dropoff) {
    shipBody.dropoff = {};
  } else if (info.pickup?.address_list?.length) {
    const addr = info.pickup.address_list[0];
    const slot = addr.time_slot_list?.[0];
    shipBody.pickup = {
      address_id: addr.address_id,
      ...(slot?.pickup_time_id ? { pickup_time_id: slot.pickup_time_id } : {}),
    };
  }

  // 2. Call ship_order immediately
  const shipRes = await shopeeFetch(env, '/api/v2/logistics/ship_order', {
    method: 'POST',
    accessToken,
    shopId,
    body: shipBody,
  });

  return {
    arranged: !shipRes.error,
    method: shipBody.pickup ? 'pickup' : 'dropoff',
    request: shipBody,
    shopee_response: shipRes,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return jsonResponse({ ok: true });
    }

    const url = new URL(request.url);

    if (url.pathname === '/api/health') {
      return jsonResponse({
        ok: true,
        runtime: 'cloudflare-workers',
        env: env.SHOPEE_ENV || 'sandbox',
        autoArrange: env.AUTO_ARRANGE_ENABLED === 'true',
        timestamp: new Date().toISOString(),
      });
    }

    // 1. Shopee OAuth Authorization URL generator
    if (url.pathname === '/api/shopee/auth-url' && request.method === 'GET') {
      const apiPath = '/api/v2/shop/auth_partner';
      const redirectUrl = `${url.origin}/api/shopee/callback`;
      const { timestamp, sign } = await signShopeeRequest(env, apiPath);
      const authUrl = `${getShopeeHost(env)}${apiPath}?partner_id=${env.SHOPEE_PARTNER_ID}&timestamp=${timestamp}&sign=${sign}&redirect=${encodeURIComponent(redirectUrl)}`;
      return jsonResponse({ authUrl, redirectUrl });
    }

    // 2. Shopee OAuth Callback -> Exchange code for access_token & save to KV
    if (url.pathname === '/api/shopee/callback' && request.method === 'GET') {
      const code = url.searchParams.get('code');
      const shopId = url.searchParams.get('shop_id');
      if (!code || !shopId) {
        return jsonResponse({ error: 'Missing code or shop_id' }, 400);
      }
      const tokenRes = await shopeeFetch(env, '/api/v2/auth/token/get', {
        method: 'POST',
        body: {
          code,
          shop_id: Number(shopId),
          partner_id: Number(env.SHOPEE_PARTNER_ID),
        },
      });
      if (env.SHOPEE_KV && tokenRes.access_token) {
        await env.SHOPEE_KV.put(`token:${shopId}`, JSON.stringify({
          ...tokenRes,
          shop_id: Number(shopId),
          saved_at: new Date().toISOString(),
        }));
      }
      return jsonResponse({ ok: true, shop_id: shopId, token_saved: Boolean(tokenRes.access_token) });
    }

    // 3. Shopee Push Webhook Receiver (24/7 Instant Auto-Arrange)
    if (url.pathname === '/api/shopee/webhook' && request.method === 'POST') {
      const rawBody = await request.text();
      const authHeader = request.headers.get('Authorization') || '';

      const pushSigningKey = env.SHOPEE_PUSH_PARTNER_KEY || env.SHOPEE_PARTNER_KEY;
      if (pushSigningKey && authHeader) {
        const expected = await hmacSha256Hex(pushSigningKey, `${url.href}|${rawBody}`);
        if (authHeader !== expected) {
          return jsonResponse({ error: 'Invalid webhook signature' }, 401);
        }
      }

      let payload = {};
      try {
        payload = JSON.parse(rawBody || '{}');
      } catch {
        return jsonResponse({ error: 'Invalid JSON payload' }, 400);
      }

      const eventRecord = {
        id: `wh_${Date.now()}`,
        receivedAt: new Date().toISOString(),
        code: payload.code,
        shop_id: payload.shop_id,
        data: payload.data,
        autoArrangeResult: null,
      };

      // code 3 = ORDER_STATUS_UPDATE
      if (
        env.AUTO_ARRANGE_ENABLED === 'true' &&
        payload.code === 3 &&
        payload.data?.ordersn &&
        payload.data?.status === 'READY_TO_SHIP'
      ) {
        eventRecord.autoArrangeResult = await autoArrangeOrder(
          env,
          String(payload.shop_id),
          payload.data.ordersn
        );
      }

      if (env.SHOPEE_KV) {
        const existingRaw = await env.SHOPEE_KV.get('recent_events');
        const list = existingRaw ? JSON.parse(existingRaw) : [];
        list.unshift(eventRecord);
        if (list.length > 50) list.length = 50;
        await env.SHOPEE_KV.put('recent_events', JSON.stringify(list));
      }

      return jsonResponse({ status: 'received', event: eventRecord });
    }

    // 4. Recent webhook events
    if (url.pathname === '/api/shopee/events' && request.method === 'GET') {
      const raw = env.SHOPEE_KV ? await env.SHOPEE_KV.get('recent_events') : null;
      return jsonResponse({ events: raw ? JSON.parse(raw) : [] });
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

    // 6. AI Shopee Chat Reply (Cloudflare Worker + Gemini API)
    if (url.pathname === '/api/ai/shopee-chat-reply' && request.method === 'POST') {
      if (!env.GEMINI_API_KEY) {
        return jsonResponse({ error: 'GEMINI_API_KEY secret belum diset di Cloudflare Worker.' }, 503);
      }
      const body = await request.json().catch(() => ({}));
      const buyerMessage = String(body.buyerMessage || '').trim();
      if (!buyerMessage) {
        return jsonResponse({ error: 'Pesan pembeli tidak boleh kosong.' }, 400);
      }
      const aiSettings = body.aiSettings || {};
      const matchedKeywords = String(aiSettings.handoffKeywords || '')
        .split(',')
        .map((k) => k.trim().toLowerCase())
        .filter((k) => k && buyerMessage.toLowerCase().includes(k));

      const systemInstruction = [
        `Anda adalah ${aiSettings.shopPersona || 'Admin SellerHub Official'}, admin toko Shopee.`,
        `Gaya bahasa: ${aiSettings.tone || 'ramah_sopan'}.`,
        aiSettings.storeKnowledge || '',
      ].filter(Boolean).join('\n\n');

      const geminiResp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{ role: 'user', parts: [{ text: `Pesan Pembeli: ${buyerMessage}` }] }],
          }),
        }
      );
      const geminiJson = await geminiResp.json();
      if (!geminiResp.ok) {
        return jsonResponse({ error: geminiJson.error?.message || 'Gemini API error' }, geminiResp.status);
      }
      const replyText = geminiJson.candidates?.[0]?.content?.parts?.[0]?.text || '';
      return jsonResponse({
        reply: replyText.trim(),
        escalateToAdmin: matchedKeywords.length > 0,
        matchedKeywords,
      });
    }

    return jsonResponse({ service: 'SellerHub Shopee Worker', status: 'running' });
  },

  // Cron Trigger every 3 hours: refresh Shopee access_token automatically
  async scheduled(_event, env) {
    if (!env.SHOPEE_KV || !env.SHOPEE_PARTNER_ID || !env.SHOPEE_PARTNER_KEY) return;
    const keys = await env.SHOPEE_KV.list({ prefix: 'token:' });
    for (const key of keys.keys) {
      const raw = await env.SHOPEE_KV.get(key.name);
      if (!raw) continue;
      const saved = JSON.parse(raw);
      if (!saved.refresh_token || !saved.shop_id) continue;

      const refreshed = await shopeeFetch(env, '/api/v2/auth/access_token/get', {
        method: 'POST',
        body: {
          refresh_token: saved.refresh_token,
          shop_id: Number(saved.shop_id),
          partner_id: Number(env.SHOPEE_PARTNER_ID),
        },
      });
      if (refreshed.access_token) {
        await env.SHOPEE_KV.put(key.name, JSON.stringify({
          ...refreshed,
          shop_id: Number(saved.shop_id),
          saved_at: new Date().toISOString(),
        }));
      }
    }
  },
};
