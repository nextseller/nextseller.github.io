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
  if (cleanPreferred) return [cleanPreferred];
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

async function shopeeFetch(env, apiPath, { method = 'GET', accessToken = '', shopId = '', query = null, body = null } = {}) {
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
  const text = await resp.text();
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

async function autoArrangeOrder(env, shopId, orderSn, preferredOverride = null, { skipTracking = false } = {}) {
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

  const preferredMethod = preferredOverride === 'dropoff'
    ? 'dropoff'
    : preferredOverride === 'pickup'
      ? 'pickup'
      : (env.DEFAULT_SHIPPING_METHOD === 'dropoff' ? 'dropoff' : 'pickup');

  const info = paramResp?.response || {};
  const shipBody = { order_sn: orderSn };

  if (preferredMethod === 'pickup' && info.pickup?.address_list?.length) {
    const addr = info.pickup.address_list[0];
    const slot = addr.time_slot_list?.[0];
    shipBody.pickup = {
      address_id: addr.address_id,
      ...(slot?.pickup_time_id ? { pickup_time_id: slot.pickup_time_id } : {}),
    };
  } else if (preferredMethod === 'dropoff' && info.dropoff) {
    const branchId = info.dropoff?.branch_list?.[0]?.branch_id;
    shipBody.dropoff = branchId ? { branch_id: branchId } : {};
  } else if (info.pickup?.address_list?.length) {
    const addr = info.pickup.address_list[0];
    const slot = addr.time_slot_list?.[0];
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
      return jsonResponse({
        ok: true,
        runtime: 'cloudflare-workers',
        env: env.SHOPEE_ENV || 'sandbox',
        autoArrange: env.AUTO_ARRANGE_ENABLED === 'true',
        webhookUrl: `${url.origin}/api/shopee/webhook`,
        cron: '* * * * *',
        timestamp: new Date().toISOString(),
      });
    }

    // 1. Shopee OAuth Authorization URL generator (add ?open=1 to redirect immediately)
    if (url.pathname === '/api/shopee/auth-url' && request.method === 'GET') {
      const apiPath = '/api/v2/shop/auth_partner';
      const redirectUrl = `${url.origin}/api/shopee/callback`;
      const { timestamp, sign, partnerId } = await signShopeeRequest(env, apiPath);
      const authUrl = `${getShopeeHost(env)}${apiPath}?partner_id=${partnerId}&timestamp=${timestamp}&sign=${sign}&redirect=${encodeURIComponent(redirectUrl)}`;
      if (url.searchParams.get('open') === '1') {
        return Response.redirect(authUrl, 302);
      }
      return jsonResponse({ authUrl, redirectUrl, timestamp });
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
          partner_id: Number(String(env.SHOPEE_PARTNER_ID || '').trim()),
        },
      });
      if (env.SHOPEE_KV && tokenRes.access_token) {
        await env.SHOPEE_KV.put(getTokenKey(env, shopId), JSON.stringify({
          ...tokenRes,
          shop_id: Number(shopId),
          shopee_env: env.SHOPEE_ENV || 'sandbox',
          saved_at: new Date().toISOString(),
        }));
        await registerConnectedShopId(env, shopId);
      }
      return jsonResponse({
        ok: Boolean(tokenRes.access_token),
        env: env.SHOPEE_ENV || 'sandbox',
        shop_id: shopId,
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
            const saveErrPromise = (async () => {
              const existingRaw = await env.SHOPEE_KV.get('recent_events');
              const list = safeJsonParse(existingRaw, []);
              list.unshift(errRecord);
              if (list.length > 50) list.length = 50;
              await env.SHOPEE_KV.put('recent_events', JSON.stringify(list));
            })().catch(() => null);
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

      // code 3 = ORDER_STATUS_UPDATE (execute ship_order immediately without blocking on tracking/KV log)
      if (
        env.AUTO_ARRANGE_ENABLED === 'true' &&
        Number(payload.code) === 3 &&
        orderSn &&
        orderStatus === 'READY_TO_SHIP'
      ) {
        let targetShopId = shopId;
        if (!targetShopId && env.SHOPEE_KV) {
          const shopIds = await getConnectedShopIds(env);
          targetShopId = shopIds[0] || '';
        }
        if (targetShopId) {
          eventRecord.autoArrangeResult = await autoArrangeOrder(
            env,
            targetShopId,
            orderSn,
            null,
            { skipTracking: true }
          );
        }
      }

      if (env.SHOPEE_KV) {
        const saveEventPromise = (async () => {
          const existingRaw = await env.SHOPEE_KV.get('recent_events');
          const list = safeJsonParse(existingRaw, []);
          list.unshift(eventRecord);
          if (list.length > 50) list.length = 50;
          await env.SHOPEE_KV.put('recent_events', JSON.stringify(list));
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
        : [1, 2, 3, 4, 15, 30];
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
      const raw = env.SHOPEE_KV ? await env.SHOPEE_KV.get('recent_events').catch(() => null) : null;
      return jsonResponse({ events: safeJsonParse(raw, []) });
    }

    // 4b. Fetch orders from connected Shopee shops in KV (for SellerHub OMS sync)
    if (url.pathname === '/api/shopee/orders' && request.method === 'GET') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ error: 'SHOPEE_KV belum terpasang di Worker.', orders: [], events: [] }, 200);
      }
      const targetShop = (url.searchParams.get('shop_id') || '').trim();
      const shouldAutoPack = url.searchParams.get('auto_pack') === '1' && env.AUTO_ARRANGE_ENABLED === 'true';
      const includeEvents = url.searchParams.get('include_events') !== '0';
      const shopIds = await getConnectedShopIds(env, targetShop);
      const nowSec = Math.floor(Date.now() / 1000);
      const fromSec = nowSec - 14 * 86400;
      const fetchedOrders = [];
      const autoPackResults = [];
      const activeShops = [];
      const errors = [];

      for (const shopId of shopIds) {
        const rawTok = await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null);
        if (!rawTok) continue;
        let tok = safeJsonParse(rawTok, null);
        if (!tok?.access_token) continue;
        activeShops.push(shopId);
        if (targetShop) {
          const cachedRaw = await env.SHOPEE_KV.get(getShopsIndexKey(env)).catch(() => null);
          const cachedList = safeJsonParse(cachedRaw, []);
          if (!Array.isArray(cachedList) || !cachedList.includes(shopId)) {
            await registerConnectedShopId(env, shopId);
          }
        }

        let listRes = await shopeeFetch(env, '/api/v2/order/get_order_list', {
          method: 'GET',
          accessToken: tok.access_token,
          shopId,
          query: {
            time_range_field: 'create_time',
            time_from: fromSec,
            time_to: nowSec,
            page_size: 50,
          },
        });

        if (listRes.error && /token|auth/i.test(String(listRes.error)) && tok.refresh_token) {
          const refreshed = await refreshShopToken(env, shopId, tok);
          if (refreshed?.access_token) {
            tok = refreshed;
            listRes = await shopeeFetch(env, '/api/v2/order/get_order_list', {
              method: 'GET',
              accessToken: tok.access_token,
              shopId,
              query: {
                time_range_field: 'create_time',
                time_from: fromSec,
                time_to: nowSec,
                page_size: 50,
              },
            });
          } else {
            errors.push({
              shop_id: shopId,
              step: 'refresh_token',
              error: refreshed?.error || listRes.error,
              message: `${refreshed?.message || listRes.message} — Silakan otorisasi ulang lewat /api/shopee/auth-url?open=1`,
            });
            continue;
          }
        }

        if (listRes.error) {
          errors.push({ shop_id: shopId, step: 'get_order_list', error: listRes.error, message: listRes.message });
          continue;
        }

        const snList = (listRes.response?.order_list || []).map((o) => o.order_sn).filter(Boolean);
        if (snList.length === 0) continue;

        const detailRes = await shopeeFetch(env, '/api/v2/order/get_order_detail', {
          method: 'GET',
          accessToken: tok.access_token,
          shopId,
          query: {
            order_sn_list: snList.slice(0, 50).join(','),
            response_optional_fields: 'buyer_user_id,buyer_username,recipient_address,estimated_shipping_fee,actual_shipping_fee,note,item_list,pay_time,payment_method,shipping_carrier,total_amount,package_list',
          },
        });

        if (detailRes.error) {
          errors.push({ shop_id: shopId, step: 'get_order_detail', error: detailRes.error, message: detailRes.message });
          continue;
        }

        const orderDetails = detailRes.response?.order_list || [];
        let trackingCalls = 0;
        let autoPackCalls = 0;
        for (const ord of orderDetails) {
          let trackingNumber = '';
          let orderStatus = ord.order_status;

          if (shouldAutoPack && orderStatus === 'READY_TO_SHIP' && autoPackCalls < 10) {
            autoPackCalls++;
            const packRes = await autoArrangeOrder(env, shopId, ord.order_sn);
            autoPackResults.push({ shop_id: shopId, order_sn: ord.order_sn, ...packRes });
            if (packRes.arranged) {
              orderStatus = 'PROCESSED';
              if (packRes.tracking_number) trackingNumber = packRes.tracking_number;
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

          if (
            !trackingNumber &&
            trackingCalls < 8 &&
            (orderStatus === 'PROCESSED' || orderStatus === 'SHIPPED')
          ) {
            trackingCalls++;
            const trRes = await shopeeFetch(env, '/api/v2/logistics/get_tracking_number', {
              method: 'GET',
              accessToken: tok.access_token,
              shopId,
              query: { order_sn: ord.order_sn },
            }).catch(() => null);
            trackingNumber = trRes?.response?.tracking_number || '';
          }
          fetchedOrders.push({
            shop_id: shopId,
            tracking_number: trackingNumber,
            ...ord,
            order_status: orderStatus,
          });
        }
      }

      const eventsRaw = includeEvents ? await env.SHOPEE_KV.get('recent_events').catch(() => null) : null;
      const events = safeJsonParse(eventsRaw, []);
      return jsonResponse({
        ok: true,
        auto_arrange_enabled: env.AUTO_ARRANGE_ENABLED === 'true',
        connected_shops: activeShops.length ? activeShops : shopIds,
        orders: fetchedOrders,
        auto_pack_results: autoPackResults,
        events,
        errors,
      });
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
      const result = await autoArrangeOrder(env, shopId, orderSn, shippingMethod);
      return jsonResponse({ ok: Boolean(result.arranged), shop_id: shopId, order_sn: orderSn, ...result });
    }

    // 4d. Fetch real products & SKU variations from connected Shopee shops in KV
    if (url.pathname === '/api/shopee/products' && request.method === 'GET') {
      if (!env.SHOPEE_KV) {
        return jsonResponse({ error: 'SHOPEE_KV belum terpasang di Worker.', products: [], errors: [] }, 200);
      }
      const targetShop = (url.searchParams.get('shop_id') || '').trim();
      const shopIds = await getConnectedShopIds(env, targetShop);
      const fetchedProducts = [];
      const activeShops = [];
      const errors = [];

      for (const shopId of shopIds) {
        const rawTok = await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null);
        if (!rawTok) continue;
        let tok = safeJsonParse(rawTok, null);
        if (!tok?.access_token) continue;
        activeShops.push(shopId);

        let listRes = await shopeeFetch(env, '/api/v2/product/get_item_list', {
          method: 'GET',
          accessToken: tok.access_token,
          shopId,
          query: { offset: 0, page_size: 50, item_status: 'NORMAL' },
        });

        if (listRes.error && /token|auth/i.test(String(listRes.error)) && tok.refresh_token) {
          const refreshed = await refreshShopToken(env, shopId, tok);
          if (refreshed?.access_token) {
            tok = refreshed;
            listRes = await shopeeFetch(env, '/api/v2/product/get_item_list', {
              method: 'GET',
              accessToken: tok.access_token,
              shopId,
              query: { offset: 0, page_size: 50, item_status: 'NORMAL' },
            });
          } else {
            errors.push({
              shop_id: shopId,
              step: 'refresh_token',
              error: refreshed?.error || listRes.error,
              message: refreshed?.message || listRes.message,
            });
            continue;
          }
        }

        if (listRes.error) {
          errors.push({ shop_id: shopId, step: 'get_item_list', error: listRes.error, message: listRes.message });
          continue;
        }

        const itemIds = (listRes.response?.item || []).map((it) => it.item_id).filter(Boolean);
        if (itemIds.length === 0) continue;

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
          errors.push({ shop_id: shopId, step: 'get_item_base_info', error: baseRes.error, message: baseRes.message });
          continue;
        }

        const itemList = baseRes.response?.item_list || [];
        let modelCalls = 0;
        for (const item of itemList) {
          const basePrice = Number(item.price_info?.[0]?.current_price ?? item.price_info?.[0]?.original_price ?? 0);
          const baseStock = Number(
            item.stock_info_v2?.summary_info?.total_available_stock ??
            item.stock_info_v2?.seller_stock?.[0]?.stock ??
            item.stock_info?.[0]?.current_stock ??
            0
          );

          if (item.has_model && modelCalls < 12) {
            modelCalls++;
            const modelRes = await shopeeFetch(env, '/api/v2/product/get_model_list', {
              method: 'GET',
              accessToken: tok.access_token,
              shopId,
              query: { item_id: item.item_id },
            }).catch(() => null);
            const models = modelRes?.response?.model || [];
            if (models.length > 0) {
              for (const mod of models) {
                const modPrice = Number(mod.price_info?.[0]?.current_price ?? mod.price_info?.[0]?.original_price ?? basePrice);
                const modStock = Number(
                  mod.stock_info_v2?.summary_info?.total_available_stock ??
                  mod.stock_info_v2?.seller_stock?.[0]?.stock ??
                  mod.stock_info?.[0]?.current_stock ??
                  0
                );
                fetchedProducts.push({
                  shop_id: shopId,
                  item_id: item.item_id,
                  model_id: mod.model_id,
                  sku: mod.model_sku || item.item_sku || String(item.item_id),
                  name: item.item_name || `Item #${item.item_id}`,
                  variation: mod.model_name || '-',
                  price: modPrice,
                  stock: modStock,
                  status: item.item_status || 'NORMAL',
                });
              }
              continue;
            }
          }

          fetchedProducts.push({
            shop_id: shopId,
            item_id: item.item_id,
            model_id: null,
            sku: item.item_sku || String(item.item_id),
            name: item.item_name || `Item #${item.item_id}`,
            variation: '-',
            price: basePrice,
            stock: baseStock,
            status: item.item_status || 'NORMAL',
          });
        }
      }

      return jsonResponse({
        ok: true,
        connected_shops: activeShops.length ? activeShops : shopIds,
        products: fetchedProducts,
        errors,
      });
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
        `Anda adalah ${aiSettings.shopPersona || 'Admin Toko'}, admin toko Shopee.`,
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
    } catch (err) {
      return jsonResponse({ error: err?.message || 'Internal Worker Error' }, 500);
    }
  },

  // Cron Trigger: refresh Shopee access_token (>= 2h old) & auto-pack any READY_TO_SHIP orders 24/7
  async scheduled(_event, env) {
    if (!env.SHOPEE_KV || !env.SHOPEE_PARTNER_ID || !env.SHOPEE_PARTNER_KEY) return;
    const shopIds = await getConnectedShopIds(env);
    const nowSec = Math.floor(Date.now() / 1000);
    const fromSec = nowSec - 7 * 86400;

    for (const shopId of shopIds) {
      try {
        const raw = await env.SHOPEE_KV.get(getTokenKey(env, shopId)).catch(() => null);
        if (!raw) continue;
        let saved = safeJsonParse(raw, null);
        if (!saved?.refresh_token || !saved?.shop_id) continue;

        const savedAgeMs = Date.now() - Date.parse(saved.saved_at || 0);
        if (!saved.saved_at || Number.isNaN(savedAgeMs) || savedAgeMs > 2 * 3600 * 1000) {
          const refreshed = await refreshShopToken(env, saved.shop_id, saved);
          if (refreshed?.access_token) saved = refreshed;
        }

        if (env.AUTO_ARRANGE_ENABLED === 'true' && saved.access_token) {
          const listRes = await shopeeFetch(env, '/api/v2/order/get_order_list', {
            method: 'GET',
            accessToken: saved.access_token,
            shopId: saved.shop_id,
            query: {
              time_range_field: 'create_time',
              time_from: fromSec,
              time_to: nowSec,
              page_size: 10,
              order_status: 'READY_TO_SHIP',
            },
          }).catch(() => null);
          const readyOrders = (listRes?.response?.order_list || []).slice(0, 10);
          for (const o of readyOrders) {
            if (o.order_sn) {
              await autoArrangeOrder(env, String(saved.shop_id), o.order_sn, null, { skipTracking: true }).catch(() => null);
            }
          }
        }
      } catch {
        // Isolate per-shop errors in cron
      }
    }
  },
};
