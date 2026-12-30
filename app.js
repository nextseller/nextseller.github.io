import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js';
import { getFirestore, collection, deleteDoc, doc, getDoc, getDocFromServer, getDocs, limit, onSnapshot, query, serverTimestamp, setDoc, updateDoc, where, writeBatch } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js';

const LEGACY_FICTIONAL_SKUS = new Set(['PUSH-TEST']);

function isFictionalOrder(ord) {
  if (!ord || typeof ord !== 'object') return true;
  const id = String(ord.id || '');
  const sn = String(ord.orderSn || '');
  if (id.startsWith('ord_898')) return true;
  if (sn === '2501080NKAMXA8' || id === 'shopee_2501080NKAMXA8') return true;
  if (String(ord.note || '').includes('Push Test Data')) return true;
  if (!id.startsWith('shopee_') && Array.isArray(ord.items) && ord.items.some(it => LEGACY_FICTIONAL_SKUS.has(String(it.sku || '')))) return true;
  return false;
}

function getToPickupOverrideSet(uid = currentUser?.uid) {
  if (!uid) return new Set();
  try {
    const raw = localStorage.getItem(`nextseller_to_pickup_sns_${uid}`);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.map(s => String(s).trim()).filter(Boolean) : []);
  } catch {
    return new Set();
  }
}

function setToPickupOverride(orderSn, isToPickup, uid = currentUser?.uid) {
  const sn = String(orderSn || '').trim();
  if (!uid || !sn) return;
  try {
    const s = getToPickupOverrideSet(uid);
    if (isToPickup) s.add(sn);
    else s.delete(sn);
    localStorage.setItem(`nextseller_to_pickup_sns_${uid}`, JSON.stringify(Array.from(s)));
  } catch {}
}

const recentLocalStatusMap = new Map();

function markLocalStatusTransition(orderId, status, ttlMs = 30000) {
  const safeId = String(orderId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  if (!safeId) return;
  recentLocalStatusMap.set(safeId, { status, expiresAt: Date.now() + ttlMs });
}

function getRecentLocalStatus(orderId) {
  const safeId = String(orderId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const entry = recentLocalStatusMap.get(safeId);
  if (!entry) return '';
  if (entry.expiresAt < Date.now()) {
    recentLocalStatusMap.delete(safeId);
    return '';
  }
  return entry.status || '';
}

async function syncToPickupToWorker({ add = [], remove = [], replace = null } = {}) {
  const cfBase = getEffectiveWorkerUrl();
  if (!cfBase) return { ok: false, noWorker: true };
  const cleanList = (arr) => Array.from(new Set(
    (Array.isArray(arr) ? arr : [])
      .map(s => String(s || '').trim())
      .filter(s => /^[a-zA-Z0-9_-]{3,64}$/.test(s))
  ));
  const payload = Array.isArray(replace)
    ? { replace: cleanList(replace) }
    : { add: cleanList(add), remove: cleanList(remove) };
  if (!Array.isArray(replace) && payload.add.length === 0 && payload.remove.length === 0) {
    return { ok: true, noop: true };
  }
  try {
    const resp = await fetch(`${cfBase}/api/orders/to-pickup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(resp);
    if (data && data.service && data.ok === undefined) {
      window.__nsWorkerSupportsToPickup = false;
      return { ok: false, needsRedeploy: true };
    }
    if (!resp.ok || !data?.ok || !Array.isArray(data.orderSns)) {
      return { ok: false, error: data?.error || `http_${resp.status}` };
    }
    window.__nsWorkerSupportsToPickup = true;
    return { ok: true, orderSns: data.orderSns, storage: data.storage || 'r2' };
  } catch (err) {
    return { ok: false, error: String(err?.message || 'network_error') };
  }
}

const SIDEBAR_STATUSES = [
  { key: 'new', label: 'New Orders' },
  { key: 'in_process', label: 'In-Process Orders' },
  { key: 'to_pickup', label: 'To Pickup Orders' },
  { key: 'shipped', label: 'Shipped' },
  { key: 'platform_processing', label: 'Platform Processing' },
  { key: 'completed', label: 'Completed' },
  { key: 'voided', label: 'Voided Orders' },
  { key: 'all', label: 'All Orders' },
  { key: 'cancel', label: 'Cancel Order' },
  { key: 'retur', label: 'Retur Order' },
  { key: 'unpaid', label: 'Unpaid Orders' }
];

const STORAGE_KEY_PREFIX = 'nextseller_oms_v3_state';
const LEGACY_STORAGE_KEY_PREFIX = 'sellerhub_oms_v3_state';

function clearLegacyGlobalStorage() {
  [
    'sellerhub_oms_v2_state',
    'sellerhub_cf_worker_url',
    'sellerhub_shopee_partner_id',
    'sellerhub_shopee_partner_key',
    'sellerhub_shopee_shop_id',
    'sellerhub_saved_filter'
  ].forEach(k => localStorage.removeItem(k));
}

const SHOPEE_LOGO_SRC = '/assets/aistudio/shopee-logo-png_seeklogo-530807_51f1908b.png';

function renderMktBadgeHtml(mkt = 'Shopee', extraClass = 'mkt-logo-icon') {
  const m = String(mkt || 'Shopee');
  if (m.toLowerCase() === 'shopee') {
    return `<img src="${SHOPEE_LOGO_SRC}" alt="Shopee" class="${extraClass}" />`;
  }
  return `<span class="mobile-store-badge">${escHtml(m.charAt(0).toUpperCase())}</span>`;
}

const DEFAULT_SUMMARY_TEMPLATE = {
  title: 'SUMMARY LIST / DAFTAR AMBIL BARANG',
  subtitle: 'Gudang Utama · NextSeller OMS',
  paperSize: 'a4',
  orientation: 'portrait',
  fontSize: 9.5,
  marginMm: 10,
  cellPadMm: 1.5,
  rowGapMm: 0.6,
  fsTitle: 14,
  fsSubtitle: 9.5,
  fsMeta: 8.5,
  fsGroup: 10.5,
  fsHeader: 9.5,
  fsName: 9.5,
  fsSku: 9,
  fsVar: 8.5,
  fsOrders: 8,
  fsPrice: 9,
  fsQty: 9.5,
  fsFooter: 8,
  sortBy: 'sku_asc',
  groupBy: 'none',
  headerBg: 'dark',
  showDate: true,
  showSummaryStats: true,
  colNo: true,
  colName: true,
  colSku: true,
  colVariation: true,
  colQty: true,
  colPrice: false,
  colOrderSns: true,
  colNotes: false,
  showSignature: false,
  footerText: 'Periksa ulang variasi dan jumlah sebelum packing.'
};

const TIME_BASIS_LABELS = {
  order_time: 'Order Time',
  paid_time: 'Paid Time',
  printed_time: 'Printed Time',
  expire_time: 'Expire Time',
  packed_time: 'Packed Time',
  push_time: 'Push Time',
  auto_cancel_time: 'Auto-cancel Time'
};

function clampTplNum(val, fallback, min = 0, max = 60) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)) * 10) / 10;
}

function normalizeSummaryTemplate(raw) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const legacyFs = clampTplNum(src.fontSize, DEFAULT_SUMMARY_TEMPLATE.fontSize, 4, 36);
  const paperSize = ['a4', 'a5', 'letter', '100x150'].includes(src.paperSize) ? src.paperSize : 'a4';
  const defaultMargin = paperSize === '100x150' ? 6 : DEFAULT_SUMMARY_TEMPLATE.marginMm;
  return {
    title: String(src.title ?? DEFAULT_SUMMARY_TEMPLATE.title).slice(0, 120),
    subtitle: String(src.subtitle ?? DEFAULT_SUMMARY_TEMPLATE.subtitle).slice(0, 140),
    paperSize,
    orientation: src.orientation === 'landscape' ? 'landscape' : 'portrait',
    fontSize: legacyFs,
    marginMm: clampTplNum(src.marginMm, defaultMargin, 0, 40),
    cellPadMm: clampTplNum(src.cellPadMm, DEFAULT_SUMMARY_TEMPLATE.cellPadMm, 0, 10),
    rowGapMm: clampTplNum(src.rowGapMm, DEFAULT_SUMMARY_TEMPLATE.rowGapMm, 0, 15),
    fsTitle: clampTplNum(src.fsTitle, paperSize === '100x150' ? 12 : DEFAULT_SUMMARY_TEMPLATE.fsTitle, 6, 40),
    fsSubtitle: clampTplNum(src.fsSubtitle, legacyFs, 5, 30),
    fsMeta: clampTplNum(src.fsMeta, Math.max(5, Math.round((legacyFs - 0.8) * 10) / 10), 5, 28),
    fsGroup: clampTplNum(src.fsGroup, Math.min(32, Math.round((legacyFs + 1) * 10) / 10), 6, 32),
    fsHeader: clampTplNum(src.fsHeader, legacyFs, 5, 28),
    fsName: clampTplNum(src.fsName, legacyFs, 5, 28),
    fsSku: clampTplNum(src.fsSku, Math.max(5, Math.round((legacyFs - 0.5) * 10) / 10), 5, 28),
    fsVar: clampTplNum(src.fsVar, Math.max(5, Math.round((legacyFs - 1) * 10) / 10), 5, 28),
    fsOrders: clampTplNum(src.fsOrders, Math.max(5, Math.round((legacyFs - 1.5) * 10) / 10), 5, 28),
    fsPrice: clampTplNum(src.fsPrice, Math.max(5, Math.round((legacyFs - 0.5) * 10) / 10), 5, 28),
    fsQty: clampTplNum(src.fsQty, legacyFs, 5, 32),
    fsFooter: clampTplNum(src.fsFooter, DEFAULT_SUMMARY_TEMPLATE.fsFooter, 5, 24),
    sortBy: ['sku_asc', 'name_asc', 'qty_desc', 'qty_asc'].includes(src.sortBy) ? src.sortBy : 'sku_asc',
    groupBy: ['none', 'store', 'courier'].includes(src.groupBy) ? src.groupBy : 'none',
    headerBg: ['dark', 'purple', 'light'].includes(src.headerBg) ? src.headerBg : 'dark',
    showDate: src.showDate !== undefined ? Boolean(src.showDate) : true,
    showSummaryStats: src.showSummaryStats !== undefined ? Boolean(src.showSummaryStats) : true,
    colNo: src.colNo !== undefined ? Boolean(src.colNo) : true,
    colName: src.colName !== undefined ? Boolean(src.colName) : true,
    colSku: src.colSku !== undefined ? Boolean(src.colSku) : true,
    colVariation: src.colVariation !== undefined ? Boolean(src.colVariation) : true,
    colQty: src.colQty !== undefined ? Boolean(src.colQty) : true,
    colPrice: Boolean(src.colPrice),
    colOrderSns: src.colOrderSns !== undefined ? Boolean(src.colOrderSns) : true,
    colNotes: Boolean(src.colNotes),
    showSignature: Boolean(src.showSignature),
    footerText: String(src.footerText ?? DEFAULT_SUMMARY_TEMPLATE.footerText).slice(0, 180)
  };
}

function defaultState() {
  return {
    orders: [],
    products: [],
    authorizedStores: [],
    automation: {
      autoArrangeEnabled: true,
      defaultMethod: 'pickup',
      pickupDatePref: 'farthest',
      pickupTimePref: 'farthest',
      defaultPickupAddress: '',
      printPaperSize: '100x150',
      autoUpdatePrinted: true,
      summaryTemplate: normalizeSummaryTemplate(DEFAULT_SUMMARY_TEMPLATE)
    },
    aiChat: {
      enabled: true,
      autoSendMode: 'auto_send',
      tone: 'Gunakan bahasa Indonesia yang ramah, sopan, hangat, dan menyapa pembeli dengan "Kak".',
      replyDelaySeconds: '',
      shopPersona: '',
      handoffKeywords: '',
      storeKnowledge: '',
      faqs: [{ id: 'faq_1', question: '', answer: '' }]
    },
    shopeeConfig: {
      cfWorkerUrl: '',
      partnerId: '',
      shopId: ''
    },
    notifications: []
  };
}

clearLegacyGlobalStorage();
let state = defaultState();
let runtimeWorkerUrl = '';
let runtimeVapidPublicKey = '';
let activeModule = 'orders';
let activeSettingPanel = 'orders';
let activeStatus = 'in_process';
let activeSubTab = 'printable';
let activeCancelSubTab = 'cancel_request';
let pageSize = 100;
let selectedOrderIds = new Set();
let integrationPlatformTab = 'all';
let integrationMktFilter = 'All';
let integrationRegionTab = 'all';
let integrationSearchQuery = '';
let pendingOAuthReturn = null;
let pendingPrintConfirm = null;
let activePrintBlobUrls = [];
let mobileSort = 'time_desc';
const modalStack = [];
let globalLoadingCount = 0;

const chatState = {
  conversations: [],
  selectedConvKey: '',
  messagesByConv: {},
  filter: 'all',
  storeFilter: 'All',
  search: '',
  needsPermission: false,
  permissionMsg: '',
  loading: false,
  loadedOnce: false
};

const homeFilters = {
  period: 'today',
  customStart: '',
  customEnd: '',
  marketplace: 'All',
  store: 'All',
  logistics: 'All',
  payment: 'All',
  status: 'All'
};

const VALID_MODULES = new Set(['home', 'orders', 'products', 'setting', 'chat', 'marketing', 'mine']);
const VALID_SETTING_PANELS = new Set(['orders', 'print', 'ai', 'stores', 'worker', 'pwa']);

function getSurfacePrefix() {
  const attr = String(document.body?.dataset?.surface || '').trim().toLowerCase();
  if (attr === 'mobile') return '/m';
  if (attr === 'web') return '/web';
  const firstSeg = String(window.location.pathname || '/').replace(/^\/+|\/+$/g, '').split('/')[0].toLowerCase();
  if (firstSeg === 'm') return '/m';
  return '/web';
}

function isMobileSurface() {
  return getSurfacePrefix() === '/m';
}

function parseRouteTarget() {
  const hashRaw = String(window.location.hash || '').replace(/^#\/?/, '').trim().toLowerCase();
  if (hashRaw === 'integration') return { module: 'setting', panel: 'stores' };
  if (hashRaw === 'service') return { module: 'setting', panel: 'ai' };
  if (VALID_MODULES.has(hashRaw)) return { module: hashRaw, panel: null };

  const segs = String(window.location.pathname || '/').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  const pathSegRaw = (segs[0] === 'web' || segs[0] === 'm') ? (segs[1] || '') : (segs[0] || '');
  const pathSeg = pathSegRaw.toLowerCase();
  if (pathSeg === 'integration') return { module: 'setting', panel: 'stores' };
  if (pathSeg === 'service') return { module: 'setting', panel: 'ai' };
  if (VALID_MODULES.has(pathSeg)) return { module: pathSeg, panel: null };

  const pageAttr = String(document.body?.dataset?.pageRoute || '').trim().toLowerCase();
  if (pageAttr === 'integration') return { module: 'setting', panel: 'stores' };
  if (pageAttr === 'service') return { module: 'setting', panel: 'ai' };
  if (VALID_MODULES.has(pageAttr)) return { module: pageAttr, panel: null };
  return { module: 'orders', panel: null };
}

(function restoreGitHubPagesSpaRoute() {
  try {
    const stored = sessionStorage.getItem('nextseller_spa_redirect');
    if (stored) {
      sessionStorage.removeItem('nextseller_spa_redirect');
      if (stored.startsWith('/') && !stored.startsWith('//')) {
        window.history.replaceState(null, '', stored);
        return;
      }
    }
    const sp = new URLSearchParams(window.location.search);
    const spaParam = sp.get('_spa');
    if (spaParam && spaParam.startsWith('/') && !spaParam.startsWith('//')) {
      window.history.replaceState(null, '', spaParam);
    }
  } catch {}
})();

(function captureOAuthReturnParams() {
  try {
    const sp = new URLSearchParams(window.location.search);
    if (sp.get('shopee_connected') === '1' && sp.get('shop_id')) {
      pendingOAuthReturn = {
        shopId: sp.get('shop_id') || '',
        shopName: sp.get('shop_name') || '',
        region: sp.get('region') || 'ID'
      };
      window.history.replaceState({ module: 'setting', settingPanel: 'stores' }, '', `${getSurfacePrefix()}/setting`);
    }
  } catch {}
})();

function createDefaultFilters() {
  return {
    marketplace: 'All',
    store: 'All',
    logistics: 'All',
    warehouse: 'All',
    printStatus: 'All',
    packageType: 'All',
    paymentQuick: 'All',
    orderMark: 'All',
    timeBasis: 'order_time',
    timeRange: 'All',
    customStart: '',
    customEnd: '',
    searchField: 'all',
    searchQuery: '',
    searchMode: 'Fuzzy',
    adv: {}
  };
}

const filters = createDefaultFilters();

// Firebase State
let firebaseApp = null;
let auth = null;
let db = null;
let googleProvider = null;
let firebaseReady = false;
let authReady = false;
let currentUser = null;
let unsubOrders = null;

function loadLocalState(uid = currentUser?.uid) {
  const base = defaultState();
  if (!uid) return base;
  try {
    const raw = localStorage.getItem(`${STORAGE_KEY_PREFIX}_${uid}`) || localStorage.getItem(`${LEGACY_STORAGE_KEY_PREFIX}_${uid}`);
    const parsed = raw ? JSON.parse(raw) : {};
    const cleanOrders = Array.isArray(parsed.orders)
      ? parsed.orders.filter(o => !isFictionalOrder(o)).map(o => normalizeOrderDisplayTimes(o))
      : [];
    const cleanProducts = Array.isArray(parsed.products)
      ? parsed.products.filter(p => !LEGACY_FICTIONAL_SKUS.has(String(p.sku || '')))
      : [];
    const cleanStores = Array.isArray(parsed.authorizedStores) ? parsed.authorizedStores : [];
    const parsedAutomation = (parsed.automation && typeof parsed.automation === 'object') ? parsed.automation : {};
    const parsedAiChat = (parsed.aiChat && typeof parsed.aiChat === 'object') ? parsed.aiChat : {};
    return {
      ...base,
      ...parsed,
      orders: cleanOrders,
      products: cleanProducts,
      authorizedStores: cleanStores,
      automation: {
        ...base.automation,
        ...parsedAutomation,
        summaryTemplate: normalizeSummaryTemplate(parsedAutomation.summaryTemplate)
      },
      aiChat: {
        ...base.aiChat,
        ...parsedAiChat,
        tone: normalizeAiToneDescription(parsedAiChat.tone),
        faqs: normalizeAiFaqs(parsedAiChat.faqs, parsedAiChat.storeKnowledge)
      },
      shopeeConfig: {
        cfWorkerUrl: localStorage.getItem(`nextseller_cf_worker_url_${uid}`)
          || localStorage.getItem(`sellerhub_cf_worker_url_${uid}`)
          || parsed.shopeeConfig?.cfWorkerUrl
          || '',
        partnerId: localStorage.getItem(`nextseller_shopee_partner_id_${uid}`)
          || localStorage.getItem(`sellerhub_shopee_partner_id_${uid}`)
          || parsed.shopeeConfig?.partnerId
          || '',
        shopId: localStorage.getItem(`nextseller_shopee_shop_id_${uid}`)
          || localStorage.getItem(`sellerhub_shopee_shop_id_${uid}`)
          || parsed.shopeeConfig?.shopId
          || ''
      }
    };
  } catch {
    return base;
  }
}

function saveLocalState() {
  const uid = currentUser?.uid;
  if (!uid) return;
  try {
    localStorage.setItem(`${STORAGE_KEY_PREFIX}_${uid}`, JSON.stringify({
      orders: state.orders,
      products: state.products,
      authorizedStores: state.authorizedStores,
      automation: state.automation,
      aiChat: state.aiChat,
      shopeeConfig: state.shopeeConfig,
      notifications: state.notifications
    }));
  } catch {}
}

function formatIDR(val) {
  return 'IDR ' + Number(val || 0).toLocaleString('en-US');
}

function getOrderTotal(ord) {
  return (ord.items || []).reduce((sum, it) => sum + (Number(it.qty || 1) * Number(it.unitPrice || 0)), 0);
}

function getPackageType(ord) {
  const items = ord.items || [];
  if (items.length > 1) return 'Multiple Items';
  const qty = Number(items[0]?.qty || 1);
  return qty > 1 ? 'Single Item(multiple qty)' : 'Single Item(1 qty)';
}

function normalizeWorkerUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  s = s.replace(/\/api\/(health|shopee\/.*|ai\/.*)$/i, '');
  return s.replace(/\/+$/, '');
}

function explainWorkerFetchError(err, base) {
  const msg = String(err?.message || err || 'Unknown error');
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return {
      error: msg,
      detail: 'Browser gagal menghubungi Cloudflare Worker. Jika Anda memakai data seluler di Indonesia, operator sering memblokir domain *.workers.dev — coba aktifkan DNS Pribadi di HP (one.one.one.one atau dns.google), pakai Wi-Fi, atau pastikan URL Worker sudah benar.',
      worker_url: base
    };
  }
  return { error: msg, worker_url: base };
}

function getEffectiveWorkerUrl() {
  return normalizeWorkerUrl(state.shopeeConfig?.cfWorkerUrl || runtimeWorkerUrl || '');
}

function getApiBase() {
  const cfUrl = getEffectiveWorkerUrl();
  if (/github\.io|pages\.dev/i.test(window.location.hostname) && cfUrl) return cfUrl;
  return '';
}

async function fetchRuntimeConfig() {
  try {
    const resp = await fetch('/api/runtime-config');
    if (!resp.ok) return;
    const data = await resp.json().catch(() => ({}));
    if (data?.workerUrl) {
      runtimeWorkerUrl = String(data.workerUrl).trim().replace(/\/+$/, '');
    }
    if (data?.vapidPublicKey) {
      runtimeVapidPublicKey = String(data.vapidPublicKey).trim();
    }
  } catch {}
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toastMsg');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function safeJson(resp) {
  const text = await resp.text();
  try {
    return JSON.parse(text || '{}');
  } catch {
    return { error: `Server mengembalikan respons non-JSON (HTTP ${resp.status}). Pastikan URL Worker benar.` };
  }
}

async function copyText(val, label = 'Teks') {
  try {
    await navigator.clipboard.writeText(val);
    showToast(`${label} disalin: ${val}`);
  } catch {
    showToast(`${label}: ${val}`);
  }
}

function parseOrderTimeMs(rawStr, fallbackMs = Date.now()) {
  const s = String(rawStr || '').trim();
  if (!s) return fallbackMs;
  const dmyMatch = s.match(/^(\d{2})-(\d{2})-(\d{4})\s*(?:\|\s*)?(\d{2}:\d{2})(?::(\d{2}))?(?:\s+(WIB))?$/i);
  if (dmyMatch) {
    const tz = dmyMatch[6] ? '+07:00' : 'Z';
    const ms = Date.parse(`${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}T${dmyMatch[4]}:${dmyMatch[5] || '00'}${tz}`);
    if (!Number.isNaN(ms)) return ms;
  }
  const wibMatch = s.match(/^(\d{4}-\d{2}-\d{2})\s*(?:\|\s*)?(\d{2}:\d{2})(?::(\d{2}))?\s+WIB$/i);
  if (wibMatch) {
    const ms = Date.parse(`${wibMatch[1]}T${wibMatch[2]}:${wibMatch[3] || '00'}+07:00`);
    if (!Number.isNaN(ms)) return ms;
  }
  const m = s.match(/^(\d{4}-\d{2}-\d{2})\s*(?:\|\s*)?(\d{2}:\d{2})(?::(\d{2}))?$/);
  if (m) {
    const iso = `${m[1]}T${m[2]}:${m[3] || '00'}Z`;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) return ms;
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? fallbackMs : parsed;
}

function normalizeOrderDisplayTimes(ord) {
  if (!ord || typeof ord !== 'object') return ord;
  let next = ord;
  const isDmyPipeWib = (v) => /^\d{2}-\d{2}-\d{4}\s*\|\s*\d{2}:\d{2}\s+WIB$/i.test(String(v || '').trim());
  if (ord.createdAt && !isDmyPipeWib(ord.createdAt)) {
    const ms = ord.createdTs ? Number(ord.createdTs) : parseOrderTimeMs(ord.createdAt, 0);
    if (ms > 0) next = { ...next, createdAt: fmtShopeeTs(Math.floor(ms / 1000)), createdTs: ms };
  }
  if (ord.paidAt && ord.paidAt !== 'Unpaid' && !isDmyPipeWib(ord.paidAt)) {
    const pMs = parseOrderTimeMs(ord.paidAt, Number(next.createdTs || 0));
    if (pMs > 0) next = { ...next, paidAt: fmtShopeeTs(Math.floor(pMs / 1000)) };
  }
  return next;
}

function beginGlobalLoad() {
  globalLoadingCount++;
  const bar = document.getElementById('globalLoadingBar');
  if (bar) bar.classList.add('active');
}

function endGlobalLoad() {
  globalLoadingCount = Math.max(0, globalLoadingCount - 1);
  if (globalLoadingCount === 0) {
    const bar = document.getElementById('globalLoadingBar');
    if (bar) bar.classList.remove('active');
  }
}

async function withButtonLoading(btnOrId, loadingText, fn) {
  const btn = typeof btnOrId === 'string' ? document.getElementById(btnOrId) : btnOrId;
  const prevDisabled = btn ? btn.disabled : false;
  const prevHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-loading');
    if (loadingText) {
      btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${escHtml(loadingText)}</span>`;
    }
  }
  beginGlobalLoad();
  try {
    return await fn();
  } finally {
    endGlobalLoad();
    if (btn) {
      btn.disabled = prevDisabled;
      btn.classList.remove('is-loading');
      btn.innerHTML = prevHtml;
    }
  }
}

function getOrderTimestampMs(ord) {
  if (ord.orderTime || ord.createdAt) {
    const parsed = parseOrderTimeMs(ord.orderTime || ord.createdAt, 0);
    if (parsed > 0) return parsed;
  }
  return Number(ord.createdTs || Date.now());
}

function getOrderBasisTimestampMs(ord, basis = filters.timeBasis || 'order_time') {
  if (!ord) return 0;
  if (basis === 'paid_time') {
    if (ord.payTs) return Number(ord.payTs);
    if (ord.paidAt && ord.paidAt !== 'Unpaid') return parseOrderTimeMs(ord.paidAt, 0);
    return ord.status === 'unpaid' ? 0 : getOrderTimestampMs(ord);
  }
  if (basis === 'printed_time') {
    if (ord.printedTs) return Number(ord.printedTs);
    if (ord.printedAt) {
      const isoPart = String(ord.printedAt).split('|')[0];
      const ms = Date.parse(isoPart);
      if (!Number.isNaN(ms)) return ms;
    }
    return 0;
  }
  if (basis === 'expire_time') {
    if (ord.expireTs) return Number(ord.expireTs);
    if (ord.expireNote) {
      const p = parseOrderTimeMs(ord.expireNote, 0);
      if (p > 0) return p;
    }
    return 0;
  }
  if (basis === 'packed_time') {
    if (ord.packedTs) return Number(ord.packedTs);
    if (['in_process', 'to_pickup', 'shipped', 'completed'].includes(ord.status)) {
      return Number(ord.pushTs || getOrderTimestampMs(ord));
    }
    return 0;
  }
  if (basis === 'push_time') {
    return Number(ord.pushTs || getOrderTimestampMs(ord));
  }
  if (basis === 'auto_cancel_time') {
    return Number(ord.autoCancelTs || ord.expireTs || 0);
  }
  return getOrderTimestampMs(ord);
}

function encodePrintedAt(ord) {
  const existing = String(ord.printedAt || '');
  const baseIso = existing.includes('|') ? existing.split('|')[0] : existing;
  const iso = (baseIso && /^\d{4}-\d{2}-\d{2}/.test(baseIso))
    ? baseIso.slice(0, 19)
    : new Date().toISOString().slice(0, 19);
  let flags = '';
  if (ord.labelPrinted) flags += 'L';
  if (ord.pickListPrinted) flags += 'P';
  if (ord.invoicePrinted) flags += 'I';
  if (ord.receiptPrinted) flags += 'R';
  return flags ? `${iso}|${flags}` : '';
}

function decodePrintedFlags(printed, printedAt) {
  const str = String(printedAt || '');
  if (str.includes('|')) {
    const code = str.split('|')[1] || '';
    return {
      labelPrinted: code.includes('L'),
      pickListPrinted: code.includes('P'),
      invoicePrinted: code.includes('I'),
      receiptPrinted: code.includes('R')
    };
  }
  return {
    labelPrinted: Boolean(printed),
    pickListPrinted: false,
    invoicePrinted: false,
    receiptPrinted: false
  };
}

function buildProductImageLookup() {
  const bySku = new Map();
  const byName = new Map();
  for (const p of (state.products || [])) {
    const img = String(p.imageUrl || p.image_url || '').trim();
    if (!img) continue;
    if (p.sku) bySku.set(String(p.sku).trim().toLowerCase(), img);
    if (p.name) byName.set(String(p.name).trim().toLowerCase(), img);
  }
  for (const o of (state.orders || [])) {
    for (const it of (o.items || [])) {
      const img = String(it.imageUrl || it.image_url || '').trim();
      if (!img) continue;
      if (it.sku && !bySku.has(String(it.sku).trim().toLowerCase())) {
        bySku.set(String(it.sku).trim().toLowerCase(), img);
      }
      if (it.name && !byName.has(String(it.name).trim().toLowerCase())) {
        byName.set(String(it.name).trim().toLowerCase(), img);
      }
    }
  }
  return { bySku, byName };
}

function enrichOrderItemImages(items, lookup = null, prevItems = []) {
  const ref = lookup || buildProductImageLookup();
  const prevBySku = new Map();
  for (const pi of (prevItems || [])) {
    const img = String(pi.imageUrl || pi.image_url || '').trim();
    if (img && pi.sku) prevBySku.set(String(pi.sku).trim().toLowerCase(), img);
  }
  return (Array.isArray(items) ? items : []).map(it => {
    const skuKey = String(it.sku || '').trim().toLowerCase();
    const nameKey = String(it.name || '').trim().toLowerCase();
    const existingImg = String(it.imageUrl || it.image_url || '').trim();
    const foundImg = existingImg
      || prevBySku.get(skuKey)
      || ref.bySku.get(skuKey)
      || ref.byName.get(nameKey)
      || '';
    return { ...it, imageUrl: foundImg };
  });
}

function isPlaceholderShopName(name, sid) {
  const clean = String(name || '').trim();
  if (!clean) return true;
  return clean === `Shop #${sid}` || clean === `Shopee #${sid}` || clean === `Shopee: Shop #${sid}`;
}

function ensureStoresFromOrders() {
  const byId = new Map((state.authorizedStores || []).map(s => [String(s.shop_id), { ...s }]));
  for (const ord of (state.orders || [])) {
    if (ord.marketplace !== 'Shopee') continue;
    const sid = String(ord.shopId || (ord.storeName || '').match(/#(\d+)/)?.[1] || '').trim();
    if (!sid) continue;
    const rawStore = String(ord.storeName || '').replace(/^Shopee:\s*/i, '').trim();
    const existing = byId.get(sid);
    if (!existing) {
      byId.set(sid, {
        marketplace: 'Shopee',
        shop_id: sid,
        shop_name: rawStore || `Shop #${sid}`,
        region: 'ID',
        status: 'Connected',
        saved_at: ''
      });
    } else if (isPlaceholderShopName(existing.shop_name, sid) && rawStore && !isPlaceholderShopName(rawStore, sid)) {
      existing.shop_name = rawStore;
    }
  }
  state.authorizedStores = Array.from(byId.values());
}

// --- Firebase Auth & Firestore Sync ---
async function initFirebase() {
  try {
    const [, cfgResp] = await Promise.all([
      fetchRuntimeConfig(),
      fetch('/firebase-applet-config.json')
    ]);
    if (!cfgResp.ok) throw new Error('firebase-applet-config.json tidak ditemukan');
    const cfg = await cfgResp.json();
    firebaseApp = initializeApp(cfg);
    auth = getAuth(firebaseApp);
    db = getFirestore(firebaseApp, cfg.firestoreDatabaseId);
    googleProvider = new GoogleAuthProvider();
    firebaseReady = true;
    testFirestoreConnection();

    onAuthStateChanged(auth, async (user) => {
      authReady = true;
      stopWorkerAutoSync();
      if (unsubOrders) { unsubOrders(); unsubOrders = null; }
      firestoreDocsCache.clear();
      pendingSyncOverrides.clear();
      selectedOrderIds.clear();
      resetShippingLabelRuntimeState();
      clearLegacyGlobalStorage();
      currentUser = user;
      updateAuthGateUI();
      if (user) {
        state = loadLocalState(user.uid);
        Object.assign(filters, createDefaultFilters());
        restoreSavedFilters(user.uid);
        ensureStoresFromOrders();

        if (!state.shopeeConfig.cfWorkerUrl && runtimeWorkerUrl) {
          state.shopeeConfig.cfWorkerUrl = runtimeWorkerUrl;
          localStorage.setItem(`nextseller_cf_worker_url_${user.uid}`, runtimeWorkerUrl);
        }

        if (pendingOAuthReturn?.shopId) {
          const { shopId, shopName, region } = pendingOAuthReturn;
          pendingOAuthReturn = null;
          upsertAuthorizedStore({
            marketplace: 'Shopee',
            shop_id: shopId,
            shop_name: shopName || `Shop #${shopId}`,
            region: region || 'ID',
            status: 'Connected'
          });
          state.shopeeConfig.shopId = shopId;
          localStorage.setItem(`nextseller_shopee_shop_id_${user.uid}`, shopId);
          saveLocalState();
          showToast(`Toko ${shopName || `Shop #${shopId}`} berhasil dihubungkan!`);
        }

        fillAiSettingsForm();
        fillShopeeConfigForm();
        fillSettingPageForm();
        renderIntegrationPage();
        renderAll();

        const routeTarget = parseRouteTarget();
        switchModule(routeTarget.module, false, routeTarget.panel);

        // Attach real-time Firestore order listener immediately (no blocking waterfalls)
        const firestoreSettingsPromise = attachFirestoreSync(user);

        // Start Shopee Worker sync right away if Worker URL is already known locally
        if (getEffectiveWorkerUrl()) {
          const hasPlaceholder = (state.authorizedStores || []).some(s => isPlaceholderShopName(s.shop_name, s.shop_id));
          if (state.authorizedStores.length === 0 || hasPlaceholder) {
            fetchConnectedShops(true, hasPlaceholder);
          }
          syncAutoArrangeToWorker();
          refreshOrderLabelReadyStatuses(false).catch(() => null);
          syncFromCloudflareWorker(true);
          loadMarketplaceChats(true);
          startWorkerAutoSync();
        }

        await firestoreSettingsPromise;
        if (!state.shopeeConfig.cfWorkerUrl && runtimeWorkerUrl) {
          state.shopeeConfig.cfWorkerUrl = runtimeWorkerUrl;
          localStorage.setItem(`nextseller_cf_worker_url_${user.uid}`, runtimeWorkerUrl);
          saveLocalState();
          persistAutomationToFirestore();
          fillShopeeConfigForm();
        }
        if (getEffectiveWorkerUrl() && !workerAutoSyncActive) {
          const hasPlaceholder = (state.authorizedStores || []).some(s => isPlaceholderShopName(s.shop_name, s.shop_id));
          if (state.authorizedStores.length === 0 || hasPlaceholder) {
            fetchConnectedShops(true, hasPlaceholder);
          }
          syncAutoArrangeToWorker();
          refreshOrderLabelReadyStatuses(false).catch(() => null);
          syncFromCloudflareWorker(true);
          loadMarketplaceChats(true);
          startWorkerAutoSync();
        }
      } else {
        state = defaultState();
        Object.assign(filters, createDefaultFilters());
        fillAiSettingsForm();
        fillShopeeConfigForm();
        fillSettingPageForm();
        renderIntegrationPage();
        renderAll();
      }
    });
  } catch (err) {
    console.warn('Firebase init error:', err);
    authReady = true;
    updateAuthGateUI('Konfigurasi Firebase belum terbaca.');
  }
}

function updateAuthGateUI(errMsg = '') {
  const splash = document.getElementById('appBootSplash');
  const gate = document.getElementById('authGate');
  const shell = document.getElementById('appShell');
  const checking = document.getElementById('authCheckingState');
  const btn = document.getElementById('loginPageGoogleBtn');
  const errBox = document.getElementById('loginErrorMsg');

  if (!authReady) {
    if (splash) splash.classList.remove('hidden');
    if (gate) gate.style.display = 'none';
    if (shell) shell.style.display = 'none';
    if (checking) checking.style.display = 'none';
    if (btn) btn.style.display = 'none';
    return;
  }

  if (splash) splash.classList.add('hidden');

  if (!firebaseReady || !currentUser) {
    if (gate) gate.style.display = 'flex';
    if (shell) shell.style.display = 'none';
    if (checking) checking.style.display = 'none';
    if (btn) btn.style.display = firebaseReady ? 'inline-flex' : 'none';
    if (errMsg && errBox) {
      errBox.textContent = errMsg;
      errBox.style.display = 'block';
    }
    return;
  }

  if (gate) gate.style.display = 'none';
  if (shell) shell.style.display = 'flex';
  if (errBox) errBox.style.display = 'none';

  const displayName = currentUser.displayName || currentUser.email || 'Admin';
  const avatarEl = document.getElementById('userAvatarInitial');
  const dispEl = document.getElementById('userDisplayLabel');
  const menuNameEl = document.getElementById('userMenuName');
  const menuEmailEl = document.getElementById('userMenuEmail');
  if (avatarEl) avatarEl.textContent = displayName.charAt(0).toUpperCase();
  if (dispEl) dispEl.textContent = displayName.split(' ')[0];
  if (menuNameEl) menuNameEl.textContent = displayName;
  if (menuEmailEl) menuEmailEl.textContent = currentUser.email || '';
}

async function handleLoginClick() {
  if (!firebaseReady || !auth) return;
  const btn = document.getElementById('loginPageGoogleBtn');
  const errBox = document.getElementById('loginErrorMsg');
  const btnLabel = btn?.querySelector('span');
  try {
    if (btn) btn.disabled = true;
    if (btnLabel) btnLabel.textContent = 'Menghubungkan ke Google...';
    if (errBox) errBox.style.display = 'none';
    await signInWithPopup(auth, googleProvider);
    showToast('Berhasil masuk dengan akun Google.');
  } catch (err) {
    const msg = err?.code === 'auth/popup-blocked'
      ? 'Popup login diblokir browser. Izinkan popup lalu coba lagi.'
      : 'Login Google gagal: ' + (err?.message || err);
    if (errBox) {
      errBox.textContent = msg;
      errBox.style.display = 'block';
    }
  } finally {
    if (btn) btn.disabled = false;
    if (btnLabel) btnLabel.textContent = 'Masuk dengan Akun Google';
  }
}

const LEGACY_AI_TONE_DESCRIPTIONS = {
  ramah_sopan: 'Gunakan bahasa Indonesia yang ramah, sopan, hangat, dan menyapa pembeli dengan "Kak".',
  cepat_ringkas: 'Gunakan bahasa Indonesia yang singkat, jelas, langsung ke inti jawaban, maksimal 2-3 kalimat.',
  persuasif_promo: 'Gunakan bahasa Indonesia yang antusias, ramah, dan tawarkan rekomendasi checkout hari ini.'
};

function normalizeAiToneDescription(rawTone) {
  const clean = String(rawTone || '').trim();
  if (!clean) return LEGACY_AI_TONE_DESCRIPTIONS.ramah_sopan;
  return LEGACY_AI_TONE_DESCRIPTIONS[clean] || clean;
}

function normalizeAiFaqs(faqsRaw, legacyStoreKnowledge = '') {
  const out = [];
  if (Array.isArray(faqsRaw)) {
    faqsRaw.forEach((f, idx) => {
      if (!f || typeof f !== 'object') return;
      const cleanId = String(f.id || `faq_${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || `faq_${idx + 1}`;
      out.push({
        id: cleanId,
        question: String(f.question || '').slice(0, 500),
        answer: String(f.answer || '').slice(0, 2000)
      });
    });
  }
  const cleanLegacy = String(legacyStoreKnowledge || '').trim();
  if (out.length === 0 && cleanLegacy) {
    out.push({
      id: 'faq_1',
      question: 'Pertanyaan Umum Toko & Produk',
      answer: cleanLegacy.slice(0, 2000)
    });
  }
  if (out.length === 0) {
    out.push({ id: 'faq_1', question: '', answer: '' });
  }
  return out;
}

const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
};

function reportFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid || null,
      email: auth?.currentUser?.email || null,
      emailVerified: auth?.currentUser?.emailVerified ?? null
    },
    operationType,
    path
  };
  console.warn('Firestore Error:', JSON.stringify(errInfo));
  const errCode = String(error?.code || '').toLowerCase();
  const errMsg = String(error?.message || error || '');
  if (errCode === 'resource-exhausted' || /quota exceeded|resource.?exhausted/i.test(errMsg)) {
    const firstTrigger = Date.now() >= firestoreQuotaBackoffUntil;
    firestoreQuotaBackoffUntil = Date.now() + 10 * 60 * 1000;
    if (firstTrigger) {
      showToast('Kuota harian Firestore habis — sementara memakai data lokal & Worker. Reset sekitar 14.00–15.00 WIB.');
    }
  }
  return errInfo;
}

async function testFirestoreConnection() {
  if (!db) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

let firestoreQuotaBackoffUntil = 0;
function isFirestorePaused() {
  return Date.now() < firestoreQuotaBackoffUntil;
}

const firestoreDocsCache = new Map();
const pendingSyncOverrides = new Map();
const deletedFictionalIds = new Set();

// --- Shipping Label Firestore Cache (auto-save on in_process, delete on shipped/canceled) ---
const LABEL_BASE64_MAX_LEN = 900000;
const LABEL_BYTE_MIN = 100;
const LABEL_BYTE_MAX = 700000;
const LABEL_RETRY_COOLDOWN_MS = 3 * 60 * 1000;
const LABEL_BG_CONCURRENCY = 2;
const LABEL_BG_MAX_PER_SYNC = 6;

const shippingLabelKnownState = new Map();
const shippingLabelRetryAfter = new Map();
const shippingLabelInFlight = new Set();
const pendingLabelBgOrders = new Map();
const pendingLabelPurgeOrders = new Map();
let isLabelBgRunning = false;
let localLabelIndexUid = '';
let localLabelIndexCache = null;
let workerR2Bound = null; // null = unknown, true = R2 active on Worker, false = fallback to Firestore
let workerR2CheckedAt = 0;
const r2ReadyLabelMap = new Map(); // orderSn -> docType ('THERMAL_AIR_WAYBILL' | 'NORMAL_AIR_WAYBILL')
const shippingLabelFailedReasons = new Map(); // orderSn -> human-readable error reason
let lastR2StatusCheckAt = 0;
let isR2StatusChecking = false;

function resetShippingLabelRuntimeState() {
  shippingLabelKnownState.clear();
  shippingLabelRetryAfter.clear();
  shippingLabelInFlight.clear();
  pendingLabelBgOrders.clear();
  pendingLabelPurgeOrders.clear();
  isLabelBgRunning = false;
  localLabelIndexUid = '';
  localLabelIndexCache = null;
  workerR2Bound = null;
  workerR2CheckedAt = 0;
  r2ReadyLabelMap.clear();
  shippingLabelFailedReasons.clear();
  lastR2StatusCheckAt = 0;
  isR2StatusChecking = false;
}

function getOrderLabelReadyState(ord) {
  if (!ord) return { state: 'unable', reason: 'Pesanan tidak valid', source: '', docType: '' };
  const sn = String(ord.orderSn || '').trim();
  if (sn && shippingLabelFailedReasons.has(sn)) {
    return {
      state: 'unable',
      reason: shippingLabelFailedReasons.get(sn) || 'Gagal mengambil resi dari Shopee',
      source: 'shopee',
      docType: ''
    };
  }
  if (ord.status === 'unpaid') return { state: 'unable', reason: 'Belum dibayar (Unpaid)', source: 'status', docType: '' };
  if (ord.status === 'cancel' && !ord.cancelPending) return { state: 'unable', reason: 'Pesanan dibatalkan', source: 'status', docType: '' };
  if (ord.status === 'voided') return { state: 'unable', reason: 'Pesanan di-void', source: 'status', docType: '' };
  if (isShopeeLabelOrder(ord)) {
    if (ord.status === 'new' && !ord.trackingNumber) {
      return { state: 'unable', reason: 'Belum di-arrange (belum punya nomor resi)', source: 'status', docType: '' };
    }
    if (sn && r2ReadyLabelMap.has(sn)) {
      const dt = r2ReadyLabelMap.get(sn) || '';
      const wantedDt = getRequestedLabelDocType();
      const fmtLabel = dt === 'NORMAL_AIR_WAYBILL' ? 'A4' : (dt === 'THERMAL_AIR_WAYBILL' ? 'Thermal' : '');
      const wantedLabel = wantedDt === 'NORMAL_AIR_WAYBILL' ? 'A4' : 'Thermal';
      if (!dt || dt === wantedDt) {
        return {
          state: 'ready',
          reason: `Siap cetak instan — tersimpan di Cloudflare R2${fmtLabel ? ` (${fmtLabel})` : ''}`,
          source: 'r2',
          docType: dt
        };
      }
      return {
        state: 'pending',
        reason: `Format ${fmtLabel} tersimpan — sedang menyiapkan format ${wantedLabel} di R2`,
        source: 'r2_mismatch',
        docType: dt
      };
    }
    if (currentUser && workerR2Bound !== true) {
      const localIdx = getLocalLabelIndex(currentUser.uid);
      const localDt = localIdx[getSafeLabelDocId(ord)] || '';
      if (localDt) {
        const fmtLabel = localDt === 'NORMAL_AIR_WAYBILL' ? 'A4' : 'Thermal';
        return {
          state: 'ready',
          reason: `Siap cetak — tersimpan di Firestore (${fmtLabel})`,
          source: 'firestore',
          docType: localDt
        };
      }
    }
    return { state: 'pending', reason: 'Belum tersimpan di R2/Firestore', source: '', docType: '' };
  }
  return { state: 'ready', reason: 'Siap cetak (resi manual lokal)', source: 'local', docType: 'MANUAL' };
}

let lastR2BackfillTriggerAt = 0;
let isR2BackfillTriggering = false;
let r2BackfillChainTimer = null;
let r2BackfillChainCount = 0;

async function triggerR2BackfillIfNeeded(cfBase, shopIds, fromChain = false) {
  if (!cfBase || workerR2Bound !== true || isR2BackfillTriggering) return;
  const now = Date.now();
  const minCooldown = fromChain ? 4000 : 25000;
  if ((now - lastR2BackfillTriggerAt) < minCooldown) return;
  const wantedDocType = getRequestedLabelDocType();
  const pendingShops = new Set();
  for (const ord of (state.orders || [])) {
    if (!isShopeeLabelOrder(ord) || ord.status !== 'in_process') continue;
    const sn = String(ord.orderSn || '').trim();
    if (!sn || shippingLabelFailedReasons.has(sn)) continue;
    const cachedDt = r2ReadyLabelMap.get(sn);
    if (cachedDt && cachedDt === wantedDocType) continue;
    const sid = String(ord.shopId || (ord.storeName || '').match(/#(\d+)/)?.[1] || state.shopeeConfig?.shopId || state.authorizedStores?.[0]?.shop_id || '').trim();
    if (sid && (!shopIds || shopIds.has(sid))) pendingShops.add(sid);
  }
  if (pendingShops.size === 0) {
    r2BackfillChainCount = 0;
    return;
  }

  isR2BackfillTriggering = true;
  lastR2BackfillTriggerAt = now;
  try {
    let totalSaved = 0;
    let totalCreated = 0;
    let totalUncached = 0;
    for (const shopId of Array.from(pendingShops).slice(0, 2)) {
      const resp = await fetch(`${cfBase}/api/r2/backfill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shopId, documentType: wantedDocType })
      }).catch(() => null);
      if (!resp || !resp.ok) continue;
      const data = await safeJson(resp);
      for (const r of (data?.results || [])) {
        totalSaved += Number(r?.saved || 0);
        totalCreated += Number(r?.created || 0);
        totalUncached += Number(r?.uncached || 0);
        if (Array.isArray(r?.errors) && r.errors.length > 0 && !r.saved) {
          console.warn('[R2 Backfill]', shopId, r.errors);
        }
      }
    }
    if (totalSaved > 0) {
      refreshOrderLabelReadyStatuses(true).catch(() => null);
    }
    // Automatically chain another background batch while actively making progress so all labels finish before Print is clicked
    const shouldChain = totalUncached > 0 && (totalSaved > 0 || (totalCreated > 0 && r2BackfillChainCount < 3));
    if (r2BackfillChainTimer) {
      clearTimeout(r2BackfillChainTimer);
      r2BackfillChainTimer = null;
    }
    if (shouldChain && r2BackfillChainCount < 8) {
      r2BackfillChainCount++;
      r2BackfillChainTimer = setTimeout(() => {
        r2BackfillChainTimer = null;
        triggerR2BackfillIfNeeded(cfBase, shopIds, true).catch(() => null);
      }, totalSaved > 0 ? 5000 : 8000);
    } else if (totalUncached === 0 || (totalSaved === 0 && totalCreated === 0)) {
      r2BackfillChainCount = 0;
    }
  } finally {
    isR2BackfillTriggering = false;
  }
}

async function refreshOrderLabelReadyStatuses(force = false) {
  const cfBase = getEffectiveWorkerUrl();
  if (!cfBase || isR2StatusChecking) return;
  const now = Date.now();
  if (!force && (now - lastR2StatusCheckAt) < 30000) return;

  const shopIds = new Set();
  for (const ord of (state.orders || [])) {
    if (!isShopeeLabelOrder(ord)) continue;
    if (!['in_process', 'to_pickup', 'shipped', 'new'].includes(ord.status)) continue;
    const sid = String(ord.shopId || (ord.storeName || '').match(/#(\d+)/)?.[1] || state.shopeeConfig?.shopId || state.authorizedStores?.[0]?.shop_id || '').trim();
    if (sid) shopIds.add(sid);
  }
  if (shopIds.size === 0) return;

  isR2StatusChecking = true;
  lastR2StatusCheckAt = now;
  const prevSig = `${workerR2Bound}:${r2ReadyLabelMap.size}:${Array.from(r2ReadyLabelMap.entries()).map(([k, v]) => `${k}=${v}`).sort().join(',')}`;
  try {
    const docType = getRequestedLabelDocType();
    const nextEntries = new Map();
    let anyBound = false;
    await Promise.all(Array.from(shopIds).map(async (shopId) => {
      try {
        const resp = await fetch(`${cfBase}/api/r2/label-status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ shopId, documentType: docType })
        });
        if (!resp.ok) return;
        const data = await safeJson(resp);
        if (typeof data?.bound === 'boolean') {
          workerR2Bound = data.bound;
          workerR2CheckedAt = Date.now();
        }
        if (!data?.bound) return;
        anyBound = true;
        const mapObj = (data.cachedAny && typeof data.cachedAny === 'object') ? data.cachedAny : (data.cached || {});
        for (const [sn, val] of Object.entries(mapObj)) {
          if (!sn || !val) continue;
          nextEntries.set(sn, typeof val === 'string' ? val : docType);
          shippingLabelFailedReasons.delete(sn);
        }
      } catch {}
    }));
    if (anyBound) {
      r2ReadyLabelMap.clear();
      for (const [sn, dt] of nextEntries.entries()) r2ReadyLabelMap.set(sn, dt);
    }
    const nextSig = `${workerR2Bound}:${r2ReadyLabelMap.size}:${Array.from(r2ReadyLabelMap.entries()).map(([k, v]) => `${k}=${v}`).sort().join(',')}`;
    if (nextSig !== prevSig) {
      renderAllFilterChipCounts();
      renderOrdersTable();
    }
    if (anyBound) {
      triggerR2BackfillIfNeeded(cfBase, shopIds).catch(() => null);
    }
  } finally {
    isR2StatusChecking = false;
  }
}

async function detectWorkerR2Bound(cfBase) {
  if (!cfBase) return false;
  const now = Date.now();
  if (workerR2Bound !== null && (now - workerR2CheckedAt) < 5 * 60 * 1000) return workerR2Bound;
  try {
    const resp = await fetch(`${cfBase}/api/health`);
    const data = await safeJson(resp);
    if (resp.ok && typeof data?.r2Bound === 'boolean') {
      workerR2Bound = data.r2Bound;
      workerR2CheckedAt = now;
      return workerR2Bound;
    }
  } catch {}
  return Boolean(workerR2Bound);
}

async function getShippingLabelFromR2(cfBase, ord, requestedDocType = null) {
  if (!cfBase || !isShopeeLabelOrder(ord)) return { found: false, r2Bound: false, blob: null };
  const shopId = String(ord.shopId || (ord.storeName || '').match(/#(\d+)/)?.[1] || state.shopeeConfig?.shopId || state.authorizedStores?.[0]?.shop_id || '').trim();
  const docType = requestedDocType === 'NORMAL_AIR_WAYBILL' ? 'NORMAL_AIR_WAYBILL' : (requestedDocType === 'THERMAL_AIR_WAYBILL' ? 'THERMAL_AIR_WAYBILL' : getRequestedLabelDocType());
  try {
    const resp = await fetch(`${cfBase}/api/r2/label-get`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId, orderSn: ord.orderSn, documentType: docType })
    });
    const boundHeader = resp.headers.get('X-R2-Bound');
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (boundHeader === '1') {
      workerR2Bound = true;
      workerR2CheckedAt = Date.now();
    }
    if (resp.ok && ct.includes('pdf')) {
      const blob = await resp.blob();
      if (blob && blob.size >= LABEL_BYTE_MIN) {
        return { found: true, r2Bound: true, blob };
      }
    }
    if (resp.status === 404) {
      const j = await safeJson(resp);
      if (j && j.bound === false) {
        workerR2Bound = false;
        workerR2CheckedAt = Date.now();
        return { found: false, r2Bound: false, blob: null };
      }
      return { found: false, r2Bound: boundHeader === '1' || Boolean(j?.bound), blob: null };
    }
  } catch {}
  return { found: false, r2Bound: Boolean(workerR2Bound), blob: null };
}

async function deleteShippingLabelFromR2(cfBase, ord) {
  if (!cfBase || !isShopeeLabelOrder(ord)) return false;
  const shopId = String(ord.shopId || (ord.storeName || '').match(/#(\d+)/)?.[1] || state.shopeeConfig?.shopId || state.authorizedStores?.[0]?.shop_id || '').trim();
  try {
    const resp = await fetch(`${cfBase}/api/r2/label-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId, orderSns: [ord.orderSn] })
    });
    const data = await safeJson(resp);
    if (resp.ok && typeof data?.bound === 'boolean') {
      workerR2Bound = data.bound;
      workerR2CheckedAt = Date.now();
      return Boolean(data.bound);
    }
  } catch {}
  return false;
}

function getRequestedLabelDocType() {
  return state.automation?.printPaperSize === 'A4' ? 'NORMAL_AIR_WAYBILL' : 'THERMAL_AIR_WAYBILL';
}

function getSafeLabelDocId(ord) {
  const raw = ord?.id || (ord?.orderSn ? `shopee_${ord.orderSn}` : '');
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
}

function isShopeeLabelOrder(ord) {
  if (!ord) return false;
  const sn = String(ord.orderSn || '').trim();
  if (!sn || sn.length < 3 || sn.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(sn)) return false;
  return String(ord.id || '').startsWith('shopee_') || Boolean(ord.shopId);
}

function shouldCacheOrderLabel(ord) {
  return isShopeeLabelOrder(ord) && ord.status === 'in_process';
}

function shouldPurgeOrderLabel(ord) {
  return isShopeeLabelOrder(ord) && (ord.status === 'shipped' || (ord.status === 'cancel' && !ord.cancelPending));
}

function getLocalLabelIndex(uid) {
  if (!uid) return {};
  if (localLabelIndexUid === uid && localLabelIndexCache) return localLabelIndexCache;
  let parsed = {};
  try {
    const raw = localStorage.getItem(`nextseller_cached_labels_${uid}`);
    if (raw) {
      const tmp = JSON.parse(raw);
      if (tmp && typeof tmp === 'object' && !Array.isArray(tmp)) parsed = tmp;
    }
  } catch {}
  localLabelIndexUid = uid;
  localLabelIndexCache = parsed;
  return parsed;
}

function setLocalLabelIndexEntry(uid, labelId, docType) {
  if (!uid || !labelId) return;
  const idx = getLocalLabelIndex(uid);
  if (docType) idx[labelId] = docType;
  else delete idx[labelId];
  try {
    const keys = Object.keys(idx);
    if (keys.length > 500) {
      for (const k of keys.slice(0, keys.length - 500)) delete idx[k];
    }
    localStorage.setItem(`nextseller_cached_labels_${uid}`, JSON.stringify(idx));
  } catch {}
}

async function blobToBase64(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToPdfBlob(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: 'application/pdf' });
}

async function saveShippingLabelToFirestore(ord, blob, docType = null) {
  if (!currentUser || !db || isFirestorePaused() || !isShopeeLabelOrder(ord) || !blob) return false;
  const labelId = getSafeLabelDocId(ord);
  if (!labelId) return false;
  const byteSize = Math.floor(Number(blob.size || 0));
  if (byteSize < LABEL_BYTE_MIN || byteSize > LABEL_BYTE_MAX) return false;

  const resolvedDocType = docType === 'NORMAL_AIR_WAYBILL' ? 'NORMAL_AIR_WAYBILL' : 'THERMAL_AIR_WAYBILL';
  const trackingNumber = String(ord.trackingNumber || '').slice(0, 80);
  const shopId = String(ord.shopId || (ord.storeName || '').match(/#(\d+)/)?.[1] || state.shopeeConfig?.shopId || '').slice(0, 40);
  const orderSn = String(ord.orderSn || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (orderSn.length < 3) return false;

  const known = shippingLabelKnownState.get(labelId);
  if (known?.exists && known.docType === resolvedDocType && (known.trackingNumber || '') === trackingNumber) {
    setLocalLabelIndexEntry(currentUser.uid, labelId, resolvedDocType);
    return true;
  }

  let pdfBase64 = '';
  try {
    pdfBase64 = await blobToBase64(blob);
  } catch {
    return false;
  }
  if (!pdfBase64 || pdfBase64.length < 16 || pdfBase64.length > LABEL_BASE64_MAX_LEN) return false;

  const docRef = doc(db, 'shippingLabels', labelId);
  try {
    let existsRemote = known?.exists;
    if (existsRemote === undefined) {
      const snap = await getDoc(docRef);
      existsRemote = snap.exists();
    }
    if (existsRemote) {
      await updateDoc(docRef, {
        shopId,
        trackingNumber,
        docType: resolvedDocType,
        contentType: 'application/pdf',
        pdfBase64,
        byteSize,
        updatedAt: serverTimestamp()
      });
    } else {
      await setDoc(docRef, {
        ownerId: currentUser.uid,
        orderSn,
        shopId,
        trackingNumber,
        docType: resolvedDocType,
        contentType: 'application/pdf',
        pdfBase64,
        byteSize,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    }
    shippingLabelKnownState.set(labelId, { exists: true, docType: resolvedDocType, trackingNumber, byteSize });
    shippingLabelRetryAfter.delete(labelId);
    setLocalLabelIndexEntry(currentUser.uid, labelId, resolvedDocType);
    return true;
  } catch (err) {
    reportFirestoreError(err, OperationType.WRITE, `shippingLabels/${labelId}`);
    return false;
  }
}

async function getShippingLabelFromFirestore(ord, requestedDocType = null) {
  if (!currentUser || !db || isFirestorePaused() || !isShopeeLabelOrder(ord)) return null;
  const labelId = getSafeLabelDocId(ord);
  if (!labelId) return null;
  const wantedType = requestedDocType === 'NORMAL_AIR_WAYBILL' ? 'NORMAL_AIR_WAYBILL' : (requestedDocType === 'THERMAL_AIR_WAYBILL' ? 'THERMAL_AIR_WAYBILL' : getRequestedLabelDocType());
  try {
    const snap = await getDoc(doc(db, 'shippingLabels', labelId));
    if (!snap.exists()) {
      shippingLabelKnownState.set(labelId, { exists: false });
      setLocalLabelIndexEntry(currentUser.uid, labelId, null);
      return null;
    }
    const d = snap.data() || {};
    const storedDocType = String(d.docType || '');
    shippingLabelKnownState.set(labelId, {
      exists: true,
      docType: storedDocType,
      trackingNumber: String(d.trackingNumber || ''),
      byteSize: Number(d.byteSize || 0)
    });
    setLocalLabelIndexEntry(currentUser.uid, labelId, storedDocType || null);
    if (d.contentType !== 'application/pdf' || typeof d.pdfBase64 !== 'string' || d.pdfBase64.length < 16) return null;
    if (storedDocType !== wantedType) return null;
    return {
      blob: base64ToPdfBlob(d.pdfBase64),
      docType: storedDocType,
      byteSize: Number(d.byteSize || 0)
    };
  } catch (err) {
    reportFirestoreError(err, OperationType.GET, `shippingLabels/${labelId}`);
    return null;
  }
}

async function deleteShippingLabelFromFirestore(ord) {
  if (!currentUser || !db || isFirestorePaused() || !isShopeeLabelOrder(ord)) return false;
  const labelId = getSafeLabelDocId(ord);
  if (!labelId) return false;
  const known = shippingLabelKnownState.get(labelId);
  if (known && known.exists === false) {
    setLocalLabelIndexEntry(currentUser.uid, labelId, null);
    return true;
  }
  const docRef = doc(db, 'shippingLabels', labelId);
  try {
    let existsRemote = known?.exists;
    if (existsRemote !== true) {
      const snap = await getDoc(docRef);
      existsRemote = snap.exists();
    }
    if (existsRemote) {
      await deleteDoc(docRef);
    }
    shippingLabelKnownState.set(labelId, { exists: false });
    shippingLabelRetryAfter.delete(labelId);
    setLocalLabelIndexEntry(currentUser.uid, labelId, null);
    return true;
  } catch (err) {
    reportFirestoreError(err, OperationType.DELETE, `shippingLabels/${labelId}`);
    return false;
  }
}

function queueShippingLabelSync(ord, options = {}) {
  if (!isShopeeLabelOrder(ord)) return;
  const labelId = getSafeLabelDocId(ord);
  if (!labelId) return;
  const cfBase = getEffectiveWorkerUrl();

  if (shouldPurgeOrderLabel(ord)) {
    pendingLabelBgOrders.delete(labelId);
    // When R2 is active on Worker, delete from R2 on transition (0 Firestore reads/writes!)
    if (workerR2Bound === true && cfBase) {
      if (options.forcePurge) deleteShippingLabelFromR2(cfBase, ord).catch(() => null);
      return;
    }
    if (!currentUser || !db || isFirestorePaused()) return;
    const localIdx = getLocalLabelIndex(currentUser.uid);
    const known = shippingLabelKnownState.get(labelId);
    const shouldCheckRemote = Boolean(options.forcePurge || localIdx[labelId] || known?.exists === true);
    if (shouldCheckRemote && !(known && known.exists === false)) {
      pendingLabelPurgeOrders.set(labelId, ord);
      drainLabelLifecycleQueue();
    }
    return;
  }

  // When R2 is active on Worker, Worker Webhook & Cron already cache PDFs 24/7 (0 Firestore writes!)
  if (workerR2Bound === true) return;
  if (!currentUser || !db || isFirestorePaused()) return;

  if (shouldCacheOrderLabel(ord)) {
    pendingLabelPurgeOrders.delete(labelId);
    const wantedDocType = getRequestedLabelDocType();
    const known = shippingLabelKnownState.get(labelId);
    const localIdx = getLocalLabelIndex(currentUser.uid);
    if (!options.force && (known?.exists && known.docType === wantedDocType)) return;
    if (!options.force && localIdx[labelId] === wantedDocType) return;
    const retryUntil = shippingLabelRetryAfter.get(labelId) || 0;
    if (!options.force && Date.now() < retryUntil) return;
    if (!cfBase) return;
    pendingLabelBgOrders.set(labelId, ord);
    drainLabelLifecycleQueue();
  }
}

async function fetchAndCacheSingleOrderLabel(ord) {
  const labelId = getSafeLabelDocId(ord);
  if (!labelId || shippingLabelInFlight.has(labelId)) return;
  const latest = state.orders.find(o => o.id === ord.id || o.orderSn === ord.orderSn) || ord;
  if (!shouldCacheOrderLabel(latest)) return;

  const cfBase = getEffectiveWorkerUrl();
  if (!cfBase || !currentUser || !db || isFirestorePaused()) return;
  if (await detectWorkerR2Bound(cfBase)) return;
  const shopId = String(latest.shopId || (latest.storeName || '').match(/#(\d+)/)?.[1] || state.shopeeConfig?.shopId || state.authorizedStores?.[0]?.shop_id || '').trim();
  if (!shopId) return;

  const wantedDocType = getRequestedLabelDocType();
  shippingLabelInFlight.add(labelId);
  try {
    // Check Firestore first so we never re-fetch a label already cached by another device
    const existingHit = await getShippingLabelFromFirestore(latest, wantedDocType);
    if (existingHit?.blob) return;

    const currentCheck = state.orders.find(o => o.id === latest.id || o.orderSn === latest.orderSn) || latest;
    if (!shouldCacheOrderLabel(currentCheck)) return;

    let res = await fetchShopeeLabelChunk(cfBase, shopId, [currentCheck], wantedDocType);
    let savedDocType = wantedDocType;
    if (res.ok && res.altDocType && Array.isArray(res.altDocSns) && res.altDocSns.includes(currentCheck.orderSn) && !res.includedSns.includes(currentCheck.orderSn)) {
      const requestedAltType = res.altDocType;
      const altRes = await fetchShopeeLabelChunk(cfBase, shopId, [currentCheck], requestedAltType);
      if (altRes.ok && altRes.includedSns.includes(currentCheck.orderSn)) {
        res = altRes;
        savedDocType = requestedAltType;
      }
    }

    if (!res.ok || !res.blob || (res.hasNewHeaders && !res.includedSns.includes(currentCheck.orderSn))) {
      shippingLabelRetryAfter.set(labelId, Date.now() + LABEL_RETRY_COOLDOWN_MS);
      return;
    }

    const postFetchOrder = state.orders.find(o => o.id === latest.id || o.orderSn === latest.orderSn) || currentCheck;
    if (!shouldCacheOrderLabel(postFetchOrder)) {
      if (shouldPurgeOrderLabel(postFetchOrder)) await deleteShippingLabelFromFirestore(postFetchOrder);
      return;
    }

    await saveShippingLabelToFirestore(postFetchOrder, res.blob, savedDocType);
  } catch {
    shippingLabelRetryAfter.set(labelId, Date.now() + LABEL_RETRY_COOLDOWN_MS);
  } finally {
    shippingLabelInFlight.delete(labelId);
  }
}

async function drainLabelLifecycleQueue() {
  if (isLabelBgRunning || !currentUser || !db || isFirestorePaused()) return;
  if (pendingLabelPurgeOrders.size === 0 && pendingLabelBgOrders.size === 0) return;

  isLabelBgRunning = true;
  try {
    // 1. Always process deletions for shipped/canceled orders first
    while (pendingLabelPurgeOrders.size > 0 && !isFirestorePaused()) {
      const batchEntries = Array.from(pendingLabelPurgeOrders.entries()).slice(0, 4);
      for (const [k] of batchEntries) pendingLabelPurgeOrders.delete(k);
      await Promise.all(batchEntries.map(async ([labelId, ord]) => {
        if (shippingLabelInFlight.has(labelId)) return;
        shippingLabelInFlight.add(labelId);
        try {
          await deleteShippingLabelFromFirestore(ord);
        } finally {
          shippingLabelInFlight.delete(labelId);
        }
      }));
    }

    // 2. Cache up to LABEL_BG_MAX_PER_SYNC in_process order labels per pass
    let processed = 0;
    while (pendingLabelBgOrders.size > 0 && processed < LABEL_BG_MAX_PER_SYNC && !isFirestorePaused()) {
      const batchEntries = Array.from(pendingLabelBgOrders.entries()).slice(0, LABEL_BG_CONCURRENCY);
      for (const [k] of batchEntries) pendingLabelBgOrders.delete(k);
      processed += batchEntries.length;
      await Promise.all(batchEntries.map(([, ord]) => fetchAndCacheSingleOrderLabel(ord)));
    }
  } finally {
    isLabelBgRunning = false;
  }
}

function buildFirestoreCreateOrder(order, uid) {
  const cleanSn = String(order.orderSn || order.id || 'ORD001').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const validSn = cleanSn.length >= 3 ? cleanSn : `${cleanSn}000`.slice(0, 3);
  const channel = ['Shopee', 'TikTok Shop', 'Lazada'].includes(order.marketplace) ? order.marketplace : 'Shopee';
  const items = (Array.isArray(order.items) && order.items.length ? order.items : [{ sku: 'SKU-ITEM', name: 'Produk', variation: '-', qty: 1, unitPrice: 0 }])
    .slice(0, 20)
    .map(it => ({
      sku: String(it.sku || 'SKU').slice(0, 80),
      name: String(it.name || 'Produk').slice(0, 200),
      variation: String(it.variation || '-').slice(0, 100),
      qty: Math.max(1, Math.floor(Number(it.qty || 1))),
      unitPrice: Math.max(0, Number(it.unitPrice || 0)),
      imageUrl: String(it.imageUrl || it.image_url || '').slice(0, 400)
    }));

  return {
    ownerId: uid,
    orderSn: validSn,
    channel,
    store: (String(order.storeName || 'Shopee: NextSeller Official').slice(0, 100)) || 'Shopee',
    status: ['new', 'in_process', 'to_pickup', 'shipped', 'platform_processing', 'completed', 'voided', 'cancel', 'retur', 'unpaid'].includes(order.status) ? order.status : 'in_process',
    cancelPending: Boolean(order.cancelPending),
    cancelReason: String(order.note || '').slice(0, 300),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    orderTime: String(order.createdAt || '').slice(0, 40),
    shipBy: String(order.expireNote || '').slice(0, 40),
    buyerName: (String(order.buyerUsername || order.recipientMasked || 'Buyer').slice(0, 120)) || 'Buyer',
    buyerPhone: '0812-0000-0000',
    buyerAddress: String(order.address || 'Indonesia').slice(0, 300),
    courier: (String(order.courier || 'Shopee-ID-SPX').slice(0, 60)) || 'Shopee-ID-SPX',
    paymentMethod: String(order.paymentMethod || 'Prepaid').slice(0, 80),
    isCod: String(order.paymentMethod || '').toUpperCase() === 'COD',
    shippingMethod: ['', 'pickup', 'dropoff'].includes(order.shippingMethod) ? order.shippingMethod : 'pickup',
    pickupSlot: '',
    pickupAddress: String(state.automation.defaultPickupAddress || '').slice(0, 300),
    dropoffNote: String(order.note || '').slice(0, 160),
    trackingNumber: String(order.trackingNumber || '').slice(0, 80),
    printed: Boolean(order.labelPrinted || order.pickListPrinted || order.invoicePrinted || order.receiptPrinted),
    printedAt: encodePrintedAt(order).slice(0, 40),
    autoArranged: Boolean(order.shippingMethod),
    items,
    total: Math.max(0, Number(getOrderTotal(order) || 0))
  };
}

async function persistOrderToFirestore(order, updateMode = 'shipping') {
  if (!currentUser || !db || !order?.id || isFirestorePaused()) return;
  const isShopeeOrder = String(order.id).startsWith('shopee_');
  // Cloudflare Worker owns live Shopee order state across all devices (0 Firestore writes).
  // Firestore stores cross-device print marks and manual To Pickup <-> In-Process status overrides.
  if (isShopeeOrder && updateMode !== 'print' && updateMode !== 'status') return;
  const safeId = String(order.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const nextStatus = order.status;
  const nextCancelPending = Boolean(order.cancelPending);
  const nextMethod = ['', 'pickup', 'dropoff'].includes(order.shippingMethod) ? order.shippingMethod : '';
  const nextTracking = String(order.trackingNumber || '').slice(0, 80);
  const nextNote = String(order.note || '').slice(0, 160);
  const nextPickupAddress = String(state.automation.defaultPickupAddress || '').slice(0, 300);
  const nextPrinted = Boolean(order.labelPrinted || order.pickListPrinted || order.invoicePrinted || order.receiptPrinted);
  const nextPrintedAt = encodePrintedAt(order).slice(0, 40);

  try {
    const docRef = doc(db, 'orders', safeId);
    let cached = firestoreDocsCache.get(safeId);
    if (!cached) {
      try {
        const snap = await getDoc(docRef);
        if (snap.exists()) {
          const d = snap.data();
          cached = {
            exists: true,
            status: d.status,
            cancelPending: Boolean(d.cancelPending),
            trackingNumber: String(d.trackingNumber || '').slice(0, 80),
            shippingMethod: String(d.shippingMethod || ''),
            dropoffNote: String(d.dropoffNote || '').slice(0, 160),
            pickupAddress: String(d.pickupAddress || '').slice(0, 300),
            printed: Boolean(d.printed),
            printedAt: String(d.printedAt || '').slice(0, 40)
          };
          firestoreDocsCache.set(safeId, cached);
        }
      } catch (readErr) {
        reportFirestoreError(readErr, OperationType.GET, `orders/${safeId}`);
        if (isFirestorePaused()) return;
      }
    }

    if (!cached?.exists) {
      try {
        await setDoc(docRef, buildFirestoreCreateOrder(order, currentUser.uid));
        firestoreDocsCache.set(safeId, {
          exists: true,
          status: nextStatus,
          cancelPending: nextCancelPending,
          trackingNumber: nextTracking,
          shippingMethod: nextMethod || 'pickup',
          dropoffNote: nextNote,
          pickupAddress: nextPickupAddress,
          printed: nextPrinted,
          printedAt: nextPrintedAt
        });
        return;
      } catch (createErr) {
        reportFirestoreError(createErr, OperationType.WRITE, `orders/${safeId}`);
        return;
      }
    }

    if (
      cached.status === 'completed' ||
      cached.status === 'voided' ||
      (cached.status === 'cancel' && !cached.cancelPending && !(nextStatus === 'cancel' && nextCancelPending))
    ) {
      return;
    }

    if (updateMode === 'print' || updateMode === 'status') {
      if (cached.printed === nextPrinted && cached.printedAt === nextPrintedAt && cached.status === nextStatus) {
        return;
      }
      order.printedAt = nextPrintedAt;
      await updateDoc(docRef, {
        printed: nextPrinted,
        printedAt: nextPrintedAt,
        status: nextStatus,
        updatedAt: serverTimestamp()
      });
      firestoreDocsCache.set(safeId, { ...cached, status: nextStatus, printed: nextPrinted, printedAt: nextPrintedAt });
    } else if (updateMode === 'cancel' && cached.status === 'cancel' && cached.cancelPending) {
      if (cached.status === nextStatus && Boolean(cached.cancelPending) === nextCancelPending) {
        return;
      }
      await updateDoc(docRef, {
        cancelPending: nextCancelPending,
        status: nextStatus,
        updatedAt: serverTimestamp()
      });
      firestoreDocsCache.set(safeId, { ...cached, status: nextStatus, cancelPending: nextCancelPending });
    } else {
      // Skip no-op writes when every persisted shipping field is unchanged
      if (
        cached.status === nextStatus &&
        Boolean(cached.cancelPending) === nextCancelPending &&
        (cached.shippingMethod || '') === nextMethod &&
        (cached.trackingNumber || '') === nextTracking &&
        (cached.dropoffNote || '') === nextNote
      ) {
        return;
      }
      await updateDoc(docRef, {
        status: nextStatus,
        cancelPending: nextCancelPending,
        shippingMethod: nextMethod,
        pickupSlot: '',
        pickupAddress: nextPickupAddress,
        dropoffNote: nextNote,
        trackingNumber: nextTracking,
        autoArranged: Boolean(nextMethod),
        updatedAt: serverTimestamp()
      });
      firestoreDocsCache.set(safeId, {
        ...cached,
        status: nextStatus,
        cancelPending: nextCancelPending,
        shippingMethod: nextMethod,
        trackingNumber: nextTracking,
        dropoffNote: nextNote,
        pickupAddress: nextPickupAddress
      });
    }
  } catch (err) {
    reportFirestoreError(err, OperationType.WRITE, `orders/${safeId}`);
  }
}

async function persistAiSettingsToFirestore() {
  if (!currentUser || !db || isFirestorePaused()) return;
  try {
    const uid = currentUser.uid;
    const ref = doc(db, 'aiChatSettings', uid);
    let snap = null;
    try { snap = await getDoc(ref); } catch {}
    const existingMain = snap?.exists() ? snap.data() : null;
    const payload = {
      enabled: Boolean(state.aiChat.enabled),
      autoSendMode: ['auto_send', 'draft_only'].includes(state.aiChat.autoSendMode) ? state.aiChat.autoSendMode : 'auto_send',
      tone: String(state.aiChat.tone || '').trim().slice(0, 600),
      shopPersona: String(state.aiChat.shopPersona || '').trim().slice(0, 200) || 'Toko',
      storeKnowledge: '',
      handoffKeywords: String(state.aiChat.handoffKeywords || '').slice(0, 300),
      replyDelaySeconds: Math.min(300, Math.max(0, Math.round(Number(state.aiChat.replyDelaySeconds || 0)))),
      updatedAt: serverTimestamp()
    };
    const mainChanged = !existingMain
      || Boolean(existingMain.enabled) !== payload.enabled
      || String(existingMain.autoSendMode || '') !== payload.autoSendMode
      || String(existingMain.tone || '') !== payload.tone
      || String(existingMain.shopPersona || '') !== payload.shopPersona
      || String(existingMain.handoffKeywords || '') !== payload.handoffKeywords
      || Number(existingMain.replyDelaySeconds || 0) !== payload.replyDelaySeconds;

    if (mainChanged) {
      if (snap?.exists()) {
        await updateDoc(ref, payload);
      } else {
        try {
          await setDoc(ref, { ownerId: uid, ...payload, createdAt: serverTimestamp() });
        } catch (createErr) {
          if (!snap) await updateDoc(ref, payload);
          else throw createErr;
        }
      }
    }

    const faqsColRef = collection(db, 'aiChatSettings', uid, 'faqs');
    let existingDocs = [];
    try {
      const existingSnap = await getDocs(query(faqsColRef, where('ownerId', '==', uid), limit(500)));
      existingDocs = existingSnap.docs;
    } catch (listErr) {
      reportFirestoreError(listErr, OperationType.LIST, `aiChatSettings/${uid}/faqs`);
      if (isFirestorePaused()) return;
    }
    const existingIds = new Map(existingDocs.map(d => [d.id, d.data()]));

    const validFaqs = normalizeAiFaqs(state.aiChat.faqs)
      .map(f => ({
        question: String(f.question || '').trim().slice(0, 500),
        answer: String(f.answer || '').trim().slice(0, 2000)
      }))
      .filter(f => f.question || f.answer)
      .map((f, idx) => ({
        id: `faq_${idx + 1}`,
        orderIndex: idx + 1,
        question: f.question || `Topik FAQ ${idx + 1}`,
        answer: f.answer || '-'
      }));

    const keptIds = new Set(validFaqs.map(f => f.id));
    const ops = [];
    for (const f of validFaqs) {
      const fRef = doc(db, 'aiChatSettings', uid, 'faqs', f.id);
      const prev = existingIds.get(f.id);
      if (prev) {
        if (
          Number(prev.orderIndex || 0) === f.orderIndex &&
          String(prev.question || '') === f.question &&
          String(prev.answer || '') === f.answer
        ) {
          continue; // Skip unchanged FAQ write
        }
        ops.push({
          type: 'update',
          ref: fRef,
          data: {
            orderIndex: f.orderIndex,
            question: f.question,
            answer: f.answer,
            updatedAt: serverTimestamp()
          }
        });
      } else {
        ops.push({
          type: 'set',
          ref: fRef,
          data: {
            ownerId: uid,
            orderIndex: f.orderIndex,
            question: f.question,
            answer: f.answer,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp()
          }
        });
      }
    }
    for (const oldDoc of existingDocs) {
      if (!keptIds.has(oldDoc.id)) {
        ops.push({ type: 'delete', ref: doc(db, 'aiChatSettings', uid, 'faqs', oldDoc.id) });
      }
    }
    for (let i = 0; i < ops.length; i += 400) {
      const batch = writeBatch(db);
      for (const op of ops.slice(i, i + 400)) {
        if (op.type === 'set') batch.set(op.ref, op.data);
        else if (op.type === 'update') batch.update(op.ref, op.data);
        else if (op.type === 'delete') batch.delete(op.ref);
      }
      await batch.commit();
    }
  } catch (err) {
    reportFirestoreError(err, OperationType.WRITE, `aiChatSettings/${currentUser?.uid || ''}`);
  }
}

async function persistAutomationToFirestore(options = {}) {
  const { allowClearWorkerUrl = false } = options;
  if (!currentUser || !db || isFirestorePaused()) return { ok: false, error: isFirestorePaused() ? 'Kuota Firestore sementara penuh' : 'Belum masuk akun Firebase' };
  try {
    const ref = doc(db, 'automationSettings', currentUser.uid);
    let snap = null;
    try { snap = await getDoc(ref); } catch {}
    const existingData = snap?.exists() ? snap.data() : null;
    const existingWorkerUrl = normalizeWorkerUrl(existingData?.courierRules?.cfWorkerUrl || '');
    let effectiveCfWorkerUrl = normalizeWorkerUrl(state.shopeeConfig?.cfWorkerUrl || '');
    if (!effectiveCfWorkerUrl && !allowClearWorkerUrl && existingWorkerUrl) {
      effectiveCfWorkerUrl = existingWorkerUrl;
      state.shopeeConfig.cfWorkerUrl = existingWorkerUrl;
      localStorage.setItem(`nextseller_cf_worker_url_${currentUser.uid}`, existingWorkerUrl);
    }
    const compactStores = (state.authorizedStores || []).slice(0, 15).map(s => ({
      m: String(s.marketplace || 'Shopee').slice(0, 30),
      id: String(s.shop_id || '').slice(0, 40),
      n: String(s.shop_name || '').slice(0, 80),
      r: String(s.region || 'ID').slice(0, 10),
      st: String(s.status || 'Connected').slice(0, 20)
    }));
    const pickupDatePref = state.automation?.pickupDatePref === 'nearest' ? 'nearest' : 'farthest';
    const pickupTimePref = state.automation?.pickupTimePref === 'nearest' ? 'nearest' : 'farthest';
    const summaryTplStr = JSON.stringify(normalizeSummaryTemplate(state.automation?.summaryTemplate));
    const courierRulesPayload = {
      cfWorkerUrl: effectiveCfWorkerUrl.slice(0, 240),
      printPaperSize: String(state.automation?.printPaperSize || '100x150').slice(0, 20),
      autoUpdatePrinted: Boolean(state.automation?.autoUpdatePrinted ?? true),
      pickupDatePref,
      pickupTimePref,
      storesJson: JSON.stringify(compactStores),
      summaryTemplateJson: summaryTplStr.slice(0, 1500)
    };
    const payload = {
      enabled: Boolean(state.automation.autoArrangeEnabled),
      defaultMode: ['pickup', 'dropoff', 'rule'].includes(state.automation.defaultMethod) ? state.automation.defaultMethod : 'pickup',
      targetStatus: 'in_process',
      pickupSlot: `${pickupDatePref}:${pickupTimePref}`,
      pickupAddress: String(state.automation.defaultPickupAddress || '').slice(0, 300),
      dropoffBranch: '',
      courierRules: courierRulesPayload,
      shopeeEnv: 'production',
      shopeePartnerId: '',
      shopeeShopId: String(state.shopeeConfig?.shopId || '').slice(0, 40),
      updatedAt: serverTimestamp()
    };
    const existingCr = (existingData?.courierRules && typeof existingData.courierRules === 'object') ? existingData.courierRules : {};
    const autoChanged = !existingData
      || Boolean(existingData.enabled) !== payload.enabled
      || String(existingData.defaultMode || '') !== payload.defaultMode
      || String(existingData.pickupSlot || '') !== payload.pickupSlot
      || String(existingData.pickupAddress || '') !== payload.pickupAddress
      || String(existingData.shopeeShopId || '') !== payload.shopeeShopId
      || String(existingCr.cfWorkerUrl || '') !== courierRulesPayload.cfWorkerUrl
      || String(existingCr.printPaperSize || '') !== courierRulesPayload.printPaperSize
      || Boolean(existingCr.autoUpdatePrinted) !== courierRulesPayload.autoUpdatePrinted
      || String(existingCr.pickupDatePref || '') !== courierRulesPayload.pickupDatePref
      || String(existingCr.pickupTimePref || '') !== courierRulesPayload.pickupTimePref
      || String(existingCr.storesJson || '') !== courierRulesPayload.storesJson
      || String(existingCr.summaryTemplateJson || '') !== courierRulesPayload.summaryTemplateJson;

    if (!autoChanged) return { ok: true, skipped: true };

    if (snap?.exists()) {
      await updateDoc(ref, payload);
    } else {
      try {
        await setDoc(ref, { ownerId: currentUser.uid, ...payload, createdAt: serverTimestamp() });
      } catch (createErr) {
        if (!snap) await updateDoc(ref, payload);
        else throw createErr;
      }
    }
    return { ok: true };
  } catch (err) {
    console.warn('Automation settings Firestore save warning:', err?.message || err);
    return { ok: false, error: err?.message || 'Gagal menulis ke Firestore' };
  }
}

let lastFirestoreMetaFetchAt = 0;
let isMigratingToPickup = false;

async function persistOrdersStatusBatch(orders, chunkSize = 8) {
  const list = Array.isArray(orders) ? orders.filter(Boolean) : [];
  if (!list.length || !currentUser || !db || isFirestorePaused()) return;
  for (let i = 0; i < list.length; i += chunkSize) {
    if (isFirestorePaused()) break;
    const chunk = list.slice(i, i + chunkSize);
    await Promise.all(chunk.map(ord => persistOrderToFirestore(ord, 'status').catch(() => null)));
  }
}

async function migrateLocalToPickupToFirestore(user) {
  if (!user || !db || isFirestorePaused() || isMigratingToPickup) return;
  const migratedKey = `nextseller_tp_migrated_v1_${user.uid}`;
  if (localStorage.getItem(migratedKey) === '1') return;
  const shopeeOrders = state.orders.filter(o => String(o?.id || '').startsWith('shopee_'));
  if (!shopeeOrders.length) return;

  const toPickupSet = getToPickupOverrideSet(user.uid);
  const toMigrate = [];
  let changedLocal = false;
  for (const ord of shopeeOrders) {
    const sn = String(ord.orderSn || '').trim();
    const wantsToPickup = (sn && toPickupSet.has(sn)) || ord.status === 'to_pickup';
    if (!wantsToPickup) continue;
    if (ord.status !== 'in_process' && ord.status !== 'to_pickup') continue;
    if (ord.status === 'in_process') {
      ord.status = 'to_pickup';
      changedLocal = true;
    }
    const safeId = String(ord.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
    const cached = firestoreDocsCache.get(safeId);
    if (cached?.exists && cached.status === 'to_pickup') continue;
    markLocalStatusTransition(ord.id, 'to_pickup', 45000);
    toMigrate.push(ord);
  }
  if (changedLocal) {
    saveLocalState();
    renderAll();
  }
  isMigratingToPickup = true;
  try {
    let workerSynced = false;
    if (toMigrate.length > 0) {
      const sns = toMigrate.map(o => String(o.orderSn || '').trim()).filter(Boolean);
      const wRes = await syncToPickupToWorker({ add: sns });
      if (wRes.ok) {
        workerSynced = true;
        localStorage.setItem(`nextseller_tp_worker_mig_v1_${user.uid}`, '1');
      }
      await persistOrdersStatusBatch(toMigrate, 8);
    }
    const allCachedOk = toMigrate.every(ord => {
      const safeId = String(ord.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
      return firestoreDocsCache.get(safeId)?.status === 'to_pickup';
    });
    if (!isFirestorePaused() && (workerSynced || allCachedOk || toMigrate.length === 0)) {
      localStorage.setItem(migratedKey, '1');
    }
  } finally {
    isMigratingToPickup = false;
  }
}

async function loadOrderMetaFromFirestore(user, force = false) {
  if (!db || !user || isFirestorePaused()) return;
  const now = Date.now();
  if (!force && lastFirestoreMetaFetchAt > 0 && (now - lastFirestoreMetaFetchAt) < 60000) return;
  lastFirestoreMetaFetchAt = now;

  try {
    const q = query(collection(db, 'orders'), where('ownerId', '==', user.uid), limit(500));
    const snap = await getDocs(q);
    if (snap.empty) {
      await migrateLocalToPickupToFirestore(user);
      return;
    }

    const existingById = new Map(state.orders.map(o => [o.id, o]));
    let changed = false;
    const imgLookup = buildProductImageLookup();
    const migratedKey = `nextseller_tp_migrated_v1_${user.uid}`;
    const needsMigration = localStorage.getItem(migratedKey) !== '1';
    const localToPickupSet = getToPickupOverrideSet(user.uid);

    for (const d of snap.docs) {
      const data = d.data();
      const candidate = {
        id: d.id,
        orderSn: data.orderSn || d.id,
        note: data.cancelReason || data.dropoffNote || '',
        items: Array.isArray(data.items) ? data.items : []
      };
      if (isFictionalOrder(candidate)) {
        if (!deletedFictionalIds.has(d.id) && !isFirestorePaused()) {
          deletedFictionalIds.add(d.id);
          deleteDoc(doc(db, 'orders', d.id)).catch(() => null);
        }
        firestoreDocsCache.delete(d.id);
        continue;
      }
      firestoreDocsCache.set(d.id, {
        exists: true,
        status: data.status,
        cancelPending: Boolean(data.cancelPending),
        trackingNumber: String(data.trackingNumber || '').slice(0, 80),
        shippingMethod: String(data.shippingMethod || ''),
        dropoffNote: String(data.dropoffNote || '').slice(0, 160),
        pickupAddress: String(data.pickupAddress || '').slice(0, 300),
        printed: Boolean(data.printed),
        printedAt: String(data.printedAt || '').slice(0, 40)
      });

      const decodedFlags = decodePrintedFlags(data.printed, data.printedAt);
      const prev = existingById.get(d.id);
      if (prev) {
        // Merge cross-device print flags onto live Shopee orders
        if (
          prev.labelPrinted !== (prev.labelPrinted || decodedFlags.labelPrinted) ||
          prev.pickListPrinted !== (prev.pickListPrinted || decodedFlags.pickListPrinted) ||
          prev.invoicePrinted !== (prev.invoicePrinted || decodedFlags.invoicePrinted) ||
          prev.receiptPrinted !== (prev.receiptPrinted || decodedFlags.receiptPrinted) ||
          (!prev.printedAt && data.printedAt)
        ) {
          prev.labelPrinted = Boolean(prev.labelPrinted || decodedFlags.labelPrinted);
          prev.pickListPrinted = Boolean(prev.pickListPrinted || decodedFlags.pickListPrinted);
          prev.invoicePrinted = Boolean(prev.invoicePrinted || decodedFlags.invoicePrinted);
          prev.receiptPrinted = Boolean(prev.receiptPrinted || decodedFlags.receiptPrinted);
          if (data.printedAt) prev.printedAt = data.printedAt;
          changed = true;
        }
        // Merge cross-device manual To Pickup <-> In-Process status overrides from Firestore only when Worker R2 sync is unavailable
        if (String(d.id).startsWith('shopee_') && window.__nsWorkerSupportsToPickup !== true) {
          const recentLocal = getRecentLocalStatus(d.id);
          const sn = String(prev.orderSn || '').trim();
          const hasLocalToPickup = sn && localToPickupSet.has(sn);
          if (data.status === 'to_pickup' && prev.status === 'in_process' && recentLocal !== 'in_process') {
            prev.status = 'to_pickup';
            setToPickupOverride(sn || prev.id, true, user.uid);
            changed = true;
          } else if (
            data.status === 'in_process' &&
            prev.status === 'to_pickup' &&
            recentLocal !== 'to_pickup' &&
            !(needsMigration && hasLocalToPickup)
          ) {
            prev.status = 'in_process';
            setToPickupOverride(sn || prev.id, false, user.uid);
            changed = true;
          }
        }
      } else if (!String(d.id).startsWith('shopee_')) {
        // Preserve manual non-Shopee orders stored only in Firestore
        const fallbackCreatedMs = data.createdAt?.toMillis ? data.createdAt.toMillis() : Date.now();
        const tsMs = data.orderTime ? parseOrderTimeMs(data.orderTime, fallbackCreatedMs) : fallbackCreatedMs;
        state.orders.push({
          id: d.id,
          userId: data.ownerId || user.uid,
          shopId: '',
          packageNumber: '',
          internalNo: `#ORD${String(d.id).replace(/\D/g, '').slice(-6) || '001'}`,
          orderSn: data.orderSn || d.id,
          marketplace: data.channel || 'Shopee',
          storeName: data.store || 'Shopee',
          status: data.status || 'in_process',
          shopeeOrderStatus: '',
          cancelPending: Boolean(data.cancelPending),
          buyerUsername: data.buyerName || '',
          recipientMasked: data.buyerName || '',
          province: 'Indonesia',
          country: 'Indonesia',
          address: data.buyerAddress || '',
          courier: data.courier || 'Shopee-ID-SPX',
          shippingMethod: data.shippingMethod || '',
          trackingNumber: data.trackingNumber || '',
          paymentMethod: data.isCod ? 'COD' : (data.paymentMethod || 'Prepaid'),
          warehouse: 'Default Warehouse',
          labelPrinted: decodedFlags.labelPrinted,
          pickListPrinted: decodedFlags.pickListPrinted,
          invoicePrinted: decodedFlags.invoicePrinted,
          receiptPrinted: decodedFlags.receiptPrinted,
          printedAt: data.printedAt || '',
          marked: false,
          preOrder: false,
          note: data.cancelReason || data.dropoffNote || '',
          riskBuyer: 'low',
          priorityDelivery: false,
          createdAt: fmtShopeeTs(Math.floor(tsMs / 1000)),
          expireNote: data.shipBy || '',
          paidAt: data.status === 'unpaid' ? 'Unpaid' : fmtShopeeTs(Math.floor(tsMs / 1000)),
          createdTs: tsMs,
          items: enrichOrderItemImages(candidate.items, imgLookup, [])
        });
        changed = true;
      }
    }

    if (changed) {
      state.orders.sort((a, b) => Number(b.createdTs || 0) - Number(a.createdTs || 0));
      ensureStoresFromOrders();
      saveLocalState();
      renderAll();
    }

    // One-time silent push of any pre-existing localStorage-only To Pickup orders to Firestore
    await migrateLocalToPickupToFirestore(user);
  } catch (err) {
    reportFirestoreError(err, OperationType.LIST, 'orders');
  }
}

async function attachFirestoreSync(user) {
  if (!db || !user) return;
  if (unsubOrders) {
    unsubOrders();
    unsubOrders = null;
  }

  // One-time lightweight read (no continuous real-time onSnapshot listener burning 50k updates/day)
  await loadOrderMetaFromFirestore(user, true);

  const readCachedDoc = async (ref) => {
    try {
      return await getDoc(ref);
    } catch {
      return { exists: () => false, data: () => ({}) };
    }
  };

  try {
    const [aiSnap, faqSnap, autoSnap] = await Promise.all([
      readCachedDoc(doc(db, 'aiChatSettings', user.uid)),
      getDocs(query(collection(db, 'aiChatSettings', user.uid, 'faqs'), where('ownerId', '==', user.uid), limit(500))).catch(() => null),
      readCachedDoc(doc(db, 'automationSettings', user.uid))
    ]);
    const remoteFaqs = faqSnap
      ? faqSnap.docs
          .map(d => ({ id: d.id, ...d.data() }))
          .sort((a, b) => Number(a.orderIndex || 0) - Number(b.orderIndex || 0))
      : [];
    if (aiSnap.exists()) {
      const aiData = aiSnap.data();
      state.aiChat = {
        ...state.aiChat,
        ...aiData,
        tone: normalizeAiToneDescription(aiData.tone),
        faqs: normalizeAiFaqs(remoteFaqs.length ? remoteFaqs : state.aiChat.faqs, aiData.storeKnowledge)
      };
      fillAiSettingsForm();
    } else if (remoteFaqs.length > 0) {
      state.aiChat.faqs = normalizeAiFaqs(remoteFaqs);
      fillAiSettingsForm();
    }
    if (autoSnap.exists()) {
      const d = autoSnap.data();
      const cr = (d.courierRules && typeof d.courierRules === 'object') ? d.courierRules : {};
      const slotParts = String(d.pickupSlot || '').split(':');
      let loadedTpl = normalizeSummaryTemplate(state.automation?.summaryTemplate);
      if (cr.summaryTemplateJson) {
        try {
          loadedTpl = normalizeSummaryTemplate(JSON.parse(cr.summaryTemplateJson));
        } catch {}
      }
      state.automation = {
        ...state.automation,
        autoArrangeEnabled: d.enabled !== undefined ? Boolean(d.enabled) : state.automation.autoArrangeEnabled,
        defaultMethod: d.defaultMode || state.automation.defaultMethod,
        pickupDatePref: cr.pickupDatePref || (slotParts[0] === 'nearest' ? 'nearest' : state.automation.pickupDatePref || 'farthest'),
        pickupTimePref: cr.pickupTimePref || (slotParts[1] === 'nearest' ? 'nearest' : state.automation.pickupTimePref || 'farthest'),
        defaultPickupAddress: d.pickupAddress ?? state.automation.defaultPickupAddress,
        printPaperSize: cr.printPaperSize || state.automation.printPaperSize || '100x150',
        autoUpdatePrinted: cr.autoUpdatePrinted !== undefined ? Boolean(cr.autoUpdatePrinted) : state.automation.autoUpdatePrinted,
        summaryTemplate: loadedTpl
      };
      const remoteWorkerUrl = normalizeWorkerUrl(cr.cfWorkerUrl || '');
      if (remoteWorkerUrl) {
        state.shopeeConfig.cfWorkerUrl = remoteWorkerUrl;
        localStorage.setItem(`nextseller_cf_worker_url_${user.uid}`, remoteWorkerUrl);
      }
      if (cr.storesJson) {
        try {
          const savedStores = JSON.parse(cr.storesJson);
          if (Array.isArray(savedStores)) {
            for (const s of savedStores) {
              if (s?.id) {
                upsertAuthorizedStore({
                  marketplace: s.m || 'Shopee',
                  shop_id: s.id,
                  shop_name: s.n || `Shop #${s.id}`,
                  region: s.r || 'ID',
                  status: s.st || 'Connected'
                });
              }
            }
          }
        } catch {}
      }
      if (d.shopeeShopId && !state.shopeeConfig.shopId) state.shopeeConfig.shopId = d.shopeeShopId;
      saveLocalState();
      fillShopeeConfigForm();
      fillSettingPageForm();
      fillSummaryTemplateForm();
      renderIntegrationPage();
    }
  } catch (err) {
    console.warn('Firestore settings read warning:', err?.message || err);
  }
}

// --- Filtering & Rendering ---
function getFilteredOrders(options = {}) {
  const { ignoreFilterGroup = null, ignoreSubTab = false, ignoreAllFilterChips = false, ignoreNotesFilter = false } = options;
  const now = new Date();
  const startTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
  const startYesterdayMs = startTodayMs - 86400 * 1000;

  let buyerCounts = null;
  if (filters.adv.buyer) {
    buyerCounts = new Map();
    for (const o of state.orders) {
      const bKey = String(o.buyerUsername || o.recipientMasked || '').trim().toLowerCase();
      if (bKey) buyerCounts.set(bKey, (buyerCounts.get(bKey) || 0) + 1);
    }
  }

  return state.orders.filter((ord) => {
    if (activeStatus !== 'all' && ord.status !== activeStatus) return false;

    if (!ignoreSubTab) {
      if (activeStatus === 'cancel') {
        if (activeCancelSubTab === 'cancel_request' && !ord.cancelPending) return false;
        if (activeCancelSubTab === 'canceled' && ord.cancelPending) return false;
      } else {
        if (activeSubTab === 'refreshing') return false;
        if (activeSubTab === 'to_get_label' && ord.trackingNumber) return false;
      }
    }

    if (!ignoreAllFilterChips) {
      if (ignoreFilterGroup !== 'marketplace' && filters.marketplace !== 'All' && ord.marketplace !== filters.marketplace) return false;
      if (ignoreFilterGroup !== 'store' && filters.store !== 'All' && ord.storeName !== filters.store) return false;
      if (ignoreFilterGroup !== 'logistics' && filters.logistics !== 'All' && ord.courier !== filters.logistics) return false;
      if (ignoreFilterGroup !== 'warehouse' && filters.warehouse !== 'All' && (ord.warehouse || 'Default Warehouse') !== filters.warehouse) return false;

      if (ignoreFilterGroup !== 'printStatus') {
        if (filters.printStatus === 'Ready to Print(label)' && getOrderLabelReadyState(ord).state !== 'ready') return false;
        if (filters.printStatus === 'Not Printed(label)' && ord.labelPrinted) return false;
        if (filters.printStatus === 'Printed(label)' && !ord.labelPrinted) return false;
        if ((filters.printStatus === 'Not Printed(summary list)' || filters.printStatus === 'Not Printed(pick list)') && ord.pickListPrinted) return false;
        if ((filters.printStatus === 'Printed(summary list)' || filters.printStatus === 'Printed(pick list)') && !ord.pickListPrinted) return false;
      }

      if (ignoreFilterGroup !== 'packageType' && filters.packageType !== 'All' && getPackageType(ord) !== filters.packageType) return false;
      if (ignoreFilterGroup !== 'paymentQuick' && filters.paymentQuick !== 'All' && ord.paymentMethod !== filters.paymentQuick) return false;
    }
    if (filters.orderMark === 'Marked' && !ord.marked) return false;
    if (filters.orderMark === 'Unmarked' && ord.marked) return false;

    // Time filter (basis + range)
    const activeTimeRange = (!filters.timeRange || filters.timeRange === 'Order Time') ? 'All' : filters.timeRange;
    if (activeTimeRange !== 'All') {
      const ordTs = getOrderBasisTimestampMs(ord, filters.timeBasis || 'order_time');
      if (!ordTs || ordTs <= 0) return false;
      if (activeTimeRange === 'Today' && ordTs < startTodayMs) return false;
      if (activeTimeRange === 'Yesterday' && (ordTs < startYesterdayMs || ordTs >= startTodayMs)) return false;
      if (activeTimeRange === '7 days' && ordTs < (startTodayMs - 6 * 86400 * 1000)) return false;
      if (activeTimeRange === '30 days' && ordTs < (startTodayMs - 29 * 86400 * 1000)) return false;
      if (activeTimeRange === '90 days' && ordTs < (startTodayMs - 89 * 86400 * 1000)) return false;
      if (activeTimeRange === 'Custom Dates') {
        if (filters.customStart) {
          const startMs = new Date(`${filters.customStart}T00:00:00`).getTime();
          if (!Number.isNaN(startMs) && ordTs < startMs) return false;
        }
        if (filters.customEnd) {
          const endMs = new Date(`${filters.customEnd}T23:59:59`).getTime();
          if (!Number.isNaN(endMs) && ordTs > endMs) return false;
        }
      }
    }

    // Advanced Other dropdowns (all 10 wired)
    if (filters.adv.buyer && buyerCounts) {
      const bKey = String(ord.buyerUsername || ord.recipientMasked || '').trim().toLowerCase();
      const cnt = bKey ? (buyerCounts.get(bKey) || 1) : 1;
      if (filters.adv.buyer === 'repeat' && cnt < 2) return false;
      if (filters.adv.buyer === 'new' && cnt > 1) return false;
    }
    if (filters.adv.cod && ord.paymentMethod !== filters.adv.cod) return false;
    if (filters.adv.carryMethod && ord.shippingMethod !== filters.adv.carryMethod) return false;
    if (filters.adv.preOrder === 'yes' && !ord.preOrder) return false;
    if (filters.adv.preOrder === 'no' && ord.preOrder) return false;
    if (!ignoreNotesFilter) {
      if (filters.adv.notes === 'has' && !orderHasBuyerNote(ord)) return false;
      if (filters.adv.notes === 'none' && orderHasBuyerNote(ord)) return false;
    }
    if (filters.adv.riskBuyer && ord.riskBuyer !== filters.adv.riskBuyer) return false;
    if (filters.adv.priorityDelivery === 'yes' && !ord.priorityDelivery) return false;
    if (filters.adv.priorityDelivery === 'no' && ord.priorityDelivery) return false;
    if (filters.adv.productQty) {
      const totalQty = (ord.items || []).reduce((s, it) => s + Math.max(1, Number(it.qty || 1)), 0);
      if (filters.adv.productQty === '1' && totalQty !== 1) return false;
      if (filters.adv.productQty === '2+' && totalQty < 2) return false;
    }
    if (filters.adv.productType) {
      const isBundle = getPackageType(ord) === 'Multiple Items';
      if (filters.adv.productType === 'single' && isBundle) return false;
      if (filters.adv.productType === 'bundle' && !isBundle) return false;
    }
    if (filters.adv.waybillTimes === '0' && ord.labelPrinted) return false;
    if (filters.adv.waybillTimes === '1+' && !ord.labelPrinted) return false;

    const q = filters.searchQuery.trim().toLowerCase();
    if (q) {
      let target = '';
      if (filters.searchField === 'orderNo') target = `${ord.internalNo} ${ord.orderSn}`;
      else if (filters.searchField === 'productName') target = (ord.items || []).map(i => `${i.name || ''} ${i.variation || ''}`).join(' ');
      else if (filters.searchField === 'sku') target = (ord.items || []).map(i => `${i.sku || ''} ${i.variation || ''} ${i.name || ''}`).join(' ');
      else if (filters.searchField === 'buyer') target = `${ord.buyerUsername || ''} ${ord.recipientMasked || ''}`;
      else if (filters.searchField === 'trackingNo') target = ord.trackingNumber || '';
      else {
        target = [
          ord.internalNo || '',
          ord.orderSn || '',
          ord.buyerUsername || '',
          ord.recipientMasked || '',
          ord.trackingNumber || '',
          ...(ord.items || []).map(i => `${i.name || ''} ${i.sku || ''} ${i.variation || ''}`)
        ].join(' ');
      }
      target = target.toLowerCase();
      if (filters.searchMode === 'Precise') {
        if (!target.split(/\s+/).includes(q) && target !== q) return false;
      } else {
        const tokens = q.split(/\s+/).filter(Boolean);
        if (!tokens.every(tok => target.includes(tok))) return false;
      }
    }
    return true;
  });
}

function sortOrderList(list) {
  const arr = [...list];
  if (mobileSort === 'time_asc') {
    arr.sort((a, b) => getOrderTimestampMs(a) - getOrderTimestampMs(b));
  } else if (mobileSort === 'value_desc') {
    arr.sort((a, b) => getOrderTotal(b) - getOrderTotal(a));
  } else {
    arr.sort((a, b) => getOrderTimestampMs(b) - getOrderTimestampMs(a));
  }
  return arr;
}

function updateSelectedCountDisplay() {
  const el = document.getElementById('selectedCountLabel');
  if (!el) return;
  if (selectedOrderIds.size > 0) {
    el.style.display = 'inline';
    el.textContent = `${selectedOrderIds.size} dipilih`;
  } else {
    el.style.display = 'none';
    el.textContent = '';
  }
}

function pruneSelectedToFiltered(filteredList) {
  const allowed = new Set(filteredList.map(o => o.id));
  for (const id of Array.from(selectedOrderIds)) {
    if (!allowed.has(id)) selectedOrderIds.delete(id);
  }
  updateSelectedCountDisplay();
}

function renderMobileLabelStatusBadge(ord) {
  const ls = getOrderLabelReadyState(ord);
  if (ls.state === 'ready' && !ord.labelPrinted) {
    return `<span class="mobile-label-status-badge ready" title="${escHtml(ls.reason)}">● Siap Cetak</span>`;
  }
  if (ls.state === 'unable') {
    return `<span class="mobile-label-status-badge unable" title="${escHtml(ls.reason)}">! Tdk Bisa Cetak</span>`;
  }
  if (ord.labelPrinted) {
    return `<span class="mobile-label-status-badge printed" title="Resi sudah dicetak">✓ Resi Dicetak</span>`;
  }
  return '';
}

function renderPrintIcons(ord) {
  const icons = [];
  const ls = getOrderLabelReadyState(ord);
  if (ls.state === 'ready') {
    icons.push(`
      <span class="print-ready-icon" title="${escHtml(ls.reason)}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="m9 15 2 2 4-4"/></svg>
      </span>
    `);
  } else if (ls.state === 'unable') {
    icons.push(`
      <span class="print-unable-icon" title="Tidak Bisa Cetak Resi: ${escHtml(ls.reason)}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9.5" y1="12.5" x2="14.5" y2="17.5"/><line x1="14.5" y1="12.5" x2="9.5" y2="17.5"/></svg>
      </span>
    `);
  }
  if (ord.labelPrinted) {
    icons.push(`
      <span class="print-done-icon" title="Resi (Shipping Label) Sudah Dicetak">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
      </span>
    `);
  }
  if (ord.pickListPrinted) {
    icons.push(`
      <span class="print-done-icon" title="Summary List SKU Sudah Dicetak">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="m9 14 2 2 4-4"/></svg>
      </span>
    `);
  }
  if (ord.invoicePrinted) {
    icons.push(`
      <span class="print-done-icon" title="Invoice Sudah Dicetak">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16l3-2 3 2 3-2 3 2 3-2 3 2V8z"/><path d="M8 9h8"/><path d="M8 13h6"/></svg>
      </span>
    `);
  }
  if (ord.receiptPrinted) {
    icons.push(`
      <span class="print-done-icon" title="Delivery Receipt Sudah Dicetak">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="3" width="15" height="13" rx="1"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>
      </span>
    `);
  }
  if (icons.length === 0) {
    return `<span style="font-size:11px;color:var(--text-muted);">Belum dicetak</span>`;
  }
  return `<div class="print-icons-wrap">${icons.join('')}</div>`;
}

function renderSidebar() {
  const container = document.getElementById('sidebarProcessingList');
  if (!container) return;
  const counts = {};
  for (const s of SIDEBAR_STATUSES) counts[s.key] = 0;
  let cancelPending = 0;
  for (const ord of state.orders) {
    counts[ord.status] = (counts[ord.status] || 0) + 1;
    if (ord.status === 'cancel' && ord.cancelPending) cancelPending++;
  }
  counts.all = state.orders.length;

  container.innerHTML = '';
  for (const s of SIDEBAR_STATUSES) {
    if (s.key === 'cancel') {
      const div = document.createElement('div');
      div.className = 'sidebar-divider';
      container.appendChild(div);
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `sidebar-item${activeStatus === s.key ? ' active' : ''}`;
    const countLabel = s.key === 'cancel'
      ? `${cancelPending} / ${counts.cancel}`
      : s.key === 'all'
        ? ''
        : counts[s.key].toLocaleString('en-US');
    btn.innerHTML = `<span>${s.label}</span><span class="sidebar-item-count">${countLabel}</span>`;
    btn.addEventListener('click', () => {
      activeStatus = s.key;
      if (s.key === 'cancel') activeCancelSubTab = 'cancel_request';
      selectedOrderIds.clear();
      document.getElementById('erpSidebar')?.classList.remove('mobile-open');
      switchModule('orders');
      renderAll();
    });
    container.appendChild(btn);
  }
}

function renderDynamicToolbarActions() {
  const wrap = document.getElementById('dynamicPrimaryActions');
  if (!wrap) return;
  wrap.innerHTML = '';
  const addBtn = (label, cls, action) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn ${cls}`;
    b.textContent = label;
    b.addEventListener('click', () => handlePrimaryToolbarAction(action, null, b));
    wrap.appendChild(b);
  };

  if (activeStatus === 'new') {
    addBtn('Pack (Auto Arrange)', 'btn-primary', 'pack');
  } else if (activeStatus === 'in_process') {
    addBtn('Ship', 'btn-primary', 'ship');
    addBtn('Print Shipping Label', 'btn-secondary', 'print-label');
  } else if (activeStatus === 'to_pickup') {
    addBtn('Move to Shipped', 'btn-primary', 'ship');
    addBtn('Print Shipping Label', 'btn-secondary', 'print-label');
  } else if (activeStatus === 'shipped') {
    addBtn('Mark Completed', 'btn-primary', 'complete');
    addBtn('Print Invoice', 'btn-secondary', 'print-invoice');
  } else if (activeStatus === 'cancel') {
    if (activeCancelSubTab === 'cancel_request') {
      addBtn('Accept Request', 'btn-primary', 'accept-cancel');
      addBtn('Refuse Request', 'btn-danger', 'refuse-cancel');
    } else {
      addBtn('Print Invoice', 'btn-secondary', 'print-invoice');
    }
  } else if (activeStatus === 'retur') {
    addBtn('Print Invoice', 'btn-secondary', 'print-invoice');
  } else if (activeStatus === 'unpaid') {
    addBtn('Send Payment Reminder', 'btn-primary', 'remind-unpaid');
    addBtn('Mark as Paid', 'btn-secondary', 'mark-paid');
  } else if (activeStatus === 'voided') {
    addBtn('Restore to In-Process', 'btn-primary', 'restore');
  } else {
    addBtn('Print Shipping Label', 'btn-primary', 'print-label');
  }
}

function renderSubtabsAndCancelTabs(baseFiltered) {
  const subWrap = document.getElementById('subtabsList');
  if (subWrap) {
    if (activeStatus === 'cancel') {
      const cancelReqCount = baseFiltered.filter(o => Boolean(o.cancelPending)).length;
      const canceledCount = baseFiltered.filter(o => !o.cancelPending).length;
      subWrap.innerHTML = `
        <button type="button" class="subtab-btn${activeCancelSubTab === 'cancel_request' ? ' active' : ''}" data-cancel-subtab="cancel_request">Cancel Request (<span id="subtabCancelReqCount">${cancelReqCount}</span>)</button>
        <button type="button" class="subtab-btn${activeCancelSubTab === 'canceled' ? ' active' : ''}" data-cancel-subtab="canceled">Canceled (<span id="subtabCanceledCount">${canceledCount}</span>)</button>
      `;
      subWrap.querySelectorAll('[data-cancel-subtab]').forEach(btn => {
        btn.addEventListener('click', () => {
          activeCancelSubTab = btn.dataset.cancelSubtab === 'canceled' ? 'canceled' : 'cancel_request';
          selectedOrderIds.clear();
          renderAll();
        });
      });
    } else {
      const toGetLabelCount = baseFiltered.filter(o => !o.trackingNumber).length;
      subWrap.innerHTML = `
        <button type="button" class="subtab-btn${activeSubTab === 'printable' ? ' active' : ''}" data-subtab="printable">Printable (<span id="subtabPrintableCount">${baseFiltered.length}</span>)</button>
        <button type="button" class="subtab-btn${activeSubTab === 'refreshing' ? ' active' : ''}" data-subtab="refreshing">Refreshing (0)</button>
        <button type="button" class="subtab-btn${activeSubTab === 'to_get_label' ? ' active' : ''}" data-subtab="to_get_label">To Get Shipping Label (<span id="subtabToGetLabelCount">${toGetLabelCount}</span>)</button>
      `;
      subWrap.querySelectorAll('[data-subtab]').forEach(btn => {
        btn.addEventListener('click', () => {
          activeSubTab = btn.dataset.subtab;
          renderOrdersTable();
        });
      });
    }
  }

  const mCancelWrap = document.getElementById('mobileCancelSubTabs');
  if (mCancelWrap) {
    if (activeStatus === 'cancel') {
      const cancelReqCount = baseFiltered.filter(o => Boolean(o.cancelPending)).length;
      const canceledCount = baseFiltered.filter(o => !o.cancelPending).length;
      mCancelWrap.style.display = 'flex';
      mCancelWrap.innerHTML = `
        <button type="button" class="mobile-cancel-chip${activeCancelSubTab === 'cancel_request' ? ' active' : ''}" data-mobile-cancel-tab="cancel_request">Cancel Request (${cancelReqCount})</button>
        <button type="button" class="mobile-cancel-chip${activeCancelSubTab === 'canceled' ? ' active' : ''}" data-mobile-cancel-tab="canceled">Canceled (${canceledCount})</button>
      `;
      mCancelWrap.querySelectorAll('[data-mobile-cancel-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
          activeCancelSubTab = btn.dataset.mobileCancelTab === 'canceled' ? 'canceled' : 'cancel_request';
          selectedOrderIds.clear();
          renderAll();
        });
      });
    } else {
      mCancelWrap.style.display = 'none';
      mCancelWrap.innerHTML = '';
    }
  }
}

function renderOrdersTable() {
  const baseFiltered = getFilteredOrders({ ignoreSubTab: true });
  renderSubtabsAndCancelTabs(baseFiltered);

  const filtered = sortOrderList(getFilteredOrders());
  pruneSelectedToFiltered(filtered);

  renderMobileStatusTabs();
  renderMobileOrderCards(filtered);

  const slice = filtered.slice(0, pageSize);
  const pageTextEl = document.getElementById('paginationRangeText');
  if (pageTextEl) {
    pageTextEl.textContent = slice.length
      ? `1 - ${slice.length} of ${filtered.length}`
      : `0 - 0 of 0`;
  }

  const tbody = document.getElementById('ordersTableBody');
  if (!tbody) return;
  tbody.innerHTML = '';

  const selectAllCb = document.getElementById('selectAllOrdersCb');
  if (selectAllCb) {
    selectAllCb.checked = slice.length > 0 && slice.every(o => selectedOrderIds.has(o.id));
  }

  if (slice.length === 0) {
    const tr = document.createElement('tr');
    const hasWorker = Boolean(getEffectiveWorkerUrl());
    const hasOrders = state.orders.length > 0;
    const qText = (filters.searchQuery || '').trim();
    let crossStatusMatchCount = 0;
    if (qText && activeStatus !== 'all' && hasOrders) {
      const prevStatus = activeStatus;
      activeStatus = 'all';
      crossStatusMatchCount = getFilteredOrders({ ignoreSubTab: true }).length;
      activeStatus = prevStatus;
    }
    let hintHtml = 'Tidak ada pesanan pada status atau filter yang dipilih.';
    let actionHtml = '';
    if (!hasOrders && !hasWorker) {
      hintHtml = 'URL Cloudflare Worker belum tersambung di akun/domain ini sehingga pesanan Shopee belum dapat ditarik.';
      actionHtml = `<div style="margin-top:10px;"><button type="button" class="btn btn-primary btn-sm" id="emptyGoWorkerBtn">Hubungkan Worker &amp; Toko Shopee</button></div>`;
    } else if (!hasOrders && hasWorker) {
      hintHtml = 'Belum ada pesanan tersinkron di akun ini. Pastikan toko Shopee sudah terhubung lalu klik Sync Shopee.';
      actionHtml = `<div style="margin-top:10px;display:flex;gap:8px;justify-content:center;"><button type="button" class="btn btn-primary btn-sm" id="emptySyncShopeeBtn">Sync Order Shopee</button><button type="button" class="btn btn-secondary btn-sm" id="emptyGoStoresBtn">Cek Integrasi Toko</button></div>`;
    } else if (crossStatusMatchCount > 0) {
      hintHtml = `Tidak ada hasil di tab status saat ini, tetapi ditemukan <strong>${crossStatusMatchCount}</strong> pesanan cocok di <strong>All Orders</strong>.`;
      actionHtml = `<div style="margin-top:10px;"><button type="button" class="btn btn-primary btn-sm" id="emptyShowAllSearchBtn">Lihat ${crossStatusMatchCount} Pesanan di All Orders</button></div>`;
    }
    tr.innerHTML = `<td colspan="10"><div class="empty-state-box"><div style="font-size:15px;font-weight:700;color:var(--text-main);margin-bottom:4px;">No Order</div><div style="font-size:12px;">${hintHtml}</div>${actionHtml}</div></td>`;
    tbody.appendChild(tr);
    document.getElementById('emptyGoWorkerBtn')?.addEventListener('click', () => switchModule('setting', true, 'worker'));
    document.getElementById('emptySyncShopeeBtn')?.addEventListener('click', () => syncFromCloudflareWorker(false));
    document.getElementById('emptyGoStoresBtn')?.addEventListener('click', () => switchModule('setting', true, 'stores'));
    document.getElementById('emptyShowAllSearchBtn')?.addEventListener('click', () => {
      activeStatus = 'all';
      renderAll();
    });
    return;
  }

  const imgLookup = buildProductImageLookup();

  for (const ord of slice) {
    const checked = selectedOrderIds.has(ord.id);
    const total = getOrderTotal(ord);
    const methodTag = ord.shippingMethod === 'dropoff' ? '[Dropoff]' : ord.shippingMethod === 'pickup' ? '[Pickup]' : '[Belum Diatur]';
    const statusLabel = {
      new: 'To Arrange',
      in_process: 'Processed',
      to_pickup: 'To Pickup',
      shipped: 'Shipped',
      platform_processing: 'Verifying',
      completed: 'Completed',
      voided: 'Voided',
      cancel: ord.cancelPending ? 'Cancel Requested' : 'Canceled',
      retur: 'Retur',
      unpaid: 'Unpaid'
    }[ord.status] || ord.status;

    // Order Header Bar
    const hdrTr = document.createElement('tr');
    hdrTr.className = 'order-group-header';
    hdrTr.dataset.orderId = ord.id;
    hdrTr.innerHTML = `
      <td colspan="10">
        <div class="order-header-flex">
          <div class="order-header-left" style="position:sticky;left:10px;background:#F7F8FA;padding-right:10px;">
            <input type="checkbox" class="order-row-cb" data-id="${ord.id}" ${checked ? 'checked' : ''} aria-label="Pilih pesanan ${escHtml(ord.internalNo)}" />
            <span class="order-internal-no order-no-link" data-open-detail="${ord.id}" role="button" tabindex="0" title="Klik untuk lihat detail pesanan">${escHtml(ord.internalNo)}</span>
            <button type="button" class="copy-btn" data-copy="${escHtml(ord.internalNo)}" data-copy-label="Order No." title="Salin nomor internal">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            </button>
            <span style="color:var(--text-secondary);">Buyer-designated Logistics: <strong>${escHtml(ord.courier)}</strong></span>
            ${ord.marked ? '<span style="color:#D97706;font-weight:600;">★ Marked</span>' : ''}
          </div>
          <div style="font-weight:600;color:var(--text-main);display:inline-flex;align-items:center;gap:6px;">${renderMktBadgeHtml(ord.marketplace, 'mkt-logo-icon')}<span>${escHtml(ord.storeName)}</span></div>
        </div>
      </td>
    `;
    tbody.appendChild(hdrTr);

    // Order Body Row
    const bodyTr = document.createElement('tr');
    bodyTr.className = 'order-body-row';
    bodyTr.dataset.orderId = ord.id;
    const enrichedItems = enrichOrderItemImages(ord.items || [], imgLookup);
    const orderNoteHtml = ord.note
      ? `<div style="margin-top:5px;background:#FEF3C7;color:#92400E;border:1px solid #FDE68A;border-radius:4px;padding:3px 7px;font-size:11px;line-height:1.35;font-weight:600;word-break:break-word;" title="${escHtml(ord.note)}">${ord.buyerNote ? 'Catatan Pembeli' : 'Catatan'}: ${escHtml(ord.note)}</div>`
      : '';
    const itemsHtml = enrichedItems.map((it, idx) => {
      const thumbCode = escHtml((it.sku || 'SKU').slice(0, 4));
      const imgUrl = String(it.imageUrl || it.image_url || '').trim();
      const thumbHtml = imgUrl
        ? `<div class="item-thumb"><img src="${escHtml(imgUrl)}" alt="${escHtml(it.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" /><span class="item-thumb-fallback" style="display:none;">${thumbCode}</span></div>`
        : `<div class="item-thumb"><span class="item-thumb-fallback">${thumbCode}</span></div>`;
      const isLastItem = idx === enrichedItems.length - 1;
      return `
        <div class="item-line">
          ${thumbHtml}
          <div style="min-width:0;">
            <div class="item-title" title="${escHtml(it.name)}">${escHtml(it.name)}</div>
            <div class="item-sku">${escHtml(it.sku)} · ${escHtml(it.variation)}</div>
            <div class="item-qty-price">x${it.qty} &nbsp;|&nbsp; Unit Price: ${formatIDR(it.unitPrice)}</div>
            ${isLastItem ? orderNoteHtml : ''}
          </div>
        </div>
      `;
    }).join('');
    const itemCellHtml = enrichedItems.length ? itemsHtml : orderNoteHtml;

    bodyTr.innerHTML = `
      <td class="col-sticky-cb"></td>
      <td class="col-sticky-item">${itemCellHtml}</td>
      <td>
        <div class="val-total">${formatIDR(total)}</div>
        <span class="pay-tag ${ord.paymentMethod === 'COD' ? 'pay-cod' : 'pay-prepaid'}">${escHtml(ord.paymentMethod)}</span>
      </td>
      <td>
        <div class="font-mono" style="font-weight:600;color:var(--text-main);">
          <span class="order-no-link" data-open-detail="${ord.id}" role="button" tabindex="0" title="Klik untuk lihat detail pesanan">${escHtml(ord.orderSn)}</span>
          <button type="button" class="copy-btn" data-copy="${escHtml(ord.orderSn)}" data-copy-label="Marketplace Order No." title="Salin Order SN">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          </button>
        </div>
        <div style="color:var(--text-muted);margin-top:3px;">${escHtml(ord.buyerUsername)}</div>
      </td>
      <td>
        <div class="time-line">Created: ${escHtml(ord.createdAt)}</div>
        <div class="time-line">Paid: ${escHtml(ord.paidAt)}</div>
        ${(() => {
          const exp = getOrderExpireMeta(ord);
          if (exp) {
            const st = exp.isOverdue
              ? 'color:#B91C1C;font-weight:700;'
              : (exp.isSoon ? 'color:#B45309;font-weight:600;' : 'color:#6B7280;');
            return `<div class="time-line time-expire" style="${st}">${exp.isOverdue ? 'Lewat Batas' : 'Expired'}: ${escHtml(exp.text)}</div>`;
          }
          return ord.expireNote ? `<div class="time-line time-expire">${escHtml(ord.expireNote)}</div>` : '';
        })()}
      </td>
      <td>
        <div style="font-weight:600;color:var(--text-main);">${escHtml(ord.recipientMasked)}</div>
        <div style="color:var(--text-secondary);margin-top:2px;">${escHtml(ord.province)}</div>
        <div style="color:var(--text-muted);">${escHtml(ord.country)}</div>
      </td>
      <td>
        <div style="font-weight:600;color:var(--text-main);">${escHtml(ord.courier)}</div>
        <div style="color:var(--erp-purple);font-weight:600;margin-top:2px;">${methodTag}</div>
        <div class="font-mono" style="margin-top:2px;color:var(--text-secondary);">
          ${ord.trackingNumber ? escHtml(ord.trackingNumber) : '<span style="color:var(--text-muted);">Belum ada resi</span>'}
          ${ord.trackingNumber ? `<button type="button" class="copy-btn" data-copy="${escHtml(ord.trackingNumber)}" data-copy-label="No. Resi" title="Salin Resi"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>` : ''}
        </div>
      </td>
      <td>
        <span style="font-weight:600;color:${ord.status === 'unpaid' || ord.status === 'cancel' || ord.status === 'retur' ? 'var(--danger)' : 'var(--text-main)'};">${escHtml(statusLabel)}</span>
      </td>
      <td class="col-sticky-print">${renderPrintIcons(ord)}</td>
      <td class="col-sticky-op">
        <div class="op-actions">
          <button type="button" class="op-icon-btn" data-op="print" data-id="${ord.id}" title="Cetak Resi (Tab Baru)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
          </button>
          <button type="button" class="op-icon-btn" data-op="detail" data-id="${ord.id}" title="Lihat Detail Pesanan">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
          </button>
          <div class="dropdown-wrap">
            <button type="button" class="op-icon-btn" data-op="more" data-id="${ord.id}" title="Menu lainnya">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>
            </button>
            <div class="dropdown-menu align-right" data-row-menu="${ord.id}" style="min-width:185px;">
              <button type="button" class="dropdown-item" data-row-act="print-picklist" data-id="${ord.id}">Print Summary List</button>
              <button type="button" class="dropdown-item" data-row-act="print-invoice" data-id="${ord.id}">Print Invoice</button>
              <button type="button" class="dropdown-item" data-row-act="print-receipt" data-id="${ord.id}">Print Delivery Receipt</button>
              ${(ord.labelPrinted || ord.pickListPrinted || ord.invoicePrinted || ord.receiptPrinted) ? `<button type="button" class="dropdown-item" data-row-act="unmark-print" data-id="${ord.id}">Unmark Status Cetak</button>` : ''}
              <div class="dropdown-sep"></div>
              ${(ord.status === 'cancel' && ord.cancelPending) ? `<button type="button" class="dropdown-item" data-row-act="accept-cancel" data-id="${ord.id}">Accept Cancel Request</button><button type="button" class="dropdown-item" data-row-act="refuse-cancel" data-id="${ord.id}" style="color:var(--danger);">Refuse Cancel Request</button>` : ''}
              <button type="button" class="dropdown-item" data-row-act="ship" data-id="${ord.id}">${ord.status === 'in_process' ? 'Ship (Move to To Pickup)' : 'Move to Shipped'}</button>
              ${ord.status === 'to_pickup' ? `<button type="button" class="dropdown-item" data-row-act="return-in-process" data-id="${ord.id}">Move to In-Process</button>` : ''}
              <button type="button" class="dropdown-item" data-row-act="toggle-method" data-id="${ord.id}">Ubah Pickup / Dropoff</button>
              <button type="button" class="dropdown-item" data-row-act="mark" data-id="${ord.id}">${ord.marked ? 'Remove Mark' : 'Add Mark'}</button>
              <button type="button" class="dropdown-item" data-row-act="void" data-id="${ord.id}" style="color:var(--danger);">Void Order</button>
            </div>
          </div>
        </div>
      </td>
    `;
    tbody.appendChild(bodyTr);
  }

  // Only Order No. click (or Enter/Space) opens full Order Detail Modal
  tbody.querySelectorAll('[data-open-detail]').forEach((el) => {
    const open = (e) => {
      e.stopPropagation();
      openOrderDetailModal(el.dataset.openDetail);
    };
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open(e);
      }
    });
  });

  // Bind row listeners
  tbody.querySelectorAll('.order-row-cb').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const id = e.target.dataset.id;
      if (e.target.checked) selectedOrderIds.add(id);
      else selectedOrderIds.delete(id);
      const allSlice = getFilteredOrders().slice(0, pageSize);
      const selectAllCbEl = document.getElementById('selectAllOrdersCb');
      if (selectAllCbEl) selectAllCbEl.checked = allSlice.length > 0 && allSlice.every(o => selectedOrderIds.has(o.id));
      updateSelectedCountDisplay();
    });
  });

  tbody.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      copyText(btn.dataset.copy, btn.dataset.copyLabel);
    });
  });

  tbody.querySelectorAll('[data-op="print"]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      printOrders([state.orders.find(o => o.id === btn.dataset.id)].filter(Boolean), 'label');
    });
  });

  tbody.querySelectorAll('[data-op="detail"]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openOrderDetailModal(btn.dataset.id);
    });
  });

  tbody.querySelectorAll('[data-op="more"]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = tbody.querySelector(`[data-row-menu="${btn.dataset.id}"]`);
      const wasOpen = menu.classList.contains('open');
      closeAllDropdowns();
      if (!wasOpen) {
        menu.classList.add('open');
        btn.closest('td.col-sticky-op')?.classList.add('menu-open');
      }
    });
  });

  tbody.querySelectorAll('[data-row-act]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleSingleRowAction(btn.dataset.rowAct, btn.dataset.id);
    });
  });
}

function getTargetOrdersForBulk() {
  const filtered = getFilteredOrders();
  if (selectedOrderIds.size > 0) {
    const filteredIds = new Set(filtered.map(o => o.id));
    return filtered.filter(o => selectedOrderIds.has(o.id) && filteredIds.has(o.id));
  }
  return filtered.slice(0, pageSize);
}

function moveOrderBackToInProcess(ord) {
  if (!ord) return false;
  setToPickupOverride(ord.orderSn || ord.id, false);
  markLocalStatusTransition(ord.id, 'in_process');
  ord.status = 'in_process';
  if (!ord.packedTs) ord.packedTs = Date.now();
  return true;
}

async function unmarkOrderPrint(targets, mode = 'all') {
  const list = Array.isArray(targets) ? targets.filter(Boolean) : [];
  if (!list.length) {
    showToast('Tidak ada pesanan yang dipilih.');
    return;
  }
  beginGlobalLoad();
  try {
    for (const ord of list) {
      if (mode === 'all' || mode === 'label') ord.labelPrinted = false;
      if (mode === 'all' || mode === 'picklist') ord.pickListPrinted = false;
      if (mode === 'all' || mode === 'invoice') ord.invoicePrinted = false;
      if (mode === 'all' || mode === 'receipt') ord.receiptPrinted = false;
      if (mode === 'both') {
        ord.labelPrinted = false;
        ord.pickListPrinted = false;
      }
      ord.printedAt = encodePrintedAt(ord);
      if (!ord.printedAt) ord.printedTs = 0;
      await persistOrderToFirestore(ord, 'print');
    }
    saveLocalState();
    selectedOrderIds.clear();
    renderAll();
    const labelMap = {
      label: 'Resi',
      picklist: 'Summary List',
      both: 'Resi & Summary List',
      invoice: 'Invoice',
      receipt: 'Delivery Receipt',
      all: 'semua dokumen'
    };
    showToast(`Tanda cetak (${labelMap[mode] || 'dokumen'}) dihapus untuk ${list.length} pesanan.`);
  } finally {
    endGlobalLoad();
  }
}

async function handlePrimaryToolbarAction(action, overrideTargets = null, triggerBtn = null) {
  const targets = Array.isArray(overrideTargets) ? overrideTargets : getTargetOrdersForBulk();
  if (targets.length === 0) {
    showToast('Tidak ada pesanan yang dipilih atau tampil.');
    return;
  }

  if (action === 'print-label') return printOrders(targets, 'label');
  if (action === 'print-invoice') return printOrders(targets, 'invoice');
  if (action === 'unmark-print') return unmarkOrderPrint(targets, 'all');

  return withButtonLoading(triggerBtn, 'Memproses...', async () => {
    const cfBase = getEffectiveWorkerUrl();
    let updatedCount = 0;
    let failedErrors = [];
    const statusBatchToPersist = [];
    const tpAdd = [];
    const tpRemove = [];

    for (const ord of targets) {
      if (action === 'pack') {
        const isRealShopee = String(ord.id || '').startsWith('shopee_') || Boolean(ord.shopId);
        if (isRealShopee) {
          if (!cfBase) {
            failedErrors.push(`${ord.orderSn}: Hubungkan toko Shopee di Setting > Integrasi terlebih dahulu.`);
            continue;
          }
          const inferredShop = ord.shopId || (ord.storeName || '').match(/#(\d+)/)?.[1] || state.shopeeConfig.shopId;
          try {
            showToast(`Mengatur pengiriman Shopee untuk ${ord.orderSn}...`);
            const shipResp = await fetch(`${cfBase}/api/shopee/ship-order`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                shopId: inferredShop,
                orderSn: ord.orderSn,
                shippingMethod: state.automation.defaultMethod || 'pickup',
                pickupDatePref: state.automation.pickupDatePref || 'farthest',
                pickupTimePref: state.automation.pickupTimePref || 'farthest'
              })
            });
            const shipData = await safeJson(shipResp);
            if ((shipData.service === 'SellerHub Shopee Worker' || shipData.service === 'NextSeller Shopee Worker') && shipData.ok === undefined) {
              failedErrors.push('Worker belum di-deploy ulang dengan versi terbaru (/api/shopee/ship-order belum ada).');
              continue;
            }
            if (!shipResp.ok || !shipData.arranged) {
              const reason = shipData.shopee_response?.message || shipData.shopee_response?.error || shipData.reason || shipData.error || 'Gagal ship_order';
              failedErrors.push(`${ord.orderSn}: ${reason}`);
              continue;
            }
            ord.status = 'in_process';
            ord.packedTs = Date.now();
            ord.shippingMethod = shipData.method || state.automation.defaultMethod || 'pickup';
            if (shipData.tracking_number) ord.trackingNumber = shipData.tracking_number;
            ord.expireNote = '';
            updatedCount++;
            queueShippingLabelSync(ord);
          } catch (err) {
            failedErrors.push(`${ord.orderSn}: ${err.message}`);
            continue;
          }
        } else {
          ord.status = 'in_process';
          ord.packedTs = Date.now();
          ord.shippingMethod = ord.shippingMethod || state.automation.defaultMethod;
          if (!ord.trackingNumber) ord.trackingNumber = `SPXID${String(Math.floor(1000000000 + Math.random() * 8999999999))}`;
          updatedCount++;
        }
      } else if (action === 'ship') {
        if (ord.status === 'in_process') {
          ord.status = 'to_pickup';
          setToPickupOverride(ord.orderSn || ord.id, true);
          markLocalStatusTransition(ord.id, 'to_pickup');
          if (ord.orderSn) tpAdd.push(ord.orderSn);
        } else {
          ord.status = 'shipped';
          setToPickupOverride(ord.orderSn || ord.id, false);
          markLocalStatusTransition(ord.id, 'shipped');
          if (ord.orderSn) tpRemove.push(ord.orderSn);
          queueShippingLabelSync(ord, { forcePurge: true });
        }
        if (!ord.trackingNumber && !String(ord.id || '').startsWith('shopee_')) {
          ord.trackingNumber = `SPXID${String(Math.floor(1000000000 + Math.random() * 8999999999))}`;
        }
        updatedCount++;
        statusBatchToPersist.push(ord);
        continue;
      } else if (action === 'return-in-process') {
        moveOrderBackToInProcess(ord);
        if (ord.orderSn) tpRemove.push(ord.orderSn);
        queueShippingLabelSync(ord);
        updatedCount++;
        statusBatchToPersist.push(ord);
        continue;
      } else if (action === 'complete') {
        setToPickupOverride(ord.orderSn || ord.id, false);
        markLocalStatusTransition(ord.id, 'completed');
        if (ord.orderSn) tpRemove.push(ord.orderSn);
        ord.status = 'completed';
        updatedCount++;
        statusBatchToPersist.push(ord);
        continue;
      } else if (action === 'accept-cancel' || action === 'refuse-cancel') {
        if (!(ord.status === 'cancel' && ord.cancelPending)) {
          failedErrors.push(`${ord.orderSn}: ${action === 'accept-cancel' ? 'Pesanan sudah Canceled dari Shopee / bukan Cancel Request.' : 'Tidak bisa Refuse Request karena pesanan sudah Canceled dari Shopee.'}`);
          continue;
        }
        const operation = action === 'accept-cancel' ? 'ACCEPT' : 'REJECT';
        const isRealShopee = String(ord.id || '').startsWith('shopee_') || Boolean(ord.shopId);
        let newRealStatus = '';
        if (isRealShopee) {
          if (!cfBase) {
            failedErrors.push(`${ord.orderSn}: Hubungkan toko Shopee di Setting > Integrasi terlebih dahulu.`);
            continue;
          }
          const inferredShop = ord.shopId || (ord.storeName || '').match(/#(\d+)/)?.[1] || state.shopeeConfig.shopId;
          try {
            showToast(`${operation === 'ACCEPT' ? 'Menyetujui' : 'Menolak'} permintaan batal ${ord.orderSn} di Shopee...`);
            const cResp = await fetch(`${cfBase}/api/shopee/handle-cancellation`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                shopId: inferredShop,
                orderSn: ord.orderSn,
                operation
              })
            });
            const cData = await safeJson(cResp);
            if (cResp.status === 404 || ((cData.service === 'SellerHub Shopee Worker' || cData.service === 'NextSeller Shopee Worker') && cData.ok === undefined)) {
              failedErrors.push('Worker belum di-deploy ulang dengan versi terbaru (/api/shopee/handle-cancellation belum ada).');
              continue;
            }
            if (!cResp.ok || !cData.ok) {
              const reason = cData.shopee_response?.message || cData.message || cData.error || `Gagal ${operation} pembatalan di Shopee`;
              failedErrors.push(`${ord.orderSn}: ${reason}`);
              continue;
            }
            newRealStatus = String(cData.new_order_status || '').toUpperCase();
          } catch (err) {
            failedErrors.push(`${ord.orderSn}: ${err.message}`);
            continue;
          }
        }

        setToPickupOverride(ord.orderSn || ord.id, false);
        ord.cancelPending = false;
        if (operation === 'ACCEPT') {
          ord.status = 'cancel';
          ord.shopeeOrderStatus = 'CANCELLED';
          queueShippingLabelSync(ord, { forcePurge: true });
        } else {
          const mappedBack = SHOPEE_STATUS_MAP[newRealStatus] || 'in_process';
          ord.status = (mappedBack === 'cancel') ? 'in_process' : mappedBack;
          ord.shopeeOrderStatus = newRealStatus || 'PROCESSED';
          if (ord.status === 'in_process') {
            ord.packedTs = ord.packedTs || Date.now();
            queueShippingLabelSync(ord);
          }
        }
        updatedCount++;
        await persistOrderToFirestore(ord, 'cancel');
        continue;
      } else if (action === 'mark-paid') {
        ord.status = 'in_process';
        ord.packedTs = Date.now();
        ord.shippingMethod = state.automation.defaultMethod;
        ord.paidAt = fmtShopeeTs();
        ord.payTs = Date.now();
        if (!ord.trackingNumber && !String(ord.id || '').startsWith('shopee_')) {
          ord.trackingNumber = `SPXID${String(Math.floor(1000000000 + Math.random() * 8999999999))}`;
        }
        queueShippingLabelSync(ord);
        updatedCount++;
      } else if (action === 'restore') {
        setToPickupOverride(ord.orderSn || ord.id, false);
        markLocalStatusTransition(ord.id, 'in_process');
        if (ord.orderSn) tpRemove.push(ord.orderSn);
        ord.status = 'in_process';
        queueShippingLabelSync(ord);
        updatedCount++;
        statusBatchToPersist.push(ord);
        continue;
      } else if (action === 'remind-unpaid') {
        showToast(`Pengingat pembayaran dikirim ke ${targets.length} pembeli Unpaid.`);
        return;
      }
      await persistOrderToFirestore(ord, 'shipping');
    }

    if (tpAdd.length > 0 || tpRemove.length > 0) {
      await syncToPickupToWorker({ add: tpAdd, remove: tpRemove });
    }
    if (statusBatchToPersist.length > 0) {
      persistOrdersStatusBatch(statusBatchToPersist, 8).catch(() => null);
    }

    saveLocalState();
    selectedOrderIds.clear();
    renderAll();
    if (failedErrors.length > 0 && updatedCount === 0) {
      showToast(failedErrors[0]);
    } else if (failedErrors.length > 0) {
      showToast(`${updatedCount} berhasil, ${failedErrors.length} dilewati (${failedErrors[0]})`);
    } else {
      showToast(`${updatedCount} pesanan berhasil diperbarui.`);
    }
  });
}

async function handleSingleRowAction(act, id) {
  closeAllDropdowns();
  const ord = state.orders.find(o => o.id === id);
  if (!ord) return;
  if (act === 'print-picklist') return printOrders([ord], 'picklist');
  if (act === 'print-invoice') return printOrders([ord], 'invoice');
  if (act === 'print-receipt') return printOrders([ord], 'receipt');
  if (act === 'unmark-print') return unmarkOrderPrint([ord], 'all');
  if (act === 'accept-cancel' || act === 'refuse-cancel') return handlePrimaryToolbarAction(act, [ord]);
  beginGlobalLoad();
  try {
    let useStatusSync = false;
    const tpAdd = [];
    const tpRemove = [];
    if (act === 'ship') {
      if (ord.status === 'in_process') {
        ord.status = 'to_pickup';
        setToPickupOverride(ord.orderSn || ord.id, true);
        markLocalStatusTransition(ord.id, 'to_pickup');
        if (ord.orderSn) tpAdd.push(ord.orderSn);
      } else {
        ord.status = 'shipped';
        setToPickupOverride(ord.orderSn || ord.id, false);
        markLocalStatusTransition(ord.id, 'shipped');
        if (ord.orderSn) tpRemove.push(ord.orderSn);
        queueShippingLabelSync(ord, { forcePurge: true });
      }
      if (!ord.trackingNumber && !String(ord.id || '').startsWith('shopee_')) {
        ord.trackingNumber = `SPXID${String(Math.floor(1000000000 + Math.random() * 8999999999))}`;
      }
      useStatusSync = true;
    } else if (act === 'return-in-process') {
      moveOrderBackToInProcess(ord);
      if (ord.orderSn) tpRemove.push(ord.orderSn);
      queueShippingLabelSync(ord);
      useStatusSync = true;
    } else if (act === 'toggle-method') {
      ord.shippingMethod = ord.shippingMethod === 'pickup' ? 'dropoff' : 'pickup';
    } else if (act === 'mark') {
      ord.marked = !ord.marked;
    } else if (act === 'void') {
      setToPickupOverride(ord.orderSn || ord.id, false);
      markLocalStatusTransition(ord.id, 'voided');
      if (ord.orderSn) tpRemove.push(ord.orderSn);
      ord.status = 'voided';
      useStatusSync = true;
    }
    if (tpAdd.length > 0 || tpRemove.length > 0) {
      await syncToPickupToWorker({ add: tpAdd, remove: tpRemove });
    }
    await persistOrderToFirestore(ord, useStatusSync ? 'status' : 'shipping');
    saveLocalState();
    renderAll();
    showToast(`Pesanan ${ord.internalNo} diperbarui.`);
  } finally {
    endGlobalLoad();
  }
}

// --- New-Tab PDF Printing Engine (Resi, Summary List SKU, Invoice, Delivery Receipt) ---
function cleanupActivePrintUrls() {
  for (const u of activePrintBlobUrls) {
    try { URL.revokeObjectURL(u); } catch {}
  }
  activePrintBlobUrls = [];
}

function openLoadingPdfTab(title = 'Memuat PDF...') {
  const tab = window.open('', '_blank');
  if (tab && !tab.closed) {
    try {
      tab.document.open();
      tab.document.write(`<!DOCTYPE html><html><head><title>${title}</title></head><body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#4B5563;background:#F9FAFB;"><div id="pdfLoadMsg">Menyiapkan dokumen PDF, mohon tunggu...</div></body></html>`);
      tab.document.close();
    } catch {}
  }
  return tab;
}

function updateLoadingPdfTab(tab, message) {
  if (!tab || tab.closed) return;
  try {
    const el = tab.document.getElementById('pdfLoadMsg');
    if (el) el.textContent = String(message || '');
    tab.document.title = String(message || 'Memuat PDF...').slice(0, 60);
  } catch {}
}

function getJsPdfCtor() {
  return window.jspdf?.jsPDF || window.jsPDF || null;
}

function getActiveSummaryTemplate() {
  return normalizeSummaryTemplate(state.automation?.summaryTemplate);
}

function aggregateSummaryGroups(list, tpl) {
  const buckets = new Map();
  for (const ord of list) {
    const groupLabel = tpl.groupBy === 'store'
      ? (ord.storeName || 'Toko')
      : (tpl.groupBy === 'courier' ? (ord.courier || 'Kurir') : 'ALL');
    if (!buckets.has(groupLabel)) buckets.set(groupLabel, { label: groupLabel, orderSns: new Set(), skuMap: new Map(), totalItems: 0 });
    const bucket = buckets.get(groupLabel);
    bucket.orderSns.add(ord.orderSn || ord.internalNo || ord.id);
    for (const it of (ord.items || [])) {
      const key = `${it.sku || '-'}__${it.variation || '-'}`;
      const cur = bucket.skuMap.get(key) || {
        name: it.name || '-',
        sku: it.sku || '-',
        variation: it.variation || '-',
        unitPrice: Number(it.unitPrice || 0),
        qty: 0,
        orderSns: new Set()
      };
      const q = Math.max(1, Number(it.qty || 1));
      cur.qty += q;
      if (ord.orderSn || ord.internalNo) cur.orderSns.add(ord.orderSn || ord.internalNo);
      bucket.totalItems += q;
      bucket.skuMap.set(key, cur);
    }
  }
  const sortRows = (rows) => {
    return rows.sort((a, b) => {
      if (tpl.sortBy === 'name_asc') return String(a.name).localeCompare(String(b.name));
      if (tpl.sortBy === 'qty_desc') return b.qty - a.qty;
      if (tpl.sortBy === 'qty_asc') return a.qty - b.qty;
      return String(a.sku).localeCompare(String(b.sku));
    });
  };
  return Array.from(buckets.values()).map(b => ({
    label: b.label,
    orderCount: b.orderSns.size,
    totalItems: b.totalItems,
    rows: sortRows(Array.from(b.skuMap.values()).map(r => ({ ...r, orderList: Array.from(r.orderSns).join(', ') })))
  }));
}

function generateSummaryListPdfBlob(list, tplOverride = null) {
  const JsPDF = getJsPdfCtor();
  if (!JsPDF) throw new Error('Library PDF (jsPDF) belum siap dimuat.');
  const tpl = normalizeSummaryTemplate(tplOverride || getActiveSummaryTemplate());
  const formatOpt = tpl.paperSize === '100x150' ? [100, 150] : tpl.paperSize;
  const pdf = new JsPDF({ orientation: tpl.orientation, unit: 'mm', format: formatOpt });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const margin = Math.max(0, Math.min(pageW * 0.35, Number(tpl.marginMm ?? 10)));
  const cellPad = Math.max(0, Number(tpl.cellPadMm ?? 1.5));
  const rowGap = Math.max(0, Number(tpl.rowGapMm ?? 0.6));
  const contentW = Math.max(20, pageW - margin * 2);
  const groups = aggregateSummaryGroups(list, tpl);
  const totalSku = groups.reduce((s, g) => s + g.rows.length, 0);
  const totalItems = groups.reduce((s, g) => s + g.totalItems, 0);

  const cols = [];
  if (tpl.colNo) cols.push({ key: 'no', label: 'No', w: 9, align: 'left' });
  if (tpl.colName) cols.push({ key: 'name', label: 'Nama Produk', w: 52, align: 'left' });
  if (tpl.colSku || tpl.colVariation) {
    const svLabel = (tpl.colSku && tpl.colVariation) ? 'SKU / Variasi' : (tpl.colSku ? 'SKU' : 'Variasi');
    cols.push({ key: 'sku_var', label: svLabel, w: 26, align: 'left' });
  }
  if (tpl.colOrderSns) cols.push({ key: 'orders', label: 'No. Order', w: 22, align: 'left' });
  if (tpl.colPrice) cols.push({ key: 'price', label: 'Harga', w: 18, align: 'right' });
  if (tpl.colNotes) cols.push({ key: 'notes', label: 'Cek', w: 14, align: 'center' });
  if (tpl.colQty) cols.push({ key: 'qty', label: 'Qty', w: 12, align: 'center' });
  if (!cols.length) cols.push({ key: 'name', label: 'Produk', w: 60, align: 'left' }, { key: 'qty', label: 'Qty', w: 15, align: 'center' });

  const sumWeight = cols.reduce((s, c) => s + c.w, 0);
  let cursorX = margin;
  for (const c of cols) {
    c.mmW = (c.w / sumWeight) * contentW;
    c.x = cursorX;
    cursorX += c.mmW;
  }

  const hdrFill = tpl.headerBg === 'purple' ? [73, 52, 178] : (tpl.headerBg === 'dark' ? [17, 24, 39] : [243, 244, 246]);
  const hdrTxt = tpl.headerBg === 'light' ? [17, 24, 39] : [255, 255, 255];

  const ptToMmLine = (pt, factor = 0.395) => Math.max(1.8, Number(pt || 9) * factor);
  const titleFs = Number(tpl.fsTitle || 14);
  const subFs = Number(tpl.fsSubtitle || 9.5);
  const metaFs = Number(tpl.fsMeta || 8.5);
  const grpFs = Number(tpl.fsGroup || 10.5);
  const hdrFs = Number(tpl.fsHeader || 9.5);
  const footerFs = Number(tpl.fsFooter || 8);

  let y = margin + titleFs * 0.352778 * 0.72;
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(titleFs);
  pdf.text(tpl.title || 'SUMMARY LIST', margin, y);
  y += ptToMmLine(titleFs, 0.36);

  if (tpl.subtitle) {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(subFs);
    pdf.setTextColor(90, 96, 110);
    pdf.text(tpl.subtitle, margin, y);
    pdf.setTextColor(17, 24, 39);
    y += ptToMmLine(subFs, 0.44);
  }

  if (tpl.showSummaryStats) {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(metaFs);
    pdf.text(`Paket: ${list.length}  |  SKU Unik: ${totalSku}  |  Total Item: ${totalItems}`, margin, y);
    y += ptToMmLine(metaFs, 0.44);
  }
  if (tpl.showDate) {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(metaFs);
    pdf.text(`Waktu Cetak: ${new Date().toLocaleString('id-ID')}`, margin, y);
    y += ptToMmLine(metaFs, 0.46);
  }
  y += Math.max(0.8, rowGap);

  const drawTableHeader = () => {
    const hdrH = Math.max(4.4, hdrFs * 0.352778 * 1.15 + cellPad * 1.35);
    pdf.setFillColor(...hdrFill);
    pdf.rect(margin, y, contentW, hdrH, 'F');
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(hdrFs);
    pdf.setTextColor(...hdrTxt);
    for (const c of cols) {
      const tx = c.x + c.mmW / 2;
      pdf.text(c.label, tx, y + hdrH / 2 + hdrFs * 0.352778 * 0.355, { align: 'center' });
    }
    pdf.setTextColor(17, 24, 39);
    y += hdrH + Math.max(0.3, rowGap);
  };

  for (const grp of groups) {
    if (tpl.groupBy !== 'none') {
      if (y + 18 > pageH - margin) {
        pdf.addPage();
        y = margin;
      }
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(grpFs);
      pdf.text(`${grp.label} (${grp.orderCount} Order · ${grp.totalItems} Pcs)`, margin, y + grpFs * 0.352778 * 0.72);
      y += ptToMmLine(grpFs, 0.48);
    }
    drawTableHeader();

    let rowIdx = 1;
    for (const row of grp.rows) {
      const cellSpecs = {};
      let maxContentH = ptToMmLine(tpl.fsName || 9.5);

      for (const c of cols) {
        const maxCellW = Math.max(5, c.mmW - cellPad * 2);
        if (c.key === 'sku_var') {
          const segments = [];
          let colH = 0;
          if (tpl.colSku) {
            pdf.setFont('helvetica', 'bold');
            pdf.setFontSize(tpl.fsSku);
            const skuLines = pdf.splitTextToSize(String(row.sku || '-'), maxCellW);
            const lh = ptToMmLine(tpl.fsSku);
            segments.push({ lines: skuLines, fs: tpl.fsSku, bold: true, color: [17, 24, 39], lh });
            colH += skuLines.length * lh;
          }
          if (tpl.colVariation) {
            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(tpl.fsVar);
            const varLines = pdf.splitTextToSize(String(row.variation || '-'), maxCellW);
            const lh = ptToMmLine(tpl.fsVar);
            segments.push({ lines: varLines, fs: tpl.fsVar, bold: false, color: [107, 114, 128], lh });
            colH += varLines.length * lh;
          }
          if (!segments.length) {
            segments.push({ lines: ['-'], fs: tpl.fsSku, bold: false, color: [17, 24, 39], lh: ptToMmLine(tpl.fsSku) });
            colH = ptToMmLine(tpl.fsSku);
          }
          cellSpecs[c.key] = { segments, colH };
          if (colH > maxContentH) maxContentH = colH;
          continue;
        }

        if (c.key === 'qty') {
          const qtyStr = String(row.qty);
          const qtyFs = Number(tpl.fsQty || 9.5);
          pdf.setFont('helvetica', 'normal');
          pdf.setFontSize(qtyFs);
          const qtyTextW = pdf.getTextWidth(qtyStr);
          const qtyCapH = qtyFs * 0.352778 * 0.718;
          const minDia = Math.max(4.4, qtyCapH * 2.0);
          const maxAllowedDia = Math.max(4.0, c.mmW - Math.max(0.8, cellPad * 0.6));
          const qtyDia = Math.min(maxAllowedDia, Math.max(minDia, qtyTextW + 2.2));
          const qtyR = qtyDia / 2;
          const renderQtyFs = (qtyTextW > qtyDia - 1.2 && qtyTextW > 0)
            ? Math.max(5, qtyFs * ((qtyDia - 1.2) / qtyTextW))
            : qtyFs;
          const colH = qtyDia + 0.4;
          cellSpecs[c.key] = { isQtyCircle: true, qtyStr, renderQtyFs, circleR: qtyR, colH };
          if (colH > maxContentH) maxContentH = colH;
          continue;
        }

        let txt = '';
        let fs = tpl.fsName;
        let bold = false;
        let color = [17, 24, 39];
        if (c.key === 'no') { txt = String(rowIdx); fs = tpl.fsName; }
        else if (c.key === 'name') { txt = String(row.name || '-'); fs = tpl.fsName; }
        else if (c.key === 'orders') { txt = String(row.orderList || '-'); fs = tpl.fsOrders; color = [55, 65, 81]; }
        else if (c.key === 'price') { txt = formatIDR(row.unitPrice); fs = tpl.fsPrice; }
        else if (c.key === 'notes') { txt = '[   ]'; fs = tpl.fsName; }

        pdf.setFont('helvetica', bold ? 'bold' : 'normal');
        pdf.setFontSize(fs);
        const lines = pdf.splitTextToSize(txt, maxCellW);
        const lh = ptToMmLine(fs);
        const colH = lines.length * lh;
        cellSpecs[c.key] = { segments: [{ lines, fs, bold, color, lh }], colH };
        if (colH > maxContentH) maxContentH = colH;
      }

      const rowH = maxContentH + Math.max(0.8, cellPad * 1.0);
      if (y + rowH > pageH - margin) {
        pdf.addPage();
        y = margin;
        drawTableHeader();
      }

      for (const c of cols) {
        const spec = cellSpecs[c.key];
        if (spec.isQtyCircle) {
          const cx = c.x + c.mmW / 2;
          const cy = y + rowH / 2;
          pdf.setDrawColor(17, 24, 39);
          pdf.setLineWidth(0.3);
          pdf.circle(cx, cy, spec.circleR, 'S');
          pdf.setFont('helvetica', 'normal');
          pdf.setFontSize(spec.renderQtyFs);
          pdf.setTextColor(17, 24, 39);
          pdf.text(spec.qtyStr, cx, cy + spec.renderQtyFs * 0.352778 * 0.355, { align: 'center' });
          continue;
        }
        const tx = c.align === 'right' ? (c.x + c.mmW - cellPad) : (c.align === 'center' ? (c.x + c.mmW / 2) : (c.x + cellPad));
        let lineY = y + (rowH - spec.colH) / 2;
        for (const seg of spec.segments) {
          pdf.setFont('helvetica', seg.bold ? 'bold' : 'normal');
          pdf.setFontSize(seg.fs);
          pdf.setTextColor(...seg.color);
          const baselineOff = seg.lh * 0.5 + seg.fs * 0.352778 * 0.32;
          for (const ln of seg.lines) {
            pdf.text(ln, tx, lineY + baselineOff, { align: c.align });
            lineY += seg.lh;
          }
        }
      }
      pdf.setTextColor(17, 24, 39);
      pdf.setDrawColor(229, 231, 235);
      pdf.setLineWidth(0.2);
      pdf.line(margin, y + rowH - 0.15, margin + contentW, y + rowH - 0.15);
      y += rowH + rowGap;
      rowIdx++;
    }
    y += Math.max(1.5, rowGap + 1.0);
  }

  if (tpl.showSignature) {
    if (y + 24 > pageH - margin) {
      pdf.addPage();
      y = margin + 4;
    }
    y += 4;
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(footerFs);
    pdf.text('Disiapkan (Picker):', margin, y);
    pdf.text('Diperiksa (Packer):', margin + contentW * 0.55, y);
    y += 12;
    pdf.line(margin, y, margin + contentW * 0.36, y);
    pdf.line(margin + contentW * 0.55, y, margin + contentW * 0.91, y);
    y += 6;
  }

  if (tpl.footerText) {
    if (y + 8 > pageH - margin) {
      pdf.addPage();
      y = margin + 2;
    }
    pdf.setFont('helvetica', 'italic');
    pdf.setFontSize(footerFs);
    pdf.setTextColor(107, 114, 128);
    pdf.text(tpl.footerText, margin, y + footerFs * 0.352778 * 0.72);
  }

  return pdf.output('blob');
}

function getOrderSkuGroupMeta(ord) {
  const rawItems = Array.isArray(ord?.items) ? ord.items : [];
  if (!rawItems.length) {
    return { isMulti: 2, groupKey: 'ZZZZ__NO_SKU', primarySku: '', variation: '', totalQty: 0 };
  }
  const normalized = [];
  let totalQty = 0;
  for (const it of rawItems) {
    const sku = String(it?.sku || it?.model_sku || it?.item_sku || it?.name || '').trim().toUpperCase();
    const variation = String(it?.variation || '').trim().toUpperCase();
    const qty = Math.max(1, Number(it?.qty || 1));
    totalQty += qty;
    normalized.push({ sku: sku || 'NO_SKU', variation, qty });
  }
  const uniqueSkus = Array.from(new Set(normalized.map(i => `${i.sku}__${i.variation}`)))
    .sort((a, b) => a.localeCompare(b, 'id', { numeric: true, sensitivity: 'base' }));
  if (uniqueSkus.length === 1) {
    const first = normalized[0];
    return {
      isMulti: 0,
      groupKey: `S:${first.sku}__${first.variation}`,
      primarySku: first.sku,
      variation: first.variation,
      totalQty
    };
  }
  return {
    isMulti: 1,
    groupKey: `M:${uniqueSkus.join('+')}`,
    primarySku: uniqueSkus[0],
    variation: '',
    totalQty
  };
}

function sortOrdersBySkuGroup(orders) {
  return [...(orders || [])].sort((a, b) => {
    const ma = getOrderSkuGroupMeta(a);
    const mb = getOrderSkuGroupMeta(b);
    if (ma.isMulti !== mb.isMulti) return ma.isMulti - mb.isMulti;
    const gCmp = ma.groupKey.localeCompare(mb.groupKey, 'id', { numeric: true, sensitivity: 'base' });
    if (gCmp !== 0) return gCmp;
    if (ma.totalQty !== mb.totalQty) return ma.totalQty - mb.totalQty;
    return String(a?.orderSn || a?.internalNo || a?.id || '')
      .localeCompare(String(b?.orderSn || b?.internalNo || b?.id || ''), 'id', { numeric: true, sensitivity: 'base' });
  });
}

function generateManualLabelPdfBlob(list) {
  const JsPDF = getJsPdfCtor();
  if (!JsPDF) throw new Error('Library PDF (jsPDF) belum siap dimuat.');
  const pdf = new JsPDF({ orientation: 'portrait', unit: 'mm', format: [100, 150] });
  const sortedList = sortOrdersBySkuGroup(list);

  sortedList.forEach((ord, idx) => {
    if (idx > 0) pdf.addPage([100, 150], 'portrait');
    const resi = ord.trackingNumber || ord.orderSn;
    const total = getOrderTotal(ord);

    pdf.setDrawColor(17, 24, 39);
    pdf.rect(4, 4, 92, 142);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(11);
    pdf.text(String(ord.courier || 'Kurir'), 7, 11);
    pdf.setFontSize(9.5);
    pdf.text(ord.paymentMethod === 'COD' ? `COD: ${formatIDR(total)}` : 'NON-COD', 93, 11, { align: 'right' });
    pdf.line(4, 14, 96, 14);

    pdf.setFont('courier', 'bold');
    pdf.setFontSize(12);
    pdf.text(String(resi), 50, 24, { align: 'center' });
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    pdf.text(`Order: ${ord.orderSn} (${ord.shippingMethod === 'dropoff' ? 'DROPOFF' : 'PICKUP'})`, 50, 30, { align: 'center' });
    pdf.line(4, 34, 96, 34);

    let y = 40;
    pdf.setFont('helvetica', 'bold');
    pdf.text('Penerima:', 7, y);
    y += 4.5;
    pdf.setFont('helvetica', 'normal');
    const recLines = pdf.splitTextToSize(`${ord.recipientMasked || '-'} (${ord.province || '-'})`, 86);
    pdf.text(recLines, 7, y);
    y += recLines.length * 4;
    const addrLines = pdf.splitTextToSize(String(ord.address || '-'), 86);
    pdf.text(addrLines, 7, y);
    y += addrLines.length * 4 + 2;

    pdf.setFont('helvetica', 'bold');
    pdf.text(`Pengirim: ${ord.storeName || 'NextSeller'}`, 7, y);
    y += 5;
    pdf.line(4, y, 96, y);
    y += 5;

    pdf.text('Daftar Item / SKU:', 7, y);
    y += 4.5;
    pdf.setFont('helvetica', 'normal');
    for (const it of (ord.items || []).slice(0, 8)) {
      const line = pdf.splitTextToSize(`- ${it.sku} (${it.variation || '-'}) x${it.qty}`, 86);
      pdf.text(line, 7, y);
      y += line.length * 4;
      if (y > 140) break;
    }
  });

  return pdf.output('blob');
}

function generateInvoiceOrReceiptPdfBlob(list, mode) {
  const JsPDF = getJsPdfCtor();
  if (!JsPDF) throw new Error('Library PDF (jsPDF) belum siap dimuat.');
  const pdf = new JsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const titleLabel = mode === 'invoice' ? 'INVOICE PESANAN' : 'DELIVERY RECEIPT';

  list.forEach((ord, idx) => {
    if (idx > 0) pdf.addPage();
    let y = 18;
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(16);
    pdf.text(`${titleLabel} · ${ord.internalNo}`, 14, y);
    y += 8;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(10);
    pdf.text(`Marketplace Order No: ${ord.orderSn}   |   Toko: ${ord.storeName}`, 14, y);
    y += 5.5;
    pdf.text(`Waktu Order: ${ord.createdAt}   |   Kurir: ${ord.courier} (${ord.trackingNumber || '-'})`, 14, y);
    y += 5.5;
    const buyerLines = pdf.splitTextToSize(`Penerima: ${ord.recipientMasked} - ${ord.address || '-'}`, 182);
    pdf.text(buyerLines, 14, y);
    y += buyerLines.length * 5 + 4;

    pdf.setFillColor(243, 244, 246);
    pdf.rect(14, y, 182, 8, 'F');
    pdf.setFont('helvetica', 'bold');
    pdf.text('Produk & SKU', 16, y + 5.5);
    pdf.text('Qty', 142, y + 5.5, { align: 'right' });
    pdf.text('Subtotal', 194, y + 5.5, { align: 'right' });
    y += 11;

    pdf.setFont('helvetica', 'normal');
    for (const it of (ord.items || [])) {
      const itemTxt = pdf.splitTextToSize(`${it.name} (${it.sku} · ${it.variation || '-'})`, 118);
      pdf.text(itemTxt, 16, y);
      pdf.text(`x${it.qty}`, 142, y, { align: 'right' });
      pdf.text(formatIDR(Number(it.qty || 1) * Number(it.unitPrice || 0)), 194, y, { align: 'right' });
      y += itemTxt.length * 4.5 + 3;
    }

    y += 3;
    pdf.setDrawColor(17, 24, 39);
    pdf.line(14, y, 196, y);
    y += 7;
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(12);
    pdf.text(`Total (${ord.paymentMethod}): ${formatIDR(getOrderTotal(ord))}`, 194, y, { align: 'right' });
  });

  return pdf.output('blob');
}

let __pdfLibPromise = null;
function ensurePdfLibLoaded() {
  if (window.PDFLib?.PDFDocument) return Promise.resolve(window.PDFLib);
  if (__pdfLibPromise) return __pdfLibPromise;
  const loadScript = (src) => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => (window.PDFLib?.PDFDocument ? resolve(window.PDFLib) : reject(new Error('PDFLib not available')));
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
  __pdfLibPromise = loadScript('/vendor/pdf-lib/pdf-lib.min.js')
    .catch(() => loadScript('https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js'))
    .catch((err) => {
      __pdfLibPromise = null;
      throw err;
    });
  return __pdfLibPromise;
}

const THERMAL_LABEL_WIDTH_PT = 283.46;  // 100mm
const THERMAL_LABEL_HEIGHT_PT = 425.20; // 150mm

async function mergeAndNormalizeLabelPdfs(blobs, targetDocType = '') {
  if (!blobs.length) throw new Error('Tidak ada file PDF untuk digabungkan.');
  const { PDFDocument } = await ensurePdfLibLoaded();
  const isThermalTarget = targetDocType === 'THERMAL_AIR_WAYBILL';
  const merged = await PDFDocument.create();
  let oversizedPageCount = 0;
  let normalizedPageCount = 0;
  let pageCount = 0;

  for (const blob of blobs) {
    const bytes = await blob.arrayBuffer();
    const srcDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const srcPages = srcDoc.getPages();
    for (let i = 0; i < srcPages.length; i++) {
      const srcPage = srcPages[i];
      const { width: w, height: h } = srcPage.getSize();
      const isThermalSized = w <= 360 && h <= 480;
      const needsNormalize = isThermalTarget && isThermalSized && (
        Math.abs(w - THERMAL_LABEL_WIDTH_PT) > 2 ||
        Math.abs(h - THERMAL_LABEL_HEIGHT_PT) > 2
      );
      if (isThermalTarget && !isThermalSized) {
        oversizedPageCount++;
      }
      if (needsNormalize) {
        // Embed & center proportionally onto exact 100x150mm thermal canvas without clipping or upscaling
        const embedded = await merged.embedPage(srcPage);
        const scale = Math.min(THERMAL_LABEL_WIDTH_PT / w, THERMAL_LABEL_HEIGHT_PT / h, 1);
        const drawW = w * scale;
        const drawH = h * scale;
        const x = (THERMAL_LABEL_WIDTH_PT - drawW) / 2;
        const y = (THERMAL_LABEL_HEIGHT_PT - drawH) / 2;
        const outPage = merged.addPage([THERMAL_LABEL_WIDTH_PT, THERMAL_LABEL_HEIGHT_PT]);
        outPage.drawPage(embedded, { x, y, width: drawW, height: drawH });
        normalizedPageCount++;
      } else {
        const [copied] = await merged.copyPages(srcDoc, [i]);
        merged.addPage(copied);
      }
      pageCount++;
    }
  }

  // Fast-path: preserve original single blob untouched when no page normalization was needed
  if (blobs.length === 1 && normalizedPageCount === 0) {
    return { blob: blobs[0], pageCount, oversizedPageCount, normalizedPageCount };
  }
  const mergedBytes = await merged.save();
  return {
    blob: new Blob([mergedBytes], { type: 'application/pdf' }),
    pageCount,
    oversizedPageCount,
    normalizedPageCount
  };
}

async function mergePdfBlobs(blobs, targetDocType = '') {
  const res = await mergeAndNormalizeLabelPdfs(blobs, targetDocType);
  return res.blob;
}

async function getPdfPageCount(blob) {
  try {
    const { PDFDocument } = await ensurePdfLibLoaded();
    const bytes = await blob.arrayBuffer();
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    return doc.getPageCount();
  } catch {
    return -1;
  }
}

async function fetchShopeeLabelChunk(cfBase, shopId, chunkOrders, docType) {
  const resp = await fetch(`${cfBase}/api/shopee/shipping-document`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      shopId,
      documentType: docType,
      strictDocType: true,
      orderList: chunkOrders.map(o => ({
        order_sn: o.orderSn,
        package_number: o.packageNumber || '',
        tracking_number: o.trackingNumber || ''
      }))
    })
  });
  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  if (resp.ok && ct.includes('pdf')) {
    const blob = await resp.blob();
    const hasNewHeaders = resp.headers.has('X-Shopee-Included-Sns') || resp.headers.has('X-Shopee-Included-Count');
    const returnedDocType = (resp.headers.get('X-Shopee-Doc-Type') || docType).trim();
    const includedHeader = (resp.headers.get('X-Shopee-Included-Sns') || '').trim();
    const missingHeader = (resp.headers.get('X-Shopee-Missing-Sns') || '').trim();
    const failedHeader = (resp.headers.get('X-Shopee-Failed-Sns') || '').trim();
    const altDocType = (resp.headers.get('X-Shopee-Alt-Doc-Type') || '').trim();
    const altDocSnsHeader = (resp.headers.get('X-Shopee-Alt-Doc-Sns') || '').trim();
    const reasonsHeader = (resp.headers.get('X-Shopee-Failed-Reasons') || '').trim();
    let failedReasons = [];
    if (reasonsHeader) {
      try { failedReasons = decodeURIComponent(reasonsHeader).split(' | ').filter(Boolean); } catch {}
    }
    const includedSns = includedHeader
      ? includedHeader.split(',').map(s => s.trim()).filter(Boolean)
      : (hasNewHeaders ? [] : chunkOrders.map(o => o.orderSn));
    const missingSns = missingHeader
      ? missingHeader.split(',').map(s => s.trim()).filter(Boolean)
      : [];
    const failedSns = failedHeader
      ? failedHeader.split(',').map(s => s.trim()).filter(Boolean)
      : [];
    const altDocSns = altDocSnsHeader
      ? altDocSnsHeader.split(',').map(s => s.trim()).filter(Boolean)
      : [];
    return { ok: true, blob, hasNewHeaders, returnedDocType, includedSns, missingSns, failedSns, altDocType, altDocSns, failedReasons };
  }
  const errData = await safeJson(resp);
  return {
    ok: false,
    retryable: resp.status === 409 || Boolean(errData?.retryable),
    error: errData?.message || errData?.error || `HTTP ${resp.status}`,
    missingSns: Array.isArray(errData?.missing_sns) && errData.missing_sns.length
      ? errData.missing_sns
      : chunkOrders.map(o => o.orderSn),
    failedSns: Array.isArray(errData?.failed_sns) ? errData.failed_sns : [],
    failedReasons: Array.isArray(errData?.failed_reasons) ? errData.failed_reasons : []
  };
}

async function fetchShopeeOfficialLabelPdf(shopeeOrders, loadingTab = null) {
  const cfBase = getEffectiveWorkerUrl();
  const docType = getRequestedLabelDocType();
  const fallbackShopId = state.shopeeConfig?.shopId || state.authorizedStores?.[0]?.shop_id || '';
  const timeCompare = (a, b) => (
    mobileSort === 'time_asc'
      ? getOrderTimestampMs(a) - getOrderTimestampMs(b)
      : getOrderTimestampMs(b) - getOrderTimestampMs(a)
  );
  const sortByTime = (arr) => [...(arr || [])].sort(timeCompare);
  // Keep fetching (R2, Firestore, Shopee) strictly in time order
  const timeSortedOrders = sortByTime(shopeeOrders);
  // Apply SKU sorting & grouping ONLY when assembling the PDF for printing
  const skuSortedOrders = sortOrdersBySkuGroup(timeSortedOrders);
  const skuIndexBySn = new Map(skuSortedOrders.map((o, idx) => [o.orderSn, idx]));
  const totalCount = timeSortedOrders.length;
  const orderBySn = new Map(timeSortedOrders.map(o => [o.orderSn, o]));
  const pdfSegments = [];
  const getSegSortIndex = (sns, fallbackOrd = null) => {
    let minIdx = Infinity;
    for (const sn of (sns || [])) {
      const idx = skuIndexBySn.get(sn);
      if (typeof idx === 'number' && idx < minIdx) minIdx = idx;
    }
    if (minIdx !== Infinity) return minIdx;
    if (fallbackOrd?.orderSn && skuIndexBySn.has(fallbackOrd.orderSn)) {
      return skuIndexBySn.get(fallbackOrd.orderSn);
    }
    return 999999;
  };
  const getSortedBlobs = () => pdfSegments
    .slice()
    .sort((a, b) => (a.sortIndex - b.sortIndex) || (a.seq - b.seq))
    .map(s => s.blob);
  let segmentSeq = 0;
  const pushPdfSegment = (sortIndex, blob) => {
    pdfSegments.push({ sortIndex, seq: segmentSeq++, blob });
  };
  const includedSet = new Set();
  const mixedDocTypeSet = new Set();
  const failedReasons = [];
  let workerIsOld = false;
  let lastErrorMsg = '';
  let firstShopId = '';

  // 1. Check Cloudflare R2 FIRST in time order (10GB free, 0 Shopee API calls, 0 Firestore reads, 24/7 cached!)
  let missingOrders = [];
  let r2HitCount = 0;
  let fsHitCount = 0;
  const r2Active = cfBase ? await detectWorkerR2Bound(cfBase) : false;

  if (r2Active && cfBase) {
    const R2_CONCURRENCY = 8;
    for (let i = 0; i < timeSortedOrders.length; i += R2_CONCURRENCY) {
      const batch = timeSortedOrders.slice(i, i + R2_CONCURRENCY);
      const hits = await Promise.all(batch.map(async (ord) => {
        const hit = await getShippingLabelFromR2(cfBase, ord, docType);
        return { ord, hit };
      }));
      for (const { ord, hit } of hits) {
        if (hit.found && hit.blob) {
          pushPdfSegment(getSegSortIndex([ord.orderSn], ord), hit.blob);
          includedSet.add(ord.orderSn);
          r2ReadyLabelMap.set(ord.orderSn, docType);
          shippingLabelFailedReasons.delete(ord.orderSn);
          r2HitCount++;
          if (!firstShopId && ord.shopId) firstShopId = String(ord.shopId);
        } else {
          missingOrders.push(ord);
        }
      }
    }
  } else {
    missingOrders = [...timeSortedOrders];
  }

  // 2. Fallback: check Firestore shippingLabels in time order for any remaining orders (legacy cache before R2 setup)
  if (missingOrders.length > 0 && currentUser && db && !isFirestorePaused()) {
    const stillMissing = [];
    const CHECK_CONCURRENCY = 6;
    for (let i = 0; i < missingOrders.length; i += CHECK_CONCURRENCY) {
      const batch = missingOrders.slice(i, i + CHECK_CONCURRENCY);
      const hits = await Promise.all(batch.map(async (ord) => {
        const hit = await getShippingLabelFromFirestore(ord, docType);
        return { ord, hit };
      }));
      for (const { ord, hit } of hits) {
        if (hit?.blob) {
          pushPdfSegment(getSegSortIndex([ord.orderSn], ord), hit.blob);
          includedSet.add(ord.orderSn);
          fsHitCount++;
          if (!firstShopId && ord.shopId) firstShopId = String(ord.shopId);
        } else {
          stillMissing.push(ord);
        }
      }
    }
    missingOrders = stillMissing;
  }

  const cachedCount = includedSet.size;
  if (cachedCount > 0 && missingOrders.length === 0) {
    if (r2HitCount > 0 && fsHitCount > 0) {
      showToast(`Mengambil ${cachedCount} resi dari R2 (${r2HitCount}) & Firestore (${fsHitCount}) — disusun urut SKU...`);
    } else if (r2HitCount > 0) {
      showToast(`Mengambil ${r2HitCount} resi dari Cloudflare R2 — disusun urut SKU...`);
    } else {
      showToast(`Mengambil ${fsHitCount} resi dari Firestore — disusun urut SKU...`);
    }
    const mergedRes = await mergeAndNormalizeLabelPdfs(getSortedBlobs(), docType);
    const actualPages = mergedRes.pageCount >= 0 ? mergedRes.pageCount : await getPdfPageCount(mergedRes.blob);
    return {
      blob: mergedRes.blob,
      shopOrders: skuSortedOrders,
      firstShopId: firstShopId || fallbackShopId,
      missingCount: 0,
      diagnosticInfo: {
        requestedCount: totalCount,
        includedCount: cachedCount,
        actualPages,
        missingCount: 0,
        workerIsOld: false,
        missingSns: [],
        failedReasons: [],
        lastErrorMsg: '',
        fromR2Count: r2HitCount,
        fromFirestoreCount: fsHitCount,
        oversizedPageCount: mergedRes.oversizedPageCount,
        mixedDocTypeCount: 0
      }
    };
  }

  // 3. Fetch ONLY uncached orders from Shopee via Cloudflare Worker strictly in time order
  const byShop = new Map();
  for (const ord of missingOrders) {
    const sid = String(ord.shopId || (ord.storeName || '').match(/#(\d+)/)?.[1] || fallbackShopId).trim();
    if (!sid) continue;
    if (!byShop.has(sid)) byShop.set(sid, []);
    byShop.get(sid).push(ord);
  }

  if (byShop.size === 0 && pdfSegments.length === 0) {
    if (!cfBase) {
      showToast('Hubungkan toko Shopee di Setting > Integrasi terlebih dahulu.');
      switchModule('setting', true, 'stores');
    } else {
      showToast('Shop ID tidak ditemukan. Hubungkan toko Shopee di Setting > Integrasi.');
    }
    return null;
  }

  if (byShop.size > 0 && !cfBase) {
    if (pdfSegments.length === 0) {
      showToast('Hubungkan toko Shopee di Setting > Integrasi terlebih dahulu.');
      switchModule('setting', true, 'stores');
      return null;
    }
    lastErrorMsg = 'Cloudflare Worker belum terhubung — hanya resi dari Firestore yang dicetak.';
  } else if (byShop.size > 0) {
    // Use single-order fetch in time order for <=20 uncached orders so every page can be sorted accurately by SKU at print time
    // (and Worker auto-caches each 1-page PDF to R2). Fall back to chunks of 15 in time order for larger uncached batches.
    const CHUNK_SIZE = missingOrders.length <= 20 ? 1 : 15;
    const tasks = [];
    for (const [shopId, orders] of byShop.entries()) {
      const timeOrders = sortByTime(orders);
      for (let i = 0; i < timeOrders.length; i += CHUNK_SIZE) {
        tasks.push({ shopId, orders: timeOrders.slice(i, i + CHUNK_SIZE), docType });
      }
    }
    tasks.sort((a, b) => timeCompare(a.orders[0], b.orders[0]));

    if (cachedCount > 0) {
      showToast(`Mengambil resi dari cache (${cachedCount}) & Shopee (${missingOrders.length})...`);
    } else {
      showToast(`Mengambil ${totalCount} resi resmi PDF dari Shopee...`);
    }

    const retryTasks = [];
    let doneOrders = cachedCount;

    // Run chunks in parallel (max 4 concurrent) so every chunk stays under Worker's 50-subrequest limit
    const MAX_CONCURRENCY = 4;
    for (let i = 0; i < tasks.length; i += MAX_CONCURRENCY) {
      const batch = tasks.slice(i, i + MAX_CONCURRENCY);
      const results = await Promise.all(batch.map(async (t) => {
        try {
          const res = await fetchShopeeLabelChunk(cfBase, t.shopId, t.orders, t.docType);
          return { task: t, res };
        } catch (err) {
          return { task: t, res: { ok: false, retryable: true, error: err?.message || 'Koneksi gagal', missingSns: t.orders.map(o => o.orderSn), failedSns: [], failedReasons: [] } };
        }
      }));

      for (const { task, res } of results) {
        if (res.ok) {
          if (!res.hasNewHeaders) workerIsOld = true;
          pushPdfSegment(getSegSortIndex(res.includedSns, task.orders[0]), res.blob);
          if (res.returnedDocType && res.returnedDocType !== docType) {
            for (const sn of res.includedSns) mixedDocTypeSet.add(sn);
          }
          for (const sn of res.includedSns) includedSet.add(sn);
          doneOrders += res.includedSns.length;
          // Auto-cache single-order PDF straight into Firestore ONLY when R2 isn't bound yet
          if (!workerR2Bound && task.orders.length === 1 && res.includedSns.includes(task.orders[0].orderSn) && shouldCacheOrderLabel(task.orders[0])) {
            saveShippingLabelToFirestore(task.orders[0], res.blob, res.returnedDocType || task.docType).catch(() => null);
          }
          if (Array.isArray(res.failedReasons) && res.failedReasons.length) {
            failedReasons.push(...res.failedReasons);
          }
          // Queue alternate docType orders ONLY when Worker confirmed requested docType is unsupported by Shopee
          if (res.altDocType && Array.isArray(res.altDocSns) && res.altDocSns.length > 0) {
            const altOrders = sortByTime(
              res.altDocSns.filter(sn => !includedSet.has(sn)).map(sn => orderBySn.get(sn)).filter(Boolean)
            );
            if (altOrders.length > 0) {
              retryTasks.push({ shopId: task.shopId, orders: altOrders, docType: res.altDocType });
            }
          }
          const failedSet = new Set(res.failedSns || []);
          const missingRetry = sortByTime(
            (res.missingSns || [])
              .filter(sn => !includedSet.has(sn) && !failedSet.has(sn))
              .map(sn => orderBySn.get(sn))
              .filter(Boolean)
          );
          if (missingRetry.length > 0) {
            retryTasks.push({ shopId: task.shopId, orders: missingRetry, docType: task.docType });
          }
        } else {
          lastErrorMsg = res.error || lastErrorMsg;
          if (Array.isArray(res.failedReasons) && res.failedReasons.length) {
            failedReasons.push(...res.failedReasons);
          }
          if (res.retryable) {
            const retryOrders = sortByTime(
              (res.missingSns || []).map(sn => orderBySn.get(sn)).filter(Boolean)
            );
            if (retryOrders.length > 0) {
              retryTasks.push({ shopId: task.shopId, orders: retryOrders, docType: task.docType });
            }
          }
        }
      }
      if (tasks.length > 1 && doneOrders > 0 && doneOrders < totalCount) {
        const msg = `Mengambil resi Shopee (${doneOrders}/${totalCount})...`;
        showToast(msg);
        updateLoadingPdfTab(loadingTab, msg);
      }
    }

    // Continuation loop for 409 still_processing orders so requested THERMAL format finishes cleanly without falling back to A4
    let pendingTasks = retryTasks;
    let round = 0;
    const MAX_CONT_ROUNDS = 25;
    while (pendingTasks.length > 0 && round < MAX_CONT_ROUNDS) {
      if (loadingTab && loadingTab.closed) break;
      round++;
      const retryTotal = pendingTasks.reduce((acc, t) => acc + t.orders.length, 0);
      const waitMsg = `Menyiapkan resi ${docType === 'NORMAL_AIR_WAYBILL' ? 'A4' : 'Thermal'} Shopee (${includedSet.size}/${totalCount} siap, menunggu ${retryTotal})...`;
      showToast(waitMsg);
      updateLoadingPdfTab(loadingTab, waitMsg);
      const waitMs = Math.min(800 + (round - 1) * 250, 2200);
      await new Promise(r => setTimeout(r, waitMs));
      if (loadingTab && loadingTab.closed) break;

      const nextPending = [];
      for (let i = 0; i < pendingTasks.length; i += MAX_CONCURRENCY) {
        if (loadingTab && loadingTab.closed) break;
        const batch = pendingTasks.slice(i, i + MAX_CONCURRENCY);
        const retryResults = await Promise.all(batch.map(async (t) => {
          try {
            return { task: t, res: await fetchShopeeLabelChunk(cfBase, t.shopId, t.orders, t.docType) };
          } catch (err) {
            return { task: t, res: { ok: false, retryable: true, error: err?.message || 'Koneksi gagal', missingSns: t.orders.map(o => o.orderSn), failedSns: [], failedReasons: [] } };
          }
        }));
        for (const { task, res } of retryResults) {
          if (res.ok) {
            if (!res.hasNewHeaders) workerIsOld = true;
            pushPdfSegment(getSegSortIndex(res.includedSns, task.orders[0]), res.blob);
            if (res.returnedDocType && res.returnedDocType !== docType) {
              for (const sn of res.includedSns) mixedDocTypeSet.add(sn);
            }
            for (const sn of res.includedSns) includedSet.add(sn);
            if (!workerR2Bound && task.orders.length === 1 && res.includedSns.includes(task.orders[0].orderSn) && shouldCacheOrderLabel(task.orders[0])) {
              saveShippingLabelToFirestore(task.orders[0], res.blob, res.returnedDocType || task.docType).catch(() => null);
            }
            if (Array.isArray(res.failedReasons) && res.failedReasons.length) {
              failedReasons.push(...res.failedReasons);
            }
            if (res.altDocType && Array.isArray(res.altDocSns) && res.altDocSns.length > 0) {
              const altOrders = sortByTime(
                res.altDocSns.filter(sn => !includedSet.has(sn)).map(sn => orderBySn.get(sn)).filter(Boolean)
              );
              if (altOrders.length > 0) {
                nextPending.push({ shopId: task.shopId, orders: altOrders, docType: res.altDocType });
              }
            }
            const failedSet = new Set(res.failedSns || []);
            const missingRetry = sortByTime(
              (res.missingSns || [])
                .filter(sn => !includedSet.has(sn) && !failedSet.has(sn))
                .map(sn => orderBySn.get(sn))
                .filter(Boolean)
            );
            if (missingRetry.length > 0) {
              nextPending.push({ shopId: task.shopId, orders: missingRetry, docType: task.docType });
            }
          } else {
            if (res.error) lastErrorMsg = res.error;
            if (Array.isArray(res.failedReasons) && res.failedReasons.length) {
              failedReasons.push(...res.failedReasons);
            }
            if (res.retryable) {
              const retryOrders = sortByTime(
                (res.missingSns || []).filter(sn => !includedSet.has(sn)).map(sn => orderBySn.get(sn)).filter(Boolean)
              );
              if (retryOrders.length > 0) {
                nextPending.push({ shopId: task.shopId, orders: retryOrders, docType: task.docType });
              }
            }
          }
        }
      }
      pendingTasks = nextPending;
    }

    // Queue any newly fetched multi-order in_process items to be cached individually in background
    for (const ord of missingOrders) {
      if (includedSet.has(ord.orderSn) && shouldCacheOrderLabel(ord)) {
        queueShippingLabelSync(ord);
      }
    }
    firstShopId = firstShopId || Array.from(byShop.keys())[0] || '';
  }

  if (pdfSegments.length === 0) {
    throw new Error(lastErrorMsg || 'Shopee belum mengembalikan file PDF resi.');
  }

  // Sort & group collected PDF pages by SKU only now when building the printable PDF
  const mergedRes = await mergeAndNormalizeLabelPdfs(getSortedBlobs(), docType);
  const mergedBlob = mergedRes.blob;
  const actualPages = mergedRes.pageCount >= 0 ? mergedRes.pageCount : await getPdfPageCount(mergedBlob);
  const printedOrders = skuSortedOrders.filter(o => includedSet.has(o.orderSn));
  const missingOrdersList = skuSortedOrders.filter(o => !includedSet.has(o.orderSn));
  const missingCount = missingOrdersList.length;
  const pageShort = actualPages >= 0 && actualPages < skuSortedOrders.length;

  for (const ord of printedOrders) {
    shippingLabelFailedReasons.delete(ord.orderSn);
    if (workerR2Bound === true && !mixedDocTypeSet.has(ord.orderSn)) r2ReadyLabelMap.set(ord.orderSn, docType);
  }
  if (missingOrdersList.length > 0 && failedReasons.length > 0) {
    const joinedReason = Array.from(new Set(failedReasons)).slice(0, 2).join('; ');
    for (const ord of missingOrdersList) {
      shippingLabelFailedReasons.set(ord.orderSn, joinedReason);
    }
  }
  renderAllFilterChipCounts();
  renderOrdersTable();

  const diagnosticInfo = {
    requestedCount: shopeeOrders.length,
    includedCount: printedOrders.length,
    actualPages,
    missingCount,
    workerIsOld,
    missingSns: missingOrdersList.map(o => o.orderSn),
    failedReasons: Array.from(new Set(failedReasons)).slice(0, 6),
    lastErrorMsg: pageShort && !failedReasons.length ? lastErrorMsg : '',
    fromFirestoreCount: cachedCount,
    oversizedPageCount: mergedRes.oversizedPageCount,
    mixedDocTypeCount: mixedDocTypeSet.size
  };

  if (missingCount > 0 || pageShort || workerIsOld) {
    const shownCount = actualPages >= 0 ? actualPages : printedOrders.length;
    showToast(`PDF berisi ${shownCount}/${shopeeOrders.length} resi.${workerIsOld ? ' Deploy ulang Cloudflare Worker.' : ''}`);
  } else if (mergedRes.oversizedPageCount > 0 || mixedDocTypeSet.size > 0) {
    showToast(`Selesai, tetapi ada ${Math.max(mergedRes.oversizedPageCount, mixedDocTypeSet.size)} resi berukuran A4 dari Shopee.`);
  }
  return {
    blob: mergedBlob,
    shopOrders: printedOrders.length > 0 ? printedOrders : shopeeOrders,
    firstShopId: firstShopId || fallbackShopId,
    missingCount,
    diagnosticInfo
  };
}

function showPrintConfirmModal(targetOrders, flagsToMark, docLabel, openedDocs, diagnosticInfo = null) {
  pendingPrintConfirm = {
    orderIds: targetOrders.map(o => o.id),
    flagsToMark
  };
  const msgEl = document.getElementById('printConfirmMessage');
  if (msgEl) {
    const diag = diagnosticInfo;
    const isIncomplete = diag && (
      diag.missingCount > 0 ||
      (diag.actualPages >= 0 && diag.actualPages < diag.requestedCount) ||
      diag.workerIsOld
    );
    const hasSizeMismatch = diag && (diag.oversizedPageCount > 0 || diag.mixedDocTypeCount > 0);
    let html = `Dokumen PDF <strong>${escHtml(docLabel)}</strong> untuk <strong>${targetOrders.length} pesanan</strong> telah berhasil dimuat dan dibuka di tab baru. Apakah pesanan ini sudah dicetak?`;
    if (isIncomplete) {
      const pageTxt = diag.actualPages >= 0 ? `${diag.actualPages} halaman PDF` : `${diag.includedCount} resi`;
      html += `
        <div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:#FEF3C7;border:1px solid #F59E0B;color:#92400E;font-size:12px;line-height:1.45;">
          <strong>Peringatan: Resi belum lengkap (${escHtml(pageTxt)} dari ${diag.requestedCount} pesanan).</strong>
          ${diag.workerIsOld ? '<div style="margin-top:4px;"><strong>Cloudflare Worker masih versi lama.</strong> Deploy ulang <code>cloudflare/worker.js</code> terbaru ke Cloudflare agar perbaikan batas resi &amp; diagnosa error aktif.</div>' : ''}
          ${diag.missingSns?.length ? `<div style="margin-top:4px;">Order belum masuk (${diag.missingSns.length}): <span class="font-mono">${escHtml(diag.missingSns.slice(0, 8).join(', '))}${diag.missingSns.length > 8 ? ', ...' : ''}</span></div>` : ''}
          ${diag.failedReasons?.length ? `<div style="margin-top:4px;">Alasan Shopee:<br/>${diag.failedReasons.map(r => `• ${escHtml(r)}`).join('<br/>')}</div>` : ''}
          ${!diag.failedReasons?.length && diag.lastErrorMsg ? `<div style="margin-top:4px;">Info: ${escHtml(diag.lastErrorMsg)}</div>` : ''}
        </div>
      `;
    } else if (hasSizeMismatch) {
      const count = Math.max(diag.oversizedPageCount || 0, diag.mixedDocTypeCount || 0);
      html += `
        <div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:#FEF3C7;border:1px solid #F59E0B;color:#92400E;font-size:12px;line-height:1.45;">
          <strong>Catatan ukuran resi:</strong> Terdapat <strong>${count} halaman</strong> berukuran A4 dari Shopee (kemungkinan kurir tersebut hanya mendukung format A4 atau Worker belum di-deploy ulang).
        </div>
      `;
    }
    msgEl.innerHTML = html;
  }
  const unmarkBtn = document.getElementById('printConfirmUnmarkBtn');
  if (unmarkBtn) {
    const hasAnyMark = targetOrders.some(o => o.labelPrinted || o.pickListPrinted || o.invoicePrinted || o.receiptPrinted);
    unmarkBtn.style.display = hasAnyMark ? 'inline-flex' : 'none';
  }
  const fallbackWrap = document.getElementById('printConfirmFallbackLinks');
  if (fallbackWrap) {
    const blockedDocs = openedDocs.filter(d => d.blocked);
    if (blockedDocs.length > 0 || openedDocs.length > 0) {
      fallbackWrap.style.display = 'flex';
      fallbackWrap.innerHTML = `
        <div style="font-size:11.5px;color:var(--text-secondary);font-weight:600;">
          ${blockedDocs.length > 0 ? 'Popup browser terdeteksi diblokir. Klik tautan di bawah untuk membuka PDF:' : 'Tautan PDF Tab Baru:'}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${openedDocs.map(d => `<a href="${d.url}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" style="text-decoration:none;">Buka ${escHtml(d.label)}</a>`).join('')}
        </div>
      `;
    } else {
      fallbackWrap.style.display = 'none';
      fallbackWrap.innerHTML = '';
    }
  }
  openModal('printConfirmModal');
}

async function printOrders(list, mode) {
  if (!list.length) {
    showToast('Pilih minimal 1 pesanan untuk dicetak.');
    return;
  }
  beginGlobalLoad();

  cleanupActivePrintUrls();
  const shopeeOrders = list.filter(o => String(o.id || '').startsWith('shopee_') || Boolean(o.shopId));
  const manualOrders = list.filter(o => !(String(o.id || '').startsWith('shopee_') || Boolean(o.shopId)));

  // Open target tab(s) synchronously BEFORE any async fetch to avoid popup blockers
  const tabPrimary = openLoadingPdfTab('Memuat Dokumen PDF...');
  const tabSecondary = mode === 'both' ? openLoadingPdfTab('Memuat Summary List SKU...') : null;

  const openedDocs = [];
  let printedTargetOrders = list;
  let flagsToMark = {};
  let docLabel = 'Dokumen PDF';
  let diagnosticInfo = null;

  try {
    if (mode === 'label') {
      docLabel = 'Shipping Label (Resi)';
      flagsToMark = { labelPrinted: true };
      let blob = null;
      if (shopeeOrders.length > 0) {
        const pdfRes = await fetchShopeeOfficialLabelPdf(shopeeOrders, tabPrimary);
        if (!pdfRes) {
          if (tabPrimary && !tabPrimary.closed) tabPrimary.close();
          return;
        }
        blob = pdfRes.blob;
        printedTargetOrders = pdfRes.shopOrders;
        diagnosticInfo = pdfRes.diagnosticInfo || null;
      } else {
        blob = generateManualLabelPdfBlob(manualOrders);
        printedTargetOrders = manualOrders;
      }
      const url = URL.createObjectURL(blob);
      activePrintBlobUrls.push(url);
      if (tabPrimary && !tabPrimary.closed) {
        tabPrimary.location.replace(url);
        openedDocs.push({ label: 'PDF Resi', url, blocked: false });
      } else {
        openedDocs.push({ label: 'PDF Resi', url, blocked: true });
      }
    } else if (mode === 'picklist') {
      docLabel = 'Summary List SKU';
      flagsToMark = { pickListPrinted: true };
      const blob = generateSummaryListPdfBlob(list);
      const url = URL.createObjectURL(blob);
      activePrintBlobUrls.push(url);
      if (tabPrimary && !tabPrimary.closed) {
        tabPrimary.location.replace(url);
        openedDocs.push({ label: 'PDF Summary List', url, blocked: false });
      } else {
        openedDocs.push({ label: 'PDF Summary List', url, blocked: true });
      }
    } else if (mode === 'both') {
      docLabel = 'Resi & Summary List SKU';
      flagsToMark = { labelPrinted: true, pickListPrinted: true };

      if (shopeeOrders.length > 0) {
        const pdfRes = await fetchShopeeOfficialLabelPdf(shopeeOrders, tabPrimary);
        if (!pdfRes) {
          if (tabPrimary && !tabPrimary.closed) tabPrimary.close();
          if (tabSecondary && !tabSecondary.closed) tabSecondary.close();
          return;
        }
        printedTargetOrders = pdfRes.shopOrders;
        diagnosticInfo = pdfRes.diagnosticInfo || null;
        const labelUrl = URL.createObjectURL(pdfRes.blob);
        const pickBlob = generateSummaryListPdfBlob(pdfRes.shopOrders);
        const pickUrl = URL.createObjectURL(pickBlob);
        activePrintBlobUrls.push(labelUrl, pickUrl);

        if (tabPrimary && !tabPrimary.closed) {
          tabPrimary.location.replace(labelUrl);
          openedDocs.push({ label: 'PDF Resi Shopee', url: labelUrl, blocked: false });
        } else {
          openedDocs.push({ label: 'PDF Resi Shopee', url: labelUrl, blocked: true });
        }
        if (tabSecondary && !tabSecondary.closed) {
          tabSecondary.location.replace(pickUrl);
          openedDocs.push({ label: 'PDF Summary List SKU', url: pickUrl, blocked: false });
        } else {
          openedDocs.push({ label: 'PDF Summary List SKU', url: pickUrl, blocked: true });
        }
      } else {
        const labelBlob = generateManualLabelPdfBlob(manualOrders);
        const pickBlob = generateSummaryListPdfBlob(manualOrders);
        const labelUrl = URL.createObjectURL(labelBlob);
        const pickUrl = URL.createObjectURL(pickBlob);
        activePrintBlobUrls.push(labelUrl, pickUrl);
        if (tabPrimary && !tabPrimary.closed) {
          tabPrimary.location.replace(labelUrl);
          openedDocs.push({ label: 'PDF Resi', url: labelUrl, blocked: false });
        } else {
          openedDocs.push({ label: 'PDF Resi', url: labelUrl, blocked: true });
        }
        if (tabSecondary && !tabSecondary.closed) {
          tabSecondary.location.replace(pickUrl);
          openedDocs.push({ label: 'PDF Summary List SKU', url: pickUrl, blocked: false });
        } else {
          openedDocs.push({ label: 'PDF Summary List SKU', url: pickUrl, blocked: true });
        }
      }
    } else if (mode === 'invoice' || mode === 'receipt') {
      docLabel = mode === 'invoice' ? 'Invoice Pesanan' : 'Delivery Receipt';
      flagsToMark = mode === 'invoice' ? { invoicePrinted: true } : { receiptPrinted: true };
      const blob = generateInvoiceOrReceiptPdfBlob(list, mode);
      const url = URL.createObjectURL(blob);
      activePrintBlobUrls.push(url);
      if (tabPrimary && !tabPrimary.closed) {
        tabPrimary.location.replace(url);
        openedDocs.push({ label: `PDF ${docLabel}`, url, blocked: false });
      } else {
        openedDocs.push({ label: `PDF ${docLabel}`, url, blocked: true });
      }
    }

    showPrintConfirmModal(printedTargetOrders, flagsToMark, docLabel, openedDocs, diagnosticInfo);
  } catch (err) {
    if (tabPrimary && !tabPrimary.closed) tabPrimary.close();
    if (tabSecondary && !tabSecondary.closed) tabSecondary.close();
    showToast(`Gagal memuat dokumen PDF: ${err.message}`);
  } finally {
    endGlobalLoad();
  }
}

// --- Modals (Stacked + Background Scroll Lock + Back Button Support) ---
function syncModalOverlayState() {
  const hasOpen = modalStack.length > 0;
  document.body?.classList.toggle('modal-open', hasOpen);
}

function openModal(id, opts = {}) {
  const el = document.getElementById(id);
  if (!el) return;
  const existingIdx = modalStack.indexOf(id);
  if (existingIdx >= 0) modalStack.splice(existingIdx, 1);
  modalStack.push(id);
  el.style.zIndex = String(85 + modalStack.length * 5);
  el.classList.add('open');
  syncModalOverlayState();
  if (!opts.skipHistory) {
    try {
      window.history.pushState({ __nsModal: id, depth: modalStack.length, module: activeModule, settingPanel: activeSettingPanel }, '');
    } catch {}
  }
}

function closeModal(id, opts = {}) {
  const el = document.getElementById(id);
  if (el) {
    el.classList.remove('open');
    el.style.zIndex = '';
  }
  const idx = modalStack.lastIndexOf(id);
  if (idx >= 0) modalStack.splice(idx, 1);
  if (id === 'printConfirmModal') pendingPrintConfirm = null;
  syncModalOverlayState();
}

function dismissModalAsBack(id) {
  if (window.history.state?.__nsModal === id && modalStack[modalStack.length - 1] === id) {
    try {
      window.history.back();
      return;
    } catch {}
  }
  closeModal(id, { skipHistory: true });
}

function closeTopModalFromPopstate() {
  if (!modalStack.length) return false;
  const topId = modalStack[modalStack.length - 1];
  closeModal(topId, { fromPopstate: true });
  return true;
}

function closeAllDropdowns() {
  document.querySelectorAll('.dropdown-menu.open').forEach(m => m.classList.remove('open'));
  document.querySelectorAll('.time-basis-menu.open').forEach(m => m.classList.remove('open'));
  const tBtn = document.getElementById('timeBasisBtn');
  if (tBtn) tBtn.setAttribute('aria-expanded', 'false');
  document.querySelectorAll('td.col-sticky-op.menu-open').forEach(td => td.classList.remove('menu-open'));
}

function openOrderDetailModal(id) {
  const ord = state.orders.find(o => o.id === id);
  if (!ord) return;
  const imgLookup = buildProductImageLookup();
  const enrichedItems = enrichOrderItemImages(ord.items || [], imgLookup);
  const titleEl = document.getElementById('detailModalTitle');
  if (titleEl) titleEl.textContent = `Detail Pesanan ${ord.internalNo}`;
  const bodyEl = document.getElementById('detailModalBody');
  if (!bodyEl) return;
  bodyEl.innerHTML = `
    <div style="display:grid;gap:10px;font-size:12.5px;">
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;background:#F9FAFB;padding:10px 12px;border-radius:6px;border:1px solid var(--border);">
        <div><span style="color:var(--text-muted);">No. Marketplace:</span><br/><strong class="font-mono">${escHtml(ord.orderSn)}</strong></div>
        <div><span style="color:var(--text-muted);">Toko:</span><br/><strong>${escHtml(ord.storeName)} (${escHtml(ord.marketplace)})</strong></div>
        <div><span style="color:var(--text-muted);">Status:</span><br/><strong>${escHtml(ord.status)}</strong></div>
        <div><span style="color:var(--text-muted);">Pembayaran:</span><br/><strong>${escHtml(ord.paymentMethod)}</strong></div>
        <div><span style="color:var(--text-muted);">Waktu Order:</span><br/><span>${escHtml(ord.createdAt)}</span></div>
        <div><span style="color:var(--text-muted);">Status Bayar:</span><br/><span>${escHtml(ord.paidAt)}</span></div>
        <div><span style="color:var(--text-muted);">Expired / Batas Kirim:</span><br/>${(() => {
          const exp = getOrderExpireMeta(ord);
          if (!exp) return `<span>${escHtml(ord.expireNote || '-')}</span>`;
          const st = exp.isOverdue
            ? 'color:#B91C1C;font-weight:700;'
            : (exp.isSoon ? 'color:#B45309;font-weight:700;' : 'color:var(--text-main);font-weight:600;');
          return `<span style="${st}">${exp.isOverdue ? 'Lewat Batas · ' : ''}${escHtml(exp.text)}</span>`;
        })()}</div>
      </div>
      <div><strong>Pembeli &amp; Penerima:</strong> ${escHtml(ord.buyerUsername || '-')} · ${escHtml(ord.recipientMasked || '-')}</div>
      <div><strong>Alamat Pengiriman:</strong> ${escHtml(ord.address || '-')}</div>
      <div><strong>Kurir &amp; Metode:</strong> ${escHtml(ord.courier)} · ${escHtml(ord.shippingMethod || 'Belum Diatur')} · Resi: <span class="font-mono">${escHtml(ord.trackingNumber || '-')}</span></div>
      <div><strong>Status Cetak:</strong> ${renderPrintIcons(ord)}</div>
      <div><strong>Catatan Pembeli / Pesanan:</strong> ${ord.buyerNote ? `<span style="background:#FEF3C7;color:#92400E;border:1px solid #FDE68A;border-radius:4px;padding:2px 6px;font-weight:600;">${escHtml(ord.buyerNote)}</span>` : escHtml(ord.note || '-')}</div>
      ${ord.buyerNote && ord.sellerNote && ord.sellerNote !== ord.buyerNote ? `<div><strong>Catatan Toko:</strong> ${escHtml(ord.sellerNote)}</div>` : ''}
      <div style="border-top:1px solid var(--border);padding-top:10px;">
        <strong>Daftar Produk (${enrichedItems.length} Item):</strong>
        <div style="display:grid;gap:8px;margin-top:8px;">
          ${enrichedItems.map(i => `
            <div style="display:flex;align-items:center;gap:10px;padding:8px;border:1px solid var(--border);border-radius:6px;">
              ${i.imageUrl
                ? `<img src="${escHtml(i.imageUrl)}" alt="${escHtml(i.name)}" style="width:44px;height:44px;object-fit:cover;border-radius:4px;border:1px solid var(--border);" />`
                : `<div class="item-thumb" style="width:44px;height:44px;"><span class="item-thumb-fallback">${escHtml((i.sku || 'SKU').slice(0, 4))}</span></div>`}
              <div style="flex:1;min-width:0;">
                <div style="font-weight:600;color:var(--text-main);">${escHtml(i.name)}</div>
                <div class="font-mono" style="font-size:11px;color:var(--text-muted);">${escHtml(i.sku)} · ${escHtml(i.variation || '-')}</div>
              </div>
              <div style="text-align:right;white-space:nowrap;">
                <div style="font-weight:600;">x${i.qty}</div>
                <div style="font-size:11.5px;color:var(--text-secondary);">${formatIDR(Number(i.qty || 1) * Number(i.unitPrice || 0))}</div>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;padding-top:6px;border-top:1px solid var(--border);font-weight:700;font-size:14px;">
        <span>Total Nilai Pesanan</span>
        <span>${formatIDR(getOrderTotal(ord))} (${escHtml(ord.paymentMethod)})</span>
      </div>
    </div>
  `;
  const footEl = document.getElementById('detailModalFoot');
  if (footEl) {
    const hasPrintMark = Boolean(ord.labelPrinted || ord.pickListPrinted || ord.invoicePrinted || ord.receiptPrinted);
    footEl.innerHTML = `
      ${(ord.status === 'cancel' && ord.cancelPending) ? `<button type="button" class="btn btn-primary btn-sm" id="detailAcceptCancelBtn">Accept Request</button><button type="button" class="btn btn-danger btn-sm" id="detailRefuseCancelBtn">Refuse Request</button>` : ''}
      ${ord.status === 'to_pickup' ? `<button type="button" class="btn btn-secondary btn-sm" id="detailReturnInProcBtn">Kembalikan ke In-Process</button>` : ''}
      ${ord.status === 'in_process' ? `<button type="button" class="btn btn-secondary btn-sm" id="detailShipToPickupBtn">Pindah ke To Pickup</button>` : ''}
      <button type="button" class="btn btn-secondary btn-sm" id="detailPrintLabelBtn">Cetak Resi</button>
      <button type="button" class="btn btn-secondary btn-sm" id="detailPrintPickBtn">Cetak Summary List</button>
      <button type="button" class="btn btn-secondary btn-sm" id="detailPrintInvBtn">Cetak Invoice</button>
      ${hasPrintMark ? `<button type="button" class="btn btn-danger btn-sm" id="detailUnmarkPrintBtn">Unmark Cetak</button>` : ''}
      <button type="button" class="btn btn-primary btn-sm" data-close-modal="detailModal">Tutup</button>
    `;
    footEl.querySelector('#detailAcceptCancelBtn')?.addEventListener('click', async (e) => {
      await handlePrimaryToolbarAction('accept-cancel', [ord], e.currentTarget);
      closeModal('detailModal');
    });
    footEl.querySelector('#detailRefuseCancelBtn')?.addEventListener('click', async (e) => {
      await handlePrimaryToolbarAction('refuse-cancel', [ord], e.currentTarget);
      closeModal('detailModal');
    });
    footEl.querySelector('#detailReturnInProcBtn')?.addEventListener('click', async () => {
      moveOrderBackToInProcess(ord);
      if (ord.orderSn) await syncToPickupToWorker({ remove: [ord.orderSn] });
      await persistOrderToFirestore(ord, 'status');
      saveLocalState();
      renderAll();
      closeModal('detailModal');
      showToast(`${ord.internalNo} dikembalikan ke In-Process Orders.`);
    });
    footEl.querySelector('#detailShipToPickupBtn')?.addEventListener('click', async () => {
      await handleSingleRowAction('ship', ord.id);
      closeModal('detailModal');
    });
    footEl.querySelector('#detailPrintLabelBtn')?.addEventListener('click', () => { closeModal('detailModal'); printOrders([ord], 'label'); });
    footEl.querySelector('#detailPrintPickBtn')?.addEventListener('click', () => { closeModal('detailModal'); printOrders([ord], 'picklist'); });
    footEl.querySelector('#detailPrintInvBtn')?.addEventListener('click', () => { closeModal('detailModal'); printOrders([ord], 'invoice'); });
    footEl.querySelector('#detailUnmarkPrintBtn')?.addEventListener('click', async () => {
      await unmarkOrderPrint([ord], 'all');
      closeModal('detailModal');
    });
    footEl.querySelector('[data-close-modal="detailModal"]')?.addEventListener('click', () => closeModal('detailModal'));
  }
  openModal('detailModal');
}

const SHOPEE_STATUS_MAP = {
  UNPAID: 'unpaid',
  READY_TO_SHIP: 'new',
  PROCESSED: 'in_process',
  RETRY_SHIP: 'to_pickup',
  SHIPPED: 'shipped',
  TO_CONFIRM_RECEIVE: 'shipped',
  COMPLETED: 'completed',
  IN_CANCEL: 'cancel',
  CANCELLED: 'cancel',
  TO_RETURN: 'retur',
  INVOICE_PENDING: 'platform_processing'
};

function cleanText(val, fallback = '') {
  const s = val === undefined || val === null ? fallback : String(val);
  return s.replace(/[<>]/g, '').trim();
}

const JAKARTA_ORDER_DTF = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jakarta',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

function normalizeEpochMs(raw) {
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw === 'number' || /^\d+(\.\d+)?$/.test(String(raw).trim())) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n >= 1e17) return Math.floor(n / 1e6);
    if (n >= 1e14) return Math.floor(n / 1e3);
    if (n >= 1e11) return Math.floor(n);
    return Math.floor(n * 1000);
  }
  const parsed = Date.parse(String(raw).trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function orderHasBuyerNote(ord) {
  if (!ord) return false;
  if (typeof ord.buyerNote === 'string') return Boolean(ord.buyerNote.trim());
  return Boolean(String(ord.note || '').trim());
}

function fmtShopeeTs(sec) {
  const ms = sec ? normalizeEpochMs(sec) : Date.now();
  const safeDate = new Date(ms || Date.now());
  const parts = {};
  for (const p of JAKARTA_ORDER_DTF.formatToParts(safeDate)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const hr = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.day}-${parts.month}-${parts.year} | ${hr}:${parts.minute} WIB`;
}

function getOrderExpireMeta(ord) {
  if (!ord) return null;
  let expMs = Number(ord.expireTs || ord.autoCancelTs || 0);
  if (expMs > 0) expMs = normalizeEpochMs(expMs);
  if (!expMs && ord.expireNote) {
    const parsed = parseOrderTimeMs(ord.expireNote, 0);
    if (parsed > 0) expMs = parsed;
  }
  if (!expMs || !Number.isFinite(expMs)) return null;
  const isActive = ['unpaid', 'new', 'in_process', 'to_pickup'].includes(ord.status);
  const diffMs = expMs - Date.now();
  return {
    expMs,
    text: fmtShopeeTs(expMs),
    isActive,
    isOverdue: isActive && diffMs < 0,
    isSoon: isActive && diffMs >= 0 && diffMs <= 24 * 3600 * 1000
  };
}

let isSyncingWorker = false;
let workerAutoSyncTimer = null;
let workerVisibilityBound = false;
let workerAutoSyncActive = false;

let lastVisibilitySyncAt = 0;

function scheduleNextWorkerSync(delayMs = 15000) {
  if (workerAutoSyncTimer) {
    clearTimeout(workerAutoSyncTimer);
    workerAutoSyncTimer = null;
  }
  if (!workerAutoSyncActive || !getEffectiveWorkerUrl() || document.visibilityState !== 'visible') return;
  workerAutoSyncTimer = setTimeout(() => {
    if (workerAutoSyncActive && currentUser && getEffectiveWorkerUrl() && document.visibilityState === 'visible') {
      syncFromCloudflareWorker(true);
    }
  }, delayMs);
}

function startWorkerAutoSync() {
  stopWorkerAutoSync();
  if (!getEffectiveWorkerUrl()) return;
  workerAutoSyncActive = true;
  if (!workerVisibilityBound) {
    workerVisibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') {
        if (workerAutoSyncTimer) {
          clearTimeout(workerAutoSyncTimer);
          workerAutoSyncTimer = null;
        }
        return;
      }
      if (currentUser && getEffectiveWorkerUrl()) {
        const now = Date.now();
        if (now - lastVisibilitySyncAt > 10000) {
          lastVisibilitySyncAt = now;
          if ((activeModule === 'setting' && activeSettingPanel === 'stores') || document.getElementById('connectShopeeModal')?.classList.contains('open')) {
            fetchConnectedShops(true, true);
          }
          // Fast live order sync via Cloudflare Worker (0 Firestore cost)
          syncFromCloudflareWorker(true);
          // Throttled print-status sync from Firestore (at most every 3 min)
          loadOrderMetaFromFirestore(currentUser, false);
        } else {
          scheduleNextWorkerSync(15000);
        }
      }
    });
  }
  scheduleNextWorkerSync(15000);
}

async function syncAutoArrangeToWorker() {
  const cfBase = getEffectiveWorkerUrl();
  if (!cfBase) return;
  try {
    await fetch(`${cfBase}/api/shopee/auto-arrange-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: Boolean(state.automation?.autoArrangeEnabled ?? true),
        defaultMethod: state.automation?.defaultMethod === 'dropoff' ? 'dropoff' : 'pickup',
        pickupDatePref: state.automation?.pickupDatePref === 'nearest' ? 'nearest' : 'farthest',
        pickupTimePref: state.automation?.pickupTimePref === 'nearest' ? 'nearest' : 'farthest'
      })
    });
  } catch {}
}

function stopWorkerAutoSync() {
  workerAutoSyncActive = false;
  if (workerAutoSyncTimer) {
    clearTimeout(workerAutoSyncTimer);
    workerAutoSyncTimer = null;
  }
}

function upsertAuthorizedStore(storeObj) {
  if (!storeObj?.shop_id) return;
  const list = Array.isArray(state.authorizedStores) ? state.authorizedStores : [];
  const sid = String(storeObj.shop_id);
  const idx = list.findIndex(s => String(s.shop_id) === sid);
  const existing = idx >= 0 ? list[idx] : null;
  const incomingName = cleanText(storeObj.shop_name || '');
  const resolvedName = (incomingName && !isPlaceholderShopName(incomingName, sid))
    ? incomingName
    : (existing && !isPlaceholderShopName(existing.shop_name, sid) ? existing.shop_name : (incomingName || `Shopee #${sid}`));
  const normalized = {
    marketplace: storeObj.marketplace || existing?.marketplace || 'Shopee',
    shop_id: sid,
    shop_name: resolvedName,
    region: cleanText(storeObj.region || existing?.region || 'ID') || 'ID',
    status: storeObj.status || existing?.status || 'Connected',
    saved_at: storeObj.saved_at || existing?.saved_at || new Date().toISOString()
  };
  if (idx >= 0) list[idx] = { ...existing, ...normalized };
  else list.push(normalized);
  state.authorizedStores = list;
}

function applyResolvedStoreNamesToOrders() {
  const storeMap = new Map();
  for (const st of (state.authorizedStores || [])) {
    if (st.shop_id && st.shop_name && !isPlaceholderShopName(st.shop_name, st.shop_id)) {
      storeMap.set(String(st.shop_id), st.shop_name);
    }
  }
  if (!storeMap.size) return false;
  let updated = false;
  for (const ord of state.orders) {
    const sid = cleanText(ord.shopId || '');
    if (sid && storeMap.has(sid)) {
      const targetLabel = `${ord.marketplace || 'Shopee'}: ${storeMap.get(sid)}`;
      if (ord.storeName !== targetLabel && isPlaceholderShopName(ord.storeName, sid)) {
        ord.storeName = targetLabel;
        updated = true;
      }
    }
  }
  return updated;
}

async function fetchConnectedShops(silent = false, forceRefresh = false) {
  const cfBase = getEffectiveWorkerUrl();
  const uid = currentUser?.uid;
  if (!cfBase || !uid) return [];
  try {
    const qs = `uid=${encodeURIComponent(uid)}${forceRefresh ? '&refresh=1' : ''}`;
    const resp = await fetch(`${cfBase}/api/shopee/shops?${qs}`);
    if (!resp.ok) {
      ensureStoresFromOrders();
      return state.authorizedStores || [];
    }
    const data = await safeJson(resp);
    if (Array.isArray(data.shops)) {
      const prevStoresSig = JSON.stringify((state.authorizedStores || []).map(s => `${s.shop_id}:${s.shop_name}:${s.status}`));
      const prevShopId = String(state.shopeeConfig?.shopId || '');
      for (const s of data.shops) {
        upsertAuthorizedStore({
          marketplace: s.marketplace || 'Shopee',
          shop_id: String(s.shop_id),
          shop_name: cleanText(s.shop_name || `Shopee #${s.shop_id}`),
          region: cleanText(s.region || 'ID') || 'ID',
          status: s.status || 'Connected',
          saved_at: s.saved_at || ''
        });
      }
      ensureStoresFromOrders();
      applyResolvedStoreNamesToOrders();
      if (state.authorizedStores.length > 0 && !state.shopeeConfig.shopId) {
        state.shopeeConfig.shopId = state.authorizedStores[0].shop_id;
        localStorage.setItem(`nextseller_shopee_shop_id_${uid}`, state.shopeeConfig.shopId);
      }
      saveLocalState();
      const nextStoresSig = JSON.stringify((state.authorizedStores || []).map(s => `${s.shop_id}:${s.shop_name}:${s.status}`));
      if (!silent || nextStoresSig !== prevStoresSig || String(state.shopeeConfig?.shopId || '') !== prevShopId) {
        await persistAutomationToFirestore();
      }
      renderIntegrationPage();
      fillSettingPageForm();
      renderAll();
      if (!silent) showToast(`${state.authorizedStores.length} toko terhubung disinkronkan.`);
    }
    return state.authorizedStores || [];
  } catch {
    ensureStoresFromOrders();
    return state.authorizedStores || [];
  }
}

async function syncFromCloudflareWorker(silent = false) {
  if (isSyncingWorker) return;
  const cfBase = getEffectiveWorkerUrl();
  if (!cfBase) {
    if (!silent) {
      showToast('Silakan hubungkan toko marketplace di Setting > Integrasi Marketplace terlebih dahulu.');
      switchModule('setting', true, 'stores');
    }
    return;
  }

  isSyncingWorker = true;
  const bannerBtn = document.getElementById('bannerSyncWorkerBtn');
  const homeSyncBtn = document.getElementById('homeSyncBtn');
  const settingSyncBtn = document.getElementById('settingSyncOrdersBtn');
  const mobileSyncSvg = document.querySelector('#mobileHomeSyncIconBtn svg');
  const mobileMineSvg = document.querySelector('#mobileMineSyncBtn svg');
  if (!silent) {
    beginGlobalLoad();
    if (bannerBtn) { bannerBtn.disabled = true; bannerBtn.classList.add('is-loading'); bannerBtn.textContent = 'Menyinkronkan...'; }
    if (homeSyncBtn) { homeSyncBtn.disabled = true; homeSyncBtn.classList.add('is-loading'); homeSyncBtn.textContent = 'Menyinkronkan...'; }
    if (settingSyncBtn) { settingSyncBtn.disabled = true; settingSyncBtn.classList.add('is-loading'); settingSyncBtn.textContent = 'Menyinkronkan...'; }
    if (mobileSyncSvg) mobileSyncSvg.classList.add('spin-icon');
    if (mobileMineSvg) mobileMineSvg.classList.add('spin-icon');
  }

  try {
    const uid = currentUser ? currentUser.uid : null;
    if (!uid) return;
    ensureStoresFromOrders();
    let ownedShops = (state.authorizedStores || []).map(s => String(s.shop_id)).filter(Boolean);
    if (!ownedShops.length) {
      await fetchConnectedShops(true, false);
      ownedShops = (state.authorizedStores || []).map(s => String(s.shop_id)).filter(Boolean);
    }
    const targetShopId = state.shopeeConfig?.shopId || ownedShops[0] || '';
    if (!targetShopId) {
      if (!silent) {
        showToast('Belum ada toko Shopee terhubung pada akun ini. Klik + Add New Store di Setting > Integrasi Marketplace.');
      }
      return;
    }

    const lastProdSyncMs = Number(localStorage.getItem(`nextseller_last_prod_sync_${uid}`) || 0);
    const shouldFetchProducts = state.products.length === 0 || (!silent && (Date.now() - lastProdSyncMs) > 10 * 60 * 1000);

    // Kick off non-blocking product catalog fetch in parallel only when needed
    let productsPromise = null;
    if (shouldFetchProducts) {
      const prodQp = targetShopId ? `?shop_id=${encodeURIComponent(targetShopId)}` : '';
      productsPromise = fetch(`${cfBase}/api/shopee/products${prodQp}`)
        .then(r => safeJson(r))
        .catch(() => null);
    }

    const knownTrackedByShop = {};
    for (const o of (state.orders || [])) {
      if (o.trackingNumber && o.orderSn) {
        const sid = String(o.shopId || targetShopId || '').trim();
        if (!sid) continue;
        if (!knownTrackedByShop[sid]) knownTrackedByShop[sid] = [];
        if (knownTrackedByShop[sid].length < 1000) knownTrackedByShop[sid].push(o.orderSn);
      }
    }

    const shopTargets = Array.from(new Set(
      (state.authorizedStores || [])
        .filter(s => {
          const m = String(s?.marketplace || 'Shopee').toLowerCase();
          return !m || m === 'shopee';
        })
        .map(s => String(s?.shop_id || '').trim())
        .filter(Boolean)
    ));
    if (!shopTargets.length && targetShopId) {
      shopTargets.push(String(targetShopId).trim());
    }

    const reconcileKey = `nextseller_reconcile_v5_${uid}`;
    const needsReconcile = !localStorage.getItem(reconcileKey);
    const isInitialEmpty = state.orders.length === 0;
    const globalLastSyncSec = isInitialEmpty ? 0 : (Number(localStorage.getItem(`nextseller_last_sync_sec_${uid}`) || 0) || 0);

    const activeByShop = {};
    const verifyByShop = {};
    for (const o of (state.orders || [])) {
      if (!String(o.id || '').startsWith('shopee_') || !o.orderSn) continue;
      const sid = String(o.shopId || targetShopId || '').trim();
      if (!sid) continue;
      if (['new', 'in_process', 'to_pickup'].includes(o.status)) {
        if (!activeByShop[sid]) activeByShop[sid] = [];
        if (activeByShop[sid].length < 350) activeByShop[sid].push(o.orderSn);
      }
      if (
        ['new', 'in_process', 'to_pickup', 'shipped', 'platform_processing', 'retur'].includes(o.status) ||
        (o.status === 'cancel' && (o.cancelPending || Number(o.createdTs || 0) >= (Date.now() - 15 * 86400 * 1000)))
      ) {
        if (!verifyByShop[sid]) verifyByShop[sid] = [];
        if (verifyByShop[sid].length < 150) verifyByShop[sid].push(o.orderSn);
      }
    }

    const shopSyncMap = new Map();
    const mergedConnectedShops = new Set();
    const mergedOrders = [];
    const mergedEvents = [];
    const mergedErrors = [];
    const mergedAutoPackResults = [];
    const mergedToPickupSns = new Set();
    let anyWorkerToPickup = false;
    let mergedToPickupUpdatedAt = '';
    let workerNeedsRedeploy = false;
    let allIncremental = shopTargets.length > 0;
    let anyCachedFromWorker = false;
    let maxLastSyncSec = 0;

    // Fetch each connected Shopee store separately so every store gets its own full Cloudflare Worker subrequest budget
    for (let i = 0; i < shopTargets.length; i += 3) {
      const batch = shopTargets.slice(i, i + 3);
      const batchResults = await Promise.all(batch.map(async (sid, bIdx) => {
        const isFirstCall = i === 0 && bIdx === 0;
        const hasLocalForShop = (state.orders || []).some(
          o => String(o.id || '').startsWith('shopee_') && String(o.shopId || '').trim() === sid
        );
        const rawShopLastSync = Number(localStorage.getItem(`nextseller_last_sync_sec_${uid}_${sid}`) || 0) || 0;
        const shopLastSyncSec = hasLocalForShop ? (rawShopLastSync || globalLastSyncSec) : 0;
        const shopForceFull = !silent || isInitialEmpty || !hasLocalForShop || needsReconcile || shopLastSyncSec <= 0;
        const shopEffectiveSince = shopForceFull ? 0 : shopLastSyncSec;
        const shopActive = activeByShop[sid] ? { [sid]: activeByShop[sid] } : {};
        const shopVerify = (shopForceFull && verifyByShop[sid]) ? { [sid]: verifyByShop[sid] } : {};
        try {
          const resp = await fetch(`${cfBase}/api/shopee/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              shop_id: sid,
              auto_pack: Boolean(state.automation?.autoArrangeEnabled),
              days: shopForceFull ? 60 : 15,
              full: shopForceFull,
              include_events: !silent && isFirstCall,
              since: shopEffectiveSince,
              skip_tracking: knownTrackedByShop[sid] || [],
              ...(Object.keys(shopActive).length ? { active_sns: shopActive } : {}),
              ...(Object.keys(shopVerify).length ? { verify_sns: shopVerify } : {})
            })
          });
          const sData = await safeJson(resp);
          if (!Array.isArray(sData.orders) && (sData.service === 'NextSeller Shopee Worker' || sData.service === 'SellerHub Shopee Worker')) {
            return { sid, shopForceFull, needsRedeploy: true, ok: true, sData: { ok: true, connected_shops: [], orders: [], events: [], errors: [] } };
          }
          if (!resp.ok || sData.error) {
            return {
              sid,
              shopForceFull,
              ok: false,
              sData: { ok: false, connected_shops: [sid], orders: [], events: [], errors: [{ shop_id: sid, step: 'http_error', error: sData.error || `HTTP ${resp.status}`, message: sData.message || sData.error || `HTTP ${resp.status}` }] }
            };
          }
          return { sid, shopForceFull, ok: true, sData };
        } catch (err) {
          return {
            sid,
            shopForceFull,
            ok: false,
            sData: { ok: false, connected_shops: [sid], orders: [], events: [], errors: [{ shop_id: sid, step: 'client_fetch', error: err?.message || 'fetch_failed', message: err?.message || 'Gagal menghubungi Worker' }] }
          };
        }
      }));

      for (const r of batchResults) {
        const sData = r.sData || {};
        if (r.needsRedeploy) workerNeedsRedeploy = true;
        const sErrs = Array.isArray(sData.errors) ? sData.errors : [];
        const sHasFatalErr = !r.ok || sErrs.some(e => e.step !== 'auto_pack');
        const sOrders = Array.isArray(sData.orders) ? sData.orders : [];
        const sSns = new Set();
        for (const so of sOrders) {
          const sn = cleanText(so.order_sn);
          if (sn) sSns.add(sn);
          mergedOrders.push(so);
        }
        for (const csid of (Array.isArray(sData.connected_shops) ? sData.connected_shops : [])) {
          if (csid) mergedConnectedShops.add(String(csid));
        }
        if (r.ok && !sHasFatalErr) mergedConnectedShops.add(r.sid);
        if (Array.isArray(sData.events)) {
          for (const ev of sData.events) mergedEvents.push(ev);
        }
        if (Array.isArray(sData.auto_pack_results)) {
          for (const pr of sData.auto_pack_results) mergedAutoPackResults.push(pr);
        }
        for (const e of sErrs) {
          mergedErrors.push({ shop_id: r.sid, ...e });
        }
        if (Array.isArray(sData.to_pickup_sns)) {
          anyWorkerToPickup = true;
          for (const sn of sData.to_pickup_sns) {
            const cleanSn = String(sn || '').trim();
            if (cleanSn) mergedToPickupSns.add(cleanSn);
          }
          if (sData.to_pickup_updated_at && String(sData.to_pickup_updated_at) > mergedToPickupUpdatedAt) {
            mergedToPickupUpdatedAt = String(sData.to_pickup_updated_at);
          }
        }
        if (!sData.incremental) allIncremental = false;
        if (sData.cached_from_worker) anyCachedFromWorker = true;
        const sLastSync = Number(sData.last_sync_sec || 0) || 0;
        if (sLastSync > maxLastSyncSec) maxLastSyncSec = sLastSync;
        shopSyncMap.set(r.sid, {
          ok: r.ok,
          fullSync: r.shopForceFull,
          incremental: Boolean(sData.incremental),
          hasFatalErr: sHasFatalErr,
          ordersCount: sOrders.length,
          lastSyncSec: sLastSync,
          orderSns: sSns
        });
      }
    }

    let data = {
      ok: true,
      incremental: allIncremental,
      cached_from_worker: anyCachedFromWorker,
      last_sync_sec: maxLastSyncSec,
      connected_shops: Array.from(mergedConnectedShops),
      orders: mergedOrders,
      events: mergedEvents,
      auto_pack_results: mergedAutoPackResults,
      errors: mergedErrors,
      ...(anyWorkerToPickup ? { to_pickup_sns: Array.from(mergedToPickupSns), to_pickup_updated_at: mergedToPickupUpdatedAt } : {})
    };

    if (workerNeedsRedeploy && !mergedEvents.length) {
      const evResp = await fetch(`${cfBase}/api/shopee/events`).catch(() => null);
      const evJson = evResp ? await safeJson(evResp) : {};
      data.events = evJson.events || [];
    }

    const hasFatalSyncErr = Array.isArray(data.errors) && data.errors.some(e => e.step !== 'auto_pack');
    const allShopsSucceeded = shopTargets.length > 0 && shopTargets.every(sid => {
      const st = shopSyncMap.get(sid);
      return st && st.ok && !st.hasFatalErr;
    });

    const connectedShops = Array.isArray(data.connected_shops) ? data.connected_shops : [];
    if (connectedShops.length && !state.shopeeConfig.shopId) {
      state.shopeeConfig.shopId = String(connectedShops[0]);
      localStorage.setItem(`nextseller_shopee_shop_id_${uid}`, state.shopeeConfig.shopId);
    }
    for (const csid of connectedShops) {
      upsertAuthorizedStore({ marketplace: 'Shopee', shop_id: String(csid), status: 'Connected' });
    }

    const realOrders = Array.isArray(data.orders) ? data.orders : [];
    const events = Array.isArray(data.events) ? data.events : [];
    let productsUpdated = false;

    const imgLookup = buildProductImageLookup();
    const mappedList = [];
    const syncNowMs = Date.now();

    for (const ord of realOrders) {
      const orderSn = cleanText(ord.order_sn);
      if (!orderSn) continue;
      const sid = cleanText(ord.shop_id || targetShopId || '');
      const sname = cleanText(ord.shop_name || '');
      if (sid) {
        upsertAuthorizedStore({
          marketplace: 'Shopee',
          shop_id: sid,
          shop_name: sname || undefined,
          region: 'ID',
          status: 'Connected'
        });
      }
      const matchedStore = (state.authorizedStores || []).find(s => String(s.shop_id) === sid);
      const resolvedShopTitle = (sname && !isPlaceholderShopName(sname, sid))
        ? sname
        : (matchedStore && !isPlaceholderShopName(matchedStore.shop_name, sid) ? matchedStore.shop_name : '');

      const rawShopeeStatus = cleanText(ord.order_status || '').toUpperCase();
      const isInCancel = rawShopeeStatus === 'IN_CANCEL' || Boolean(ord.in_cancel);
      let status = SHOPEE_STATUS_MAP[rawShopeeStatus] || 'in_process';
      const retStatus = cleanText(ord.return_status || '').toUpperCase();
      if (retStatus && retStatus !== 'CANCELLED') status = 'retur';
      const retNote = ord.return_sn || ord.return_reason
        ? `Retur ${cleanText(ord.return_sn || '')}${ord.return_reason ? ` (${cleanText(ord.return_reason)})` : ''}`.trim()
        : '';
      const addr = ord.recipient_address || {};
      const fullAddr = [addr.full_address, addr.district, addr.city, addr.state, addr.zipcode]
        .map(v => cleanText(v))
        .filter(Boolean)
        .join(', ');
      const rawCarrier = cleanText(ord.shipping_carrier);
      const courier = rawCarrier
        ? (rawCarrier.startsWith('Shopee') ? rawCarrier : `Shopee-ID-${rawCarrier}`)
        : 'Shopee-ID-SPX';
      const rawItems = Array.isArray(ord.item_list) && ord.item_list.length
        ? ord.item_list.map(it => ({
            sku: cleanText(it.item_sku || it.model_sku || it.item_id || 'SHOPEE-SKU'),
            name: cleanText(it.item_name || `Item #${it.item_id || orderSn}`),
            variation: cleanText(it.model_name || '-'),
            qty: Math.max(1, Number(it.model_quantity_purchased || 1)),
            unitPrice: Number(it.model_discounted_price || it.model_original_price || 0),
            imageUrl: cleanText(it.image_info?.image_url || it.image_url || it.imageUrl || '')
          }))
        : [{
            sku: 'SHOPEE-ORDER',
            name: `Pesanan Shopee #${orderSn}`,
            variation: '-',
            qty: 1,
            unitPrice: Number(ord.total_amount || 0),
            imageUrl: ''
          }];
      const items = enrichOrderItemImages(rawItems, imgLookup);
      const isCod = Boolean(ord.cod) || String(ord.payment_method || '').toUpperCase().includes('COD');
      const createTs = (Number(ord.create_time) || Math.floor(Date.now() / 1000)) * 1000;
      const shipByTs = ord.ship_by_date ? Number(ord.ship_by_date) * 1000 : 0;

      mappedList.push({
        id: `shopee_${orderSn.replace(/[^a-zA-Z0-9_-]/g, '')}`,
        userId: uid,
        shopId: sid,
        packageNumber: cleanText(ord.package_number || ''),
        internalNo: `#SHP${orderSn.slice(-6)}`,
        orderSn,
        marketplace: 'Shopee',
        storeName: resolvedShopTitle ? `Shopee: ${resolvedShopTitle}` : `Shopee: Shop #${sid}`,
        status,
        shopeeOrderStatus: rawShopeeStatus,
        cancelPending: isInCancel,
        buyerUsername: cleanText(ord.buyer_username || ''),
        recipientMasked: cleanText(addr.name || ord.buyer_username || ''),
        province: cleanText(addr.state || addr.city || 'Indonesia'),
        country: 'Indonesia',
        address: fullAddr,
        courier,
        shippingMethod: ord.tracking_number || status === 'in_process' || status === 'shipped' ? 'pickup' : '',
        trackingNumber: cleanText(ord.tracking_number || ''),
        paymentMethod: isCod ? 'COD' : 'Prepaid',
        warehouse: 'Default Warehouse',
        labelPrinted: false,
        pickListPrinted: false,
        invoicePrinted: false,
        receiptPrinted: false,
        printedAt: '',
        printedTs: 0,
        marked: false,
        preOrder: false,
        buyerNote: cleanText(ord.message_to_seller || ''),
        sellerNote: cleanText(ord.note || ''),
        note: [cleanText(ord.message_to_seller || ''), cleanText(ord.note || ''), retNote]
          .filter((v, idx, arr) => v && arr.indexOf(v) === idx)
          .join(' · '),
        riskBuyer: 'low',
        priorityDelivery: false,
        createdAt: fmtShopeeTs(ord.create_time),
        expireNote: status === 'new' ? 'Menunggu atur pengiriman' : '',
        paidAt: ord.pay_time ? fmtShopeeTs(ord.pay_time) : (status === 'unpaid' ? 'Unpaid' : fmtShopeeTs(ord.create_time)),
        createdTs: createTs,
        payTs: ord.pay_time ? Number(ord.pay_time) * 1000 : (status === 'unpaid' ? 0 : createTs),
        pushTs: syncNowMs,
        expireTs: shipByTs,
        packedTs: ['in_process', 'to_pickup', 'shipped', 'completed'].includes(status) ? createTs : 0,
        autoCancelTs: shipByTs,
        items
      });
    }

    if (!productsUpdated && state.products.length === 0 && mappedList.length > 0) {
      const derivedMap = new Map();
      for (const mo of mappedList) {
        for (const it of (mo.items || [])) {
          const k = `${it.sku}__${it.variation}`;
          if (!derivedMap.has(k)) {
            derivedMap.set(k, {
              sku: it.sku,
              name: it.name,
              variation: it.variation || '-',
              price: Number(it.unitPrice || 0),
              stock: 0,
              imageUrl: it.imageUrl || ''
            });
          }
        }
      }
      if (derivedMap.size > 0) {
        state.products = Array.from(derivedMap.values());
        productsUpdated = true;
      }
    }

    const beforeLen = state.orders.length;
    state.orders = state.orders.filter(o => !isFictionalOrder(o));
    let addedCount = 0;
    let updatedCount = 0;
    const toPersist = [];
    const transitionedToPurge = [];
    const hasWorkerToPickup = Array.isArray(data.to_pickup_sns);
    const remoteToPickupSet = new Set(hasWorkerToPickup ? data.to_pickup_sns.map(s => String(s || '').trim()).filter(Boolean) : []);
    const localToPickupSet = getToPickupOverrideSet(uid);
    const workerMigKey = `nextseller_tp_worker_mig_v1_${uid}`;
    if (hasWorkerToPickup) {
      window.__nsWorkerSupportsToPickup = true;
      if (localStorage.getItem(workerMigKey) !== '1') {
        const missingLocalSns = [];
        for (const sn of localToPickupSet) {
          if (sn && !remoteToPickupSet.has(sn)) missingLocalSns.push(sn);
        }
        for (const ord of state.orders) {
          if (String(ord?.id || '').startsWith('shopee_') && ord.status === 'to_pickup' && ord.orderSn && !remoteToPickupSet.has(ord.orderSn) && !missingLocalSns.includes(ord.orderSn)) {
            missingLocalSns.push(ord.orderSn);
          }
        }
        if (missingLocalSns.length > 0) {
          for (const sn of missingLocalSns) remoteToPickupSet.add(sn);
          syncToPickupToWorker({ add: missingLocalSns }).then((wRes) => {
            if (wRes.ok) localStorage.setItem(workerMigKey, '1');
          }).catch(() => null);
        } else {
          localStorage.setItem(workerMigKey, '1');
        }
      }
    }
    const toPickupSet = hasWorkerToPickup ? remoteToPickupSet : localToPickupSet;
    for (const mapped of mappedList) {
      const idx = state.orders.findIndex(o => o.orderSn === mapped.orderSn || o.id === mapped.id);
      let target = mapped;
      let changed = false;
      const recentLocal = getRecentLocalStatus(mapped.id);
      const isMarkedToPickup = recentLocal === 'to_pickup'
        || (recentLocal !== 'in_process' && (hasWorkerToPickup
          ? remoteToPickupSet.has(mapped.orderSn)
          : (localToPickupSet.has(mapped.orderSn) || (idx >= 0 && state.orders[idx].status === 'to_pickup'))));
      const preserveToPickup = isMarkedToPickup && mapped.status === 'in_process';
      if (preserveToPickup) {
        setToPickupOverride(mapped.orderSn, true, uid);
      } else if (mapped.status !== 'in_process' && mapped.status !== 'to_pickup') {
        if (toPickupSet.has(mapped.orderSn) || localToPickupSet.has(mapped.orderSn)) {
          setToPickupOverride(mapped.orderSn, false, uid);
        }
      } else if (hasWorkerToPickup && !remoteToPickupSet.has(mapped.orderSn) && recentLocal !== 'to_pickup') {
        setToPickupOverride(mapped.orderSn, false, uid);
      }
      if (idx >= 0) {
        const prev = state.orders[idx];
        const mergedItems = enrichOrderItemImages(mapped.items, imgLookup, prev.items || []);
        target = {
          ...prev,
          ...mapped,
          status: preserveToPickup ? 'to_pickup' : mapped.status,
          items: mergedItems,
          labelPrinted: prev.labelPrinted,
          pickListPrinted: prev.pickListPrinted,
          invoicePrinted: prev.invoicePrinted,
          receiptPrinted: prev.receiptPrinted,
          printedAt: prev.printedAt || '',
          printedTs: prev.printedTs || 0,
          packedTs: prev.packedTs || mapped.packedTs || 0,
          marked: prev.marked
        };
        if (!shouldPurgeOrderLabel(prev) && shouldPurgeOrderLabel(target)) {
          transitionedToPurge.push(target);
        }
        const firestoreChanged = (
          prev.status !== target.status ||
          Boolean(prev.cancelPending) !== Boolean(target.cancelPending) ||
          (prev.trackingNumber || '') !== (target.trackingNumber || '') ||
          (prev.shippingMethod || '') !== (target.shippingMethod || '') ||
          (prev.note || '') !== (target.note || '') ||
          (prev.buyerNote || '') !== (target.buyerNote || '') ||
          (prev.sellerNote || '') !== (target.sellerNote || '')
        );
        const timeChanged = (
          (prev.createdAt || '') !== (target.createdAt || '') ||
          (prev.paidAt || '') !== (target.paidAt || '') ||
          Number(prev.expireTs || 0) !== Number(target.expireTs || 0)
        );
        changed = firestoreChanged || timeChanged;
        state.orders[idx] = target;
        if (changed) updatedCount++;
        const docSafeId = String(target.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
        if (firestoreChanged) {
          pendingSyncOverrides.set(docSafeId, {
            status: target.status,
            cancelPending: Boolean(target.cancelPending),
            trackingNumber: target.trackingNumber || '',
            shippingMethod: target.shippingMethod || '',
            expiresAt: Date.now() + 20000
          });
        }
        if (firestoreChanged || !firestoreDocsCache.has(docSafeId)) {
          toPersist.push(target);
        }
      } else {
        const docSafeId = String(target.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
        const cachedMeta = firestoreDocsCache.get(docSafeId);
        if (cachedMeta?.printed || cachedMeta?.printedAt) {
          const cfFlags = decodePrintedFlags(cachedMeta.printed, cachedMeta.printedAt);
          mapped.labelPrinted = Boolean(mapped.labelPrinted || cfFlags.labelPrinted);
          mapped.pickListPrinted = Boolean(mapped.pickListPrinted || cfFlags.pickListPrinted);
          mapped.invoicePrinted = Boolean(mapped.invoicePrinted || cfFlags.invoicePrinted);
          mapped.receiptPrinted = Boolean(mapped.receiptPrinted || cfFlags.receiptPrinted);
          if (cachedMeta.printedAt) mapped.printedAt = cachedMeta.printedAt;
        }
        if (preserveToPickup || (cachedMeta?.status === 'to_pickup' && mapped.status === 'in_process' && !hasWorkerToPickup)) {
          mapped.status = 'to_pickup';
          setToPickupOverride(mapped.orderSn, true, uid);
        }
        state.orders.unshift(mapped);
        addedCount++;
        changed = true;
        pendingSyncOverrides.set(docSafeId, {
          status: target.status,
          cancelPending: Boolean(target.cancelPending),
          trackingNumber: target.trackingNumber || '',
          shippingMethod: target.shippingMethod || '',
          expiresAt: Date.now() + 20000
        });
        if (!firestoreDocsCache.has(docSafeId)) {
          toPersist.push(target);
        }
      }
    }
    // Reconcile To Pickup <-> In-Process across ALL local orders even during incremental delta syncs
    if (hasWorkerToPickup && uid) {
      for (const ord of state.orders) {
        if (!String(ord?.id || '').startsWith('shopee_')) continue;
        const sn = String(ord.orderSn || '').trim();
        if (!sn) continue;
        const recentLocal = getRecentLocalStatus(ord.id);
        if (remoteToPickupSet.has(sn) && ord.status === 'in_process' && recentLocal !== 'in_process') {
          ord.status = 'to_pickup';
          setToPickupOverride(sn, true, uid);
          updatedCount++;
        } else if (!remoteToPickupSet.has(sn) && ord.status === 'to_pickup' && recentLocal !== 'to_pickup') {
          ord.status = 'in_process';
          setToPickupOverride(sn, false, uid);
          updatedCount++;
        }
      }
    }
    // Reconcile local shopee_* orders per shop strictly with Worker's canonical list on full sync
    // so laptop & mobile always show identical counts without dropping orders from a shop that failed/errored.
    let prunedCount = 0;
    if (!workerNeedsRedeploy) {
      const kept = [];
      for (const ord of state.orders) {
        const isShopeeOrd = String(ord?.id || '').startsWith('shopee_');
        if (!isShopeeOrd) {
          kept.push(ord);
          continue;
        }
        const ordShop = String(ord.shopId || '').trim();
        const st = ordShop ? shopSyncMap.get(ordShop) : null;
        const canPruneShop = Boolean(st && st.ok && st.fullSync && !st.incremental && !st.hasFatalErr && st.ordersCount > 0);
        if (!canPruneShop || st.orderSns.has(ord.orderSn)) {
          kept.push(ord);
        } else {
          prunedCount++;
        }
      }
      if (prunedCount > 0) {
        state.orders = kept;
      }
    }
    const storesAdded = ensureStoresFromOrders();
    const namesApplied = applyResolvedStoreNamesToOrders();
    const placeholderShopPresent = (state.authorizedStores || []).some(s => isPlaceholderShopName(s.shop_name, s.shop_id));
    if (placeholderShopPresent && (!silent || (Date.now() - (window.__nsLastShopRefreshAt || 0)) > 300000)) {
      window.__nsLastShopRefreshAt = Date.now();
      fetchConnectedShops(true, true);
    }

    if (addedCount > 0 || updatedCount > 0 || prunedCount > 0 || productsUpdated || storesAdded || namesApplied || state.orders.length !== beforeLen) {
      state.orders.sort((a, b) => Number(b.createdTs || 0) - Number(a.createdTs || 0));
      saveLocalState();
      renderAll();
      if (activeModule === 'setting') renderIntegrationPage();
    }

    // Live Shopee orders stay synced straight from Cloudflare Worker (0 Firestore write units!).
    // On manual Sync click or when new orders are first loaded, pull cross-device print marks & To Pickup statuses from Firestore.
    if ((!silent || addedCount > 0) && currentUser) {
      loadOrderMetaFromFirestore(currentUser, true);
    }
    // Auto-save shipping labels to Firestore when in_process & delete when shipped/canceled
    if (currentUser && db && !isFirestorePaused()) {
      for (const ord of state.orders) {
        if (shouldPurgeOrderLabel(ord)) {
          queueShippingLabelSync(ord);
        } else if (shouldCacheOrderLabel(ord)) {
          queueShippingLabelSync(ord);
        }
      }
      // Only force-check remote purge on orders that actually transitioned to shipped/canceled in this sync
      for (const ord of transitionedToPurge) {
        queueShippingLabelSync(ord, { forcePurge: true });
      }
    }
    // Refresh Cloudflare R2 label-ready status map in one lightweight list call per shop
    refreshOrderLabelReadyStatuses(false).catch(() => null);
    if (!workerNeedsRedeploy) {
      for (const [sid, st] of shopSyncMap.entries()) {
        if (st && st.ok && !st.hasFatalErr && st.lastSyncSec > 0) {
          localStorage.setItem(`nextseller_last_sync_sec_${uid}_${sid}`, String(st.lastSyncSec));
        }
      }
      if (data.last_sync_sec && allShopsSucceeded && !hasFatalSyncErr) {
        localStorage.setItem(`nextseller_last_sync_sec_${uid}`, String(data.last_sync_sec));
        localStorage.setItem(reconcileKey, String(Date.now()));
      }
    }

    if (productsPromise) {
      productsPromise.then((prodJson) => {
        if (!Array.isArray(prodJson?.products)) return;
        localStorage.setItem(`nextseller_last_prod_sync_${uid}`, String(Date.now()));
        state.products = prodJson.products.map(p => ({
          sku: cleanText(p.sku || p.item_id || 'SKU'),
          name: cleanText(p.name || 'Produk Shopee'),
          variation: cleanText(p.variation || '-'),
          price: Number(p.price || 0),
          stock: Number(p.stock || 0),
          imageUrl: cleanText(p.image_url || p.imageUrl || ''),
          shopId: cleanText(p.shop_id || ''),
          itemId: p.item_id || null
        }));
        const freshLookup = buildProductImageLookup();
        state.orders = state.orders.map(o => ({
          ...o,
          items: enrichOrderItemImages(o.items, freshLookup)
        }));
        saveLocalState();
        renderAll();
      }).catch(() => null);
    }

    const packedOk = Array.isArray(data.auto_pack_results)
      ? data.auto_pack_results.filter(r => r.arranged).length
      : 0;
    const packErr = Array.isArray(data.errors) ? data.errors.find(e => e.step === 'auto_pack') : null;

    const outEl = document.getElementById('apiConsoleOutput');
    if (outEl && activeModule === 'setting' && activeSettingPanel === 'worker') {
      outEl.style.display = 'block';
      outEl.textContent = JSON.stringify({
        workerNeedsRedeploy,
        incremental: Boolean(data.incremental),
        cached_from_worker: Boolean(data.cached_from_worker),
        connected_shops: connectedShops,
        real_orders_count: realOrders.length,
        total_orders_in_state: state.orders.length,
        real_products_count: state.products.length,
        auto_packed_count: packedOk,
        webhook_events_count: events.length,
        errors: data.errors || []
      }, null, 2);
    }

    const nonPackErrors = Array.isArray(data.errors) ? data.errors.filter(e => e.step !== 'auto_pack') : [];
    if (packedOk > 0) {
      showToast(`Auto-Pack berhasil mengatur ${packedOk} order Shopee ke In-Process Orders!`);
    } else if (!silent) {
      if (workerNeedsRedeploy) {
        showToast('Worker masih versi lama. Deploy ulang cloudflare/worker.js untuk menarik daftar order & produk Shopee.');
      } else if (packErr) {
        showToast(`Order disinkron, tapi Auto-Pack ditolak Shopee (${packErr.order_sn}): ${packErr.message || packErr.error}`);
      } else if (realOrders.length > 0 && nonPackErrors.length > 0) {
        const e0 = nonPackErrors[0];
        const eStore = (state.authorizedStores || []).find(s => String(s.shop_id) === String(e0.shop_id))?.shop_name || e0.shop_id || 'Toko';
        showToast(`Sinkron ${realOrders.length} order (${addedCount} baru, ${updatedCount} diperbarui). Cek ${eStore}: ${e0.error || e0.message}`);
      } else if (realOrders.length > 0 || productsUpdated) {
        showToast(`Berhasil sinkron ${realOrders.length} order dari ${connectedShops.length || shopTargets.length} toko (${addedCount} baru, ${updatedCount} diperbarui).`);
      } else if (data.incremental && state.orders.length > 0 && nonPackErrors.length === 0) {
        showToast(`Semua pesanan sudah sinkron (${state.orders.length} order, tidak ada pembaruan baru).`);
      } else if (nonPackErrors.length > 0) {
        const e0 = nonPackErrors[0];
        const eStore = (state.authorizedStores || []).find(s => String(s.shop_id) === String(e0.shop_id))?.shop_name || e0.shop_id || 'Toko';
        showToast(`Error sinkron ${eStore}: ${e0.error || e0.message}`);
      } else {
        showToast(`Worker terhubung (Toko: ${connectedShops.join(', ') || '-'}). Belum ada order di Shopee.`);
      }
    }
  } catch (err) {
    if (!silent) showToast(`Gagal sinkron Worker: ${err.message}`);
  } finally {
    isSyncingWorker = false;
    if (!silent) endGlobalLoad();
    if (bannerBtn) { bannerBtn.disabled = false; bannerBtn.classList.remove('is-loading'); bannerBtn.textContent = 'Sync Shopee'; }
    if (homeSyncBtn) { homeSyncBtn.disabled = false; homeSyncBtn.classList.remove('is-loading'); homeSyncBtn.textContent = 'Sync Shopee'; }
    if (settingSyncBtn) { settingSyncBtn.disabled = false; settingSyncBtn.classList.remove('is-loading'); settingSyncBtn.textContent = 'Sync Order Shopee'; }
    if (mobileSyncSvg) mobileSyncSvg.classList.remove('spin-icon');
    if (mobileMineSvg) mobileMineSvg.classList.remove('spin-icon');
    if (workerAutoSyncActive) scheduleNextWorkerSync(15000);
  }
}

function switchSettingPanel(panel) {
  const targetPanel = VALID_SETTING_PANELS.has(panel) ? panel : 'orders';
  activeSettingPanel = targetPanel;
  document.querySelectorAll('[data-setting-nav]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.settingNav === targetPanel);
  });
  for (const p of VALID_SETTING_PANELS) {
    const el = document.getElementById(`settingPanel-${p}`);
    if (!el) continue;
    if (p === targetPanel) {
      el.style.display = p === 'ai' ? 'flex' : 'block';
    } else {
      el.style.display = 'none';
    }
  }
  if (targetPanel === 'orders') fillSettingPageForm();
  else if (targetPanel === 'print') {
    fillSettingPageForm();
    fillSummaryTemplateForm();
  } else if (targetPanel === 'ai') fillAiSettingsForm();
  else if (targetPanel === 'stores') renderIntegrationPage();
  else if (targetPanel === 'worker') fillShopeeConfigForm();
  else if (targetPanel === 'pwa') refreshPwaAndPushUI();
}

function switchModule(mod, pushUrl = true, settingPanel = null) {
  let target = mod;
  let panelOverride = settingPanel;
  if (mod === 'integration') {
    target = 'setting';
    panelOverride = panelOverride || 'stores';
  } else if (mod === 'service') {
    target = 'setting';
    panelOverride = panelOverride || 'ai';
  } else if (!VALID_MODULES.has(target)) {
    target = 'home';
  }

  if (!isMobileSurface() && target === 'mine') {
    target = 'orders';
  }

  activeModule = target;

  document.querySelectorAll('.top-menu-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.module === target);
  });
  const gearBtn = document.getElementById('globalSettingsBtn');
  if (gearBtn) gearBtn.classList.toggle('active', target === 'setting');

  const mobileNavActive = target === 'setting' ? 'mine' : target;
  document.querySelectorAll('[data-mobile-nav]').forEach(b => {
    b.classList.toggle('active', b.dataset.mobileNav === mobileNavActive);
  });

  const mobileTitleEl = document.getElementById('mobileHeaderTitle');
  const mobileBackBtn = document.getElementById('mobileBackBtn');
  const headerTitles = {
    home: 'Home',
    orders: 'Order List',
    products: 'Products',
    chat: 'Chat Marketplace',
    marketing: 'Marketing',
    mine: 'Mine',
    setting: 'Setting'
  };
  if (mobileTitleEl) mobileTitleEl.textContent = headerTitles[target] || 'NextSeller';
  if (mobileBackBtn) mobileBackBtn.classList.toggle('visible', target === 'setting' || target === 'products');
  document.title = `${headerTitles[target] || 'NextSeller'} — NextSeller OMS`;

  document.querySelectorAll('.module-view').forEach(v => v.classList.remove('active'));
  const sectionEl = document.getElementById(`module-${target}`);
  if (sectionEl) sectionEl.classList.add('active');

  const sidebar = document.getElementById('erpSidebar');
  if (sidebar) {
    sidebar.classList.toggle('hidden-on-page', target !== 'orders');
  }

  if (target === 'home') {
    renderHomePage();
  } else if (target === 'orders') {
    renderAll();
  } else if (target === 'products') {
    initProductsPage();
  } else if (target === 'setting') {
    switchSettingPanel(panelOverride || activeSettingPanel || 'orders');
  } else if (target === 'chat') {
    renderChatWorkspace();
    if (!chatState.loadedOnce) loadMarketplaceChats(true);
  } else if (target === 'marketing') {
    initMarketingPage();
  } else if (target === 'mine') {
    renderMobileMine();
  }

  if (pushUrl) {
    const targetPath = `${getSurfacePrefix()}/${target}`;
    if (window.location.pathname !== targetPath || window.location.hash) {
      try {
        window.history.pushState({ module: target }, '', targetPath);
      } catch {}
    }
  }
}

function startOfLocalDayMs(dateObj) {
  return new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate(), 0, 0, 0, 0).getTime();
}

function getHomePeriodWindow() {
  const now = new Date();
  const nowMs = now.getTime();
  const dayMs = 86400000;
  const todayStart = startOfLocalDayMs(now);
  const p = homeFilters.period || 'today';

  if (p === 'today') {
    return {
      start: todayStart,
      end: nowMs,
      prevStart: todayStart - dayMs,
      prevEnd: todayStart - 1,
      label: 'Hari Ini',
      compareLabel: 'vs Kemarin'
    };
  }
  if (p === 'yesterday') {
    return {
      start: todayStart - dayMs,
      end: todayStart - 1,
      prevStart: todayStart - 2 * dayMs,
      prevEnd: todayStart - dayMs - 1,
      label: 'Kemarin',
      compareLabel: 'vs 2 Hari Lalu'
    };
  }
  if (p === '7days') {
    const start = todayStart - 6 * dayMs;
    return {
      start,
      end: nowMs,
      prevStart: start - 7 * dayMs,
      prevEnd: start - 1,
      label: '7 Hari Terakhir',
      compareLabel: 'vs 7 Hari Sebelumnya'
    };
  }
  if (p === '30days') {
    const start = todayStart - 29 * dayMs;
    return {
      start,
      end: nowMs,
      prevStart: start - 30 * dayMs,
      prevEnd: start - 1,
      label: '30 Hari Terakhir',
      compareLabel: 'vs 30 Hari Sebelumnya'
    };
  }
  if (p === 'this_month') {
    const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime();
    const prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0).getTime();
    const prevEnd = start - 1;
    return {
      start,
      end: nowMs,
      prevStart,
      prevEnd,
      label: 'Bulan Ini',
      compareLabel: 'vs Bulan Kemarin'
    };
  }
  if (p === 'last_month') {
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0).getTime();
    const end = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime() - 1;
    const prevStart = new Date(now.getFullYear(), now.getMonth() - 2, 1, 0, 0, 0, 0).getTime();
    return {
      start,
      end,
      prevStart,
      prevEnd: start - 1,
      label: 'Bulan Kemarin',
      compareLabel: 'vs 2 Bulan Lalu'
    };
  }

  // custom dates
  const sVal = homeFilters.customStart;
  const eVal = homeFilters.customEnd;
  const sMs = sVal ? new Date(`${sVal}T00:00:00`).getTime() : todayStart;
  const eMs = eVal ? new Date(`${eVal}T23:59:59`).getTime() : nowMs;
  const span = Math.max(dayMs, eMs - sMs + 1);
  return {
    start: sMs,
    end: eMs,
    prevStart: sMs - span,
    prevEnd: sMs - 1,
    label: sVal || eVal ? `${sVal || '...'} s/d ${eVal || '...'}` : 'Tanggal Pilihan',
    compareLabel: 'vs Periode Sebelumnya'
  };
}

function matchesHomeDimension(ord, includeStatus = true) {
  if (homeFilters.marketplace !== 'All' && ord.marketplace !== homeFilters.marketplace) return false;
  if (homeFilters.store !== 'All' && ord.storeName !== homeFilters.store) return false;
  if (homeFilters.logistics !== 'All' && ord.courier !== homeFilters.logistics) return false;
  if (homeFilters.payment !== 'All' && ord.paymentMethod !== homeFilters.payment) return false;
  if (includeStatus) {
    if (homeFilters.status === 'All') {
      if (ord.status === 'cancel' || ord.status === 'voided' || ord.status === 'unpaid') return false;
    } else if (homeFilters.status !== 'all_including_cancel') {
      if (ord.status !== homeFilters.status) return false;
    }
  }
  return true;
}

function formatPctDelta(curr, prev, compareLabel, isCurrency = false) {
  if (prev === 0 && curr === 0) {
    return { cls: 'flat', text: `0% ${compareLabel}` };
  }
  if (prev === 0 && curr > 0) {
    const diffStr = isCurrency ? `+${formatIDR(curr)}` : `+${curr}`;
    return { cls: 'up', text: `+100% (${diffStr}) ${compareLabel}` };
  }
  const pct = ((curr - prev) / prev) * 100;
  const sign = pct > 0 ? '+' : '';
  const cls = pct > 0.05 ? 'up' : (pct < -0.05 ? 'down' : 'flat');
  const diff = curr - prev;
  const diffStr = isCurrency
    ? `${diff >= 0 ? '+' : '-'}${formatIDR(Math.abs(diff))}`
    : `${diff >= 0 ? '+' : ''}${diff}`;
  return { cls, text: `${sign}${pct.toFixed(1)}% (${diffStr}) ${compareLabel}` };
}

function renderHomePage() {
  const populateSelect = (elId, labelPrefix, values, currentVal) => {
    const el = document.getElementById(elId);
    if (!el) return;
    const opts = [`<option value="All">${escHtml(labelPrefix)}: All</option>`];
    for (const v of values) {
      opts.push(`<option value="${escHtml(v)}">${escHtml(v)}</option>`);
    }
    el.innerHTML = opts.join('');
    el.value = values.includes(currentVal) ? currentVal : 'All';
    return el.value;
  };

  const mkts = Array.from(new Set(state.orders.map(o => o.marketplace).filter(Boolean)));
  const stores = Array.from(new Set(state.orders.map(o => o.storeName).filter(Boolean)));
  const couriers = Array.from(new Set(state.orders.map(o => o.courier).filter(Boolean)));
  homeFilters.marketplace = populateSelect('homeMarketplaceFilter', 'Marketplace', mkts, homeFilters.marketplace) || 'All';
  homeFilters.store = populateSelect('homeStoreFilter', 'Toko', stores, homeFilters.store) || 'All';
  homeFilters.logistics = populateSelect('homeLogisticsFilter', 'Kurir', couriers, homeFilters.logistics) || 'All';

  const win = getHomePeriodWindow();
  const capEl = document.getElementById('homePeriodCaption');
  if (capEl) {
    const fmtD = ms => new Date(ms).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
    capEl.textContent = `${win.label} (${fmtD(win.start)} - ${fmtD(win.end)})`;
  }

  const currOrders = [];
  const prevOrders = [];
  const currStatusBaseOrders = [];

  for (const ord of state.orders) {
    const ts = getOrderTimestampMs(ord);
    const inCurr = ts >= win.start && ts <= win.end;
    const inPrev = ts >= win.prevStart && ts <= win.prevEnd;
    if (inCurr && matchesHomeDimension(ord, false)) {
      currStatusBaseOrders.push(ord);
    }
    if (matchesHomeDimension(ord, true)) {
      if (inCurr) currOrders.push(ord);
      else if (inPrev) prevOrders.push(ord);
    }
  }

  const currRev = currOrders.reduce((s, o) => s + getOrderTotal(o), 0);
  const prevRev = prevOrders.reduce((s, o) => s + getOrderTotal(o), 0);
  const currCount = currOrders.length;
  const prevCount = prevOrders.length;
  const currAov = currCount ? Math.round(currRev / currCount) : 0;
  const prevAov = prevCount ? Math.round(prevRev / prevCount) : 0;

  const revDelta = formatPctDelta(currRev, prevRev, win.compareLabel, true);
  const cntDelta = formatPctDelta(currCount, prevCount, win.compareLabel, false);
  const aovDelta = formatPctDelta(currAov, prevAov, win.compareLabel, true);

  const needProcessAll = state.orders.filter(o => matchesHomeDimension(o, false) && (o.status === 'new' || o.status === 'in_process'));
  const readyPrintCount = needProcessAll.filter(o => !o.labelPrinted).length;

  const kpiEl = document.getElementById('homeKpiGrid');
  if (kpiEl) {
    kpiEl.innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Omset · ${escHtml(win.label)}</div>
        <div class="kpi-value tabular-nums">${escHtml(formatIDR(currRev))}</div>
        <span class="kpi-delta ${revDelta.cls}">${escHtml(revDelta.text)}</span>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Order · ${escHtml(win.label)}</div>
        <div class="kpi-value tabular-nums">${currCount} Orders</div>
        <span class="kpi-delta ${cntDelta.cls}">${escHtml(cntDelta.text)}</span>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Rata-rata Order (AOV)</div>
        <div class="kpi-value tabular-nums">${escHtml(formatIDR(currAov))}</div>
        <span class="kpi-delta ${aovDelta.cls}">${escHtml(aovDelta.text)}</span>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Antrean Siap Proses (Live)</div>
        <div class="kpi-value tabular-nums">${needProcessAll.length} Paket</div>
        <span class="kpi-delta flat">${readyPrintCount} belum cetak resi</span>
      </div>
    `;
  }

  const statusGridEl = document.getElementById('homeStatusGrid');
  if (statusGridEl) {
    const statusTiles = SIDEBAR_STATUSES.map(st => {
      const matched = st.key === 'all'
        ? currStatusBaseOrders
        : currStatusBaseOrders.filter(o => o.status === st.key);
      const sumVal = matched.reduce((s, o) => s + getOrderTotal(o), 0);
      return `
        <button type="button" class="home-status-tile" data-home-jump-status="${escHtml(st.key)}">
          <div class="home-status-name">${escHtml(st.label)}</div>
          <div class="home-status-count tabular-nums">${matched.length}</div>
          <div class="home-status-rev tabular-nums">${escHtml(formatIDR(sumVal))}</div>
        </button>
      `;
    });
    statusGridEl.innerHTML = statusTiles.join('');
    statusGridEl.querySelectorAll('[data-home-jump-status]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeStatus = btn.dataset.homeJumpStatus;
        switchModule('orders');
      });
    });
  }

  const byStore = new Map();
  const byCourier = new Map();
  for (const ord of currOrders) {
    const sk = ord.storeName || ord.marketplace || 'Shopee';
    const sc = byStore.get(sk) || { store: sk, total: 0, cod: 0, prepaid: 0, rev: 0 };
    sc.total++;
    if (ord.paymentMethod === 'COD') sc.cod++; else sc.prepaid++;
    sc.rev += getOrderTotal(ord);
    byStore.set(sk, sc);

    const ck = ord.courier || 'Lainnya';
    const cc = byCourier.get(ck) || { courier: ck, count: 0, pickup: 0, dropoff: 0, value: 0 };
    cc.count++;
    if (ord.shippingMethod === 'dropoff') cc.dropoff++; else cc.pickup++;
    cc.value += getOrderTotal(ord);
    byCourier.set(ck, cc);
  }

  const storeBody = document.getElementById('homeStoreBreakdownBody');
  if (storeBody) {
    const sRows = Array.from(byStore.values()).sort((a, b) => b.rev - a.rev);
    storeBody.innerHTML = sRows.length
      ? sRows.map(r => `<tr><td style="font-weight:600;">${escHtml(r.store)}</td><td class="tabular-nums">${r.total}</td><td class="tabular-nums">${r.cod}</td><td class="tabular-nums">${r.prepaid}</td><td class="tabular-nums" style="font-weight:600;">${escHtml(formatIDR(r.rev))}</td></tr>`).join('')
      : `<tr><td colspan="5"><div class="empty-state-box">Belum ada order pada periode &amp; filter ini.</div></td></tr>`;
  }

  const courierBody = document.getElementById('homeCourierBreakdownBody');
  if (courierBody) {
    const cRows = Array.from(byCourier.values()).sort((a, b) => b.count - a.count);
    courierBody.innerHTML = cRows.length
      ? cRows.map(r => `<tr><td style="font-weight:600;">${escHtml(r.courier)}</td><td class="tabular-nums">${r.count}</td><td class="tabular-nums">${r.pickup}</td><td class="tabular-nums">${r.dropoff}</td><td class="tabular-nums" style="font-weight:600;">${escHtml(formatIDR(r.value))}</td></tr>`).join('')
      : `<tr><td colspan="5"><div class="empty-state-box">Belum ada data logistik pada periode &amp; filter ini.</div></td></tr>`;
  }

  renderMobileHome(win, currRev, prevRev, currCount, prevCount, revDelta, cntDelta);
}

function renderMobileHome(win, currRev, prevRev, currCount, prevCount, revDelta, cntDelta) {
  const titleEl = document.getElementById('mobileHomePeriodTitle');
  if (titleEl) titleEl.textContent = `Omset · ${win.label}`;
  const metricsEl = document.getElementById('mobileHomeMetrics');
  if (!metricsEl) return;

  const fmtPlainNum = (n) => Number(n || 0).toLocaleString('id-ID');
  metricsEl.innerHTML = `
    <div>
      <div class="mobile-home-metric-label">Orders</div>
      <div class="mobile-home-metric-value">${currCount}</div>
      <div class="mobile-home-metric-sub">Prev ${prevCount}</div>
      <div class="mobile-home-delta ${cntDelta.cls}">${escHtml(cntDelta.text.split(' ')[0])}</div>
    </div>
    <div>
      <div class="mobile-home-metric-label">Sales Amount (IDR)</div>
      <div class="mobile-home-metric-value">${fmtPlainNum(currRev)}</div>
      <div class="mobile-home-metric-sub">Prev ${fmtPlainNum(prevRev)}</div>
      <div class="mobile-home-delta ${revDelta.cls}">${escHtml(revDelta.text.split(' ')[0])}</div>
    </div>
  `;
}

const MOBILE_STATUS_TABS = [
  { key: 'new', label: 'New Orders' },
  { key: 'in_process', label: 'In Process' },
  { key: 'to_pickup', label: 'To Pickup' },
  { key: 'cancel', label: 'Cancel Order' },
  { key: 'retur', label: 'Retur Order' },
  { key: 'shipped', label: 'Shipped' },
  { key: 'completed', label: 'Completed' },
  { key: 'unpaid', label: 'Unpaid' },
  { key: 'all', label: 'All' }
];

function renderMobileStatusTabs() {
  const wrap = document.getElementById('mobileStatusTabs');
  if (!wrap) return;
  const counts = {};
  for (const s of SIDEBAR_STATUSES) counts[s.key] = 0;
  let cancelPending = 0;
  for (const ord of state.orders) {
    counts[ord.status] = (counts[ord.status] || 0) + 1;
    if (ord.status === 'cancel' && ord.cancelPending) cancelPending++;
  }
  wrap.innerHTML = MOBILE_STATUS_TABS.map(t => {
    const cntText = t.key === 'all'
      ? ''
      : (t.key === 'cancel' ? ` ${cancelPending}/${counts.cancel || 0}` : ` ${counts[t.key] || 0}`);
    return `<button type="button" class="mobile-status-tab${activeStatus === t.key ? ' active' : ''}" data-mobile-status="${t.key}">${escHtml(t.label)}${cntText}</button>`;
  }).join('');

  wrap.querySelectorAll('[data-mobile-status]').forEach(btn => {
    btn.addEventListener('click', () => {
      activeStatus = btn.dataset.mobileStatus;
      if (activeStatus === 'cancel') activeCancelSubTab = 'cancel_request';
      selectedOrderIds.clear();
      renderAll();
    });
  });

  const activeBtn = wrap.querySelector('.mobile-status-tab.active');
  if (activeBtn) {
    try { activeBtn.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' }); } catch {}
  }
}

function renderMobileOrderCards(filteredList = null) {
  const listEl = document.getElementById('mobileOrdersList');
  const countLabel = document.getElementById('mobileOrderCountLabel');
  if (!listEl) return;

  const orders = Array.isArray(filteredList) ? filteredList : sortOrderList(getFilteredOrders());
  let statusTitle = (MOBILE_STATUS_TABS.find(s => s.key === activeStatus)?.label) || 'Order';
  if (activeStatus === 'cancel') {
    statusTitle = activeCancelSubTab === 'cancel_request' ? 'Cancel Request' : 'Canceled';
  }
  if (countLabel) countLabel.textContent = `${statusTitle} (${orders.length})`;

  if (orders.length === 0) {
    const hasWorker = Boolean(getEffectiveWorkerUrl());
    const hasOrders = state.orders.length > 0;
    const qText = (filters.searchQuery || '').trim();
    let crossStatusMatchCount = 0;
    if (qText && activeStatus !== 'all' && hasOrders) {
      const prevStatus = activeStatus;
      activeStatus = 'all';
      crossStatusMatchCount = getFilteredOrders({ ignoreSubTab: true }).length;
      activeStatus = prevStatus;
    }
    listEl.innerHTML = `
      <div class="erp-card" style="padding:28px 18px;text-align:center;border-radius:12px;">
        <div style="font-size:15px;font-weight:700;color:var(--text-main);margin-bottom:4px;">Belum ada pesanan</div>
        <div style="font-size:12.5px;color:var(--text-muted);margin-bottom:12px;">
          ${!hasOrders && !hasWorker
            ? 'Hubungkan Cloudflare Worker & toko Shopee di menu Mine > Integrations.'
            : (crossStatusMatchCount > 0
              ? `Ditemukan ${crossStatusMatchCount} pesanan cocok di tab All.`
              : (!hasOrders ? 'Belum ada pesanan tersinkron di akun ini.' : 'Tidak ada pesanan pada status atau filter ini.'))}
        </div>
        <button type="button" class="btn btn-primary" id="${crossStatusMatchCount > 0 ? 'mobileEmptyShowAllBtn' : 'mobileEmptySyncBtn'}" style="min-height:42px;padding:0 18px;">
          ${crossStatusMatchCount > 0 ? `Lihat di Tab All (${crossStatusMatchCount})` : (!hasOrders && !hasWorker ? 'Buka Mine > Worker' : 'Sync Shopee Sekarang')}
        </button>
      </div>
    `;
    document.getElementById('mobileEmptyShowAllBtn')?.addEventListener('click', () => {
      activeStatus = 'all';
      renderAll();
    });
    document.getElementById('mobileEmptySyncBtn')?.addEventListener('click', () => {
      if (!hasOrders && !hasWorker) switchModule('setting', true, 'worker');
      else syncFromCloudflareWorker(false);
    });
    return;
  }

  const imgLookup = buildProductImageLookup();
  const visibleSlice = orders.slice(0, Math.max(40, pageSize));

  listEl.innerHTML = visibleSlice.map(ord => {
    const total = getOrderTotal(ord);
    const items = enrichOrderItemImages(ord.items || [], imgLookup);
    const firstItem = items[0] || { sku: 'SKU', name: 'Produk Shopee', qty: 1, imageUrl: '' };
    const totalQty = items.reduce((s, it) => s + Math.max(1, Number(it.qty || 1)), 0);
    const storeShort = String(ord.storeName || ord.marketplace || 'Shopee').replace(/^Shopee:\s*/i, '');
    const thumbCode = escHtml((firstItem.sku || 'SKU').slice(0, 4));
    const thumbHtml = firstItem.imageUrl
      ? `<img src="${escHtml(firstItem.imageUrl)}" alt="${escHtml(firstItem.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" /><span style="display:none;">${thumbCode}</span>`
      : `<span>${thumbCode}</span>`;

    let primaryBtnHtml = `<button type="button" class="mobile-card-act-btn" data-m-act="print" data-id="${ord.id}">Resi</button>`;
    let secondaryBtnHtml = '';
    if (ord.status === 'new') {
      primaryBtnHtml = `<button type="button" class="mobile-card-act-btn primary" data-m-act="pack" data-id="${ord.id}">Pack</button>`;
    } else if (ord.status === 'in_process') {
      secondaryBtnHtml = `<button type="button" class="mobile-card-act-btn secondary" data-m-act="print" data-id="${ord.id}">Resi</button>`;
      primaryBtnHtml = `<button type="button" class="mobile-card-act-btn" data-m-act="ship" data-id="${ord.id}">Ship</button>`;
    } else if (ord.status === 'to_pickup') {
      secondaryBtnHtml = `<button type="button" class="mobile-card-act-btn secondary" data-m-act="print" data-id="${ord.id}">Resi</button>`;
      primaryBtnHtml = `<button type="button" class="mobile-card-act-btn primary" data-m-act="ship" data-id="${ord.id}">Shipped</button>`;
    } else if (ord.status === 'shipped') {
      secondaryBtnHtml = `<button type="button" class="mobile-card-act-btn secondary" data-m-act="print" data-id="${ord.id}">Resi</button>`;
      primaryBtnHtml = `<button type="button" class="mobile-card-act-btn" data-m-act="complete" data-id="${ord.id}">Selesai</button>`;
    } else if (ord.status === 'cancel' && ord.cancelPending) {
      secondaryBtnHtml = `<button type="button" class="mobile-card-act-btn secondary" data-m-act="refuse-cancel" data-id="${ord.id}">Tolak</button>`;
      primaryBtnHtml = `<button type="button" class="mobile-card-act-btn" data-m-act="accept-cancel" data-id="${ord.id}">Setujui</button>`;
    } else if (ord.status === 'cancel' || ord.status === 'retur') {
      primaryBtnHtml = `<button type="button" class="mobile-card-act-btn secondary" data-m-act="print-invoice" data-id="${ord.id}">Invoice</button>`;
    }

    return `
      <article class="mobile-order-card" data-m-card="${ord.id}">
        <div class="mobile-card-head">
          <div class="mobile-card-ids">
            <div class="mobile-card-internal order-no-link" data-open-detail="${ord.id}" role="button" tabindex="0" title="Klik untuk lihat detail pesanan">${escHtml(ord.internalNo)}</div>
            <div class="mobile-card-sn order-no-link" data-open-detail="${ord.id}" role="button" tabindex="0" title="Klik untuk lihat detail pesanan">${escHtml(ord.orderSn)}</div>
          </div>
          <div class="mobile-card-store" title="${escHtml(storeShort)}">
            ${renderMktBadgeHtml(ord.marketplace, 'mkt-logo-icon')}
            <span>${escHtml(storeShort)}</span>
          </div>
        </div>

        <div class="mobile-card-body">
          <div class="mobile-card-thumbs">
            <div class="mobile-card-thumb-box">
              ${thumbHtml}
              <span class="mobile-thumb-qty">${totalQty}</span>
            </div>
            <div class="mobile-card-item-text">
              <div class="mobile-card-item-name">${escHtml(firstItem.name)}</div>
              <div class="mobile-card-item-sku">${escHtml(firstItem.sku)}${items.length > 1 ? ` (+${items.length - 1} produk)` : ''}</div>
            </div>
          </div>
          <div class="mobile-card-price-col">
            <div class="mobile-card-price">${escHtml(formatIDR(total))}</div>
            <span class="mobile-card-pay ${ord.paymentMethod === 'COD' ? 'cod' : ''}">${escHtml(ord.paymentMethod)}</span>
          </div>
        </div>

        <div class="mobile-card-time" style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
          <span>${escHtml(ord.paidAt && ord.paidAt !== 'Unpaid' ? ord.paidAt : ord.createdAt)}${ord.trackingNumber ? ` · Resi: <span class="font-mono">${escHtml(ord.trackingNumber)}</span>` : ''}</span>
          ${renderMobileLabelStatusBadge(ord)}
        </div>
        ${(() => {
          const exp = getOrderExpireMeta(ord);
          if (!exp) return '';
          const styleStr = exp.isOverdue
            ? 'color:#B91C1C;background:#FEE2E2;border:1px solid #FECACA;font-weight:700;padding:2px 6px;border-radius:4px;display:inline-block;'
            : (exp.isSoon
              ? 'color:#B45309;background:#FEF3C7;border:1px solid #FDE68A;font-weight:600;padding:2px 6px;border-radius:4px;display:inline-block;'
              : 'color:#6B7280;');
          return `<div style="margin-top:4px;font-size:11px;line-height:1.3;"><span style="${styleStr}">${exp.isOverdue ? 'Lewat Batas' : 'Expired'}: ${escHtml(exp.text)}</span></div>`;
        })()}

        ${ord.note ? `<div style="margin:6px 0 2px;padding:5px 8px;background:#FEF3C7;color:#92400E;border:1px solid #FDE68A;border-radius:6px;font-size:11.5px;line-height:1.35;"><strong>${ord.buyerNote ? 'Catatan Pembeli' : 'Catatan'}:</strong> ${escHtml(ord.note)}</div>` : ''}

        <div class="mobile-card-foot">
          <span class="mobile-card-courier" title="${escHtml(ord.courier)}">${escHtml(ord.courier)}</span>
          <div class="mobile-card-actions">
            ${secondaryBtnHtml}
            ${primaryBtnHtml}
          </div>
        </div>
      </article>
    `;
  }).join('');

  listEl.querySelectorAll('[data-open-detail]').forEach(el => {
    const open = (e) => {
      e.stopPropagation();
      openOrderDetailModal(el.dataset.openDetail);
    };
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open(e);
      }
    });
  });

  listEl.querySelectorAll('[data-m-act]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ord = state.orders.find(o => o.id === btn.dataset.id);
      if (!ord) return;
      const act = btn.dataset.mAct;
      if (act === 'print') return printOrders([ord], 'label');
      if (act === 'print-invoice') return printOrders([ord], 'invoice');
      if (act === 'return-in-process') return handleSingleRowAction('return-in-process', ord.id);
      if (act === 'pack' || act === 'ship' || act === 'complete' || act === 'accept-cancel' || act === 'refuse-cancel') {
        return handlePrimaryToolbarAction(act, [ord], btn);
      }
    });
  });
}

function openMobileFilterSheet() {
  const body = document.getElementById('mobileFilterSheetBody');
  if (!body) return;
  const statusBasePool = getFilteredOrders({ ignoreAllFilterChips: true, ignoreSubTab: activeStatus !== 'cancel' });
  const collect = (fn) => {
    const counts = new Map();
    for (const o of statusBasePool) {
      const v = fn(o);
      if (v) counts.set(v, (counts.get(v) || 0) + 1);
    }
    return Array.from(counts.entries());
  };
  const mkts = collect(o => o.marketplace);
  const stores = collect(o => o.storeName);
  const couriers = collect(o => o.courier);
  const warehouses = collect(o => o.warehouse || 'Default Warehouse');

  const mkSelect = (id, label, entries, cur) => `
    <div class="field-group">
      <label class="field-label" for="${id}">${escHtml(label)}</label>
      <select id="${id}" class="erp-select">
        <option value="All">Semua</option>
        ${entries.map(([v, cnt]) => `<option value="${escHtml(v)}"${cur === v ? ' selected' : ''}>${escHtml(v)}${cnt !== null ? ` (${cnt})` : ''}</option>`).join('')}
      </select>
    </div>
  `;

  body.innerHTML = `
    ${mkSelect('mfMkt', 'Marketplace', mkts, filters.marketplace)}
    ${mkSelect('mfStore', 'Toko', stores, filters.store)}
    ${mkSelect('mfLogistics', 'Kurir / Logistik', couriers, filters.logistics)}
    ${mkSelect('mfWarehouse', 'Warehouse / Gudang', warehouses, filters.warehouse)}
    ${mkSelect('mfPrintStatus', 'Print Status (Resi / Summary)', [
      ['Ready to Print(label)', statusBasePool.filter(o => matchesChipValue(o, 'printStatus', 'Ready to Print(label)')).length],
      ['Not Printed(label)', statusBasePool.filter(o => matchesChipValue(o, 'printStatus', 'Not Printed(label)')).length],
      ['Printed(label)', statusBasePool.filter(o => matchesChipValue(o, 'printStatus', 'Printed(label)')).length],
      ['Not Printed(summary list)', statusBasePool.filter(o => matchesChipValue(o, 'printStatus', 'Not Printed(summary list)')).length],
      ['Printed(summary list)', statusBasePool.filter(o => matchesChipValue(o, 'printStatus', 'Printed(summary list)')).length]
    ], filters.printStatus)}
    ${mkSelect('mfPay', 'Metode Pembayaran', [['COD', null], ['Prepaid', null]], filters.paymentQuick)}
    ${mkSelect('mfNotes', 'Catatan Pembeli', [
      ['Ada Catatan Pembeli', statusBasePool.filter(o => orderHasBuyerNote(o)).length],
      ['Tanpa Catatan Pembeli', statusBasePool.filter(o => !orderHasBuyerNote(o)).length]
    ], filters.adv.notes === 'has' ? 'Ada Catatan Pembeli' : (filters.adv.notes === 'none' ? 'Tanpa Catatan Pembeli' : 'All'))}
    ${mkSelect('mfPkg', 'Tipe Paket', [['Single Item(1 qty)', null], ['Single Item(multiple qty)', null], ['Multiple Items', null]], filters.packageType)}
    <div class="field-group">
      <label class="field-label" for="mfTimeBasis">Dasar Waktu</label>
      <select id="mfTimeBasis" class="erp-select">
        ${Object.entries(TIME_BASIS_LABELS).map(([k, lbl]) => `<option value="${k}"${(filters.timeBasis || 'order_time') === k ? ' selected' : ''}>${escHtml(lbl)}</option>`).join('')}
      </select>
    </div>
    <div class="field-group">
      <label class="field-label" for="mfTime">Rentang Waktu</label>
      <select id="mfTime" class="erp-select">
        ${['All', 'Today', 'Yesterday', '7 days', '30 days', '90 days'].map(v => `<option value="${v}"${(filters.timeRange === 'Order Time' ? 'All' : (filters.timeRange || 'All')) === v ? ' selected' : ''}>${v}</option>`).join('')}
      </select>
    </div>
  `;
  openModal('mobileFilterSheet');
}

function openMobileBulkSheet() {
  const titleEl = document.getElementById('mobileBulkSheetTitle');
  const quickEl = document.getElementById('mobileBulkQuickBar');
  const bodyEl = document.getElementById('mobileBulkSheetBody');
  if (!quickEl || !bodyEl) return;

  const filtered = sortOrderList(getFilteredOrders());
  const statusTitles = {
    new: 'Bulk Pack',
    in_process: 'Bulk Ship & Label',
    to_pickup: 'Bulk Actions · To Pickup',
    shipped: 'Bulk Shipped Actions'
  };
  if (titleEl) titleEl.textContent = statusTitles[activeStatus] || 'Bulk Actions';

  const quickActions = [];
  if (activeStatus === 'new') quickActions.push({ id: 'pack', label: `Pack Semua (${filtered.length})`, cls: 'btn-primary' });
  if (activeStatus === 'in_process') quickActions.push({ id: 'ship', label: `Ship ke To Pickup (${filtered.length})`, cls: 'btn-primary' });
  if (activeStatus === 'to_pickup') {
    quickActions.push({ id: 'ship', label: `Move to Shipped (${filtered.length})`, cls: 'btn-primary' });
    quickActions.push({ id: 'return-in-process', label: `Move to In-Process (${filtered.length})`, cls: 'btn-secondary' });
  }
  if (activeStatus === 'cancel' && activeCancelSubTab === 'cancel_request') {
    quickActions.push({ id: 'accept-cancel', label: `Accept Semua (${filtered.length})`, cls: 'btn-primary' });
    quickActions.push({ id: 'refuse-cancel', label: `Refuse Semua (${filtered.length})`, cls: 'btn-danger' });
  }
  quickActions.push({ id: 'print-label', label: 'Print Resi PDF', cls: 'btn-secondary' });
  quickActions.push({ id: 'print-picklist', label: 'Print Summary List', cls: 'btn-secondary' });
  if (filtered.some(o => o.labelPrinted || o.pickListPrinted || o.invoicePrinted || o.receiptPrinted)) {
    quickActions.push({ id: 'unmark-print', label: 'Unmark Cetak', cls: 'btn-danger' });
  }
  quickActions.push({ id: 'sync', label: 'Sync Shopee', cls: 'btn-secondary' });

  quickEl.innerHTML = quickActions.map(a => `<button type="button" class="btn ${a.cls}" data-mb-quick="${a.id}" style="min-height:36px;flex-shrink:0;">${escHtml(a.label)}</button>`).join('');
  quickEl.querySelectorAll('[data-mb-quick]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const act = btn.dataset.mbQuick;
      closeModal('mobileBulkSheet');
      if (act === 'sync') return syncFromCloudflareWorker(false);
      if (act === 'print-picklist') return printOrders(filtered, 'picklist');
      if (act === 'unmark-print') return unmarkOrderPrint(filtered, 'all');
      await handlePrimaryToolbarAction(act, filtered, btn);
    });
  });

  if (filtered.length === 0) {
    bodyEl.innerHTML = `<div class="erp-card" style="padding:28px 16px;text-align:center;color:var(--text-muted);">Tidak ada pesanan pada tab ini untuk diproses massal.</div>`;
    openModal('mobileBulkSheet');
    return;
  }

  const groups = new Map();
  for (const ord of filtered) {
    const courier = ord.courier || 'Lainnya';
    const storeShort = String(ord.storeName || 'Shopee').replace(/^Shopee:\s*/i, '');
    const mkt = ord.marketplace || 'Shopee';
    const key = `${courier}|||${storeShort}|||${mkt}`;
    if (!groups.has(key)) groups.set(key, { courier, storeShort, mkt, list: [] });
    groups.get(key).list.push(ord);
  }

  let groupActionLabel = 'Print Resi';
  let groupActionKey = 'print-label';
  if (activeStatus === 'new') { groupActionLabel = 'Bulk Pack'; groupActionKey = 'pack'; }
  else if (activeStatus === 'in_process') { groupActionLabel = 'Bulk Ship'; groupActionKey = 'ship'; }
  else if (activeStatus === 'to_pickup') { groupActionLabel = 'Bulk Shipped'; groupActionKey = 'ship'; }

  const groupEntries = Array.from(groups.values()).sort((a, b) => b.list.length - a.list.length);
  bodyEl.innerHTML = groupEntries.map((g, idx) => `
    <div class="mobile-bulk-group-card">
      <div class="mobile-bulk-group-head">${escHtml(g.courier)}</div>
      <div class="mobile-bulk-group-row">
        <div>
          <div style="font-size:13.5px;font-weight:600;color:var(--text-main);display:flex;align-items:center;gap:6px;">
            ${renderMktBadgeHtml(g.mkt, 'mkt-logo-icon')}
            <span>${escHtml(g.storeShort)} - ${escHtml(g.mkt)}</span>
          </div>
          <div style="font-size:12px;color:var(--text-muted);margin-top:3px;">Total <strong>${g.list.length}</strong> Order</div>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          ${activeStatus === 'to_pickup' ? `<button type="button" class="mobile-card-act-btn secondary" data-mb-group-idx="${idx}" data-mb-group-act="return-in-process">In-Process</button>` : ''}
          <button type="button" class="mobile-card-act-btn" data-mb-group-idx="${idx}" data-mb-group-act="${groupActionKey}">${escHtml(groupActionLabel)}</button>
        </div>
      </div>
    </div>
  `).join('');

  bodyEl.querySelectorAll('[data-mb-group-idx]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.mbGroupIdx);
      const act = btn.dataset.mbGroupAct;
      const g = groupEntries[idx];
      if (!g) return;
      closeModal('mobileBulkSheet');
      await handlePrimaryToolbarAction(act, g.list, btn);
    });
  });

  openModal('mobileBulkSheet');
}

// --- Summary List Template Editor & Live Preview ---
function readSummaryTemplateFromForm() {
  const val = (id, fb) => {
    const el = document.getElementById(id);
    return el ? el.value : fb;
  };
  const checked = (id, fb) => {
    const el = document.getElementById(id);
    return el ? Boolean(el.checked) : fb;
  };
  const fallback = getActiveSummaryTemplate();
  return normalizeSummaryTemplate({
    title: val('tplTitleInput', fallback.title),
    subtitle: val('tplSubtitleInput', fallback.subtitle),
    paperSize: val('tplPaperSizeSel', fallback.paperSize),
    orientation: val('tplOrientationSel', fallback.orientation),
    fontSize: Number(val('tplFsNameInput', val('tplFontSizeSel', fallback.fontSize))),
    marginMm: Number(val('tplMarginMmInput', fallback.marginMm)),
    cellPadMm: Number(val('tplCellPadMmInput', fallback.cellPadMm)),
    rowGapMm: Number(val('tplRowGapMmInput', fallback.rowGapMm)),
    fsTitle: Number(val('tplFsTitleInput', fallback.fsTitle)),
    fsSubtitle: Number(val('tplFsSubtitleInput', fallback.fsSubtitle)),
    fsMeta: Number(val('tplFsMetaInput', fallback.fsMeta)),
    fsGroup: Number(val('tplFsGroupInput', fallback.fsGroup)),
    fsHeader: Number(val('tplFsHeaderInput', fallback.fsHeader)),
    fsName: Number(val('tplFsNameInput', fallback.fsName)),
    fsSku: Number(val('tplFsSkuInput', fallback.fsSku)),
    fsVar: Number(val('tplFsVarInput', fallback.fsVar)),
    fsOrders: Number(val('tplFsOrdersInput', fallback.fsOrders)),
    fsPrice: Number(val('tplFsPriceInput', fallback.fsPrice)),
    fsQty: Number(val('tplFsQtyInput', fallback.fsQty)),
    fsFooter: Number(val('tplFsFooterInput', fallback.fsFooter)),
    sortBy: val('tplSortBySel', fallback.sortBy),
    groupBy: val('tplGroupBySel', fallback.groupBy),
    headerBg: val('tplHeaderBgInput', fallback.headerBg),
    showDate: checked('tplShowDate', fallback.showDate),
    showSummaryStats: checked('tplShowSummaryStats', fallback.showSummaryStats),
    colNo: checked('tplColNo', fallback.colNo),
    colName: checked('tplColName', fallback.colName),
    colSku: checked('tplColSku', fallback.colSku),
    colVariation: checked('tplColVariation', fallback.colVariation),
    colQty: checked('tplColQty', fallback.colQty),
    colPrice: checked('tplColPrice', fallback.colPrice),
    colOrderSns: checked('tplColOrderSns', fallback.colOrderSns),
    colNotes: checked('tplColNotes', fallback.colNotes),
    showSignature: checked('tplShowSignature', fallback.showSignature),
    footerText: val('tplFooterInput', fallback.footerText)
  });
}

function renderSummaryTemplatePreview(tplOverride = null) {
  const box = document.getElementById('summaryTemplatePreviewBox');
  if (!box) return;
  const tpl = normalizeSummaryTemplate(tplOverride || readSummaryTemplateFromForm());
  const sampleOrders = state.orders.length > 0
    ? state.orders.slice(0, 5)
    : [
        { orderSn: '261218DEMO01', storeName: 'Shopee: Toko Contoh', courier: 'Shopee-ID-SPX', items: [{ sku: 'PRF-SCND-30', name: 'Parfum Inspired Scandalous', variation: 'Pink Sweet 30ml', qty: 2, unitPrice: 18000 }] },
        { orderSn: '261218DEMO02', storeName: 'Shopee: Toko Contoh', courier: 'Shopee-ID-J&T', items: [{ sku: 'PRF-BACR-50', name: 'Parfum Inspired Baccarat', variation: 'Gold Edition 50ml', qty: 1, unitPrice: 32000 }] }
      ];
  const groups = aggregateSummaryGroups(sampleOrders, tpl);
  const totalSku = groups.reduce((s, g) => s + g.rows.length, 0);
  const totalItems = groups.reduce((s, g) => s + g.totalItems, 0);
  const hdrBgCss = tpl.headerBg === 'purple' ? '#4934b2' : (tpl.headerBg === 'dark' ? '#111827' : '#F1F5F9');
  const hdrColorCss = tpl.headerBg === 'light' ? '#111827' : '#FFFFFF';
  const maxPaperWidth = tpl.paperSize === '100x150' ? '340px' : (tpl.orientation === 'landscape' ? '100%' : '540px');
  const paperPadPx = Math.max(2, Math.round(tpl.marginMm * 2.2));
  const cellPadPx = Math.max(1, Math.round(tpl.cellPadMm * 3));
  const rowGapPx = Math.max(0, Math.round(tpl.rowGapMm * 3));

  const colsHtml = [];
  if (tpl.colNo) colsHtml.push({ key: 'no', label: 'No', align: 'left' });
  if (tpl.colName) colsHtml.push({ key: 'name', label: 'Nama Produk', align: 'left', width: '44%' });
  if (tpl.colSku || tpl.colVariation) {
    const svLabel = (tpl.colSku && tpl.colVariation) ? 'SKU / Variasi' : (tpl.colSku ? 'SKU' : 'Variasi');
    colsHtml.push({ key: 'sku_var', label: svLabel, align: 'left', width: '25%' });
  }
  if (tpl.colOrderSns) colsHtml.push({ key: 'orders', label: 'No. Order', align: 'left' });
  if (tpl.colPrice) colsHtml.push({ key: 'price', label: 'Harga', align: 'right' });
  if (tpl.colNotes) colsHtml.push({ key: 'notes', label: 'Cek', align: 'center' });
  if (tpl.colQty) colsHtml.push({ key: 'qty', label: 'Qty', align: 'center' });
  if (!colsHtml.length) colsHtml.push({ key: 'name', label: 'Produk', align: 'left' }, { key: 'qty', label: 'Qty', align: 'center' });

  const qtyDiaPx = Math.max(18, Math.round(tpl.fsQty * 2.1));
  const tablesHtml = groups.map(grp => {
    const rowsHtml = grp.rows.map((r, i) => `
      <tr>
        ${colsHtml.map(c => {
          const tdStyle = `padding:${cellPadPx + Math.round(rowGapPx / 2)}px ${cellPadPx}px;vertical-align:middle;`;
          if (c.key === 'no') return `<td style="${tdStyle}font-size:${tpl.fsName}pt;">${i + 1}</td>`;
          if (c.key === 'name') return `<td style="${tdStyle}font-size:${tpl.fsName}pt;">${escHtml(r.name)}</td>`;
          if (c.key === 'sku_var') {
            return `<td style="${tdStyle}">${tpl.colSku ? `<div class="font-mono" style="font-size:${tpl.fsSku}pt;font-weight:700;color:#111827;">${escHtml(r.sku)}</div>` : ''}${tpl.colVariation ? `<div style="font-size:${tpl.fsVar}pt;color:#6B7280;margin-top:2px;">${escHtml(r.variation)}</div>` : ''}</td>`;
          }
          if (c.key === 'orders') return `<td class="font-mono" style="${tdStyle}font-size:${tpl.fsOrders}pt;">${escHtml(r.orderList)}</td>`;
          if (c.key === 'price') return `<td style="${tdStyle}text-align:right;font-size:${tpl.fsPrice}pt;">${escHtml(formatIDR(r.unitPrice))}</td>`;
          if (c.key === 'notes') return `<td style="${tdStyle}text-align:center;font-size:${tpl.fsName}pt;">[ ]</td>`;
          if (c.key === 'qty') return `<td style="${tdStyle}text-align:center;"><span class="summary-qty-circle" style="min-width:${qtyDiaPx}px;height:${qtyDiaPx}px;font-size:${tpl.fsQty}pt;">${r.qty}</span></td>`;
          return `<td style="${tdStyle}"></td>`;
        }).join('')}
      </tr>
    `).join('');

    return `
      ${tpl.groupBy !== 'none' ? `<div style="margin-top:10px;font-weight:700;font-size:${tpl.fsGroup}pt;">${escHtml(grp.label)} (${grp.orderCount} Order · ${grp.totalItems} Pcs)</div>` : ''}
      <table class="summary-preview-table">
        <thead>
          <tr>${colsHtml.map(c => `<th style="background:${hdrBgCss};color:${hdrColorCss};text-align:center;vertical-align:middle;font-size:${tpl.fsHeader}pt;padding:${cellPadPx}px;${c.width ? `width:${c.width};` : ''}">${escHtml(c.label)}</th>`).join('')}</tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;
  }).join('');

  box.innerHTML = `
    <div class="summary-preview-paper" style="max-width:${maxPaperWidth};margin:0 auto;padding:${paperPadPx}px;">
      <div style="font-weight:800;font-size:${tpl.fsTitle}pt;line-height:1.25;color:#111827;">${escHtml(tpl.title || 'SUMMARY LIST')}</div>
      ${tpl.subtitle ? `<div style="font-size:${tpl.fsSubtitle}pt;color:#4B5563;margin-top:2px;">${escHtml(tpl.subtitle)}</div>` : ''}
      ${tpl.showSummaryStats ? `<div style="font-size:${tpl.fsMeta}pt;color:#374151;margin-top:6px;">Paket: <strong>${sampleOrders.length}</strong> | SKU Unik: <strong>${totalSku}</strong> | Total Item: <strong>${totalItems}</strong></div>` : ''}
      ${tpl.showDate ? `<div style="font-size:${tpl.fsMeta}pt;color:#6B7280;margin-top:2px;">Waktu Cetak: ${escHtml(new Date().toLocaleString('id-ID'))}</div>` : ''}
      ${tablesHtml}
      ${tpl.showSignature ? `
        <div style="display:flex;justify-content:space-between;gap:18px;margin-top:16px;font-size:${tpl.fsFooter}pt;color:#374151;">
          <div style="flex:1;"><div style="margin-bottom:22px;">Disiapkan (Picker):</div><div style="border-top:1px solid #9CA3AF;padding-top:2px;">Tanda Tangan</div></div>
          <div style="flex:1;"><div style="margin-bottom:22px;">Diperiksa (Packer):</div><div style="border-top:1px solid #9CA3AF;padding-top:2px;">Tanda Tangan</div></div>
        </div>
      ` : ''}
      ${tpl.footerText ? `<div style="margin-top:12px;font-size:${tpl.fsFooter}pt;font-style:italic;color:#6B7280;">${escHtml(tpl.footerText)}</div>` : ''}
    </div>
  `;
}

function fillSummaryTemplateForm() {
  const tpl = getActiveSummaryTemplate();
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v ?? ''); };
  const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
  setVal('tplTitleInput', tpl.title);
  setVal('tplSubtitleInput', tpl.subtitle);
  setVal('tplPaperSizeSel', tpl.paperSize);
  setVal('tplOrientationSel', tpl.orientation);
  setVal('tplFontSizeSel', tpl.fsName);
  setVal('tplMarginMmInput', tpl.marginMm);
  setVal('tplCellPadMmInput', tpl.cellPadMm);
  setVal('tplRowGapMmInput', tpl.rowGapMm);
  setVal('tplFsTitleInput', tpl.fsTitle);
  setVal('tplFsSubtitleInput', tpl.fsSubtitle);
  setVal('tplFsMetaInput', tpl.fsMeta);
  setVal('tplFsGroupInput', tpl.fsGroup);
  setVal('tplFsHeaderInput', tpl.fsHeader);
  setVal('tplFsNameInput', tpl.fsName);
  setVal('tplFsSkuInput', tpl.fsSku);
  setVal('tplFsVarInput', tpl.fsVar);
  setVal('tplFsOrdersInput', tpl.fsOrders);
  setVal('tplFsPriceInput', tpl.fsPrice);
  setVal('tplFsQtyInput', tpl.fsQty);
  setVal('tplFsFooterInput', tpl.fsFooter);
  setVal('tplSortBySel', tpl.sortBy);
  setVal('tplGroupBySel', tpl.groupBy);
  setVal('tplHeaderBgInput', tpl.headerBg);
  setChk('tplShowDate', tpl.showDate);
  setChk('tplShowSummaryStats', tpl.showSummaryStats);
  setChk('tplColNo', tpl.colNo);
  setChk('tplColName', tpl.colName);
  setChk('tplColSku', tpl.colSku);
  setChk('tplColVariation', tpl.colVariation);
  setChk('tplColQty', tpl.colQty);
  setChk('tplColPrice', tpl.colPrice);
  setChk('tplColOrderSns', tpl.colOrderSns);
  setChk('tplColNotes', tpl.colNotes);
  setChk('tplShowSignature', tpl.showSignature);
  setVal('tplFooterInput', tpl.footerText);
  renderSummaryTemplatePreview(tpl);
}

// --- Live Marketplace Chat Workspace (Web + Mobile) ---
const JAKARTA_CHAT_DATE_DTF = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta',
  day: '2-digit',
  month: 'short',
  year: 'numeric'
});
const JAKARTA_CHAT_TIME_DTF = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

function fmtChatDateLabel(raw) {
  const ms = normalizeEpochMs(raw);
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return JAKARTA_CHAT_DATE_DTF.format(d);
  } catch {
    return '';
  }
}

function fmtChatTs(raw) {
  const ms = normalizeEpochMs(raw);
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  try {
    const dateStr = JAKARTA_CHAT_DATE_DTF.format(d);
    const timeStr = JAKARTA_CHAT_TIME_DTF.format(d);
    return `${dateStr}, ${timeStr}`;
  } catch {
    return '';
  }
}

function buildFallbackOrderChats() {
  const seen = new Set();
  const out = [];
  for (const ord of state.orders) {
    const buyer = cleanText(ord.buyerUsername || ord.recipientMasked || '');
    if (!buyer || buyer.includes('****')) continue;
    const sid = cleanText(ord.shopId || '');
    const key = `order:${sid}:${buyer.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      convKey: key,
      isOrderFallback: true,
      conversation_id: '',
      to_id: 0,
      to_name: buyer,
      shop_id: sid,
      shop_name: String(ord.storeName || 'Shopee').replace(/^Shopee:\s*/i, ''),
      latest_message_content: { text: `Pesanan ${ord.orderSn} (${ord.status}) · ${ord.courier}` },
      last_message_timestamp: Math.floor((Number(ord.createdTs || Date.now())) / 1000),
      unread_count: 0,
      orderSn: ord.orderSn
    });
    if (out.length >= 25) break;
  }
  return out;
}

function getChatConversationsList() {
  const live = Array.isArray(chatState.conversations) ? chatState.conversations : [];
  const base = live.length > 0 ? live : buildFallbackOrderChats();
  const q = (chatState.search || '').trim().toLowerCase();
  return base.filter(c => {
    if (chatState.storeFilter !== 'All' && String(c.shop_id || '') !== String(chatState.storeFilter)) return false;
    if (chatState.filter === 'unread' && Number(c.unread_count || 0) <= 0) return false;
    if (q) {
      const hay = `${c.to_name || ''} ${c.shop_name || ''} ${c.latest_message_content?.text || ''} ${c.orderSn || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function updateChatUnreadBadge(allConvs) {
  const unreadTotal = (allConvs || []).reduce((s, c) => s + Number(c.unread_count || 0), 0);
  const badge = document.getElementById('topChatUnreadBadge');
  if (badge) {
    if (unreadTotal > 0) {
      badge.style.display = 'inline-block';
      badge.textContent = unreadTotal > 99 ? '99+' : String(unreadTotal);
    } else {
      badge.style.display = 'none';
    }
  }
}

function isSellerChatMessage(m, conv) {
  if (!m || typeof m !== 'object') return false;
  if (Boolean(m.isSeller) || String(m.source_type || '').toLowerCase() === 'seller') return true;
  const fromId = String(m.from_id || '').trim();
  const toId = String(m.to_id || '').trim();
  const fromShopId = String(m.from_shop_id || '').trim();
  const convShopId = String(conv?.shop_id || '').trim();
  const buyerId = String(conv?.to_id || '').trim();
  if (convShopId && fromShopId && Number(fromShopId) > 0 && fromShopId === convShopId) return true;
  if (convShopId && fromId && fromId === convShopId) return true;
  if (buyerId && Number(buyerId) > 0) {
    if (fromId === buyerId) return false;
    if (toId === buyerId && fromId && fromId !== buyerId) return true;
    if (fromId && Number(fromId) > 0 && fromId !== buyerId) return true;
  }
  return false;
}

function renderChatMessagesHtml(conv) {
  if (!conv) return `<div class="empty-state-box">Pilih percakapan pembeli untuk melihat riwayat pesan.</div>`;
  const msgs = chatState.messagesByConv[conv.convKey] || [];
  if (conv.isOrderFallback) {
    const relatedOrder = state.orders.find(o => o.orderSn === conv.orderSn || (o.buyerUsername || '').toLowerCase() === String(conv.to_name || '').toLowerCase());
    const ordDate = fmtChatDateLabel(conv.last_message_timestamp);
    return `
      ${ordDate ? `<div class="chat-date-divider"><span>${escHtml(ordDate)}</span></div>` : ''}
      <div class="chat-bubble-row buyer">
        <div class="chat-bubble">Konteks Pesanan: <strong>${escHtml(conv.orderSn || '-')}</strong>${relatedOrder ? `<br/>Produk: ${escHtml((relatedOrder.items || []).map(i => `${i.name} x${i.qty}`).join(', '))}<br/>Status: ${escHtml(relatedOrder.status)} · Resi: ${escHtml(relatedOrder.trackingNumber || '-')}` : ''}</div>
        <div class="chat-bubble-meta">Data Order Shopee · ${escHtml(fmtChatTs(conv.last_message_timestamp))}</div>
      </div>
      ${msgs.map(m => {
        const tsVal = m.created_timestamp || m.message_timestamp || m.ts || m.timestamp;
        return `
        <div class="chat-bubble-row ${m.isSeller ? 'seller' : 'buyer'}">
          <div class="chat-bubble">${escHtml(m.text)}</div>
          <div class="chat-bubble-meta">${escHtml(m.sender || (m.isSeller ? 'Toko Anda' : conv.to_name))} · ${escHtml(fmtChatTs(tsVal))}</div>
        </div>
      `;
      }).join('')}
    `;
  }
  if (!msgs.length) {
    return `<div class="empty-state-box">Belum ada riwayat pesan pada percakapan ini, atau sedang memuat pesan...</div>`;
  }
  let lastDateLbl = '';
  return msgs.map(m => {
    const tsVal = m.created_timestamp || m.message_timestamp || m.ts || m.timestamp;
    const curDateLbl = fmtChatDateLabel(tsVal);
    const dividerHtml = (curDateLbl && curDateLbl !== lastDateLbl)
      ? `<div class="chat-date-divider"><span>${escHtml(curDateLbl)}</span></div>`
      : '';
    if (curDateLbl) lastDateLbl = curDateLbl;
    const isSeller = isSellerChatMessage(m, conv);
    const txt = m.content?.text || m.text || (m.message_type ? `[${m.message_type}]` : '[Pesan]');
    return `
      ${dividerHtml}
      <div class="chat-bubble-row ${isSeller ? 'seller' : 'buyer'}">
        <div class="chat-bubble">${escHtml(txt)}</div>
        <div class="chat-bubble-meta">${isSeller ? 'Toko Anda' : escHtml(conv.to_name || 'Pembeli')} · ${escHtml(fmtChatTs(tsVal))}</div>
      </div>
    `;
  }).join('');
}

function renderChatWorkspace() {
  const allLive = Array.isArray(chatState.conversations) ? chatState.conversations : [];
  updateChatUnreadBadge(allLive);

  // Sync store filter selects
  const storeOpts = (state.authorizedStores || []).map(s => `<option value="${escHtml(s.shop_id)}">${escHtml(s.shop_name || `Shopee #${s.shop_id}`)}</option>`).join('');
  ['desktopChatStoreFilter', 'mobileChatStoreFilter'].forEach(selId => {
    const el = document.getElementById(selId);
    if (!el) return;
    el.innerHTML = `<option value="All">Semua Toko Terhubung</option>${storeOpts}`;
    el.value = chatState.storeFilter || 'All';
  });

  // Permission / status banner
  const cfBase = getEffectiveWorkerUrl();
  let bannerText = '';
  if (!cfBase) {
    bannerText = 'URL Cloudflare Worker belum diisi. Hubungkan toko di Setting > Integrasi Marketplace agar inbox chat Shopee live dapat dimuat.';
  } else if (chatState.needsPermission) {
    bannerText = `Akses Shopee Seller Chat API pada App Partner Shopee belum aktif atau Worker perlu deploy ulang (${chatState.permissionMsg || 'permission/scope'}). Di bawah ini Anda tetap bisa memakai data pembeli dari order tersinkron + Draft AI.`;
  } else if (allLive.length === 0 && chatState.loadedOnce) {
    bannerText = 'Belum ada percakapan Shopee Chat yang tertarik dari API Shopee. Pastikan Worker terbaru sudah di-deploy dan izin Seller Chat aktif di Shopee Open Platform.';
  }

  ['desktopChatPermissionBanner', 'mobileChatPermissionBanner'].forEach(bId => {
    const bEl = document.getElementById(bId);
    if (!bEl) return;
    if (bannerText) {
      bEl.style.display = 'block';
      bEl.textContent = bannerText;
    } else {
      bEl.style.display = 'none';
      bEl.textContent = '';
    }
  });

  const filteredConvs = getChatConversationsList();
  if (chatState.selectedConvKey && !filteredConvs.some(c => c.convKey === chatState.selectedConvKey)) {
    chatState.selectedConvKey = '';
  }
  if (!isMobileSurface() && !chatState.selectedConvKey && filteredConvs.length > 0) {
    chatState.selectedConvKey = filteredConvs[0].convKey;
  }
  const activeConv = filteredConvs.find(c => c.convKey === chatState.selectedConvKey) || null;

  // Desktop Chat Thread List & Conversation
  const dListEl = document.getElementById('desktopChatThreadList');
  if (dListEl) {
    if (!filteredConvs.length) {
      dListEl.innerHTML = `<div class="empty-state-box" style="padding:24px 12px;">Belum ada percakapan yang sesuai.</div>`;
    } else {
      dListEl.innerHTML = filteredConvs.map(c => {
        const preview = c.latest_message_content?.text || c.latest_message_type || 'Pesan Shopee';
        const unread = Number(c.unread_count || 0);
        return `
          <button type="button" class="chat-thread-item${c.convKey === chatState.selectedConvKey ? ' active' : ''}" data-chat-conv="${escHtml(c.convKey)}">
            <span class="chat-avatar">${escHtml(String(c.to_name || 'P').charAt(0).toUpperCase())}</span>
            <div style="flex:1;min-width:0;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                <span style="font-weight:700;font-size:12.5px;color:var(--text-main);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(c.to_name || 'Pembeli')}</span>
                <span style="font-size:10.5px;color:var(--text-muted);flex-shrink:0;">${escHtml(fmtChatTs(c.last_message_timestamp || c.latest_message_timestamp || c.update_time || c.updated_at))}</span>
              </div>
              <div style="font-size:11px;color:var(--erp-purple);margin-top:1px;display:inline-flex;align-items:center;gap:4px;">${renderMktBadgeHtml('Shopee', 'mkt-logo-icon')}<span>${escHtml(c.shop_name || 'Shopee')}</span></div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:3px;">
                <span style="font-size:11.5px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(preview)}</span>
                ${unread > 0 ? `<span class="chat-unread-pill">${unread}</span>` : ''}
              </div>
            </div>
          </button>
        `;
      }).join('');
      dListEl.querySelectorAll('[data-chat-conv]').forEach(btn => {
        btn.addEventListener('click', () => openChatConversation(btn.dataset.chatConv, false));
      });
    }
  }

  const dHeaderEl = document.getElementById('desktopChatHeader');
  const dMsgsEl = document.getElementById('desktopChatMessageList');
  if (dHeaderEl && dMsgsEl) {
    if (activeConv) {
      dHeaderEl.innerHTML = `
        <div>
          <div style="font-weight:700;font-size:13.5px;color:var(--text-main);">${escHtml(activeConv.to_name || 'Pembeli')}</div>
          <div style="font-size:11.5px;color:var(--text-muted);">${escHtml(activeConv.shop_name || 'Shopee')}${activeConv.orderSn ? ` · Order ${escHtml(activeConv.orderSn)}` : ''}</div>
        </div>
        <span style="font-size:11px;color:var(--text-muted);">${activeConv.isOrderFallback ? 'Konteks Order' : `Conv ID: ${escHtml(activeConv.conversation_id)}`}</span>
      `;
      dMsgsEl.innerHTML = renderChatMessagesHtml(activeConv);
      dMsgsEl.scrollTop = dMsgsEl.scrollHeight;
    } else {
      dMsgsEl.innerHTML = `<div class="empty-state-box">Pilih salah satu chat pembeli di sebelah kiri.</div>`;
    }
  }

  // Mobile Chat Header, List & Thread
  const hintEl = document.getElementById('mobileChatModeHint');
  const toggleBtn = document.getElementById('mobileChatToggleBtn');
  const personaEl = document.getElementById('mobileChatPersonaSummary');
  const a = state.aiChat || {};
  if (hintEl) {
    hintEl.textContent = a.enabled
      ? `AI Aktif (${a.autoSendMode === 'draft_only' ? 'Simpan Draft' : 'Kirim Otomatis'}) · ${allLive.length} Chat Live`
      : `AI Nonaktif · ${allLive.length} Chat Live`;
    hintEl.style.color = a.enabled ? 'var(--success)' : 'var(--text-muted)';
  }
  if (toggleBtn) toggleBtn.textContent = a.enabled ? 'Matikan AI' : 'Aktifkan AI';
  if (personaEl) {
    const tonePreview = normalizeAiToneDescription(a.tone);
    const faqCount = normalizeAiFaqs(a.faqs, a.storeKnowledge).filter(f => f.question.trim() || f.answer.trim()).length;
    personaEl.textContent = `Persona: ${a.shopPersona || 'Admin Toko'} · ${faqCount} FAQ · ${tonePreview.slice(0, 48)}${tonePreview.length > 48 ? '...' : ''}`;
  }

  const mListEl = document.getElementById('mobileChatThreadList');
  if (mListEl) {
    if (!filteredConvs.length) {
      mListEl.innerHTML = `<div class="empty-state-box" style="padding:28px 14px;">Belum ada percakapan chat pembeli.</div>`;
    } else {
      mListEl.innerHTML = filteredConvs.map(c => {
        const preview = c.latest_message_content?.text || c.latest_message_type || 'Pesan Shopee';
        const unread = Number(c.unread_count || 0);
        return `
          <button type="button" class="m-chat-thread-item${c.convKey === chatState.selectedConvKey ? ' active' : ''}" data-m-chat-conv="${escHtml(c.convKey)}">
            <span class="chat-avatar">${escHtml(String(c.to_name || 'P').charAt(0).toUpperCase())}</span>
            <div style="flex:1;min-width:0;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                <span style="font-weight:700;font-size:13px;color:var(--text-main);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(c.to_name || 'Pembeli')}</span>
                <span style="font-size:11px;color:var(--text-muted);">${escHtml(fmtChatTs(c.last_message_timestamp || c.latest_message_timestamp || c.update_time || c.updated_at))}</span>
              </div>
              <div style="font-size:11px;color:var(--erp-purple);margin-top:1px;display:inline-flex;align-items:center;gap:4px;">${renderMktBadgeHtml('Shopee', 'mkt-logo-icon')}<span>${escHtml(c.shop_name || 'Shopee')}</span></div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:3px;">
                <span style="font-size:12px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(preview)}</span>
                ${unread > 0 ? `<span class="chat-unread-pill">${unread}</span>` : ''}
              </div>
            </div>
          </button>
        `;
      }).join('');
      mListEl.querySelectorAll('[data-m-chat-conv]').forEach(btn => {
        btn.addEventListener('click', () => openChatConversation(btn.dataset.mChatConv, true));
      });
    }
  }

  const mThreadTitle = document.getElementById('mobileChatThreadTitle');
  const mThreadSub = document.getElementById('mobileChatThreadSub');
  const mMsgsEl = document.getElementById('mobileChatMessageList');
  if (activeConv && mMsgsEl) {
    if (mThreadTitle) mThreadTitle.textContent = activeConv.to_name || 'Chat Pembeli';
    if (mThreadSub) mThreadSub.textContent = `${activeConv.shop_name || 'Shopee'}${activeConv.orderSn ? ` · ${activeConv.orderSn}` : ''}`;
    mMsgsEl.innerHTML = renderChatMessagesHtml(activeConv);
    mMsgsEl.scrollTop = mMsgsEl.scrollHeight;
  }
}

async function openChatConversation(convKey, isMobile = false) {
  chatState.selectedConvKey = convKey;
  if (isMobile) {
    const listPane = document.getElementById('mobileChatListPane');
    const threadPane = document.getElementById('mobileChatThreadPane');
    if (listPane) listPane.style.display = 'none';
    if (threadPane) threadPane.style.display = 'flex';
    try {
      window.history.pushState({ __nsChatThread: convKey, module: 'chat' }, '');
    } catch {}
  }
  renderChatWorkspace();

  const allConvs = getChatConversationsList();
  const conv = allConvs.find(c => c.convKey === convKey);
  if (!conv || conv.isOrderFallback || !conv.conversation_id) return;

  const cfBase = getEffectiveWorkerUrl();
  if (!cfBase) return;
  beginGlobalLoad();
  try {
    const qp = new URLSearchParams({
      conversation_id: conv.conversation_id,
      shop_id: conv.shop_id || '',
      to_id: String(conv.to_id || ''),
      page_size: '40'
    });
    const resp = await fetch(`${cfBase}/api/shopee/chat/messages?${qp.toString()}`);
    const data = await safeJson(resp);
    if (data.ok && Array.isArray(data.messages)) {
      chatState.messagesByConv[convKey] = data.messages;
      conv.unread_count = 0;
      renderChatWorkspace();
    }
  } catch {}
  finally {
    endGlobalLoad();
  }
}

async function loadMarketplaceChats(silent = false, triggerBtn = null) {
  const cfBase = getEffectiveWorkerUrl();
  chatState.loadedOnce = true;
  if (!cfBase) {
    renderChatWorkspace();
    if (!silent) showToast('Hubungkan Cloudflare Worker terlebih dahulu di Setting > Worker.');
    return;
  }

  const runFetch = async () => {
    chatState.loading = true;
    try {
      const qp = new URLSearchParams({ type: chatState.filter || 'all', page_size: '30' });
      if (chatState.storeFilter && chatState.storeFilter !== 'All') qp.set('shop_id', chatState.storeFilter);
      const resp = await fetch(`${cfBase}/api/shopee/chat/conversations?${qp.toString()}`);
      const data = await safeJson(resp);
      chatState.needsPermission = Boolean(data.needs_chat_permission || (!resp.ok && resp.status === 404));
      chatState.permissionMsg = data.errors?.[0]?.message || data.errors?.[0]?.error || data.error || '';
      if (Array.isArray(data.conversations)) {
        chatState.conversations = data.conversations.map(c => ({
          ...c,
          convKey: `${c.shop_id}:${c.conversation_id}`
        }));
      }
      renderChatWorkspace();
      if (chatState.selectedConvKey && !chatState.messagesByConv[chatState.selectedConvKey]) {
        await openChatConversation(chatState.selectedConvKey, false);
      }
      if (!silent) {
        if (chatState.conversations.length > 0) showToast(`Memuat ${chatState.conversations.length} percakapan Shopee.`);
        else if (chatState.needsPermission) showToast('Izin Seller Chat API belum aktif atau Worker perlu deploy ulang.');
        else showToast('Inbox chat Shopee dimuat.');
      }
    } catch (err) {
      if (!silent) showToast(`Gagal memuat chat Shopee: ${err.message}`);
    } finally {
      chatState.loading = false;
    }
  };

  if (triggerBtn) return withButtonLoading(triggerBtn, 'Memuat...', runFetch);
  beginGlobalLoad();
  try { await runFetch(); } finally { endGlobalLoad(); }
}

async function requestAiChatReply(payloadObj, signal) {
  const endpoints = [];
  const primaryBase = getApiBase();
  const cfUrl = getEffectiveWorkerUrl();
  endpoints.push(`${primaryBase}/api/ai/shopee-chat-reply`);
  if (primaryBase === '' && cfUrl) {
    endpoints.push(`${cfUrl}/api/ai/shopee-chat-reply`);
  } else if (primaryBase !== '' && !/github\.io|pages\.dev/i.test(window.location.hostname)) {
    endpoints.push('/api/ai/shopee-chat-reply');
  }

  let lastErrMsg = 'Gagal menghubungi AI';
  for (const ep of endpoints) {
    try {
      const resp = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify(payloadObj)
      });
      const data = await safeJson(resp);
      if (resp.ok && data && typeof data.reply === 'string') {
        return data;
      }
      lastErrMsg = data?.error || `HTTP ${resp.status}`;
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      lastErrMsg = e?.message || lastErrMsg;
    }
  }
  throw new Error(lastErrMsg);
}

function getCompactAiCatalogSummary() {
  return (state.products || [])
    .slice(0, 40)
    .map(p => `${p.sku}: ${p.variation || '-'} (${formatIDR(p.price)}, stok ${p.stock})`)
    .join('\n')
    .slice(0, 1500);
}

async function syncAiSettingsToWorker(silent = true) {
  const cfBase = getEffectiveWorkerUrl();
  if (!cfBase) return { ok: false, skipped: 'no_worker_url' };
  try {
    const resp = await fetch(`${cfBase}/api/ai/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aiSettings: {
          enabled: Boolean(state.aiChat?.enabled),
          autoSendMode: state.aiChat?.autoSendMode === 'draft_only' ? 'draft_only' : 'auto_send',
          tone: String(state.aiChat?.tone || '').trim().slice(0, 600),
          replyDelaySeconds: Number(state.aiChat?.replyDelaySeconds || 0),
          shopPersona: String(state.aiChat?.shopPersona || '').trim(),
          handoffKeywords: String(state.aiChat?.handoffKeywords || '').trim(),
          storeKnowledge: String(state.aiChat?.storeKnowledge || '').trim(),
          faqs: Array.isArray(state.aiChat?.faqs) ? state.aiChat.faqs : [],
        },
        catalogSummary: getCompactAiCatalogSummary(),
      })
    });
    const data = await safeJson(resp);
    if (!resp.ok || !data?.ok) {
      if (!silent) showToast(`Pengaturan lokal tersimpan, namun sync ke Worker gagal: ${data?.error || `HTTP ${resp.status}`}`);
      return { ok: false, error: data?.error || `HTTP ${resp.status}` };
    }
    if (!silent) {
      if (!data.hasGeminiKey) {
        showToast('Tersinkron ke Worker, tapi secret GEMINI_API_KEY belum dipasang di Cloudflare Worker.');
      } else if (state.aiChat?.enabled && state.aiChat?.autoSendMode === 'auto_send') {
        showToast('Pengaturan AI tersimpan & auto-reply 24/7 aktif di Worker!');
      } else {
        showToast('Pengaturan AI tersimpan & disinkronkan ke Worker.');
      }
    }
    return data;
  } catch (err) {
    if (!silent) showToast(`Gagal sync ke Worker (pastikan cloudflare/worker.js terbaru sudah di-deploy): ${err.message}`);
    return { ok: false, error: err.message };
  }
}

async function draftAiForActiveChat(surface = 'desktop') {
  const inputId = surface === 'mobile' ? 'mobileChatReplyPreview' : 'desktopChatReplyInput';
  const statusId = surface === 'mobile' ? 'mobileChatStatusLine' : 'desktopChatStatusLine';
  const btnId = surface === 'mobile' ? 'mobileChatGenerateBtn' : 'desktopChatAiDraftBtn';
  const inputEl = document.getElementById(inputId);
  const statusEl = document.getElementById(statusId);
  const conv = getChatConversationsList().find(c => c.convKey === chatState.selectedConvKey);
  if (!conv) return showToast('Pilih percakapan pembeli terlebih dahulu.');

  const msgs = chatState.messagesByConv[conv.convKey] || [];
  const lastBuyerMsg = [...msgs].reverse().find(m => !isSellerChatMessage(m, conv));
  const buyerText = lastBuyerMsg?.content?.text || lastBuyerMsg?.text || conv.latest_message_content?.text || 'Halo kak, apakah stok produk masih tersedia dan kapan dikirim?';
  const matchedOrd = state.orders.find(o => (conv.orderSn && o.orderSn === conv.orderSn) || (o.buyerUsername || '').toLowerCase() === String(conv.to_name || '').toLowerCase());

  await withButtonLoading(btnId, 'Menyusun AI...', async () => {
    const aiTimeoutCtrl = new AbortController();
    const aiTimer = setTimeout(() => aiTimeoutCtrl.abort(), 30000);
    try {
      const compactCatalog = (state.products || [])
        .slice(0, 40)
        .map(p => `${p.sku}: ${p.variation || '-'} (${formatIDR(p.price)}, stok ${p.stock})`)
        .join('\n')
        .slice(0, 1500);
      const data = await requestAiChatReply({
        buyerName: conv.to_name || 'Kak',
        buyerMessage: buyerText,
        orderContext: matchedOrd ? { orderSn: matchedOrd.orderSn, status: matchedOrd.status, courier: matchedOrd.courier, trackingNumber: matchedOrd.trackingNumber } : null,
        catalogSummary: compactCatalog,
        aiSettings: state.aiChat
      }, aiTimeoutCtrl.signal);
      if (inputEl) inputEl.value = data.reply || '';
      if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.style.color = data.escalateToAdmin ? 'var(--danger)' : 'var(--success)';
        statusEl.textContent = data.escalateToAdmin ? `Eskalasi Admin (${(data.matchedKeywords || []).join(', ')})` : `Draft AI siap (${data.model || 'Gemini'})`;
      }
    } catch (err) {
      if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.style.color = 'var(--danger)';
        statusEl.textContent = err?.name === 'AbortError'
          ? 'Koneksi ke server AI timeout (melebihi 30 detik). Silakan coba lagi.'
          : (err.message || 'Gagal menghubungi AI');
      }
    } finally {
      clearTimeout(aiTimer);
    }
  });
}

async function sendChatReply(surface = 'desktop') {
  const inputId = surface === 'mobile' ? 'mobileChatReplyPreview' : 'desktopChatReplyInput';
  const statusId = surface === 'mobile' ? 'mobileChatStatusLine' : 'desktopChatStatusLine';
  const btnId = surface === 'mobile' ? 'mobileChatSendBtn' : 'desktopChatSendBtn';
  const inputEl = document.getElementById(inputId);
  const statusEl = document.getElementById(statusId);
  const text = inputEl?.value.trim() || '';
  if (!text) return showToast('Ketik pesan balasan terlebih dahulu.');

  const conv = getChatConversationsList().find(c => c.convKey === chatState.selectedConvKey);
  if (!conv) return showToast('Pilih percakapan pembeli terlebih dahulu.');

  if (conv.isOrderFallback || !conv.to_id) {
    return showToast('Chat ini berasal dari data pesanan (bukan thread Seller Chat live). Aktifkan izin Shopee Seller Chat API & deploy Worker terbaru untuk kirim pesan langsung.');
  }
  const cfBase = getEffectiveWorkerUrl();
  if (!cfBase) return showToast('URL Cloudflare Worker belum diatur.');

  await withButtonLoading(btnId, 'Mengirim...', async () => {
    try {
      const resp = await fetch(`${cfBase}/api/shopee/chat/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: conv.shop_id,
          toId: conv.to_id,
          conversationId: conv.conversation_id,
          text
        })
      });
      const data = await safeJson(resp);
      if (!resp.ok || !data.ok) {
        throw new Error(data.message || data.error || 'Gagal mengirim chat ke Shopee');
      }
      if (!Array.isArray(chatState.messagesByConv[conv.convKey])) chatState.messagesByConv[conv.convKey] = [];
      chatState.messagesByConv[conv.convKey].push({
        isSeller: true,
        source_type: 'seller',
        content: { text },
        created_timestamp: Math.floor(Date.now() / 1000)
      });
      conv.latest_message_content = { text };
      conv.last_message_timestamp = Math.floor(Date.now() / 1000);
      if (inputEl) inputEl.value = '';
      if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.style.color = 'var(--success)';
        statusEl.textContent = 'Pesan terkirim ke Shopee.';
      }
      renderChatWorkspace();
      showToast('Balasan terkirim ke pembeli Shopee!');
    } catch (err) {
      if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.style.color = 'var(--danger)';
        statusEl.textContent = err.message;
      }
      showToast(`Gagal kirim chat: ${err.message}`);
    }
  });
}

function renderMobileMine() {
  ensureStoresFromOrders();
  const avatarEl = document.getElementById('mobileMineAvatar');
  const emailEl = document.getElementById('mobileMineEmail');
  const subEl = document.getElementById('mobileMineSub');
  const storeCountEl = document.getElementById('mobileMineStoreCount');

  const email = currentUser?.email || currentUser?.displayName || 'Akun NextSeller';
  if (avatarEl) avatarEl.textContent = String(email).charAt(0).toUpperCase();
  if (emailEl) emailEl.textContent = email;
  const storesCount = (state.authorizedStores || []).length;
  if (storeCountEl) storeCountEl.textContent = `${storesCount} Toko`;
  const prodCountEl = document.getElementById('mobileMineProductCount');
  if (prodCountEl) {
    const pCount = typeof prodState !== 'undefined' && Array.isArray(prodState.items) && prodState.items.length > 0
      ? prodState.items.length
      : (Array.isArray(state.products) ? state.products.length : 0);
    prodCountEl.textContent = `${pCount} Produk`;
  }
  if (subEl) {
    subEl.textContent = storesCount > 0
      ? `${storesCount} Toko Terhubung · ${state.orders.length} Order`
      : 'Belum ada toko terhubung';
  }
}

function fillSettingPageForm() {
  const a = state.automation || {};
  const elAuto = document.getElementById('settingAutoArrangeSel');
  if (elAuto) elAuto.value = String(Boolean(a.autoArrangeEnabled));
  const elMethod = document.getElementById('settingDefaultShipMethodSel');
  if (elMethod) elMethod.value = a.defaultMethod || 'pickup';
  const elDatePref = document.getElementById('settingPickupDatePrefSel');
  if (elDatePref) elDatePref.value = a.pickupDatePref === 'nearest' ? 'nearest' : 'farthest';
  const elTimePref = document.getElementById('settingPickupTimePrefSel');
  if (elTimePref) elTimePref.value = a.pickupTimePref === 'nearest' ? 'nearest' : 'farthest';
  const elAddr = document.getElementById('settingDefaultPickupAddrInput');
  if (elAddr) elAddr.value = a.defaultPickupAddress || '';
  const elPaper = document.getElementById('settingPrintPaperSizeSel');
  if (elPaper) elPaper.value = a.printPaperSize || '100x150';
  const elPrint = document.getElementById('settingAutoUpdatePrintedSel');
  if (elPrint) elPrint.value = String(Boolean(a.autoUpdatePrinted));
}

function renderIntegrationPage() {
  ensureStoresFromOrders();
  const stores = Array.isArray(state.authorizedStores) ? state.authorizedStores : [];
  const authPlatforms = new Set(stores.map(s => s.marketplace || 'Shopee'));
  const allMarketplaces = 8;
  const authMktEl = document.getElementById('tabAuthMktCount');
  const unauthMktEl = document.getElementById('tabUnauthMktCount');
  const allMktEl = document.getElementById('tabAllMktCount');
  if (allMktEl) allMktEl.textContent = allMarketplaces;
  if (authMktEl) authMktEl.textContent = authPlatforms.size;
  if (unauthMktEl) unauthMktEl.textContent = Math.max(0, allMarketplaces - authPlatforms.size);

  document.querySelectorAll('.auth-platform-tab').forEach(t => t.classList.toggle('active', t.dataset.platformTab === integrationPlatformTab));
  document.querySelectorAll('.mkt-tile').forEach(t => t.classList.toggle('active', t.dataset.mktFilter === integrationMktFilter));
  document.querySelectorAll('[data-region-tab]').forEach(t => t.classList.toggle('active', t.dataset.regionTab === integrationRegionTab));

  const idCount = stores.filter(s => String(s.region || 'ID').toUpperCase() === 'ID').length;
  const otherCount = stores.length - idCount;
  const allCountEl = document.getElementById('allStoresCount');
  const idCountEl = document.getElementById('idStoresCount');
  const otherCountEl = document.getElementById('otherStoresCount');
  if (allCountEl) allCountEl.textContent = stores.length;
  if (idCountEl) idCountEl.textContent = idCount;
  if (otherCountEl) otherCountEl.textContent = otherCount;

  const q = integrationSearchQuery.trim().toLowerCase();
  const filtered = stores.filter(s => {
    if (integrationPlatformTab === 'unauthorized') return false;
    if (integrationMktFilter !== 'All' && (s.marketplace || 'Shopee') !== integrationMktFilter) return false;
    const reg = String(s.region || 'ID').toUpperCase();
    if (integrationRegionTab === 'ID' && reg !== 'ID') return false;
    if (integrationRegionTab === 'other' && reg === 'ID') return false;
    if (q && !`${s.shop_name} ${s.shop_id} ${s.marketplace}`.toLowerCase().includes(q)) return false;
    return true;
  });

  const tbody = document.getElementById('authorizedStoresTableBody');
  if (!tbody) return;
  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6"><div class="empty-state-box"><div style="font-size:14px;font-weight:700;color:var(--text-main);margin-bottom:4px;">Belum ada toko terhubung</div><div style="font-size:12px;">Klik <strong>+ Add New Store</strong> untuk login dengan akun Shopee Anda secara otomatis.</div></div></td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(s => `
    <tr>
      <td style="font-weight:600;"><span style="display:inline-flex;align-items:center;gap:6px;">${renderMktBadgeHtml(s.marketplace || 'Shopee', 'mkt-logo-icon')}<span>${escHtml(s.marketplace || 'Shopee')}</span></span></td>
      <td style="font-weight:600;color:var(--text-main);">${escHtml(s.shop_name || `Shopee #${s.shop_id}`)}</td>
      <td class="font-mono">${escHtml(s.shop_id)}</td>
      <td>${escHtml(s.region || 'ID')}</td>
      <td><span class="status-badge connected">${escHtml(s.status || 'Connected')}</span></td>
      <td>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-secondary btn-sm" data-store-sync="${escHtml(s.shop_id)}">Sync</button>
          <button type="button" class="btn btn-danger btn-sm" data-store-disconnect="${escHtml(s.shop_id)}">Disconnect</button>
        </div>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-store-sync]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.shopeeConfig.shopId = btn.dataset.storeSync;
      syncFromCloudflareWorker(false);
    });
  });

  tbody.querySelectorAll('[data-store-disconnect]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const sid = btn.dataset.storeDisconnect;
      const cfBase = getEffectiveWorkerUrl();
      const uid = currentUser?.uid || '';
      if (cfBase) {
        try {
          await fetch(`${cfBase}/api/shopee/disconnect-shop`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shopId: sid, uid })
          });
        } catch {}
      }
      state.authorizedStores = (state.authorizedStores || []).filter(st => String(st.shop_id) !== String(sid));
      if (state.shopeeConfig.shopId === sid) {
        state.shopeeConfig.shopId = state.authorizedStores[0]?.shop_id || '';
        if (uid) localStorage.setItem(`nextseller_shopee_shop_id_${uid}`, state.shopeeConfig.shopId);
      }
      saveLocalState();
      await persistAutomationToFirestore();
      renderIntegrationPage();
      showToast(`Toko #${sid} diputuskan dari akun ini.`);
    });
  });
}

function readAiFaqsFromDom() {
  const container = document.getElementById('aiFaqListContainer');
  if (!container) return normalizeAiFaqs(state.aiChat.faqs, state.aiChat.storeKnowledge);
  const rows = Array.from(container.querySelectorAll('.ai-faq-item'));
  if (!rows.length) return [];
  return rows.map((row, idx) => ({
    id: row.dataset.faqId || `faq_${idx + 1}`,
    question: row.querySelector('.ai-faq-question')?.value.slice(0, 500) || '',
    answer: row.querySelector('.ai-faq-answer')?.value.slice(0, 2000) || ''
  }));
}

function renderAiFaqList() {
  const container = document.getElementById('aiFaqListContainer');
  if (!container) return;
  const faqs = normalizeAiFaqs(state.aiChat.faqs, state.aiChat.storeKnowledge);
  state.aiChat.faqs = faqs;
  container.innerHTML = faqs.map((faq, idx) => `
    <div class="ai-faq-item" data-faq-id="${escHtml(faq.id || `faq_${idx + 1}`)}" data-faq-index="${idx}">
      <div class="ai-faq-item-head">
        <span class="ai-faq-title">FAQ ${idx + 1}</span>
        <button type="button" class="btn btn-secondary btn-sm ai-faq-remove-btn" data-faq-remove="${idx}" style="color:var(--danger);border-color:#FECACA;padding:2px 8px;min-height:26px;">Hapus</button>
      </div>
      <div class="ai-faq-fields">
        <input type="text" class="erp-input ai-faq-question" value="${escHtml(faq.question || '')}" placeholder="Pertanyaan / Topik pembeli (misal: Kapan pesanan dikirim?)" />
        <textarea class="erp-textarea ai-faq-answer" style="min-height:64px;" placeholder="Panduan jawaban AI untuk FAQ ${idx + 1}...">${escHtml(faq.answer || '')}</textarea>
      </div>
    </div>
  `).join('');

  container.querySelectorAll('.ai-faq-item').forEach((row) => {
    const idx = Number(row.dataset.faqIndex);
    const qEl = row.querySelector('.ai-faq-question');
    const aEl = row.querySelector('.ai-faq-answer');
    const syncRowToState = () => {
      if (!state.aiChat.faqs[idx]) return;
      state.aiChat.faqs[idx].question = qEl?.value || '';
      state.aiChat.faqs[idx].answer = aEl?.value || '';
    };
    qEl?.addEventListener('input', syncRowToState);
    aEl?.addEventListener('input', syncRowToState);
  });

  container.querySelectorAll('[data-faq-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.faqRemove);
      const current = readAiFaqsFromDom();
      current.splice(idx, 1);
      state.aiChat.faqs = current.length ? current : [{ id: 'faq_1', question: '', answer: '' }];
      renderAiFaqList();
    });
  });
}

function fillAiSettingsForm() {
  const a = state.aiChat;
  const elEnabled = document.getElementById('aiChatEnabled');
  if (elEnabled) elEnabled.value = String(Boolean(a.enabled));
  syncAiToggleSwitchUI(Boolean(a.enabled));
  const elMode = document.getElementById('aiAutoSendMode');
  if (elMode) elMode.value = a.autoSendMode || 'auto_send';
  const elTone = document.getElementById('aiTone');
  if (elTone) elTone.value = normalizeAiToneDescription(a.tone);
  const elDelay = document.getElementById('aiReplyDelay');
  if (elDelay) elDelay.value = (a.replyDelaySeconds === '' || a.replyDelaySeconds === undefined || a.replyDelaySeconds === null) ? '' : String(a.replyDelaySeconds);
  const elPersona = document.getElementById('aiShopPersona');
  if (elPersona) elPersona.value = a.shopPersona || '';
  const elKw = document.getElementById('aiHandoffKeywords');
  if (elKw) elKw.value = a.handoffKeywords || '';
  state.aiChat.faqs = normalizeAiFaqs(a.faqs, a.storeKnowledge);
  renderAiFaqList();

  const statusEl = document.getElementById('aiReplyStatusLine');
  if (statusEl) statusEl.style.display = 'none';

  const sel = document.getElementById('testOrderContext');
  if (sel) {
    sel.innerHTML = `<option value="">-- Tanpa konteks pesanan --</option>` +
      state.orders.slice(0, 8).map(o => `<option value="${escHtml(o.id)}">${escHtml(o.internalNo)} · ${escHtml(o.orderSn)} (${escHtml(o.status)})</option>`).join('');
  }
}

function updateShopeeAuthHref(baseUrl) {
  const link = document.getElementById('shopeeOAuthLoginLink');
  if (!link) return;
  const clean = String(baseUrl || getEffectiveWorkerUrl() || '').trim().replace(/\/+$/, '');
  if (!clean) {
    link.href = '#';
    return;
  }
  const qp = new URLSearchParams({ open: '1' });
  if (currentUser?.uid) qp.set('uid', currentUser.uid);
  const returnBase = `${window.location.origin}${getSurfacePrefix()}/setting`;
  qp.set('return_to', returnBase);
  link.href = `${clean}/api/shopee/auth-url?${qp.toString()}`;
}

function openConnectShopeeModal() {
  const cfBase = getEffectiveWorkerUrl();
  const setupBox = document.getElementById('modalWorkerSetupBox');
  const actionBox = document.getElementById('modalOAuthActionBox');
  const inputEl = document.getElementById('modalWorkerUrlInput');
  if (inputEl) inputEl.value = state.shopeeConfig?.cfWorkerUrl || '';
  if (cfBase) {
    if (setupBox) setupBox.style.display = 'none';
    if (actionBox) actionBox.style.display = 'flex';
    updateShopeeAuthHref(cfBase);
  } else {
    if (setupBox) setupBox.style.display = 'block';
    if (actionBox) actionBox.style.display = 'none';
  }
  openModal('connectShopeeModal');
}

function fillShopeeConfigForm() {
  const cfVal = state.shopeeConfig?.cfWorkerUrl || '';
  const cfInput = document.getElementById('cfWorkerBaseUrl');
  if (cfInput) cfInput.value = cfVal;
  updateShopeeAuthHref(getEffectiveWorkerUrl());
  const outEl = document.getElementById('apiConsoleOutput');
  if (outEl) { outEl.style.display = 'none'; outEl.textContent = ''; }
}

function renderNotifications() {
  const badge = document.getElementById('notifBadge');
  const listEl = document.getElementById('notifList');
  if (badge) badge.textContent = state.notifications.length;
  if (!listEl) return;
  if (state.notifications.length === 0) {
    listEl.innerHTML = `<div style="padding:12px;font-size:11.5px;color:var(--text-muted);text-align:center;">Tidak ada notifikasi baru.</div>`;
    return;
  }
  listEl.innerHTML = state.notifications.map(n => `
    <div style="padding:7px 12px;border-bottom:1px solid #F3F4F6;font-size:11.5px;">
      <div style="color:var(--text-main);">${escHtml(n.text)}</div>
      <div style="color:var(--text-muted);font-size:10.5px;margin-top:2px;">${escHtml(n.time)}</div>
    </div>
  `).join('');
}

function matchesChipValue(ord, groupKey, val) {
  if (val === 'All') return true;
  if (groupKey === 'marketplace') return ord.marketplace === val;
  if (groupKey === 'store') return ord.storeName === val;
  if (groupKey === 'logistics') return ord.courier === val;
  if (groupKey === 'warehouse') return (ord.warehouse || 'Default Warehouse') === val;
  if (groupKey === 'printStatus') {
    if (val === 'Ready to Print(label)') return getOrderLabelReadyState(ord).state === 'ready';
    if (val === 'Not Printed(label)') return !ord.labelPrinted;
    if (val === 'Printed(label)') return Boolean(ord.labelPrinted);
    if (val === 'Not Printed(summary list)' || val === 'Not Printed(pick list)') return !ord.pickListPrinted;
    if (val === 'Printed(summary list)' || val === 'Printed(pick list)') return Boolean(ord.pickListPrinted);
    return false;
  }
  if (groupKey === 'packageType') return getPackageType(ord) === val;
  if (groupKey === 'paymentQuick') return ord.paymentMethod === val;
  return true;
}

function renderAllFilterChipCounts() {
  const statusBasePool = getFilteredOrders({ ignoreAllFilterChips: true, ignoreNotesFilter: true, ignoreSubTab: activeStatus !== 'cancel' });

  const dynamicSpecs = [
    { key: 'marketplace', field: 'marketplace' },
    { key: 'store', field: 'storeName' },
    { key: 'logistics', field: 'courier' },
    { key: 'warehouse', field: 'warehouse', fallback: 'Default Warehouse' }
  ];

  for (const spec of dynamicSpecs) {
    const wrap = document.querySelector(`[data-filter-group="${spec.key}"]`);
    if (!wrap) continue;
    const counts = new Map();
    const orderedVals = ['All'];
    for (const ord of statusBasePool) {
      const v = ord[spec.field] || spec.fallback || '';
      if (!v) continue;
      counts.set(v, (counts.get(v) || 0) + 1);
      if (!orderedVals.includes(v)) orderedVals.push(v);
    }
    if (filters[spec.key] !== 'All' && !(counts.get(filters[spec.key]) > 0)) {
      filters[spec.key] = 'All';
    }

    wrap.innerHTML = '';
    for (const val of orderedVals) {
      const cnt = counts.get(val) || 0;
      if (val !== 'All' && cnt <= 0) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `filter-chip${filters[spec.key] === val ? ' active' : ''}`;
      btn.dataset.val = val;
      btn.dataset.label = val;
      btn.textContent = val === 'All' ? 'All' : `${val} (${cnt})`;
      btn.addEventListener('click', () => {
        filters[spec.key] = val;
        renderAllFilterChipCounts();
        renderOrdersTable();
      });
      wrap.appendChild(btn);
    }
  }

  const staticKeys = ['printStatus', 'packageType', 'paymentQuick'];
  for (const key of staticKeys) {
    const group = document.querySelector(`[data-filter-group="${key}"]`);
    if (!group) continue;

    group.querySelectorAll('.filter-chip').forEach(chip => {
      const val = chip.dataset.val;
      if (!chip.dataset.label) chip.dataset.label = val;
      const baseLabel = chip.dataset.label;
      if (val === 'All') {
        chip.textContent = baseLabel;
      } else {
        const cnt = statusBasePool.filter(o => matchesChipValue(o, key, val)).length;
        chip.textContent = `${baseLabel} (${cnt})`;
      }
      chip.classList.toggle('active', filters[key] === val);
    });
  }

  const noteBtn = document.getElementById('buyerNoteQuickBtn');
  if (noteBtn) {
    const noteCnt = statusBasePool.filter(o => orderHasBuyerNote(o)).length;
    noteBtn.textContent = `Catatan Pembeli (${noteCnt})`;
    noteBtn.classList.toggle('active', filters.adv.notes === 'has');
  }
  const advNotesEl = document.querySelector('#otherFiltersGrid select[data-adv="notes"]');
  if (advNotesEl && advNotesEl.value !== (filters.adv.notes || '')) {
    advNotesEl.value = filters.adv.notes || '';
  }
}

function renderAll() {
  renderAllFilterChipCounts();
  renderSidebar();
  renderDynamicToolbarActions();
  renderOrdersTable();
  renderNotifications();
  if (activeModule === 'home') renderHomePage();
  if (activeModule === 'products') renderProductsPage();
  if (activeModule === 'chat') renderChatWorkspace();
  if (activeModule === 'marketing') initMarketingPage();
  if (activeModule === 'mine') renderMobileMine();
  updateChatUnreadBadge(chatState.conversations);
}

// --- Event Wiring (Null-Safe Across /web and /m HTML Surfaces) ---
const onId = (id, evt, handler) => {
  document.getElementById(id)?.addEventListener(evt, handler);
};

onId('loginPageGoogleBtn', 'click', handleLoginClick);
onId('menuSignOutBtn', 'click', async () => {
  closeAllDropdowns();
  if (auth) await signOut(auth);
  showToast('Anda telah keluar.');
});
onId('switchToMobileBtn', 'click', () => {
  closeAllDropdowns();
  const targetMod = ['home', 'orders', 'products', 'chat', 'marketing', 'setting'].includes(activeModule) ? activeModule : 'orders';
  window.location.href = `/m/${targetMod}`;
});
onId('mobileSwitchDesktopBtn', 'click', () => {
  const targetMod = ['home', 'orders', 'products', 'chat', 'marketing', 'setting'].includes(activeModule) ? activeModule : 'orders';
  window.location.href = `/web/${targetMod}`;
});

document.querySelectorAll('.top-menu-btn').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    switchModule(btn.dataset.module);
  });
});
document.querySelectorAll('[data-goto-module]').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    switchModule(btn.dataset.gotoModule);
  });
});
onId('brandHomeBtn', 'click', (e) => {
  e.preventDefault();
  switchModule('home');
});
onId('globalSettingsBtn', 'click', (e) => {
  e.preventDefault();
  switchModule('setting');
});

const handleRouteSync = () => {
  if (!currentUser) return;
  if (closeTopModalFromPopstate()) return;
  if (isMobileSurface() && activeModule === 'chat') {
    const threadPane = document.getElementById('mobileChatThreadPane');
    const listPane = document.getElementById('mobileChatListPane');
    if (threadPane && threadPane.style.display !== 'none') {
      threadPane.style.display = 'none';
      if (listPane) listPane.style.display = 'flex';
      return;
    }
  }
  const route = parseRouteTarget();
  if (route.module !== activeModule || (route.module === 'setting' && route.panel && route.panel !== activeSettingPanel)) {
    switchModule(route.module, false, route.panel);
  }
};
window.addEventListener('popstate', handleRouteSync);
window.addEventListener('hashchange', handleRouteSync);

// Click outside popup behaves identically to browser Back
document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) dismissModalAsBack(backdrop.id);
  });
});

// Mobile touch-action CSS handles double-tap/pinch without blocking touch scroll momentum

// Home Page Filters
document.querySelectorAll('#homePeriodChips [data-home-period]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#homePeriodChips [data-home-period]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    homeFilters.period = btn.dataset.homePeriod;
    const customRow = document.getElementById('homeCustomDateRow');
    if (customRow) customRow.style.display = homeFilters.period === 'custom' ? 'flex' : 'none';
    renderHomePage();
  });
});
onId('homeStartDate', 'change', (e) => { homeFilters.customStart = e.target.value; renderHomePage(); });
onId('homeEndDate', 'change', (e) => { homeFilters.customEnd = e.target.value; renderHomePage(); });
onId('homeMarketplaceFilter', 'change', (e) => { homeFilters.marketplace = e.target.value; renderHomePage(); });
onId('homeStoreFilter', 'change', (e) => { homeFilters.store = e.target.value; renderHomePage(); });
onId('homeLogisticsFilter', 'change', (e) => { homeFilters.logistics = e.target.value; renderHomePage(); });
onId('homePaymentFilter', 'change', (e) => { homeFilters.payment = e.target.value; renderHomePage(); });
onId('homeStatusFilter', 'change', (e) => { homeFilters.status = e.target.value; renderHomePage(); });
onId('homeResetFiltersBtn', 'click', () => {
  Object.assign(homeFilters, { period: 'today', customStart: '', customEnd: '', marketplace: 'All', store: 'All', logistics: 'All', payment: 'All', status: 'All' });
  document.querySelectorAll('#homePeriodChips [data-home-period]').forEach((b, i) => b.classList.toggle('active', i === 0));
  const customRow = document.getElementById('homeCustomDateRow');
  if (customRow) customRow.style.display = 'none';
  const hs = document.getElementById('homeStartDate');
  const he = document.getElementById('homeEndDate');
  const hp = document.getElementById('homePaymentFilter');
  const hst = document.getElementById('homeStatusFilter');
  if (hs) hs.value = '';
  if (he) he.value = '';
  if (hp) hp.value = 'All';
  if (hst) hst.value = 'All';
  renderHomePage();
  showToast('Filter Home direset.');
});
onId('homeSyncBtn', 'click', () => syncFromCloudflareWorker(false));

// Sidebar Collapsible Processing Group
document.querySelectorAll('[data-collapse-group]').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.collapseGroup;
    const body = key === 'processing'
      ? document.getElementById('sidebarProcessingList')
      : document.querySelector(`[data-group-body="${key}"]`);
    if (body) body.classList.toggle('collapsed');
  });
});

// Orders Static Filter Chips
['printStatus', 'packageType', 'paymentQuick'].forEach(key => {
  const group = document.querySelector(`[data-filter-group="${key}"]`);
  if (!group) return;
  group.querySelectorAll('.filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      filters[key] = chip.dataset.val;
      if (key === 'paymentQuick') {
        const advCodEl = document.getElementById('advCodSelect');
        if (advCodEl) advCodEl.value = chip.dataset.val === 'All' ? '' : chip.dataset.val;
        filters.adv.cod = chip.dataset.val === 'All' ? '' : chip.dataset.val;
      }
      renderAllFilterChipCounts();
      renderOrdersTable();
    });
  });
});

onId('buyerNoteQuickBtn', 'click', () => {
  filters.adv.notes = filters.adv.notes === 'has' ? '' : 'has';
  renderAllFilterChipCounts();
  renderOrdersTable();
});

// Toggle Other 10 Filters
onId('toggleOtherFiltersBtn', 'click', () => {
  const grid = document.getElementById('otherFiltersGrid');
  if (!grid) return;
  const collapsed = grid.classList.toggle('collapsed');
  const lbl = document.getElementById('toggleOtherLabel');
  if (lbl) lbl.textContent = collapsed ? 'Expand (10 Filters)' : 'Collapse Filters';
});

document.querySelectorAll('#otherFiltersGrid select').forEach(sel => {
  sel.addEventListener('change', () => {
    filters.adv[sel.dataset.adv] = sel.value;
    renderAllFilterChipCounts();
    renderOrdersTable();
  });
});

function syncTimeFilterUI() {
  const basis = filters.timeBasis || 'order_time';
  const lbl = document.getElementById('timeBasisLabel');
  if (lbl) lbl.textContent = TIME_BASIS_LABELS[basis] || 'Order Time';
  document.querySelectorAll('#timeBasisMenu [data-time-basis]').forEach(it => {
    it.classList.toggle('active', it.dataset.timeBasis === basis);
  });
  const activeRange = (!filters.timeRange || filters.timeRange === 'Order Time') ? 'All' : filters.timeRange;
  document.querySelectorAll('#timeRangeChips [data-time-range]').forEach(chip => {
    chip.classList.toggle('active', chip.dataset.timeRange === activeRange);
  });
  const isCustom = activeRange === 'Custom Dates';
  const cs = document.getElementById('customStartDate');
  const ce = document.getElementById('customEndDate');
  if (cs) cs.style.display = isCustom ? 'inline-block' : 'none';
  if (ce) ce.style.display = isCustom ? 'inline-block' : 'none';
}

onId('timeBasisBtn', 'click', (e) => {
  e.stopPropagation();
  const menu = document.getElementById('timeBasisMenu');
  if (!menu) return;
  const wasOpen = menu.classList.contains('open');
  closeAllDropdowns();
  if (!wasOpen) {
    menu.classList.add('open');
    e.currentTarget?.setAttribute('aria-expanded', 'true');
  }
});
document.querySelectorAll('#timeBasisMenu [data-time-basis]').forEach(btn => {
  btn.addEventListener('click', (e) => {
    if (e.target.closest('.time-help-badge')) {
      e.stopPropagation();
      const tip = e.target.closest('.time-help-badge').getAttribute('title');
      if (tip) showToast(tip);
      return;
    }
    filters.timeBasis = btn.dataset.timeBasis;
    closeAllDropdowns();
    syncTimeFilterUI();
    renderAllFilterChipCounts();
    renderOrdersTable();
  });
});
document.querySelectorAll('#timeRangeChips [data-time-range]').forEach(btn => {
  btn.addEventListener('click', () => {
    filters.timeRange = btn.dataset.timeRange;
    syncTimeFilterUI();
    renderAllFilterChipCounts();
    renderOrdersTable();
  });
});

onId('orderMarkSelect', 'change', (e) => { filters.orderMark = e.target.value; renderAllFilterChipCounts(); renderOrdersTable(); });
onId('customStartDate', 'change', (e) => { filters.customStart = e.target.value; renderAllFilterChipCounts(); renderOrdersTable(); });
onId('customEndDate', 'change', (e) => { filters.customEnd = e.target.value; renderAllFilterChipCounts(); renderOrdersTable(); });
onId('searchFieldSelect', 'change', (e) => {
  filters.searchField = e.target.value;
  const mField = document.getElementById('mobileSearchFieldSelect');
  if (mField) mField.value = e.target.value;
  renderAllFilterChipCounts();
  renderOrdersTable();
});
onId('searchMatchMode', 'change', (e) => { filters.searchMode = e.target.value; renderAllFilterChipCounts(); renderOrdersTable(); });
onId('orderSearchInput', 'input', (e) => {
  filters.searchQuery = e.target.value;
  const mInput = document.getElementById('mobileOrderSearchInput');
  if (mInput) mInput.value = e.target.value;
  renderAllFilterChipCounts();
  renderOrdersTable();
});

onId('saveFiltersBtn', 'click', () => {
  if (currentUser?.uid) {
    localStorage.setItem(`nextseller_saved_filter_${currentUser.uid}`, JSON.stringify(filters));
  }
  showToast('Filter aktif berhasil disimpan.');
});
onId('resetFiltersBtn', 'click', () => {
  Object.assign(filters, createDefaultFilters());
  document.querySelectorAll('#otherFiltersGrid select').forEach(s => { s.value = ''; });
  const om = document.getElementById('orderMarkSelect');
  const cs = document.getElementById('customStartDate');
  const ce = document.getElementById('customEndDate');
  const os = document.getElementById('orderSearchInput');
  const sf = document.getElementById('searchFieldSelect');
  const msf = document.getElementById('mobileSearchFieldSelect');
  const mos = document.getElementById('mobileOrderSearchInput');
  if (om) om.value = 'All';
  if (cs) { cs.value = ''; cs.style.display = 'none'; }
  if (ce) { ce.value = ''; ce.style.display = 'none'; }
  if (os) os.value = '';
  if (mos) mos.value = '';
  if (sf) sf.value = 'all';
  if (msf) msf.value = 'all';
  syncTimeFilterUI();
  renderAllFilterChipCounts();
  renderOrdersTable();
  showToast('Semua filter direset.');
});

// Page Size & Select All (strictly scoped to current filtered slice)
onId('pageSizeSelect', 'change', (e) => { pageSize = Number(e.target.value); renderOrdersTable(); });
onId('selectAllOrdersCb', 'change', (e) => {
  const slice = getFilteredOrders().slice(0, pageSize);
  selectedOrderIds.clear();
  if (e.target.checked) slice.forEach(o => selectedOrderIds.add(o.id));
  renderOrdersTable();
});

// Dropdowns (Topbar, Bulk Print, Bulk Actions)
const bindDropdown = (btnId, menuId) => {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = document.getElementById(menuId);
    if (!menu) return;
    const wasOpen = menu.classList.contains('open');
    closeAllDropdowns();
    if (!wasOpen) menu.classList.add('open');
  });
};
bindDropdown('bulkPrintDropdownBtn', 'bulkPrintMenu');
bindDropdown('bulkActionsDropdownBtn', 'bulkActionsMenu');
bindDropdown('notifBtn', 'notifMenu');
bindDropdown('userProfileBtn', 'userProfileMenu');
document.addEventListener('click', closeAllDropdowns);

function openSummaryListScopeModal(selectedOrders, allFilteredOrders, hasCheckboxSelection) {
  let modal = document.getElementById('summaryListScopeModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.className = 'modal-backdrop';
    modal.id = 'summaryListScopeModal';
    modal.innerHTML = `
      <div class="modal-box" style="max-width:440px;">
        <div class="modal-head">
          <span>Pilih Cakupan Print Summary List</span>
          <button type="button" class="btn btn-ghost btn-sm" id="summaryScopeCloseBtn">Tutup</button>
        </div>
        <div class="modal-body" style="font-size:13px;color:var(--text-main);line-height:1.55;">
          <p id="summaryScopeDesc" style="margin:0 0 12px;"></p>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <button type="button" class="btn btn-secondary" id="summaryScopeSelectedBtn" style="justify-content:space-between;width:100%;padding:10px 14px;text-align:left;"></button>
            <button type="button" class="btn btn-primary" id="summaryScopeAllBtn" style="justify-content:space-between;width:100%;padding:10px 14px;text-align:left;"></button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal('summaryListScopeModal');
    });
    modal.querySelector('#summaryScopeCloseBtn')?.addEventListener('click', () => {
      closeModal('summaryListScopeModal');
    });
  }

  const descEl = modal.querySelector('#summaryScopeDesc');
  const selBtn = modal.querySelector('#summaryScopeSelectedBtn');
  const allBtn = modal.querySelector('#summaryScopeAllBtn');
  const selCount = selectedOrders.length;
  const allCount = allFilteredOrders.length;
  const totalPages = Math.max(1, Math.ceil(allCount / Math.max(1, Number(pageSize) || 100)));
  const selLabel = hasCheckboxSelection ? 'Pesanan Terpilih' : 'Halaman Ini';

  if (descEl) {
    descEl.innerHTML = allCount > selCount
      ? `Ditemukan <strong>${allCount} pesanan</strong> dalam <strong>${totalPages} halaman</strong> sesuai filter saat ini. Pilih pesanan yang ingin dicetak ke Summary List:`
      : `Pilih cakupan pesanan yang ingin dicetak ke Summary List (<strong>${allCount} pesanan</strong> sesuai filter saat ini):`;
  }
  if (selBtn) {
    selBtn.innerHTML = `<span>Print ${selLabel}</span><strong>${selCount} pesanan</strong>`;
    selBtn.disabled = selCount === 0;
    selBtn.onclick = () => {
      closeModal('summaryListScopeModal');
      printOrders(selectedOrders, 'picklist');
    };
  }
  if (allBtn) {
    allBtn.innerHTML = `<span>Print Seluruh Pesanan${totalPages > 1 ? ` (${totalPages} halaman)` : ''}</span><strong>${allCount} pesanan</strong>`;
    allBtn.disabled = allCount === 0;
    allBtn.onclick = () => {
      closeModal('summaryListScopeModal');
      printOrders(allFilteredOrders, 'picklist');
    };
  }

  openModal('summaryListScopeModal');
}

document.querySelectorAll('[data-print-action]').forEach(btn => {
  btn.addEventListener('click', () => {
    closeAllDropdowns();
    const act = btn.dataset.printAction;
    if (act === 'settings') return switchModule('setting', true, 'print');
    if (act === 'summary-template') {
      switchModule('setting', true, 'print');
      setTimeout(() => document.getElementById('tplTitleInput')?.focus(), 100);
      return;
    }
    if (act === 'picklist') {
      const allFiltered = getFilteredOrders();
      if (!allFiltered.length) return showToast('Tidak ada pesanan pada filter saat ini.');
      const hasCheckboxSelection = selectedOrderIds.size > 0;
      const selectedTargets = getTargetOrdersForBulk();
      if (allFiltered.length > selectedTargets.length) {
        return openSummaryListScopeModal(selectedTargets, allFiltered, hasCheckboxSelection);
      }
      if (hasCheckboxSelection) {
        return openSummaryListScopeModal(selectedTargets, allFiltered, true);
      }
      return printOrders(allFiltered, 'picklist');
    }
    printOrders(getTargetOrdersForBulk(), act);
  });
});

document.querySelectorAll('[data-bulk-action]').forEach(btn => {
  btn.addEventListener('click', async () => {
    closeAllDropdowns();
    const act = btn.dataset.bulkAction;
    const targets = getTargetOrdersForBulk();
    if (!targets.length) return showToast('Tidak ada pesanan dipilih.');
    if (act === 'unmark-label') return unmarkOrderPrint(targets, 'label');
    if (act === 'unmark-picklist') return unmarkOrderPrint(targets, 'picklist');
    if (act === 'unmark-all-print') return unmarkOrderPrint(targets, 'all');

    await withButtonLoading(document.getElementById('bulkActionsDropdownBtn'), 'Memproses...', async () => {
      const statusBatch = [];
      const tpRemove = [];
      for (const ord of targets) {
        if (act === 'return-in-process') {
          moveOrderBackToInProcess(ord);
          if (ord.orderSn) tpRemove.push(ord.orderSn);
          queueShippingLabelSync(ord);
          statusBatch.push(ord);
          continue;
        }
        else if (act === 'select-logistics') ord.shippingMethod = ord.shippingMethod === 'pickup' ? 'dropoff' : 'pickup';
        else if (act === 'move-shipped') {
          ord.status = 'shipped';
          setToPickupOverride(ord.orderSn || ord.id, false);
          markLocalStatusTransition(ord.id, 'shipped');
          if (ord.orderSn) tpRemove.push(ord.orderSn);
          queueShippingLabelSync(ord, { forcePurge: true });
          if (!ord.trackingNumber && !String(ord.id || '').startsWith('shopee_')) {
            ord.trackingNumber = `SPXID${Math.floor(10000000000 + Math.random() * 89999999999)}`;
          }
          statusBatch.push(ord);
          continue;
        }
        else if (act === 'add-mark') ord.marked = true;
        else if (act === 'remove-mark') ord.marked = false;
        else if (act === 'void-order') {
          setToPickupOverride(ord.orderSn || ord.id, false);
          markLocalStatusTransition(ord.id, 'voided');
          if (ord.orderSn) tpRemove.push(ord.orderSn);
          ord.status = 'voided';
          statusBatch.push(ord);
          continue;
        }
        await persistOrderToFirestore(ord);
      }
      if (tpRemove.length > 0) {
        await syncToPickupToWorker({ remove: tpRemove });
      }
      if (statusBatch.length > 0) {
        persistOrdersStatusBatch(statusBatch, 8).catch(() => null);
      }
      saveLocalState();
      selectedOrderIds.clear();
      renderAll();
      showToast(`${targets.length} pesanan diperbarui.`);
    });
  });
});

// Utility Toolbar Buttons
onId('repackBtn', 'click', async () => {
  const targets = getTargetOrdersForBulk();
  if (!targets.length) return showToast('Pilih pesanan untuk di-Repack.');
  await withButtonLoading('repackBtn', 'Memproses...', async () => {
    const tpRemove = [];
    for (const o of targets) {
      moveOrderBackToInProcess(o);
      if (o.orderSn) tpRemove.push(o.orderSn);
      queueShippingLabelSync(o);
      if (!String(o.id || '').startsWith('shopee_') && !o.trackingNumber) {
        o.trackingNumber = `SPXID${Math.floor(10000000000 + Math.random() * 89999999999)}`;
      }
    }
    if (tpRemove.length > 0) {
      await syncToPickupToWorker({ remove: tpRemove });
    }
    persistOrdersStatusBatch(targets, 8).catch(() => null);
    saveLocalState();
    renderAll();
    showToast(`${targets.length} pesanan dipindahkan ke In-Process Orders.`);
  });
});

onId('scanAndShipBtn', 'click', () => {
  const box = document.getElementById('scanResultBox');
  if (box) box.innerHTML = '';
  openModal('scanModal');
  setTimeout(() => document.getElementById('scanTrackingInput')?.focus(), 80);
});

onId('scanTrackingInput', 'keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    document.getElementById('executeScanShipBtn')?.click();
  }
});

onId('executeScanShipBtn', 'click', async () => {
  const inp = document.getElementById('scanTrackingInput');
  const code = inp?.value.trim().toLowerCase() || '';
  if (!code) return;
  const match = state.orders.find(o => (o.trackingNumber || '').toLowerCase() === code || o.orderSn.toLowerCase() === code || o.internalNo.toLowerCase() === code);
  const resBox = document.getElementById('scanResultBox');
  if (!match) {
    if (resBox) resBox.innerHTML = `<span style="color:var(--danger);font-weight:600;">Pesanan/Resi tidak ditemukan: ${escHtml(code)}</span>`;
    return;
  }
  await withButtonLoading('executeScanShipBtn', 'Memproses...', async () => {
    setToPickupOverride(match.orderSn || match.id, false);
    markLocalStatusTransition(match.id, 'shipped');
    match.status = 'shipped';
    if (match.orderSn) await syncToPickupToWorker({ remove: [match.orderSn] });
    queueShippingLabelSync(match, { forcePurge: true });
    await persistOrderToFirestore(match, 'status');
    saveLocalState();
    renderAll();
    if (resBox) resBox.innerHTML = `<span style="color:var(--success);font-weight:600;">Berhasil! ${escHtml(match.internalNo)} (${escHtml(match.orderSn)}) dipindahkan ke Shipped.</span>`;
    if (inp) inp.value = '';
  });
});

onId('importExportBtn', 'click', () => {
  const rows = getFilteredOrders();
  const csv = [
    ['InternalNo', 'OrderSN', 'Store', 'Buyer', 'Courier', 'Method', 'TrackingNo', 'Payment', 'TotalIDR', 'Status'].join(','),
    ...rows.map(o => [o.internalNo, o.orderSn, `"${o.storeName}"`, o.buyerUsername, o.courier, o.shippingMethod, o.trackingNumber, o.paymentMethod, getOrderTotal(o), o.status].join(','))
  ].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `nextseller_orders_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  showToast(`Diekspor ${rows.length} pesanan ke CSV.`);
});

onId('bannerSyncWorkerBtn', 'click', () => syncFromCloudflareWorker(false));

// User Menu Shortcuts -> Unified Setting Center Panels
onId('menuOpenIntegrationBtn', 'click', () => { closeAllDropdowns(); switchModule('setting', true, 'stores'); });
onId('menuOpenServiceBtn', 'click', () => { closeAllDropdowns(); switchModule('setting', true, 'ai'); });
onId('menuOpenAutoRulesBtn', 'click', () => { closeAllDropdowns(); switchModule('setting', true, 'orders'); });

// Unified Setting Panel Navigation & Save Handlers
document.querySelectorAll('[data-setting-nav]').forEach(btn => {
  btn.addEventListener('click', () => switchSettingPanel(btn.dataset.settingNav));
});

const saveAutomationFromSetting = async (msg, triggerBtnId = null) => {
  const runSave = async () => {
    state.automation = {
      autoArrangeEnabled: (document.getElementById('settingAutoArrangeSel')?.value ?? String(state.automation?.autoArrangeEnabled)) === 'true',
      defaultMethod: document.getElementById('settingDefaultShipMethodSel')?.value || state.automation?.defaultMethod || 'pickup',
      pickupDatePref: document.getElementById('settingPickupDatePrefSel')?.value === 'nearest' ? 'nearest' : 'farthest',
      pickupTimePref: document.getElementById('settingPickupTimePrefSel')?.value === 'nearest' ? 'nearest' : 'farthest',
      defaultPickupAddress: document.getElementById('settingDefaultPickupAddrInput')?.value.trim() ?? (state.automation?.defaultPickupAddress || ''),
      printPaperSize: document.getElementById('settingPrintPaperSizeSel')?.value || state.automation?.printPaperSize || '100x150',
      autoUpdatePrinted: (document.getElementById('settingAutoUpdatePrintedSel')?.value ?? String(state.automation?.autoUpdatePrinted ?? true)) === 'true',
      summaryTemplate: getActiveSummaryTemplate()
    };
    await Promise.all([
      persistAutomationToFirestore(),
      syncAutoArrangeToWorker()
    ]);
    saveLocalState();
    renderAll();
    showToast(msg);
  };
  if (triggerBtnId) return withButtonLoading(triggerBtnId, 'Menyimpan...', runSave);
  return runSave();
};
onId('saveSettingOrdersBtn', 'click', () => saveAutomationFromSetting('Pengaturan order & Auto-Pack disimpan.', 'saveSettingOrdersBtn'));
onId('saveSettingPrintBtn', 'click', () => saveAutomationFromSetting('Pengaturan cetak disimpan.', 'saveSettingPrintBtn'));
onId('settingSyncOrdersBtn', 'click', () => syncFromCloudflareWorker(false));

// Summary List Template Editor Controls
[
  'tplTitleInput', 'tplSubtitleInput', 'tplPaperSizeSel', 'tplOrientationSel',
  'tplFontSizeSel', 'tplMarginMmInput', 'tplCellPadMmInput', 'tplRowGapMmInput',
  'tplFsTitleInput', 'tplFsSubtitleInput', 'tplFsMetaInput', 'tplFsGroupInput',
  'tplFsHeaderInput', 'tplFsNameInput', 'tplFsSkuInput', 'tplFsVarInput',
  'tplFsOrdersInput', 'tplFsPriceInput', 'tplFsQtyInput', 'tplFsFooterInput',
  'tplSortBySel', 'tplGroupBySel', 'tplHeaderBgInput',
  'tplShowDate', 'tplShowSummaryStats', 'tplColNo', 'tplColName', 'tplColSku',
  'tplColVariation', 'tplColQty', 'tplColPrice', 'tplColOrderSns', 'tplColNotes',
  'tplShowSignature', 'tplFooterInput'
].forEach(id => {
  const el = document.getElementById(id);
  if (!el) return;
  const ev = (el.type === 'text' || el.type === 'number') ? 'input' : 'change';
  el.addEventListener(ev, () => renderSummaryTemplatePreview());
  if (el.type === 'number') el.addEventListener('change', () => renderSummaryTemplatePreview());
});

onId('saveSummaryTemplateBtn', 'click', async () => {
  await withButtonLoading('saveSummaryTemplateBtn', 'Menyimpan...', async () => {
    state.automation.summaryTemplate = readSummaryTemplateFromForm();
    saveLocalState();
    await persistAutomationToFirestore();
    renderSummaryTemplatePreview(state.automation.summaryTemplate);
    showToast('Template Summary List berhasil disimpan.');
  });
});

onId('resetSummaryTemplateBtn', 'click', () => {
  state.automation.summaryTemplate = normalizeSummaryTemplate(DEFAULT_SUMMARY_TEMPLATE);
  fillSummaryTemplateForm();
  saveLocalState();
  persistAutomationToFirestore();
  showToast('Template Summary List dikembalikan ke default.');
});

onId('testSummaryTemplatePrintBtn', 'click', () => {
  const previewTpl = readSummaryTemplateFromForm();
  state.automation.summaryTemplate = previewTpl;
  const target = state.orders.length > 0
    ? state.orders.slice(0, 8)
    : [{
        id: 'sample_preview',
        orderSn: '261218TEST01',
        storeName: 'Shopee: Contoh Toko',
        courier: 'Shopee-ID-SPX',
        items: [{ sku: 'SKU-SAMPLE-01', name: 'Contoh Produk Preview', variation: 'Varian A', qty: 2, unitPrice: 25000 }]
      }];
  printOrders(target, 'picklist');
});

onId('settingCreateManualOrderBtn', 'click', () => {
  const prods = Array.isArray(state.products) ? state.products : [];
  const skuSel = document.getElementById('manualSkuSel');
  if (skuSel) {
    skuSel.innerHTML = prods.length
      ? prods.map(p => `<option value="${escHtml(p.sku)}">${escHtml(p.sku)} · ${escHtml(p.name)} (${formatIDR(p.price)})</option>`).join('')
      : '<option value="">Belum ada SKU Shopee — sync produk dulu</option>';
  }
  openModal('manualOrderModal');
});

onId('saveManualOrderBtn', 'click', async () => {
  const skuId = document.getElementById('manualSkuSel')?.value || '';
  const sku = (state.products || []).find(p => p.sku === skuId);
  if (!sku) return showToast('Sync produk Shopee dulu sebelum membuat pesanan manual.');
  const qty = Math.max(1, Number(document.getElementById('manualQtyInput')?.value || 1));
  const buyer = document.getElementById('manualBuyerInput')?.value.trim() || '';
  if (!buyer) return showToast('Masukkan nama pembeli.');
  await withButtonLoading('saveManualOrderBtn', 'Menyimpan...', async () => {
    const ord = {
      id: `ord_${Date.now()}`,
      userId: currentUser ? currentUser.uid : 'local',
      internalNo: `#MAN${Math.floor(100000 + Math.random() * 899999)}`,
      orderSn: `MAN${Date.now().toString().slice(-9)}`,
      marketplace: 'Manual Orders',
      storeName: 'Manual Store',
      status: 'in_process',
      buyerUsername: buyer.toLowerCase().replace(/\s+/g, '_'),
      recipientMasked: buyer,
      province: 'Indonesia',
      country: 'Indonesia',
      address: 'Manual Order',
      courier: document.getElementById('manualCourierSel')?.value || 'Shopee-ID-SPX',
      shippingMethod: document.getElementById('manualMethodSel')?.value || 'pickup',
      trackingNumber: '',
      paymentMethod: document.getElementById('manualPaySel')?.value || 'Prepaid',
      warehouse: 'Default Warehouse',
      labelPrinted: false,
      pickListPrinted: false,
      invoicePrinted: false,
      receiptPrinted: false,
      printedAt: '',
      printedTs: 0,
      marked: false,
      preOrder: false,
      note: 'Manual Entry',
      riskBuyer: 'low',
      priorityDelivery: false,
      createdAt: fmtShopeeTs(),
      expireNote: '',
      paidAt: fmtShopeeTs(),
      createdTs: Date.now(),
      payTs: Date.now(),
      packedTs: Date.now(),
      items: [{
        sku: sku.sku,
        name: sku.name,
        variation: sku.variation || '-',
        qty,
        unitPrice: Number(sku.price || 0),
        imageUrl: sku.imageUrl || ''
      }]
    };
    state.orders.unshift(ord);
    await persistOrderToFirestore(ord);
    saveLocalState();
    renderAll();
    closeModal('manualOrderModal');
    showToast(`Pesanan manual ${ord.internalNo} berhasil dibuat.`);
  });
});

// Print Confirm Modal Actions
const clearPrintConfirm = () => {
  pendingPrintConfirm = null;
  closeModal('printConfirmModal');
};
onId('printConfirmCloseBtn', 'click', clearPrintConfirm);
onId('printConfirmNotPrintedBtn', 'click', () => {
  clearPrintConfirm();
  showToast('Status cetak tidak diubah (tetap belum dicetak).');
});
onId('printConfirmUnmarkBtn', 'click', async () => {
  if (!pendingPrintConfirm) return clearPrintConfirm();
  const { orderIds = [], flagsToMark = {} } = pendingPrintConfirm;
  const targetIdSet = new Set(orderIds);
  const targets = state.orders.filter(o => targetIdSet.has(o.id));
  const mode = (flagsToMark.labelPrinted && flagsToMark.pickListPrinted)
    ? 'both'
    : (flagsToMark.labelPrinted ? 'label' : (flagsToMark.pickListPrinted ? 'picklist' : (flagsToMark.invoicePrinted ? 'invoice' : 'all')));
  await withButtonLoading('printConfirmUnmarkBtn', 'Menghapus...', async () => {
    await unmarkOrderPrint(targets, mode);
    clearPrintConfirm();
  });
});
onId('printConfirmMarkPrintedBtn', 'click', async () => {
  if (!pendingPrintConfirm) return clearPrintConfirm();
  const { orderIds = [], flagsToMark = {} } = pendingPrintConfirm;
  const targetIdSet = new Set(orderIds);
  const targets = state.orders.filter(o => targetIdSet.has(o.id));
  await withButtonLoading('printConfirmMarkPrintedBtn', 'Menyimpan...', async () => {
    const nowMs = Date.now();
    for (const ord of targets) {
      if (flagsToMark.labelPrinted || flagsToMark.label) ord.labelPrinted = true;
      if (flagsToMark.pickListPrinted || flagsToMark.picklist) ord.pickListPrinted = true;
      if (flagsToMark.invoicePrinted || flagsToMark.invoice) ord.invoicePrinted = true;
      if (flagsToMark.receiptPrinted || flagsToMark.receipt) ord.receiptPrinted = true;
      ord.printedTs = nowMs;
      ord.printedAt = encodePrintedAt(ord);
      await persistOrderToFirestore(ord, 'print');
    }
    saveLocalState();
    renderAll();
    clearPrintConfirm();
    showToast(`${targets.length} pesanan ditandai sudah dicetak.`);
  });
});

document.querySelectorAll('[data-close-modal]').forEach(btn => {
  btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
});

// AI Chat Panel
onId('addAiFaqBtn', 'click', () => {
  const current = readAiFaqsFromDom();
  const nextNum = current.length + 1;
  current.push({ id: `faq_${Date.now()}_${nextNum}`, question: '', answer: '' });
  state.aiChat.faqs = current;
  renderAiFaqList();
  const inputs = document.querySelectorAll('#aiFaqListContainer .ai-faq-question');
  if (inputs.length) inputs[inputs.length - 1].focus();
});

onId('saveAiChatSettingsBtn', 'click', async () => {
  await withButtonLoading('saveAiChatSettingsBtn', 'Menyimpan...', async () => {
    const delayRaw = document.getElementById('aiReplyDelay')?.value ?? '';
    const liveFaqs = readAiFaqsFromDom();
    const cleanedFaqs = liveFaqs
      .map((f, idx) => ({
        id: `faq_${idx + 1}`,
        question: String(f.question || '').trim().slice(0, 500),
        answer: String(f.answer || '').trim().slice(0, 2000)
      }))
      .filter(f => f.question || f.answer);
    state.aiChat = {
      enabled: (document.getElementById('aiChatEnabled')?.value ?? 'true') === 'true',
      autoSendMode: document.getElementById('aiAutoSendMode')?.value || 'auto_send',
      tone: document.getElementById('aiTone')?.value.trim().slice(0, 600) || LEGACY_AI_TONE_DESCRIPTIONS.ramah_sopan,
      replyDelaySeconds: delayRaw === '' ? '' : Number(delayRaw),
      shopPersona: document.getElementById('aiShopPersona')?.value.trim() || '',
      handoffKeywords: document.getElementById('aiHandoffKeywords')?.value.trim() || '',
      storeKnowledge: '',
      faqs: cleanedFaqs.length ? cleanedFaqs : [{ id: 'faq_1', question: '', answer: '' }]
    };
    await persistAiSettingsToFirestore();
    saveLocalState();
    renderAiFaqList();
    syncAiToggleSwitchUI(Boolean(state.aiChat.enabled));
    await syncAiSettingsToWorker(false);
  });
});

onId('generateAiReplyBtn', 'click', async () => {
  const statusEl = document.getElementById('aiReplyStatusLine');
  const previewEl = document.getElementById('aiReplyPreview');
  const buyerMessage = document.getElementById('testBuyerMessage')?.value.trim() || '';
  const buyerName = document.getElementById('testBuyerName')?.value.trim() || 'Kak';
  if (!buyerMessage) return showToast('Masukkan pesan pembeli dulu.');

  const ordId = document.getElementById('testOrderContext')?.value || '';
  const ord = ordId ? state.orders.find(o => o.id === ordId) : null;
  const delayRaw = document.getElementById('aiReplyDelay')?.value ?? '';
  const liveFaqs = readAiFaqsFromDom()
    .map(f => ({
      question: String(f.question || '').trim().slice(0, 500),
      answer: String(f.answer || '').trim().slice(0, 2000)
    }))
    .filter(f => f.question || f.answer);
  const aiSettings = {
    enabled: (document.getElementById('aiChatEnabled')?.value ?? 'true') === 'true',
    autoSendMode: document.getElementById('aiAutoSendMode')?.value || 'auto_send',
    tone: document.getElementById('aiTone')?.value.trim().slice(0, 600) || LEGACY_AI_TONE_DESCRIPTIONS.ramah_sopan,
    replyDelaySeconds: delayRaw === '' ? 0 : Number(delayRaw),
    shopPersona: document.getElementById('aiShopPersona')?.value.trim() || '',
    handoffKeywords: document.getElementById('aiHandoffKeywords')?.value.trim() || '',
    faqs: liveFaqs
  };

  if (statusEl) statusEl.style.display = 'none';
  await withButtonLoading('generateAiReplyBtn', 'Menyusun Balasan...', async () => {
    const aiTimeoutCtrl = new AbortController();
    const aiTimer = setTimeout(() => aiTimeoutCtrl.abort(), 30000);
    try {
      const compactCatalog = (state.products || [])
        .slice(0, 40)
        .map(p => `${p.sku}: ${p.variation || '-'} (${formatIDR(p.price)}, stok ${p.stock})`)
        .join('\n')
        .slice(0, 1500);
      const data = await requestAiChatReply({
        buyerName,
        buyerMessage,
        orderContext: ord ? { orderSn: ord.orderSn, status: ord.status, courier: ord.courier, trackingNumber: ord.trackingNumber } : null,
        catalogSummary: compactCatalog,
        aiSettings
      }, aiTimeoutCtrl.signal);
      if (previewEl) previewEl.value = data.reply || '';
      if (statusEl) {
        statusEl.style.display = 'inline';
        statusEl.style.color = data.escalateToAdmin ? 'var(--danger)' : 'var(--success)';
        statusEl.textContent = data.escalateToAdmin ? `Eskalasi Admin (${(data.matchedKeywords || []).join(', ')})` : `Siap Kirim (${data.model || 'Gemini'})`;
      }
    } catch (err) {
      if (statusEl) {
        statusEl.style.display = 'inline';
        statusEl.style.color = 'var(--danger)';
        statusEl.textContent = err?.name === 'AbortError'
          ? 'Koneksi ke server AI timeout (melebihi 30 detik). Silakan coba lagi.'
          : (err.message || 'Gagal menghubungi AI');
      }
    } finally {
      clearTimeout(aiTimer);
    }
  });
});

// Store Authorization & Worker Controls (Unified inside Setting)
document.querySelectorAll('.auth-platform-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    integrationPlatformTab = btn.dataset.platformTab;
    renderIntegrationPage();
  });
});
document.querySelectorAll('.mkt-tile').forEach(btn => {
  btn.addEventListener('click', () => {
    integrationMktFilter = btn.dataset.mktFilter;
    renderIntegrationPage();
  });
});
document.querySelectorAll('[data-region-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    integrationRegionTab = btn.dataset.regionTab;
    renderIntegrationPage();
  });
});
onId('storeSearchInput', 'input', (e) => {
  integrationSearchQuery = e.target.value;
  renderIntegrationPage();
});
onId('addNewStoreBtn', 'click', openConnectShopeeModal);
onId('syncAllStoresBtn', 'click', async () => {
  await withButtonLoading('syncAllStoresBtn', 'Menyinkronkan...', async () => {
    await fetchConnectedShops(false, true);
    await syncFromCloudflareWorker(false);
  });
});
onId('saveModalWorkerUrlBtn', 'click', async () => {
  const uid = currentUser?.uid;
  if (!uid) return showToast('Silakan masuk dengan akun Google terlebih dahulu.');
  const urlVal = normalizeWorkerUrl(document.getElementById('modalWorkerUrlInput')?.value || '');
  if (!urlVal) return showToast('Masukkan URL Cloudflare Worker dulu.');
  await withButtonLoading('saveModalWorkerUrlBtn', 'Menyimpan...', async () => {
    state.shopeeConfig.cfWorkerUrl = urlVal;
    localStorage.setItem(`nextseller_cf_worker_url_${uid}`, urlVal);
    saveLocalState();
    const cloudRes = await persistAutomationToFirestore({ allowClearWorkerUrl: true });
    fillShopeeConfigForm();
    openConnectShopeeModal();
    if (cloudRes?.ok) {
      showToast('URL Engine Worker disimpan ke akun Firebase. Silakan klik Login dengan Akun Shopee.');
    } else {
      showToast(`URL tersimpan lokal. Agar sinkron ke semua perangkat, publish Firestore Rules di tab Security Firebase Console.`);
    }
  });
});
onId('refreshStoresAfterLoginBtn', 'click', async () => {
  await withButtonLoading('refreshStoresAfterLoginBtn', 'Menyegarkan...', async () => {
    await fetchConnectedShops(false, true);
    closeModal('connectShopeeModal');
    if (getEffectiveWorkerUrl()) {
      startWorkerAutoSync();
      await syncFromCloudflareWorker(false);
    }
  });
});

onId('cfWorkerBaseUrl', 'input', (e) => {
  updateShopeeAuthHref(normalizeWorkerUrl(e.target.value));
});

onId('saveShopeeConfigBtn', 'click', async () => {
  const uid = currentUser?.uid;
  if (!uid) return showToast('Silakan masuk dengan akun Google terlebih dahulu.');
  await withButtonLoading('saveShopeeConfigBtn', 'Menyimpan...', async () => {
    const cfUrl = normalizeWorkerUrl(document.getElementById('cfWorkerBaseUrl')?.value || '');
    const inpEl = document.getElementById('cfWorkerBaseUrl');
    if (inpEl) inpEl.value = cfUrl;
    state.shopeeConfig.cfWorkerUrl = cfUrl;
    localStorage.setItem(`nextseller_cf_worker_url_${uid}`, cfUrl);
    saveLocalState();
    const cloudRes = await persistAutomationToFirestore({ allowClearWorkerUrl: true });
    updateShopeeAuthHref(getEffectiveWorkerUrl());
    if (cloudRes?.ok) {
      showToast('URL Engine Worker disimpan ke akun Google ini (lintas perangkat).');
    } else {
      showToast(`URL tersimpan lokal (${cloudRes?.error || 'Firestore belum aktif'}). Publish Firestore Rules di Firebase Console → tab Security agar sinkron ke semua perangkat.`);
    }
    if (getEffectiveWorkerUrl()) {
      await syncAutoArrangeToWorker();
      await fetchConnectedShops(true, true);
      startWorkerAutoSync();
    } else {
      stopWorkerAutoSync();
    }
  });
});

onId('enableShopeePushBtn', 'click', async () => {
  const base = normalizeWorkerUrl(document.getElementById('cfWorkerBaseUrl')?.value || '') || getEffectiveWorkerUrl();
  const out = document.getElementById('apiConsoleOutput');
  if (!base) return showToast('Masukkan URL Cloudflare Worker dulu.');
  await withButtonLoading('enableShopeePushBtn', 'Mengaktifkan...', async () => {
    if (out) {
      out.style.display = 'block';
      out.textContent = 'Mendaftarkan Live Webhook Shopee (Push Code 3 & 10)...';
    }
    try {
      const resp = await fetch(`${base}/api/shopee/push-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callback_url: `${base}/api/shopee/webhook`,
          set_push_config_on: [1, 2, 3, 4, 10, 15, 29, 30, 50]
        })
      });
      const data = await safeJson(resp);
      if (out) out.textContent = JSON.stringify(data, null, 2);
      if (data.ok) showToast('Live Webhook Shopee (Push Code 3 & 10) berhasil diaktifkan!');
      else showToast(`Shopee merespons: ${data.shopee_response?.message || data.shopee_response?.error || 'Periksa log console'}`);
    } catch (err) {
      if (out) out.textContent = JSON.stringify(explainWorkerFetchError(err, base), null, 2);
      showToast('Gagal terhubung ke Worker (cek detail error).');
    }
  });
});

onId('checkShopeePushBtn', 'click', async () => {
  const base = normalizeWorkerUrl(document.getElementById('cfWorkerBaseUrl')?.value || '') || getEffectiveWorkerUrl();
  const out = document.getElementById('apiConsoleOutput');
  if (!base) return showToast('Masukkan URL Cloudflare Worker dulu.');
  await withButtonLoading('checkShopeePushBtn', 'Memeriksa...', async () => {
    if (out) {
      out.style.display = 'block';
      out.textContent = 'Memeriksa konfigurasi push & log webhook...';
    }
    try {
      const [cfgResp, evResp] = await Promise.all([
        fetch(`${base}/api/shopee/push-config`),
        fetch(`${base}/api/shopee/events`)
      ]);
      const [cfgJson, evJson] = await Promise.all([safeJson(cfgResp), safeJson(evResp)]);
      if (out) {
        out.textContent = JSON.stringify({
          push_config: cfgJson,
          recent_webhook_events: (evJson.events || []).slice(0, 10)
        }, null, 2);
      }
      showToast('Status push & log webhook dimuat.');
    } catch (err) {
      if (out) out.textContent = JSON.stringify(explainWorkerFetchError(err, base), null, 2);
      showToast('Gagal terhubung ke Worker (cek detail error).');
    }
  });
});

onId('testCfWorkerBtn', 'click', async () => {
  const base = normalizeWorkerUrl(document.getElementById('cfWorkerBaseUrl')?.value || '') || getEffectiveWorkerUrl();
  const out = document.getElementById('apiConsoleOutput');
  if (!base) return showToast('Masukkan URL Cloudflare Worker dulu.');
  await withButtonLoading('testCfWorkerBtn', 'Mengecek...', async () => {
    if (out) out.style.display = 'block';
    try {
      const resp = await fetch(`${base}/api/health`);
      const data = await safeJson(resp);
      if (out) out.textContent = JSON.stringify(data, null, 2);
      if (resp.ok && !data.error) showToast('Koneksi Worker berhasil.');
    } catch (err) {
      if (out) out.textContent = JSON.stringify(explainWorkerFetchError(err, base), null, 2);
      showToast('Gagal terhubung ke Worker (cek detail error).');
    }
  });
});

onId('mobileSidebarToggle', 'click', (e) => {
  e.stopPropagation();
  document.getElementById('erpSidebar')?.classList.toggle('mobile-open');
});
document.addEventListener('click', (e) => {
  const sidebar = document.getElementById('erpSidebar');
  if (sidebar?.classList.contains('mobile-open') && !sidebar.contains(e.target) && !e.target.closest('#mobileSidebarToggle')) {
    sidebar.classList.remove('mobile-open');
  }
});

// Mobile Navigation & Views Wiring
onId('mobileBackBtn', 'click', () => {
  switchModule('mine');
});
document.querySelectorAll('[data-mobile-nav]').forEach(btn => {
  btn.addEventListener('click', () => {
    switchModule(btn.dataset.mobileNav);
  });
});

onId('mobileHomeSyncIconBtn', 'click', () => syncFromCloudflareWorker(false));
onId('mobileHomeFilterBtn', 'click', () => {
  document.querySelector('#module-home .filter-card')?.classList.toggle('mobile-filter-open');
});
onId('mobileHomeMoreBtn', 'click', () => {
  activeStatus = 'all';
  switchModule('orders');
});

onId('mobileSearchFieldSelect', 'change', (e) => {
  filters.searchField = e.target.value;
  const dSel = document.getElementById('searchFieldSelect');
  if (dSel) dSel.value = e.target.value;
  renderAllFilterChipCounts();
  renderOrdersTable();
});
onId('mobileOrderSearchInput', 'input', (e) => {
  filters.searchQuery = e.target.value;
  const dInp = document.getElementById('orderSearchInput');
  if (dInp) dInp.value = e.target.value;
  renderAllFilterChipCounts();
  renderOrdersTable();
});
onId('mobileOrderScanBtn', 'click', () => {
  const box = document.getElementById('scanResultBox');
  if (box) box.innerHTML = '';
  openModal('scanModal');
  setTimeout(() => document.getElementById('scanTrackingInput')?.focus(), 80);
});
onId('mobileSortSelect', 'change', (e) => {
  mobileSort = e.target.value || 'time_desc';
  renderOrdersTable();
});
onId('mobileOpenFilterSheetBtn', 'click', openMobileFilterSheet);
onId('mobileFilterApplyBtn', 'click', () => {
  filters.marketplace = document.getElementById('mfMkt')?.value || 'All';
  filters.store = document.getElementById('mfStore')?.value || 'All';
  filters.logistics = document.getElementById('mfLogistics')?.value || 'All';
  filters.warehouse = document.getElementById('mfWarehouse')?.value || 'All';
  filters.printStatus = document.getElementById('mfPrintStatus')?.value || 'All';
  filters.paymentQuick = document.getElementById('mfPay')?.value || 'All';
  const mfNotesVal = document.getElementById('mfNotes')?.value || 'All';
  filters.adv.notes = mfNotesVal === 'Ada Catatan Pembeli' ? 'has' : (mfNotesVal === 'Tanpa Catatan Pembeli' ? 'none' : '');
  filters.packageType = document.getElementById('mfPkg')?.value || 'All';
  filters.timeBasis = document.getElementById('mfTimeBasis')?.value || 'order_time';
  filters.timeRange = document.getElementById('mfTime')?.value || 'All';
  closeModal('mobileFilterSheet');
  syncTimeFilterUI();
  renderAllFilterChipCounts();
  renderOrdersTable();
});
onId('mobileFilterResetBtn', 'click', () => {
  Object.assign(filters, createDefaultFilters());
  const dInp = document.getElementById('orderSearchInput');
  if (dInp) dInp.value = '';
  const mInp = document.getElementById('mobileOrderSearchInput');
  if (mInp) mInp.value = '';
  closeModal('mobileFilterSheet');
  syncTimeFilterUI();
  renderAllFilterChipCounts();
  renderOrdersTable();
  showToast('Filter direset.');
});
onId('mobileBulkFab', 'click', openMobileBulkSheet);

// Desktop & Mobile Marketplace Chat Actions
onId('desktopChatRefreshBtn', 'click', (e) => loadMarketplaceChats(false, e.currentTarget));
onId('mobileChatRefreshBtn', 'click', (e) => loadMarketplaceChats(false, e.currentTarget));
onId('desktopChatStoreFilter', 'change', (e) => { chatState.storeFilter = e.target.value || 'All'; renderChatWorkspace(); });
onId('mobileChatStoreFilter', 'change', (e) => { chatState.storeFilter = e.target.value || 'All'; renderChatWorkspace(); });
onId('desktopChatSearchInput', 'input', (e) => { chatState.search = e.target.value; renderChatWorkspace(); });
onId('mobileChatSearchInput', 'input', (e) => { chatState.search = e.target.value; renderChatWorkspace(); });
document.querySelectorAll('[data-chat-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-chat-filter]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    chatState.filter = btn.dataset.chatFilter || 'all';
    loadMarketplaceChats(true);
  });
});
onId('desktopChatAiDraftBtn', 'click', () => draftAiForActiveChat('desktop'));
onId('desktopChatSendBtn', 'click', () => sendChatReply('desktop'));
onId('desktopChatOpenSettingsBtn', 'click', () => switchModule('setting', true, 'ai'));
onId('mobileChatBackToListBtn', 'click', () => {
  const listPane = document.getElementById('mobileChatListPane');
  const threadPane = document.getElementById('mobileChatThreadPane');
  if (threadPane) threadPane.style.display = 'none';
  if (listPane) listPane.style.display = 'flex';
});
onId('mobileChatGenerateBtn', 'click', () => draftAiForActiveChat('mobile'));
onId('mobileChatSendBtn', 'click', () => sendChatReply('mobile'));
onId('mobileChatOpenSettingsBtn', 'click', () => switchModule('setting', true, 'ai'));
onId('mobileChatToggleBtn', 'click', async () => {
  state.aiChat.enabled = !state.aiChat.enabled;
  fillAiSettingsForm();
  renderChatWorkspace();
  await persistAiSettingsToFirestore();
  saveLocalState();
  const syncRes = await syncAiSettingsToWorker(true);
  if (syncRes?.ok && !syncRes.hasGeminiKey && state.aiChat.enabled) {
    showToast('Auto-reply disimpan, tapi GEMINI_API_KEY belum diset di Worker.');
  } else {
    showToast(state.aiChat.enabled ? 'AI Auto-Reply 24/7 diaktifkan.' : 'AI Auto-Reply dimatikan.');
  }
});

// Mobile Mine Actions
document.querySelectorAll('[data-mine-panel]').forEach(btn => {
  btn.addEventListener('click', () => {
    switchModule('setting', true, btn.dataset.minePanel);
  });
});
onId('mobileMineSyncBtn', 'click', () => syncFromCloudflareWorker(false));
onId('mobileSwitchAccountBtn', 'click', async () => {
  if (!firebaseReady || !auth) return;
  try {
    const switchProvider = new GoogleAuthProvider();
    switchProvider.setCustomParameters({ prompt: 'select_account' });
    await signInWithPopup(auth, switchProvider);
    showToast('Akun Google berhasil diganti.');
  } catch (err) {
    if (err?.code !== 'auth/popup-closed-by-user') {
      showToast('Gagal ganti akun: ' + (err?.message || err));
    }
  }
});
onId('mobileSignOutBtn', 'click', async () => {
  if (auth) await signOut(auth);
  showToast('Anda telah keluar.');
});

function restoreSavedFilters(uid = currentUser?.uid) {
  try {
    const raw = uid
      ? (localStorage.getItem(`nextseller_saved_filter_${uid}`) || localStorage.getItem(`sellerhub_saved_filter_${uid}`))
      : null;
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object') return;
    Object.assign(filters, saved);
    if (filters.timeRange === 'Order Time') filters.timeRange = 'All';
    const om = document.getElementById('orderMarkSelect');
    const cs = document.getElementById('customStartDate');
    const ce = document.getElementById('customEndDate');
    const sf = document.getElementById('searchFieldSelect');
    const sm = document.getElementById('searchMatchMode');
    const os = document.getElementById('orderSearchInput');
    const msf = document.getElementById('mobileSearchFieldSelect');
    const mos = document.getElementById('mobileOrderSearchInput');

    if (filters.orderMark && om) om.value = filters.orderMark;
    if (filters.customStart && cs) cs.value = filters.customStart;
    if (filters.customEnd && ce) ce.value = filters.customEnd;
    if (!['all', 'orderNo', 'productName', 'sku', 'buyer', 'trackingNo'].includes(filters.searchField)) {
      filters.searchField = 'all';
    }
    if (sf) sf.value = filters.searchField;
    if (msf) msf.value = filters.searchField;
    if (filters.searchMode && sm) sm.value = filters.searchMode;
    if (filters.searchQuery) {
      if (os) os.value = filters.searchQuery;
      if (mos) mos.value = filters.searchQuery;
    }
    syncTimeFilterUI();
  } catch {}
}

// --- AI Reply Toggle Switch Sync ---
function syncAiToggleSwitchUI(enabled) {
  const cb = document.getElementById('aiChatEnabledToggle');
  const sel = document.getElementById('aiChatEnabled');
  const lbl = document.getElementById('aiChatToggleLabel');
  if (cb) cb.checked = Boolean(enabled);
  if (sel) sel.value = String(Boolean(enabled));
  if (lbl) {
    if (!enabled) {
      lbl.textContent = 'Nonaktif — AI berhenti membalas chat otomatis';
    } else if (state.aiChat?.autoSendMode === 'draft_only') {
      lbl.textContent = 'Aktif — Mode draft (perlu kirim manual)';
    } else {
      lbl.textContent = 'Aktif — Auto-reply 24/7 di Cloudflare Worker';
    }
  }
}

onId('aiChatEnabledToggle', 'change', async (e) => {
  const enabled = Boolean(e.target.checked);
  state.aiChat.enabled = enabled;
  syncAiToggleSwitchUI(enabled);
  renderChatWorkspace();
  saveLocalState();
  try {
    await persistAiSettingsToFirestore();
  } catch {}
  const syncRes = await syncAiSettingsToWorker(true);
  if (syncRes?.ok && !syncRes.hasGeminiKey && enabled) {
    showToast('Auto-reply aktif, tapi GEMINI_API_KEY belum dipasang di Worker.');
  } else {
    showToast(enabled ? 'Balasan AI otomatis 24/7 diaktifkan.' : 'Balasan AI otomatis dimatikan.');
  }
});

onId('aiAutoSendMode', 'change', async (e) => {
  state.aiChat.autoSendMode = e.target.value === 'draft_only' ? 'draft_only' : 'auto_send';
  syncAiToggleSwitchUI(Boolean(state.aiChat.enabled));
  saveLocalState();
  try {
    await persistAiSettingsToFirestore();
  } catch {}
  await syncAiSettingsToWorker(false);
});

// --- PWA Install, Offline Indicator & Background Web Push ---
let deferredInstallPrompt = null;
let swRegistrationRef = null;

function isIosDevice() {
  const ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandaloneMode() {
  return window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator.standalone === true;
}

let offlineCheckTimer = null;

function setOfflineBannerVisible(visible) {
  const bar = document.getElementById('offlineToastBar');
  if (!bar) return;
  bar.hidden = !visible;
  bar.classList.toggle('show', visible);
}

async function verifyReallyOffline() {
  if (navigator.onLine === true) {
    setOfflineBannerVisible(false);
    return;
  }
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch(`/manifest.json?_chk=${Date.now()}`, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
    clearTimeout(t);
    setOfflineBannerVisible(!resp.ok && navigator.onLine === false);
  } catch {
    setOfflineBannerVisible(navigator.onLine === false);
  }
}

function updateOnlineOfflineUI() {
  clearTimeout(offlineCheckTimer);
  if (navigator.onLine !== false) {
    setOfflineBannerVisible(false);
    return;
  }
  // Delay slightly & probe so transient mobile wake-up states never flash a false banner
  offlineCheckTimer = setTimeout(verifyReallyOffline, 1800);
}
window.addEventListener('online', updateOnlineOfflineUI);
window.addEventListener('offline', updateOnlineOfflineUI);
setOfflineBannerVisible(false);
if (navigator.onLine === false) updateOnlineOfflineUI();

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function getSwRegistration() {
  if (!('serviceWorker' in navigator)) return null;
  if (swRegistrationRef) return swRegistrationRef;
  try {
    swRegistrationRef = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    return swRegistrationRef;
  } catch (err) {
    console.warn('SW register error:', err);
    return null;
  }
}

let cachedPushVapid = { base: '', key: '' };

function getPushApiBase() {
  return getEffectiveWorkerUrl() || getApiBase() || '';
}

function uint8ArraysEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function getPushPublicKey(forceRefresh = false) {
  const base = getPushApiBase();
  if (!forceRefresh && cachedPushVapid.base === base && cachedPushVapid.key) {
    return cachedPushVapid.key;
  }
  if (!base && runtimeVapidPublicKey && !forceRefresh) {
    cachedPushVapid = { base: '', key: runtimeVapidPublicKey };
    return runtimeVapidPublicKey;
  }
  try {
    const resp = await fetch(`${base}/api/push/public-key`);
    if (resp.ok) {
      const data = await resp.json().catch(() => ({}));
      if (data?.publicKey) {
        const key = String(data.publicKey).trim();
        cachedPushVapid = { base, key };
        if (!base) runtimeVapidPublicKey = key;
        return key;
      }
    }
  } catch {}
  return !base ? runtimeVapidPublicKey : '';
}

async function refreshPwaAndPushUI() {
  const installText = document.getElementById('pwaInstallStatusText');
  const installBtn = document.getElementById('pwaInstallAppBtn');
  if (installText && installBtn) {
    if (isStandaloneMode()) {
      installText.textContent = 'Sudah terinstall sebagai aplikasi di perangkat ini.';
      installBtn.textContent = 'Terinstall';
      installBtn.disabled = true;
    } else if (deferredInstallPrompt) {
      installText.textContent = 'Siap diinstall langsung ke layar utama HP/Desktop.';
      installBtn.textContent = 'Install App';
      installBtn.disabled = false;
    } else if (isIosDevice()) {
      installText.textContent = 'Di iPhone/iPad: ketuk Install App untuk panduan Tambah ke Layar Utama.';
      installBtn.textContent = 'Install iOS';
      installBtn.disabled = false;
    } else {
      installText.textContent = 'Buka menu browser → Install App / Add to Home Screen.';
      installBtn.textContent = 'Install App';
      installBtn.disabled = false;
    }
  }

  const pushToggle = document.getElementById('pushNotifToggle');
  const pushText = document.getElementById('pushNotifStatusText');
  if (!pushToggle || !pushText) return;

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    pushToggle.checked = false;
    pushToggle.disabled = true;
    pushText.textContent = isIosDevice() && !isStandaloneMode()
      ? 'Install ke layar utama (iOS 16.4+) terlebih dahulu untuk mengaktifkan Push Notifikasi.'
      : 'Browser ini belum mendukung Web Push di latar belakang.';
    return;
  }

  pushToggle.disabled = false;
  try {
    const reg = await getSwRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    const usingCf = Boolean(getEffectiveWorkerUrl());
    pushToggle.checked = Boolean(sub);
    pushText.textContent = sub
      ? (usingCf
          ? 'Aktif (Cloudflare 24/7) — notifikasi pesanan, chat, & retur masuk meski aplikasi tertutup.'
          : 'Aktif — notifikasi pesanan, chat, & retur masuk meski aplikasi tertutup.')
      : (usingCf
          ? 'Belum aktif di perangkat ini (siap terhubung ke Cloudflare Worker 24/7).'
          : 'Belum aktif di perangkat ini.');
  } catch {
    pushText.textContent = 'Status notifikasi belum dapat diperiksa.';
  }
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  refreshPwaAndPushUI();
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  refreshPwaAndPushUI();
  showToast('NextSeller berhasil diinstall ke layar utama!');
});

onId('pwaInstallAppBtn', 'click', async () => {
  if (isStandaloneMode()) return showToast('Aplikasi sudah terinstall.');
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice.catch(() => null);
    if (choice?.outcome === 'accepted') deferredInstallPrompt = null;
    refreshPwaAndPushUI();
    return;
  }
  if (isIosDevice()) {
    openModal('iosInstallModal');
    return;
  }
  showToast('Gunakan menu browser (⋮) → Install App / Tambah ke Layar Utama.');
});

onId('pushNotifToggle', 'change', async (e) => {
  const wantOn = Boolean(e.target.checked);
  const pushText = document.getElementById('pushNotifStatusText');
  const pushBase = getPushApiBase();
  try {
    const reg = await getSwRegistration();
    if (!reg || !('PushManager' in window)) {
      e.target.checked = false;
      return showToast('Push notifikasi belum didukung di browser ini.');
    }
    if (wantOn) {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        e.target.checked = false;
        if (pushText) pushText.textContent = 'Izin notifikasi ditolak di pengaturan browser.';
        return showToast('Izin notifikasi diperlukan untuk push background.');
      }
      const pubKey = await getPushPublicKey(true);
      if (!pubKey) {
        e.target.checked = false;
        return showToast(
          pushBase
            ? 'VAPID public key Cloudflare Worker belum tersedia. Pastikan Worker sudah di-deploy ulang & SHOPEE_KV terpasang.'
            : 'VAPID public key server belum tersedia.'
        );
      }
      const targetAppServerKey = urlBase64ToUint8Array(pubKey);
      let sub = await reg.pushManager.getSubscription();
      if (sub?.options?.applicationServerKey) {
        const existingKey = new Uint8Array(sub.options.applicationServerKey);
        if (!uint8ArraysEqual(existingKey, targetAppServerKey)) {
          await sub.unsubscribe().catch(() => {});
          sub = null;
        }
      }
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: targetAppServerKey
        });
      }
      const resp = await fetch(`${pushBase}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sub.toJSON(), uid: currentUser?.uid || '' })
      });
      const subData = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(subData?.error || 'Gagal menyimpan langganan push.');
      showToast(
        pushBase
          ? 'Push notifikasi HP aktif via Cloudflare Worker 24/7!'
          : 'Push notifikasi HP berhasil diaktifkan!'
      );
    } else {
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await fetch(`${pushBase}/api/push/unsubscribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint })
        }).catch(() => {});
        await sub.unsubscribe().catch(() => {});
      }
      showToast('Push notifikasi dinonaktifkan.');
    }
  } catch (err) {
    e.target.checked = !wantOn;
    showToast('Gagal mengatur push notifikasi: ' + (err?.message || err));
  }
  refreshPwaAndPushUI();
});

onId('pushNotifTestBtn', 'click', async () => {
  const pushBase = getPushApiBase();
  await withButtonLoading('pushNotifTestBtn', 'Mengirim...', async () => {
    const resp = await fetch(`${pushBase}/api/push/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uid: currentUser?.uid || '',
        title: 'NextSeller OMS',
        body: pushBase
          ? 'Tes push notifikasi 24/7 dari Cloudflare Worker berhasil!'
          : 'Tes notifikasi push berhasil! Notifikasi pesanan & chat siap berjalan di latar belakang.'
      })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) return showToast(data?.error || 'Gagal mengirim tes notifikasi.');
    showToast(`Notifikasi terkirim ke ${data.sent || 0} perangkat${pushBase ? ' (Cloudflare 24/7)' : ''}.`);
  });
});

getSwRegistration().then(() => refreshPwaAndPushUI());

// --- Marketing Module (Shopee Open Platform v2: Diskon, Flash Sale, Auto-Boost) ---
const mktState = {
  shopId: '',
  products: [],
  discounts: [],
  flashSales: [],
  fsSlots: [],
  recurringFs: [],
  boostStatus: { boosted: [], queue: [], enabled: false, lastRunAt: 0 },
  discSelected: new Set(),
  fsSelected: new Set(),
  boostSelected: new Set(),
  discOverrides: {},
  fsOverrides: {},
  discSearch: '',
  fsSearch: '',
  boostSearch: '',
  activeTab: 'discount',
  fsMode: 'single',
  loadedForShop: ''
};

function computeMktPromoPrice(origPrice, override, fallbackPct = 10) {
  const base = Math.max(0, Number(origPrice || 0));
  const mode = override?.mode === 'price' ? 'price' : 'pct';
  if (mode === 'price') {
    const p = Math.max(100, Math.round(Number(override?.value || base || 100)));
    const pct = base > 0 ? Math.max(0, Math.min(99, Math.round((1 - p / base) * 100))) : 0;
    return { mode: 'price', promoPrice: p, pct };
  }
  const pctRaw = override?.value !== undefined && override?.value !== '' && Number.isFinite(Number(override.value))
    ? Number(override.value)
    : Number(fallbackPct || 10);
  const pct = Math.max(1, Math.min(99, Math.round(pctRaw)));
  const promoPrice = Math.max(100, Math.round(base * (1 - pct / 100)));
  return { mode: 'pct', promoPrice, pct };
}

function getActiveFsDefaultPct() {
  if (mktState.fsMode === 'bulk') return Number(document.getElementById('mktFsBulkDiscount')?.value || 15);
  if (mktState.fsMode === 'recurring') return Number(document.getElementById('mktFsRecDiscount')?.value || 15);
  return Number(document.getElementById('mktFsSingleDiscount')?.value || 15);
}

function getActiveFsDefaultStock() {
  if (mktState.fsMode === 'bulk') return Math.max(1, Number(document.getElementById('mktFsBulkStock')?.value || 10));
  if (mktState.fsMode === 'recurring') return Math.max(1, Number(document.getElementById('mktFsRecStock')?.value || 10));
  return Math.max(1, Number(document.getElementById('mktFsSingleStock')?.value || 10));
}

function formatEpochForDatetimeLocal(sec) {
  if (!sec) return '';
  const d = new Date(Number(sec) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function closeMktModal() {
  const existing = document.getElementById('mktModalBackdrop');
  if (existing) existing.remove();
}

function openMktModal({ title, bodyHtml, footerHtml = '', onMount = null }) {
  closeMktModal();
  const wrap = document.createElement('div');
  wrap.id = 'mktModalBackdrop';
  wrap.className = 'mkt-modal-backdrop';
  wrap.innerHTML = `
    <div class="mkt-modal-card" role="dialog" aria-modal="true">
      <div class="mkt-modal-head">
        <h3>${escHtml(title || 'Detail Promo')}</h3>
        <button type="button" class="btn btn-ghost btn-sm" id="mktModalCloseBtn" aria-label="Tutup">&times;</button>
      </div>
      <div class="mkt-modal-body">${bodyHtml}</div>
      ${footerHtml ? `<div class="mkt-modal-foot">${footerHtml}</div>` : ''}
    </div>
  `;
  document.body.appendChild(wrap);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) closeMktModal(); });
  wrap.querySelector('#mktModalCloseBtn')?.addEventListener('click', closeMktModal);
  const onKey = (e) => {
    if (e.key === 'Escape') {
      closeMktModal();
      document.removeEventListener('keydown', onKey);
    }
  };
  document.addEventListener('keydown', onKey);
  if (typeof onMount === 'function') onMount(wrap);
}

function setMktBanner(msg, type = 'warn') {
  const el = document.getElementById('mktStatusBanner');
  if (!el) return;
  if (!msg) {
    el.style.display = 'none';
    el.textContent = '';
    return;
  }
  el.style.display = 'block';
  el.textContent = msg;
  if (type === 'error') {
    el.style.background = '#FEF2F2';
    el.style.borderColor = '#FECACA';
    el.style.color = '#991B1B';
  } else if (type === 'ok') {
    el.style.background = '#F0FDF4';
    el.style.borderColor = '#BBF7D0';
    el.style.color = '#166534';
  } else {
    el.style.background = '#FFFBEB';
    el.style.borderColor = '#FDE68A';
    el.style.color = '#92400E';
  }
}

function getMktWorkerBase() {
  return getEffectiveWorkerUrl();
}

async function mktFetch(path, opts = {}) {
  const base = getMktWorkerBase();
  if (!base) throw new Error('URL Cloudflare Worker belum diatur di Setting → Worker & Webhook.');
  const resp = await fetch(`${base}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }
  });
  const text = await resp.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Respon Worker tidak valid (HTTP ${resp.status}). Pastikan Worker terbaru sudah di-deploy.`);
  }
  if (!resp.ok || data?.error) {
    throw new Error(data?.message || data?.error || `HTTP ${resp.status}`);
  }
  return data;
}

function populateMktStoreSelect() {
  const sel = document.getElementById('mktStoreSelect');
  if (!sel) return;
  const normalized = [];
  const seen = new Set();
  for (const s of (state.authorizedStores || [])) {
    const mkt = String(s?.marketplace || 'shopee').toLowerCase();
    const sid = String(s?.shop_id || s?.shopId || '').trim();
    if (!sid || (mkt && mkt !== 'shopee') || seen.has(sid)) continue;
    seen.add(sid);
    const label = String(s?.shop_name || s?.storeName || `Shopee #${sid}`).trim();
    normalized.push({ shopId: sid, storeName: label });
  }
  const fallbackSid = String(state.shopeeConfig?.shopId || '').trim();
  if (fallbackSid && !seen.has(fallbackSid)) {
    normalized.push({ shopId: fallbackSid, storeName: `Shopee #${fallbackSid}` });
  }
  if (!normalized.length) {
    sel.innerHTML = `<option value="">Belum ada toko Shopee terhubung</option>`;
    mktState.shopId = '';
    return;
  }
  const prev = mktState.shopId || normalized[0].shopId;
  sel.innerHTML = normalized.map(s => `<option value="${escHtml(s.shopId)}">${escHtml(s.storeName)}</option>`).join('');
  sel.value = normalized.some(s => s.shopId === prev) ? prev : normalized[0].shopId;
  mktState.shopId = sel.value;
}

function getGroupedMktProducts() {
  const byItem = new Map();
  for (const p of (mktState.products || [])) {
    const id = String(p.item_id || p.itemId || '');
    if (!id) continue;
    if (!byItem.has(id)) {
      byItem.set(id, {
        item_id: Number(id),
        name: p.name || p.item_name || `Item #${id}`,
        sku: p.sku || p.item_sku || '',
        image_url: p.image_url || p.image || p.imageUrl || '',
        minPrice: Number(p.price || p.original_price || 0),
        totalStock: 0,
        models: []
      });
    }
    const grp = byItem.get(id);
    const pr = Number(p.price || p.original_price || 0);
    if (pr > 0 && (grp.minPrice <= 0 || pr < grp.minPrice)) grp.minPrice = pr;
    if (!grp.sku && p.sku) grp.sku = p.sku;
    grp.totalStock += Number(p.stock || 0);
    if (p.model_id) {
      grp.models.push({
        model_id: Number(p.model_id),
        variation: p.variation || '-',
        price: pr,
        stock: Number(p.stock || 0)
      });
    }
  }
  return Array.from(byItem.values());
}

function findMktProductMeta(itemId) {
  const id = String(itemId || '');
  const grouped = getGroupedMktProducts().find(g => String(g.item_id) === id);
  if (grouped) return grouped;
  const local = (state.products || []).find(p => String(p.item_id || p.itemId || '') === id);
  if (local) {
    return {
      item_id: Number(id),
      name: local.name || local.item_name || `Item #${id}`,
      image_url: local.image_url || local.image || local.imageUrl || '',
      minPrice: Number(local.price || local.original_price || 0),
      totalStock: Number(local.stock || 0)
    };
  }
  return { item_id: Number(id), name: `Item #${id}`, image_url: '', minPrice: 0, totalStock: 0 };
}

function renderMktProductPickers() {
  const prods = getGroupedMktProducts();
  const discList = document.getElementById('mktDiscProductList');
  const fsList = document.getElementById('mktFsProductList');
  const boostList = document.getElementById('mktBoostProductList');

  const updateCounts = () => {
    const dc = document.getElementById('mktDiscSelectedCount');
    const fc = document.getElementById('mktFsSelectedCount');
    const bc = document.getElementById('mktBoostQueueCount');
    if (dc) dc.textContent = String(mktState.discSelected.size);
    if (fc) fc.textContent = String(mktState.fsSelected.size);
    if (bc) bc.textContent = String(mktState.boostSelected.size);
  };

  if (!prods.length) {
    const empty = `<div style="padding:14px;font-size:12px;color:var(--text-muted);">Belum ada produk Shopee. Klik "Muat Data Shopee".</div>`;
    if (discList) discList.innerHTML = empty;
    if (fsList) fsList.innerHTML = empty;
    if (boostList) boostList.innerHTML = empty;
    updateCounts();
    return;
  }

  const filterList = (q) => {
    const kw = String(q || '').trim().toLowerCase();
    if (!kw) return prods;
    return prods.filter(p =>
      String(p.name || '').toLowerCase().includes(kw) ||
      String(p.sku || '').toLowerCase().includes(kw) ||
      String(p.item_id || '').includes(kw)
    );
  };

  const renderRow = (p, selectedSet, key) => {
    const itemId = String(p.item_id || '');
    const isChecked = selectedSet.has(itemId);
    const img = p.image_url || '';
    const varLabel = p.models.length ? ` · ${p.models.length} varian` : '';
    let overrideHtml = '';
    if (isChecked && (key === 'disc' || key === 'fs')) {
      const storeMap = key === 'disc' ? mktState.discOverrides : mktState.fsOverrides;
      const defaultPct = key === 'disc' ? Number(document.getElementById('mktDiscPercent')?.value || 10) : getActiveFsDefaultPct();
      const ov = storeMap[itemId] || { mode: 'pct', value: defaultPct, stock: getActiveFsDefaultStock() };
      const calc = computeMktPromoPrice(p.minPrice, ov, defaultPct);
      const valInput = ov.mode === 'price' ? (ov.value || calc.promoPrice) : (ov.value ?? defaultPct);
      overrideHtml = `
        <div class="mkt-product-override" data-ov-wrap="${key}:${escHtml(itemId)}">
          <select data-ov-mode="${key}" data-item-id="${escHtml(itemId)}">
            <option value="pct"${ov.mode === 'pct' ? ' selected' : ''}>Diskon (%)</option>
            <option value="price"${ov.mode === 'price' ? ' selected' : ''}>Harga (Rp)</option>
          </select>
          <input type="number" min="${ov.mode === 'price' ? 100 : 1}" ${ov.mode === 'pct' ? 'max="99"' : ''} step="any" data-ov-val="${key}" data-item-id="${escHtml(itemId)}" value="${escHtml(String(valInput))}" style="width:92px;" placeholder="${ov.mode === 'price' ? 'Harga promo' : '%'}" />
          ${key === 'fs' ? `<input type="number" min="1" data-ov-stock="${escHtml(itemId)}" value="${escHtml(String(ov.stock || getActiveFsDefaultStock()))}" style="width:72px;" placeholder="Stok" title="Stok promo Flash Sale" />` : ''}
          <span class="mkt-price-preview" data-ov-prev="${key}:${escHtml(itemId)}">${escHtml(formatIDR(p.minPrice))} → ${escHtml(formatIDR(calc.promoPrice))} (-${calc.pct}%)</span>
        </div>`;
    }
    return `
      <div class="mkt-product-row" style="flex-direction:column;align-items:stretch;gap:2px;">
        <label style="display:flex;align-items:center;gap:10px;cursor:pointer;margin:0;">
          <input type="checkbox" data-mkt-pick="${key}" data-item-id="${escHtml(itemId)}" ${isChecked ? 'checked' : ''} />
          ${img ? `<img src="${escHtml(img)}" alt="" class="mkt-product-thumb" />` : `<div class="mkt-product-thumb"></div>`}
          <div class="mkt-product-meta">
            <div class="mkt-product-name">${escHtml(p.name)}</div>
            <div class="mkt-product-sub">${escHtml(formatIDR(p.minPrice))} · Stok: ${p.totalStock}${varLabel} · ID: ${escHtml(itemId)}</div>
          </div>
        </label>
        ${overrideHtml}
      </div>`;
  };

  const renderContainer = (el, key, set, q) => {
    if (!el) return;
    const filtered = filterList(q);
    el.innerHTML = filtered.length
      ? filtered.map(p => renderRow(p, set, key)).join('')
      : `<div style="padding:14px;font-size:12px;color:var(--text-muted);">Tidak ada produk cocok dengan pencarian.</div>`;
  };

  renderContainer(discList, 'disc', mktState.discSelected, mktState.discSearch);
  renderContainer(fsList, 'fs', mktState.fsSelected, mktState.fsSearch);
  renderContainer(boostList, 'boost', mktState.boostSelected, mktState.boostSearch);

  document.querySelectorAll('[data-mkt-pick]').forEach(cb => {
    cb.addEventListener('change', () => {
      const id = cb.dataset.itemId;
      const key = cb.dataset.mktPick;
      const set = key === 'disc' ? mktState.discSelected
        : (key === 'fs' ? mktState.fsSelected : mktState.boostSelected);
      if (cb.checked) {
        set.add(id);
        if (key === 'disc' && !mktState.discOverrides[id]) {
          mktState.discOverrides[id] = { mode: 'pct', value: Number(document.getElementById('mktDiscPercent')?.value || 10) };
        }
        if (key === 'fs' && !mktState.fsOverrides[id]) {
          mktState.fsOverrides[id] = { mode: 'pct', value: getActiveFsDefaultPct(), stock: getActiveFsDefaultStock() };
        }
      } else {
        set.delete(id);
      }
      if (key === 'boost') renderMktBoostUI();
      renderMktProductPickers();
    });
  });

  const updatePreview = (key, id) => {
    const prod = prods.find(x => String(x.item_id) === String(id));
    if (!prod) return;
    const storeMap = key === 'disc' ? mktState.discOverrides : mktState.fsOverrides;
    const defPct = key === 'disc' ? Number(document.getElementById('mktDiscPercent')?.value || 10) : getActiveFsDefaultPct();
    const calc = computeMktPromoPrice(prod.minPrice, storeMap[id], defPct);
    const prevEl = document.querySelector(`[data-ov-prev="${key}:${id}"]`);
    if (prevEl) prevEl.textContent = `${formatIDR(prod.minPrice)} → ${formatIDR(calc.promoPrice)} (-${calc.pct}%)`;
  };

  document.querySelectorAll('[data-ov-mode]').forEach(sel => {
    sel.addEventListener('change', () => {
      const key = sel.dataset.ovMode;
      const id = sel.dataset.itemId;
      const prod = prods.find(x => String(x.item_id) === String(id));
      const storeMap = key === 'disc' ? mktState.discOverrides : mktState.fsOverrides;
      const prev = storeMap[id] || { mode: 'pct', value: key === 'disc' ? 10 : getActiveFsDefaultPct(), stock: getActiveFsDefaultStock() };
      const calc = computeMktPromoPrice(prod?.minPrice || 0, prev, key === 'disc' ? 10 : getActiveFsDefaultPct());
      storeMap[id] = sel.value === 'price'
        ? { ...prev, mode: 'price', value: calc.promoPrice }
        : { ...prev, mode: 'pct', value: Math.max(1, calc.pct || 10) };
      renderMktProductPickers();
    });
  });

  document.querySelectorAll('[data-ov-val]').forEach(inp => {
    inp.addEventListener('input', () => {
      const key = inp.dataset.ovVal;
      const id = inp.dataset.itemId;
      const storeMap = key === 'disc' ? mktState.discOverrides : mktState.fsOverrides;
      if (!storeMap[id]) storeMap[id] = { mode: 'pct', value: 10, stock: getActiveFsDefaultStock() };
      storeMap[id].value = Number(inp.value || 0);
      updatePreview(key, id);
    });
  });

  document.querySelectorAll('[data-ov-stock]').forEach(inp => {
    inp.addEventListener('input', () => {
      const id = inp.dataset.ovStock;
      if (!mktState.fsOverrides[id]) mktState.fsOverrides[id] = { mode: 'pct', value: getActiveFsDefaultPct(), stock: getActiveFsDefaultStock() };
      mktState.fsOverrides[id].stock = Math.max(1, Number(inp.value || 1));
    });
  });

  updateCounts();
}

async function openDiscountEditModal(discountId, fallbackObj = null) {
  openMktModal({
    title: `Edit Diskon #${discountId}`,
    bodyHtml: `<div style="padding:18px;text-align:center;font-size:12.5px;color:var(--text-muted);">Memuat detail promo diskon dari Shopee...</div>`
  });
  try {
    const data = await mktFetch(`/api/shopee/marketing/discounts/detail?shop_id=${encodeURIComponent(mktState.shopId)}&discount_id=${encodeURIComponent(discountId)}`);
    const disc = data.discount || fallbackObj || {};
    const items = Array.isArray(data.items) ? data.items : (disc.item_list || []);
    const rowState = [];

    const itemsHtml = !items.length
      ? `<div style="font-size:12px;color:var(--text-muted);">Belum ada produk di promo diskon ini.</div>`
      : items.map((it, idx) => {
          const meta = findMktProductMeta(it.item_id);
          const models = Array.isArray(it.model_list) && it.model_list.length ? it.model_list : null;
          if (models) {
            return models.map((m, mIdx) => {
              const orig = Number(m.model_original_price || meta.minPrice || 0);
              const promo = Number(m.model_promotion_price || orig);
              const key = `${idx}_${mIdx}`;
              rowState.push({ key, item_id: it.item_id, model_id: m.model_id, purchase_limit: it.purchase_limit || 0, orig, mode: 'price', value: promo });
              return `
                <div class="mkt-boost-card" style="flex-wrap:wrap;gap:8px;">
                  ${meta.image_url ? `<img src="${escHtml(meta.image_url)}" class="mkt-boost-thumb" alt="" />` : `<div class="mkt-boost-thumb"></div>`}
                  <div class="mkt-boost-meta">
                    <div class="mkt-boost-name">${escHtml(it.item_name || meta.name)}</div>
                    <div class="mkt-boost-sub">Varian: ${escHtml(m.model_name || m.model_id)} · Asli: ${escHtml(formatIDR(orig))}</div>
                  </div>
                  <div class="mkt-product-override" style="border-top:none;margin-top:0;padding-top:0;">
                    <select data-de-mode="${key}"><option value="pct">%</option><option value="price" selected>Rp</option></select>
                    <input type="number" data-de-val="${key}" value="${promo}" style="width:94px;" />
                    <span class="mkt-price-preview" data-de-prev="${key}">${escHtml(formatIDR(promo))}</span>
                  </div>
                </div>`;
            }).join('');
          }
          const orig = Number(it.item_original_price || meta.minPrice || 0);
          const promo = Number(it.item_promotion_price || orig);
          const key = `${idx}_0`;
          rowState.push({ key, item_id: it.item_id, model_id: null, purchase_limit: it.purchase_limit || 0, orig, mode: 'price', value: promo });
          return `
            <div class="mkt-boost-card" style="flex-wrap:wrap;gap:8px;">
              ${meta.image_url ? `<img src="${escHtml(meta.image_url)}" class="mkt-boost-thumb" alt="" />` : `<div class="mkt-boost-thumb"></div>`}
              <div class="mkt-boost-meta">
                <div class="mkt-boost-name">${escHtml(it.item_name || meta.name)}</div>
                <div class="mkt-boost-sub">ID: ${escHtml(String(it.item_id))} · Asli: ${escHtml(formatIDR(orig))}</div>
              </div>
              <div class="mkt-product-override" style="border-top:none;margin-top:0;padding-top:0;">
                <select data-de-mode="${key}"><option value="pct">%</option><option value="price" selected>Rp</option></select>
                <input type="number" data-de-val="${key}" value="${promo}" style="width:94px;" />
                <span class="mkt-price-preview" data-de-prev="${key}">${escHtml(formatIDR(promo))}</span>
              </div>
            </div>`;
        }).join('');

    openMktModal({
      title: `Edit Diskon · ${disc.discount_name || `#${discountId}`}`,
      bodyHtml: `
        <div class="form-grid">
          <div class="field-group" style="grid-column:1 / -1;">
            <label class="field-label">Nama Promo Diskon</label>
            <input type="text" id="mktEditDiscName" class="erp-input" value="${escHtml(disc.discount_name || '')}" />
          </div>
          <div class="field-group">
            <label class="field-label">Mulai (WIB)</label>
            <input type="datetime-local" id="mktEditDiscStart" class="erp-input" value="${escHtml(formatEpochForDatetimeLocal(disc.start_time))}" />
          </div>
          <div class="field-group">
            <label class="field-label">Berakhir (WIB)</label>
            <input type="datetime-local" id="mktEditDiscEnd" class="erp-input" value="${escHtml(formatEpochForDatetimeLocal(disc.end_time))}" />
          </div>
        </div>
        <div>
          <div style="font-size:12px;font-weight:700;color:var(--text-secondary);margin-bottom:6px;">Produk dalam Promo (${items.length}) — pilih Diskon (%) atau Harga (Rp)</div>
          <div style="display:flex;flex-direction:column;gap:8px;">${itemsHtml}</div>
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary btn-sm" id="mktEditDiscCancelBtn">Batal</button>
        <button type="button" class="btn btn-primary btn-sm" id="mktEditDiscSaveBtn">Simpan Perubahan</button>
      `,
      onMount: (wrap) => {
        wrap.querySelector('#mktEditDiscCancelBtn')?.addEventListener('click', closeMktModal);
        const updPrev = (r) => {
          const calc = computeMktPromoPrice(r.orig, { mode: r.mode, value: r.value }, 10);
          const pEl = wrap.querySelector(`[data-de-prev="${r.key}"]`);
          if (pEl) pEl.textContent = `${formatIDR(calc.promoPrice)} (-${calc.pct}%)`;
        };
        rowState.forEach(r => {
          updPrev(r);
          wrap.querySelector(`[data-de-mode="${r.key}"]`)?.addEventListener('change', (e) => {
            const calc = computeMktPromoPrice(r.orig, { mode: r.mode, value: r.value }, 10);
            r.mode = e.target.value;
            r.value = r.mode === 'price' ? calc.promoPrice : Math.max(1, calc.pct || 10);
            const vi = wrap.querySelector(`[data-de-val="${r.key}"]`);
            if (vi) vi.value = String(r.value);
            updPrev(r);
          });
          wrap.querySelector(`[data-de-val="${r.key}"]`)?.addEventListener('input', (e) => {
            r.value = Number(e.target.value || 0);
            updPrev(r);
          });
        });
        wrap.querySelector('#mktEditDiscSaveBtn')?.addEventListener('click', async () => {
          const btn = wrap.querySelector('#mktEditDiscSaveBtn');
          if (btn) { btn.disabled = true; btn.textContent = 'Menyimpan...'; }
          try {
            const byItem = new Map();
            for (const r of rowState) {
              const calc = computeMktPromoPrice(r.orig, { mode: r.mode, value: r.value }, 10);
              if (!byItem.has(r.item_id)) {
                byItem.set(r.item_id, { item_id: r.item_id, purchase_limit: r.purchase_limit || 0, models: [], singlePrice: null });
              }
              const entry = byItem.get(r.item_id);
              if (r.model_id) entry.models.push({ model_id: r.model_id, promotion_price: calc.promoPrice });
              else entry.singlePrice = calc.promoPrice;
            }
            const payloadItems = Array.from(byItem.values()).map(it => (
              it.models.length
                ? { item_id: it.item_id, purchase_limit: it.purchase_limit, model_list: it.models }
                : { item_id: it.item_id, purchase_limit: it.purchase_limit, promotion_price: it.singlePrice }
            ));
            const sVal = wrap.querySelector('#mktEditDiscStart')?.value;
            const eVal = wrap.querySelector('#mktEditDiscEnd')?.value;
            const payload = {
              shop_id: mktState.shopId,
              discount_id: Number(discountId),
              discount_name: wrap.querySelector('#mktEditDiscName')?.value.trim() || undefined,
              items: payloadItems
            };
            if (sVal && disc.status !== 'ongoing') payload.start_time = Math.floor(new Date(sVal).getTime() / 1000);
            if (eVal) payload.end_time = Math.floor(new Date(eVal).getTime() / 1000);
            await mktFetch('/api/shopee/marketing/discounts/update', {
              method: 'POST',
              body: JSON.stringify(payload)
            });
            showToast('Perubahan promo diskon berhasil disimpan!');
            closeMktModal();
            loadMktDiscounts();
          } catch (err) {
            showToast('Gagal mengupdate diskon: ' + err.message);
            if (btn) { btn.disabled = false; btn.textContent = 'Simpan Perubahan'; }
          }
        });
      }
    });
  } catch (err) {
    openMktModal({
      title: `Edit Diskon #${discountId}`,
      bodyHtml: `<div style="font-size:12.5px;color:#991B1B;">Gagal memuat detail diskon: ${escHtml(err.message)}</div>`,
      footerHtml: `<button type="button" class="btn btn-secondary btn-sm" onclick="document.getElementById('mktModalBackdrop')?.remove()">Tutup</button>`
    });
  }
}

function renderMktDiscountsList() {
  const box = document.getElementById('mktDiscountsList');
  if (!box) return;
  const list = mktState.discounts || [];
  if (!list.length) {
    box.innerHTML = `<div style="font-size:12px;color:var(--text-muted);padding:10px 0;">Belum ada promo diskon aktif atau mendatang.</div>`;
    return;
  }
  box.innerHTML = list.map(d => {
    const id = d.discount_id || d.discountId;
    const st = String(d.status || '').toLowerCase();
    const badgeCls = st === 'ongoing' ? 'active' : (st === 'upcoming' ? 'upcoming' : 'ended');
    const sStr = d.start_time ? new Date(d.start_time * 1000).toLocaleString('id-ID') : '-';
    const eStr = d.end_time ? new Date(d.end_time * 1000).toLocaleString('id-ID') : '-';
    return `
      <div class="erp-card mkt-clickable-card" data-open-disc="${escHtml(String(id))}" style="padding:10px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div style="min-width:0;flex:1;">
          <div style="font-weight:700;font-size:12.5px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span>${escHtml(d.discount_name || `Diskon #${id}`)}</span>
            <span class="mkt-status-badge ${badgeCls}">${escHtml(d.status || 'aktif')}</span>
          </div>
          <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${escHtml(sStr)} — ${escHtml(eStr)}</div>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          ${st !== 'expired' ? `<button type="button" class="btn btn-secondary btn-sm" data-edit-discount="${escHtml(String(id))}">Edit</button>` : ''}
          ${st !== 'expired' ? `<button type="button" class="btn btn-danger btn-sm" data-end-discount="${escHtml(String(id))}">Akhiri</button>` : ''}
        </div>
      </div>`;
  }).join('');

  box.querySelectorAll('[data-open-disc]').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const id = Number(card.dataset.openDisc);
      openDiscountEditModal(id, list.find(x => Number(x.discount_id || x.discountId) === id));
    });
  });
  box.querySelectorAll('[data-edit-discount]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = Number(btn.dataset.editDiscount);
      openDiscountEditModal(id, list.find(x => Number(x.discount_id || x.discountId) === id));
    });
  });
  box.querySelectorAll('[data-end-discount]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await mktFetch('/api/shopee/marketing/discounts/end', {
          method: 'POST',
          body: JSON.stringify({ shop_id: mktState.shopId, discount_id: Number(btn.dataset.endDiscount) })
        });
        showToast('Promo diskon diakhiri.');
        loadMktDiscounts();
      } catch (err) {
        showToast('Gagal mengakhiri diskon: ' + err.message);
      }
    });
  });
}

async function openFlashSaleModal(fsObj, mode = 'detail') {
  const fsId = Number(fsObj?.flash_sale_id || fsObj?.timeslot_id || 0);
  if (!fsId) return;
  openMktModal({
    title: `${mode === 'edit' ? 'Edit' : 'Detail'} Flash Sale #${fsId}`,
    bodyHtml: `<div style="padding:18px;text-align:center;font-size:12.5px;color:var(--text-muted);">Memuat detail Flash Sale dari Shopee...</div>`
  });
  try {
    const data = await mktFetch(`/api/shopee/marketing/flash-sale/detail?shop_id=${encodeURIComponent(mktState.shopId)}&flash_sale_id=${encodeURIComponent(fsId)}`);
    const info = data.info || fsObj || {};
    const items = Array.isArray(data.items) ? data.items : [];
    const models = Array.isArray(data.models) ? data.models : [];
    const sTxt = (info.start_time || fsObj.start_time) ? new Date((info.start_time || fsObj.start_time) * 1000).toLocaleString('id-ID') : '-';
    const eTxt = (info.end_time || fsObj.end_time) ? new Date((info.end_time || fsObj.end_time) * 1000).toLocaleString('id-ID') : '-';
    const currentStatus = Number(info.status ?? (fsObj.type === 2 || fsObj.type === 1 ? 1 : 2));
    const isEdit = mode === 'edit';
    const rowState = [];

    const modelsByItem = new Map();
    for (const m of models) {
      const iid = String(m.item_id || '');
      if (!modelsByItem.has(iid)) modelsByItem.set(iid, []);
      modelsByItem.get(iid).push(m);
    }

    const itemsHtml = !items.length
      ? `<div style="font-size:12px;color:var(--text-muted);">${escHtml(data.item_error || 'Belum ada produk di dalam Flash Sale ini.')}</div>`
      : items.map((it, idx) => {
          const meta = findMktProductMeta(it.item_id);
          const itemModels = modelsByItem.get(String(it.item_id)) || [];
          const img = it.image || meta.image_url || '';
          const name = it.item_name || meta.name || `Item #${it.item_id}`;
          if (itemModels.length > 0) {
            return itemModels.map((m, mIdx) => {
              const orig = Number(m.original_price || meta.minPrice || 0);
              const promo = Number(m.input_promotion_price || m.promotion_price_with_tax || orig);
              const stk = Number(m.campaign_stock ?? m.stock ?? 1);
              const pct = orig > 0 ? Math.max(0, Math.round((1 - promo / orig) * 100)) : 0;
              const key = `${idx}_${mIdx}`;
              rowState.push({ key, item_id: Number(it.item_id), model_id: Number(m.model_id), orig, mode: 'price', value: promo, stock: stk, status: m.status === 0 ? 0 : 1 });
              return `
                <div class="mkt-boost-card" style="flex-wrap:wrap;gap:8px;">
                  ${img ? `<img src="${escHtml(img)}" class="mkt-boost-thumb" alt="" />` : `<div class="mkt-boost-thumb"></div>`}
                  <div class="mkt-boost-meta">
                    <div class="mkt-boost-name">${escHtml(name)}</div>
                    <div class="mkt-boost-sub">Varian: ${escHtml(m.model_name || m.model_id)} · Asli: ${escHtml(formatIDR(orig))} · Stok Promo: ${stk}</div>
                  </div>
                  ${isEdit
                    ? `<div class="mkt-product-override" style="border-top:none;margin-top:0;padding-top:0;">
                        <select data-fse-mode="${key}"><option value="pct">%</option><option value="price" selected>Rp</option></select>
                        <input type="number" data-fse-val="${key}" value="${promo}" style="width:92px;" />
                        <input type="number" min="1" data-fse-stock="${key}" value="${stk}" style="width:68px;" title="Stok promo" />
                        <span class="mkt-price-preview" data-fse-prev="${key}">${escHtml(formatIDR(promo))} (-${pct}%)</span>
                      </div>`
                    : `<div style="text-align:right;flex-shrink:0;">
                        <div style="font-weight:700;font-size:12.5px;color:var(--erp-purple);">${escHtml(formatIDR(promo))}</div>
                        <div style="font-size:11px;color:var(--text-muted);">-${pct}% · Stok: ${stk}</div>
                      </div>`}
                </div>`;
            }).join('');
          }
          const orig = Number(it.original_price || meta.minPrice || 0);
          const promo = Number(it.input_promotion_price || it.promotion_price_with_tax || orig);
          const stk = Number(it.campaign_stock ?? it.stock ?? 1);
          const pct = orig > 0 ? Math.max(0, Math.round((1 - promo / orig) * 100)) : 0;
          const key = `${idx}_0`;
          rowState.push({ key, item_id: Number(it.item_id), model_id: null, orig, mode: 'price', value: promo, stock: stk, status: 1 });
          return `
            <div class="mkt-boost-card" style="flex-wrap:wrap;gap:8px;">
              ${img ? `<img src="${escHtml(img)}" class="mkt-boost-thumb" alt="" />` : `<div class="mkt-boost-thumb"></div>`}
              <div class="mkt-boost-meta">
                <div class="mkt-boost-name">${escHtml(name)}</div>
                <div class="mkt-boost-sub">ID: ${escHtml(String(it.item_id))} · Asli: ${escHtml(formatIDR(orig))}</div>
              </div>
              ${isEdit
                ? `<div class="mkt-product-override" style="border-top:none;margin-top:0;padding-top:0;">
                    <select data-fse-mode="${key}"><option value="pct">%</option><option value="price" selected>Rp</option></select>
                    <input type="number" data-fse-val="${key}" value="${promo}" style="width:92px;" />
                    <input type="number" min="1" data-fse-stock="${key}" value="${stk}" style="width:68px;" title="Stok promo" />
                    <span class="mkt-price-preview" data-fse-prev="${key}">${escHtml(formatIDR(promo))} (-${pct}%)</span>
                  </div>`
                : `<div style="text-align:right;flex-shrink:0;">
                    <div style="font-weight:700;font-size:12.5px;color:var(--erp-purple);">${escHtml(formatIDR(promo))}</div>
                    <div style="font-size:11px;color:var(--text-muted);">-${pct}% · Stok: ${stk}</div>
                  </div>`}
            </div>`;
        }).join('');

    const statusLabel = fsObj.type === 2 ? 'Berjalan' : (fsObj.type === 1 ? 'Mendatang' : 'Selesai');
    const badgeCls = fsObj.type === 2 ? 'active' : (fsObj.type === 1 ? 'upcoming' : 'ended');

    openMktModal({
      title: `${isEdit ? 'Edit' : 'Detail'} Flash Sale #${fsId}`,
      bodyHtml: `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;background:#F8FAFC;border:1px solid var(--border);border-radius:8px;font-size:12px;">
          <div><strong>Jadwal:</strong> ${escHtml(sTxt)} — ${escHtml(eTxt)}</div>
          <span class="mkt-status-badge ${badgeCls}">${statusLabel}</span>
        </div>
        ${isEdit ? `
          <div class="field-group">
            <label class="field-label">Status Flash Sale</label>
            <select id="mktEditFsStatus" class="erp-select">
              <option value="1"${currentStatus === 1 ? ' selected' : ''}>Aktif</option>
              <option value="2"${currentStatus === 2 ? ' selected' : ''}>Nonaktif (Matikan sementara / sebelum hapus)</option>
            </select>
          </div>` : ''}
        <div>
          <div style="font-size:12px;font-weight:700;color:var(--text-secondary);margin-bottom:6px;">Daftar Produk (${items.length})${isEdit ? ' — atur % atau Harga (Rp) & Stok' : ''}</div>
          <div style="display:flex;flex-direction:column;gap:8px;">${itemsHtml}</div>
        </div>
      `,
      footerHtml: isEdit
        ? `
          <button type="button" class="btn btn-secondary btn-sm" id="mktFsCancelBtn">Batal</button>
          <button type="button" class="btn btn-primary btn-sm" id="mktFsSaveBtn">Simpan Perubahan</button>
        `
        : `
          <button type="button" class="btn btn-danger btn-sm" id="mktFsDetailDelBtn">Hapus</button>
          <button type="button" class="btn btn-secondary btn-sm" id="mktFsDetailEditBtn">Edit Flash Sale</button>
          <button type="button" class="btn btn-primary btn-sm" id="mktFsCancelBtn">Tutup</button>
        `,
      onMount: (wrap) => {
        wrap.querySelector('#mktFsCancelBtn')?.addEventListener('click', closeMktModal);
        wrap.querySelector('#mktFsDetailEditBtn')?.addEventListener('click', () => openFlashSaleModal(fsObj, 'edit'));
        wrap.querySelector('#mktFsDetailDelBtn')?.addEventListener('click', () => confirmDeleteFlashSale(fsObj));
        if (isEdit) {
          const updPrev = (r) => {
            const calc = computeMktPromoPrice(r.orig, { mode: r.mode, value: r.value }, 15);
            const pEl = wrap.querySelector(`[data-fse-prev="${r.key}"]`);
            if (pEl) pEl.textContent = `${formatIDR(calc.promoPrice)} (-${calc.pct}%)`;
          };
          rowState.forEach(r => {
            wrap.querySelector(`[data-fse-mode="${r.key}"]`)?.addEventListener('change', (e) => {
              const calc = computeMktPromoPrice(r.orig, { mode: r.mode, value: r.value }, 15);
              r.mode = e.target.value;
              r.value = r.mode === 'price' ? calc.promoPrice : Math.max(1, calc.pct || 15);
              const vi = wrap.querySelector(`[data-fse-val="${r.key}"]`);
              if (vi) vi.value = String(r.value);
              updPrev(r);
            });
            wrap.querySelector(`[data-fse-val="${r.key}"]`)?.addEventListener('input', (e) => {
              r.value = Number(e.target.value || 0);
              updPrev(r);
            });
            wrap.querySelector(`[data-fse-stock="${r.key}"]`)?.addEventListener('input', (e) => {
              r.stock = Math.max(1, Number(e.target.value || 1));
            });
          });
          wrap.querySelector('#mktFsSaveBtn')?.addEventListener('click', async () => {
            const btn = wrap.querySelector('#mktFsSaveBtn');
            if (btn) { btn.disabled = true; btn.textContent = 'Menyimpan...'; }
            try {
              const byItem = new Map();
              for (const r of rowState) {
                const calc = computeMktPromoPrice(r.orig, { mode: r.mode, value: r.value }, 15);
                if (!byItem.has(r.item_id)) byItem.set(r.item_id, { item_id: r.item_id, purchase_limit: 0, models: [], single: null });
                const entry = byItem.get(r.item_id);
                if (r.model_id) entry.models.push({ model_id: r.model_id, status: r.status, input_promo_price: calc.promoPrice, stock: r.stock });
                else entry.single = { price: calc.promoPrice, stock: r.stock };
              }
              const payloadItems = Array.from(byItem.values()).map(it => (
                it.models.length
                  ? { item_id: it.item_id, purchase_limit: 0, models: it.models }
                  : { item_id: it.item_id, purchase_limit: 0, item_input_promo_price: it.single.price, item_stock: it.single.stock }
              ));
              const newStatus = Number(wrap.querySelector('#mktEditFsStatus')?.value || currentStatus);
              await mktFetch('/api/shopee/marketing/flash-sale/update', {
                method: 'POST',
                body: JSON.stringify({
                  shop_id: mktState.shopId,
                  flash_sale_id: fsId,
                  status: newStatus,
                  items: payloadItems
                })
              });
              showToast('Flash Sale berhasil diperbarui!');
              closeMktModal();
              loadMktFlashSales();
            } catch (err) {
              showToast('Gagal menyimpan Flash Sale: ' + err.message);
              if (btn) { btn.disabled = false; btn.textContent = 'Simpan Perubahan'; }
            }
          });
        }
      }
    });
  } catch (err) {
    openMktModal({
      title: `Flash Sale #${fsId}`,
      bodyHtml: `<div style="font-size:12.5px;color:#991B1B;">Gagal memuat detail Flash Sale: ${escHtml(err.message)}</div>`,
      footerHtml: `<button type="button" class="btn btn-secondary btn-sm" onclick="document.getElementById('mktModalBackdrop')?.remove()">Tutup</button>`
    });
  }
}

function confirmDeleteFlashSale(fsObj) {
  const fsId = Number(fsObj?.flash_sale_id || fsObj?.timeslot_id || 0);
  if (!fsId) return;
  openMktModal({
    title: `Hapus Flash Sale #${fsId}?`,
    bodyHtml: `
      <div style="font-size:12.5px;color:var(--text-main);line-height:1.5;">
        Yakin ingin menghapus Flash Sale <strong>#${fsId}</strong> dari Shopee?
        <div style="margin-top:6px;font-size:11.5px;color:var(--text-muted);">Catatan: Shopee hanya mengizinkan penghapusan untuk Flash Sale <strong>Mendatang / Nonaktif</strong>. Jika sedang berjalan, gunakan tombol <strong>Edit</strong> untuk menonaktifkan terlebih dahulu.</div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary btn-sm" id="mktDelFsCancelBtn">Batal</button>
      <button type="button" class="btn btn-danger btn-sm" id="mktDelFsConfirmBtn">Hapus Flash Sale</button>
    `,
    onMount: (wrap) => {
      wrap.querySelector('#mktDelFsCancelBtn')?.addEventListener('click', closeMktModal);
      wrap.querySelector('#mktDelFsConfirmBtn')?.addEventListener('click', async () => {
        const btn = wrap.querySelector('#mktDelFsConfirmBtn');
        if (btn) { btn.disabled = true; btn.textContent = 'Menghapus...'; }
        try {
          await mktFetch('/api/shopee/marketing/flash-sale/delete', {
            method: 'POST',
            body: JSON.stringify({ shop_id: mktState.shopId, flash_sale_id: fsId })
          });
          showToast('Flash Sale berhasil dihapus dari Shopee!');
          closeMktModal();
          loadMktFlashSales();
        } catch (err) {
          showToast('Gagal menghapus Flash Sale: ' + err.message);
          if (btn) { btn.disabled = false; btn.textContent = 'Hapus Flash Sale'; }
        }
      });
    }
  });
}

function renderMktFlashSales() {
  const activeBox = document.getElementById('mktFsActiveList');
  if (activeBox) {
    const list = mktState.flashSales || [];
    activeBox.innerHTML = !list.length
      ? `<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">Belum ada jadwal Flash Sale.</div>`
      : list.map(fs => {
          const fsId = String(fs.flash_sale_id || fs.timeslot_id || '');
          const s = fs.start_time ? new Date(fs.start_time * 1000).toLocaleString('id-ID') : '-';
          const e = fs.end_time ? new Date(fs.end_time * 1000).toLocaleString('id-ID') : '-';
          const badgeCls = fs.type === 2 ? 'active' : (fs.type === 1 ? 'upcoming' : 'ended');
          const lbl = fs.type === 2 ? 'Berjalan' : (fs.type === 1 ? 'Mendatang' : 'Selesai');
          return `
            <div class="erp-card mkt-clickable-card" data-fs-card="${escHtml(fsId)}" style="padding:10px 12px;display:flex;flex-direction:column;gap:6px;">
              <div style="font-weight:700;font-size:12px;display:flex;align-items:center;justify-content:space-between;gap:8px;">
                <span>FS #${escHtml(fsId)}</span>
                <span class="mkt-status-badge ${badgeCls}">${lbl}</span>
              </div>
              <div style="font-size:11px;color:var(--text-muted);">${escHtml(s)} — ${escHtml(e)}</div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
                <button type="button" class="btn btn-ghost btn-sm" data-fs-detail="${escHtml(fsId)}">Detail</button>
                ${fs.type !== 3 ? `<button type="button" class="btn btn-secondary btn-sm" data-fs-edit="${escHtml(fsId)}">Edit</button>` : ''}
                ${fs.type !== 3 ? `<button type="button" class="btn btn-danger btn-sm" data-fs-delete="${escHtml(fsId)}">Hapus</button>` : ''}
              </div>
            </div>`;
        }).join('');

    const findFs = (id) => list.find(x => String(x.flash_sale_id || x.timeslot_id || '') === String(id));
    activeBox.querySelectorAll('[data-fs-card]').forEach(card => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        const fs = findFs(card.dataset.fsCard);
        if (fs) openFlashSaleModal(fs, 'detail');
      });
    });
    activeBox.querySelectorAll('[data-fs-detail]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fs = findFs(btn.dataset.fsDetail);
        if (fs) openFlashSaleModal(fs, 'detail');
      });
    });
    activeBox.querySelectorAll('[data-fs-edit]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fs = findFs(btn.dataset.fsEdit);
        if (fs) openFlashSaleModal(fs, 'edit');
      });
    });
    activeBox.querySelectorAll('[data-fs-delete]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fs = findFs(btn.dataset.fsDelete);
        if (fs) confirmDeleteFlashSale(fs);
      });
    });
  }

  const recBox = document.getElementById('mktFsRecurringList');
  if (recBox) {
    const rules = mktState.recurringFs || [];
    const dayNames = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
    recBox.innerHTML = !rules.length
      ? `<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">Belum ada aturan otomatis berulang.</div>`
      : rules.map(r => {
          const ds = r.daysOfWeek || r.days || [];
          return `
          <div class="erp-card" style="padding:9px 11px;display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div>
              <div style="font-weight:700;font-size:12px;">${escHtml(r.name || 'Flash Sale Berulang')}</div>
              <div style="font-size:11px;color:var(--text-muted);">
                ${ds.map(d => dayNames[Number(d)] || d).join(', ')} · ${r.startHour}:00–${r.endHour}:00 WIB · ${(r.items || []).length} produk
              </div>
            </div>
            <button type="button" class="btn btn-danger btn-sm" data-del-rec-fs="${escHtml(String(r.id || ''))}">Hapus</button>
          </div>`;
        }).join('');
    recBox.querySelectorAll('[data-del-rec-fs]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await mktFetch(`/api/shopee/marketing/flash-sale/recurring?shop_id=${encodeURIComponent(mktState.shopId)}&id=${encodeURIComponent(btn.dataset.delRecFs)}`, { method: 'DELETE' });
          showToast('Aturan berulang dihapus.');
          loadMktFlashSales();
        } catch (err) {
          showToast('Gagal menghapus aturan: ' + err.message);
        }
      });
    });
  }
}

function renderMktBoostUI() {
  const st = mktState.boostStatus || {};
  const toggle = document.getElementById('mktBoostEnabledToggle');
  const cnt = document.getElementById('mktBoostActiveCount');
  const list = document.getElementById('mktBoostActiveList');
  const queueBox = document.getElementById('mktBoostQueueList');
  const queueCnt = document.getElementById('mktBoostQueueListCount');
  const meta = document.getElementById('mktBoostMeta');
  if (toggle) toggle.checked = Boolean(st.enabled);
  const boosted = st.boosted || [];
  const activeIdSet = new Set(boosted.map(b => String(b.item_id || b.itemId || b)));
  if (cnt) cnt.textContent = String(boosted.length);
  if (meta) {
    meta.textContent = st.lastRunAt
      ? `Terakhir otomatis: ${new Date(st.lastRunAt).toLocaleString('id-ID')}`
      : 'Belum pernah dijalankan otomatis';
  }
  const fmtCooldown = (sec) => {
    const mins = Math.ceil(Number(sec || 0) / 60);
    if (mins <= 0) return '';
    if (mins >= 60) {
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      return `${h} jam${m ? ` ${m} mnt` : ''} lagi`;
    }
    return `${mins} mnt lagi`;
  };
  if (list) {
    if (!boosted.length) {
      list.innerHTML = `<span style="font-size:12px;color:var(--text-muted);">Belum ada produk yang sedang dinaikkan saat ini.</span>`;
    } else {
      list.innerHTML = boosted.map(b => {
        const id = String(b.item_id || b.itemId || b);
        const prod = findMktProductMeta(id);
        const cdTxt = fmtCooldown(b.cooldown_second);
        return `
          <div class="mkt-boost-card is-active">
            ${prod.image_url ? `<img src="${escHtml(prod.image_url)}" alt="" class="mkt-boost-thumb" />` : `<div class="mkt-boost-thumb"></div>`}
            <div class="mkt-boost-meta">
              <div class="mkt-boost-name" title="${escHtml(prod.name)}">${escHtml(prod.name)}</div>
              <div class="mkt-boost-sub">ID: ${escHtml(id)}${cdTxt ? ` · ${escHtml(cdTxt)}` : ''}</div>
            </div>
          </div>`;
      }).join('');
    }
  }

  const queueIds = Array.from(mktState.boostSelected);
  if (queueCnt) queueCnt.textContent = String(queueIds.length);
  if (queueBox) {
    if (!queueIds.length) {
      queueBox.innerHTML = `<span style="font-size:12px;color:var(--text-muted);">Belum ada produk dalam antrean rotasi. Centang produk di bawah lalu klik "Simpan Antrean Auto-Boost".</span>`;
    } else {
      queueBox.innerHTML = queueIds.map((id, idx) => {
        const prod = findMktProductMeta(id);
        const isActive = activeIdSet.has(String(id));
        return `
          <div class="mkt-boost-card${isActive ? ' is-active' : ''}">
            <span class="mkt-boost-queue-num">#${idx + 1}</span>
            ${prod.image_url ? `<img src="${escHtml(prod.image_url)}" alt="" class="mkt-boost-thumb" />` : `<div class="mkt-boost-thumb"></div>`}
            <div class="mkt-boost-meta">
              <div class="mkt-boost-name" title="${escHtml(prod.name)}">${escHtml(prod.name)}</div>
              <div class="mkt-boost-sub">${isActive ? 'Sedang dinaikkan' : 'Menunggu slot kosong'} · ID: ${escHtml(String(id))}</div>
            </div>
            <button type="button" class="btn btn-ghost btn-sm" data-remove-boost-q="${escHtml(String(id))}" title="Hapus dari antrean" style="padding:2px 6px;">&times;</button>
          </div>`;
      }).join('');
      queueBox.querySelectorAll('[data-remove-boost-q]').forEach(btn => {
        btn.addEventListener('click', () => {
          mktState.boostSelected.delete(String(btn.dataset.removeBoostQ));
          renderMktBoostUI();
          renderMktProductPickers();
        });
      });
    }
  }
}

async function loadMktProducts() {
  if (!mktState.shopId) return;
  try {
    const data = await mktFetch(`/api/shopee/products?shop_id=${encodeURIComponent(mktState.shopId)}&page_size=100`);
    const items = data.products || data.items || data.response?.item || [];
    mktState.products = Array.isArray(items) ? items : [];
    renderMktProductPickers();
    renderMktBoostUI();
  } catch (err) {
    setMktBanner(`Gagal memuat produk Shopee: ${err.message}`, 'warn');
  }
}

async function loadMktDiscounts() {
  if (!mktState.shopId) return;
  try {
    const data = await mktFetch(`/api/shopee/marketing/discounts?shop_id=${encodeURIComponent(mktState.shopId)}`);
    mktState.discounts = data.discounts || data.response?.discount_list || [];
    renderMktDiscountsList();
  } catch (err) {
    setMktBanner(`Gagal memuat diskon: ${err.message}`, 'warn');
  }
}

async function loadMktFlashSaleSlots() {
  const dateInput = document.getElementById('mktFsSingleDate');
  const sel = document.getElementById('mktFsSlotSelect');
  if (!mktState.shopId || !sel) return;
  const dateStr = dateInput?.value || new Date().toISOString().slice(0, 10);
  try {
    const startTs = Math.floor(new Date(`${dateStr}T00:00:00+07:00`).getTime() / 1000);
    const endTs = startTs + 86399;
    const data = await mktFetch(`/api/shopee/marketing/flash-sale/slots?shop_id=${encodeURIComponent(mktState.shopId)}&start_time=${startTs}&end_time=${endTs}`);
    const slots = data.slots || data.response?.time_slot_list || [];
    mktState.fsSlots = slots;
    if (!slots.length) {
      sel.innerHTML = `<option value="">Tidak ada slot tersedia di tanggal ini</option>`;
    } else {
      sel.innerHTML = slots.map(s => {
        const sTxt = new Date(s.start_time * 1000).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
        const eTxt = new Date(s.end_time * 1000).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
        return `<option value="${escHtml(String(s.timeslot_id))}">${sTxt}–${eTxt} WIB</option>`;
      }).join('');
    }
  } catch (err) {
    sel.innerHTML = `<option value="">Gagal memuat slot (${escHtml(err.message)})</option>`;
  }
}

async function loadMktFlashSales() {
  if (!mktState.shopId) return;
  try {
    const [fsData, recData] = await Promise.all([
      mktFetch(`/api/shopee/marketing/flash-sale/list?shop_id=${encodeURIComponent(mktState.shopId)}`),
      mktFetch(`/api/shopee/marketing/flash-sale/recurring?shop_id=${encodeURIComponent(mktState.shopId)}`).catch(() => ({ rules: [] }))
    ]);
    mktState.flashSales = fsData.flashSales || fsData.flash_sales || fsData.response?.flash_sale_list || [];
    mktState.recurringFs = recData.rules || [];
    renderMktFlashSales();
  } catch (err) {
    setMktBanner(`Gagal memuat Flash Sale: ${err.message}`, 'warn');
  }
}

async function loadMktBoostStatus() {
  if (!mktState.shopId) return;
  try {
    const data = await mktFetch(`/api/shopee/marketing/boost/status?shop_id=${encodeURIComponent(mktState.shopId)}`);
    mktState.boostStatus = {
      boosted: data.boostedList || data.boosted || data.response?.item_list || [],
      queue: data.config?.itemIds || [],
      enabled: Boolean(data.config?.enabled),
      lastRunAt: data.config?.lastBoostAt || data.config?.lastRunAt || 0
    };
    mktState.boostSelected = new Set((mktState.boostStatus.queue || []).map(String));
    renderMktBoostUI();
    renderMktProductPickers();
  } catch (err) {
    setMktBanner(`Gagal memuat status Auto-Boost: ${err.message}`, 'warn');
  }
}

async function loadAllMarketingData() {
  if (!mktState.shopId) {
    setMktBanner('Hubungkan toko Shopee terlebih dahulu di Setting → Integrasi Marketplace.', 'warn');
    return;
  }
  setMktBanner('');
  await Promise.all([loadMktProducts(), loadMktDiscounts(), loadMktFlashSales(), loadMktBoostStatus()]);
  loadMktFlashSaleSlots();
  mktState.loadedForShop = mktState.shopId;
}

function initMarketingPage() {
  populateMktStoreSelect();
  const todayStr = new Date().toISOString().slice(0, 10);
  const singleDate = document.getElementById('mktFsSingleDate');
  const bulkStart = document.getElementById('mktFsBulkStartDate');
  const bulkEnd = document.getElementById('mktFsBulkEndDate');
  if (singleDate && !singleDate.value) singleDate.value = todayStr;
  if (bulkStart && !bulkStart.value) bulkStart.value = todayStr;
  if (bulkEnd && !bulkEnd.value) {
    const d = new Date();
    d.setDate(d.getDate() + 3);
    bulkEnd.value = d.toISOString().slice(0, 10);
  }
  if (mktState.shopId && mktState.loadedForShop !== mktState.shopId) {
    loadAllMarketingData();
  }
}

document.querySelectorAll('#mktMainTabs [data-mkt-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    mktState.activeTab = btn.dataset.mktTab;
    document.querySelectorAll('#mktMainTabs [data-mkt-tab]').forEach(b => b.classList.toggle('active', b === btn));
    ['discount', 'flashsale', 'boost'].forEach(t => {
      document.getElementById(`mktPanel-${t}`)?.classList.toggle('active', t === mktState.activeTab);
    });
  });
});

document.querySelectorAll('#mktFsModeTabs [data-fs-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    mktState.fsMode = btn.dataset.fsMode;
    document.querySelectorAll('#mktFsModeTabs [data-fs-mode]').forEach(b => b.classList.toggle('active', b === btn));
    ['single', 'bulk', 'recurring'].forEach(m => {
      document.getElementById(`mktFsMode-${m}`)?.classList.toggle('active', m === mktState.fsMode);
    });
    renderMktProductPickers();
  });
});

onId('mktDiscProductSearch', 'input', (e) => { mktState.discSearch = e.target.value; renderMktProductPickers(); });
onId('mktFsProductSearch', 'input', (e) => { mktState.fsSearch = e.target.value; renderMktProductPickers(); });
onId('mktBoostProductSearch', 'input', (e) => { mktState.boostSearch = e.target.value; renderMktProductPickers(); });
onId('mktStoreSelect', 'change', (e) => {
  mktState.shopId = e.target.value;
  mktState.loadedForShop = '';
  loadAllMarketingData();
});
onId('mktRefreshAllBtn', 'click', () => withButtonLoading('mktRefreshAllBtn', 'Memuat...', loadAllMarketingData));
onId('mktReloadDiscountsBtn', 'click', () => withButtonLoading('mktReloadDiscountsBtn', 'Memuat...', loadMktDiscounts));
onId('mktReloadFsBtn', 'click', () => withButtonLoading('mktReloadFsBtn', 'Memuat...', loadMktFlashSales));
onId('mktReloadBoostBtn', 'click', () => withButtonLoading('mktReloadBoostBtn', 'Memuat...', loadMktBoostStatus));
onId('mktFsSingleDate', 'change', loadMktFlashSaleSlots);

function buildSelectedDiscountItems(discountPct) {
  const grouped = getGroupedMktProducts();
  return Array.from(mktState.discSelected).map(id => {
    const g = grouped.find(x => String(x.item_id) === id);
    if (!g) return null;
    const ov = mktState.discOverrides[id];
    if (g.models.length) {
      return {
        item_id: g.item_id,
        purchase_limit: 0,
        model_list: g.models.map(m => ({
          model_id: m.model_id,
          promotion_price: computeMktPromoPrice(m.price, ov, discountPct).promoPrice
        }))
      };
    }
    return {
      item_id: g.item_id,
      purchase_limit: 0,
      promotion_price: computeMktPromoPrice(g.minPrice, ov, discountPct).promoPrice
    };
  }).filter(Boolean);
}

onId('mktCreateDiscountBtn', 'click', async () => {
  if (!mktState.shopId) return showToast('Pilih toko Shopee dulu.');
  const name = document.getElementById('mktDiscName')?.value.trim();
  const startVal = document.getElementById('mktDiscStart')?.value;
  const endVal = document.getElementById('mktDiscEnd')?.value;
  const pct = Number(document.getElementById('mktDiscPercent')?.value || 10);
  if (!name || !startVal || !endVal) return showToast('Lengkapi nama promo serta waktu mulai/berakhir.');
  if (!mktState.discSelected.size) return showToast('Pilih minimal 1 produk untuk diskon.');
  await withButtonLoading('mktCreateDiscountBtn', 'Membuat...', async () => {
    try {
      await mktFetch('/api/shopee/marketing/discounts/create', {
        method: 'POST',
        body: JSON.stringify({
          shop_id: mktState.shopId,
          discount_name: name,
          start_time: Math.floor(new Date(startVal).getTime() / 1000),
          end_time: Math.floor(new Date(endVal).getTime() / 1000),
          items: buildSelectedDiscountItems(pct)
        })
      });
      showToast('Promo diskon Shopee berhasil dibuat!');
      loadMktDiscounts();
    } catch (err) {
      showToast('Gagal membuat diskon: ' + err.message);
    }
  });
});

function buildSelectedFsItems(discountPct, stock) {
  const grouped = getGroupedMktProducts();
  return Array.from(mktState.fsSelected).map(id => {
    const g = grouped.find(x => String(x.item_id) === id);
    if (!g) return null;
    const ov = mktState.fsOverrides[id];
    const targetStock = Math.max(1, Number(ov?.stock || stock || 10));
    if (g.models.length) {
      return {
        item_id: g.item_id,
        purchase_limit: 0,
        models: g.models.map(m => ({
          model_id: m.model_id,
          input_promo_price: computeMktPromoPrice(m.price, ov, discountPct).promoPrice,
          stock: Math.max(1, Math.min(targetStock, m.stock > 0 ? m.stock : targetStock))
        }))
      };
    }
    return {
      item_id: g.item_id,
      purchase_limit: 0,
      item_input_promo_price: computeMktPromoPrice(g.minPrice, ov, discountPct).promoPrice,
      item_stock: targetStock
    };
  }).filter(Boolean);
}

onId('mktCreateSingleFsBtn', 'click', async () => {
  const slotId = Number(document.getElementById('mktFsSlotSelect')?.value || 0);
  const pct = Number(document.getElementById('mktFsSingleDiscount')?.value || 15);
  const stock = Number(document.getElementById('mktFsSingleStock')?.value || 10);
  if (!slotId) return showToast('Pilih slot waktu Flash Sale Shopee dulu.');
  if (!mktState.fsSelected.size) return showToast('Pilih minimal 1 produk untuk Flash Sale.');
  await withButtonLoading('mktCreateSingleFsBtn', 'Membuat...', async () => {
    try {
      await mktFetch('/api/shopee/marketing/flash-sale/create', {
        method: 'POST',
        body: JSON.stringify({ shop_id: mktState.shopId, timeslot_id: slotId, items: buildSelectedFsItems(pct, stock) })
      });
      showToast('Flash Sale berhasil dibuat!');
      loadMktFlashSales();
    } catch (err) {
      showToast('Gagal membuat Flash Sale: ' + err.message);
    }
  });
});

onId('mktCreateBulkFsBtn', 'click', async () => {
  const startDate = document.getElementById('mktFsBulkStartDate')?.value;
  const endDate = document.getElementById('mktFsBulkEndDate')?.value;
  const startHour = Number(document.getElementById('mktFsBulkStartHour')?.value ?? 9);
  const endHour = Number(document.getElementById('mktFsBulkEndHour')?.value ?? 22);
  const pct = Number(document.getElementById('mktFsBulkDiscount')?.value || 15);
  const stock = Number(document.getElementById('mktFsBulkStock')?.value || 10);
  if (!startDate || !endDate) return showToast('Pilih rentang tanggal Flash Sale massal.');
  if (!mktState.fsSelected.size) return showToast('Pilih minimal 1 produk untuk Flash Sale.');
  const startTime = Math.floor(new Date(`${startDate}T00:00:00+07:00`).getTime() / 1000);
  const endTime = Math.floor(new Date(`${endDate}T23:59:59+07:00`).getTime() / 1000);
  await withButtonLoading('mktCreateBulkFsBtn', 'Memproses...', async () => {
    try {
      const data = await mktFetch('/api/shopee/marketing/flash-sale/bulk', {
        method: 'POST',
        body: JSON.stringify({
          shop_id: mktState.shopId,
          startTime,
          endTime,
          startHour,
          endHour,
          items: buildSelectedFsItems(pct, stock)
        })
      });
      showToast(`Flash Sale massal selesai: ${data.createdCount ?? data.created ?? 0} dari ${data.matchedCount ?? 0} slot dibuat.`);
      loadMktFlashSales();
    } catch (err) {
      showToast('Gagal membuat Flash Sale massal: ' + err.message);
    }
  });
});

onId('mktSaveRecFsBtn', 'click', async () => {
  const name = document.getElementById('mktFsRecName')?.value.trim() || 'Flash Sale Otomatis';
  const daysOfWeek = Array.from(document.querySelectorAll('#mktFsRecDays input:checked')).map(el => Number(el.value));
  const startHour = Number(document.getElementById('mktFsRecStartHour')?.value ?? 12);
  const endHour = Number(document.getElementById('mktFsRecEndHour')?.value ?? 21);
  const pct = Number(document.getElementById('mktFsRecDiscount')?.value || 15);
  const stock = Number(document.getElementById('mktFsRecStock')?.value || 10);
  if (!daysOfWeek.length) return showToast('Pilih minimal 1 hari aktif.');
  if (!mktState.fsSelected.size) return showToast('Pilih minimal 1 produk untuk Flash Sale berulang.');
  await withButtonLoading('mktSaveRecFsBtn', 'Menyimpan...', async () => {
    try {
      await mktFetch('/api/shopee/marketing/flash-sale/recurring', {
        method: 'POST',
        body: JSON.stringify({
          shop_id: mktState.shopId,
          name,
          daysOfWeek,
          startHour,
          endHour,
          items: buildSelectedFsItems(pct, stock),
          autoEnable: true,
          runNow: true
        })
      });
      showToast('Aturan Flash Sale otomatis berulang disimpan!');
      loadMktFlashSales();
    } catch (err) {
      showToast('Gagal menyimpan aturan: ' + err.message);
    }
  });
});

onId('mktSaveBoostConfigBtn', 'click', async () => {
  if (!mktState.shopId) return showToast('Pilih toko Shopee dulu.');
  const enabled = Boolean(document.getElementById('mktBoostEnabledToggle')?.checked);
  const itemIds = Array.from(mktState.boostSelected).map(Number).filter(Boolean);
  await withButtonLoading('mktSaveBoostConfigBtn', 'Menyimpan...', async () => {
    try {
      await mktFetch('/api/shopee/marketing/boost/config', {
        method: 'POST',
        body: JSON.stringify({ shop_id: mktState.shopId, enabled, itemIds })
      });
      showToast('Antrean Auto-Boost berhasil disimpan!');
      loadMktBoostStatus();
    } catch (err) {
      showToast('Gagal menyimpan Auto-Boost: ' + err.message);
    }
  });
});

onId('mktBoostNowBtn', 'click', async () => {
  if (!mktState.shopId) return showToast('Pilih toko Shopee dulu.');
  const itemIds = Array.from(mktState.boostSelected).map(Number).filter(Boolean);
  await withButtonLoading('mktBoostNowBtn', 'Menaikkan...', async () => {
    try {
      const res = await mktFetch('/api/shopee/marketing/boost/now', {
        method: 'POST',
        body: JSON.stringify({ shop_id: mktState.shopId, itemIds })
      });
      showToast(res.message || `Berhasil menaikkan ${(res.boosted || []).length} produk.`);
      loadMktBoostStatus();
    } catch (err) {
      showToast('Gagal menaikkan produk: ' + err.message);
    }
  });
});

// --- Products Module (All Marketplaces Catalog, CRUD, Copy, Duplicate & Comprehensive Bulk Edit) ---
const PROD_PLACEHOLDER_SVG = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">' +
  '<rect width="96" height="96" fill="#F1F5F9"/>' +
  '<path d="M28 64l14-18 10 12 8-10 12 16H28z" fill="#CBD5E1"/>' +
  '<circle cx="38" cy="36" r="6" fill="#CBD5E1"/></svg>'
);

const prodState = {
  items: [],
  liveItems: [],
  localItems: [],
  deletedIds: new Set(),
  selectedIds: new Set(),
  expandedIds: new Set(),
  filters: {
    search: '',
    marketplace: 'All',
    store: 'All',
    status: 'All',
    category: 'All',
    sort: 'updated_desc'
  },
  page: 1,
  pageSize: 25,
  loading: false,
  initialized: false,
  lastSyncAt: 0,
  categories: [],
  categoriesLoadedFor: '',
  editorImages: [],
  editorAttrs: [],
  editorVars: [],
  editorOriginal: null,
  copyIds: [],
  pendingDeleteId: '',
  pendingDeleteAt: 0
};

function getProdUid() {
  return String(currentUser?.uid || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'default';
}

function getProdLocalKey() {
  return `nextseller_products_catalog_v1_${getProdUid()}`;
}

function loadLocalProdCatalog() {
  try {
    const raw = localStorage.getItem(getProdLocalKey());
    if (!raw) return { items: [], deletedIds: [] };
    const parsed = JSON.parse(raw);
    return {
      items: Array.isArray(parsed?.items) ? parsed.items : [],
      deletedIds: Array.isArray(parsed?.deletedIds) ? parsed.deletedIds : []
    };
  } catch {
    return { items: [], deletedIds: [] };
  }
}

async function saveProdCatalog(syncRemote = true) {
  const payload = {
    items: prodState.localItems.slice(0, 2000),
    deletedIds: Array.from(prodState.deletedIds).slice(0, 2000),
    updatedAt: Date.now()
  };
  try {
    localStorage.setItem(getProdLocalKey(), JSON.stringify(payload));
  } catch {}
  if (!syncRemote) return;
  const base = getEffectiveWorkerUrl();
  if (!base) return;
  try {
    await fetch(`${base}/api/products/catalog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: getProdUid(), ...payload })
    });
  } catch {}
}

function fmtProdRp(val) {
  const n = Math.round(Number(val || 0));
  if (!Number.isFinite(n)) return 'Rp 0';
  return 'Rp ' + n.toLocaleString('id-ID');
}

function setProdBanner(msg, isError = false) {
  const el = document.getElementById('prodStatusBanner');
  if (!el) return;
  if (!msg) {
    el.style.display = 'none';
    el.textContent = '';
    el.classList.remove('error');
    return;
  }
  el.textContent = msg;
  el.classList.toggle('error', Boolean(isError));
  el.style.display = 'block';
}

function normalizeProductItem(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const models = Array.isArray(src.models) ? src.models.map((m, idx) => ({
    model_id: m.model_id ?? null,
    model_name: String(m.model_name || m.variation || `Variasi ${idx + 1}`).trim(),
    model_sku: String(m.model_sku || m.sku || '').trim(),
    price: Number(m.price || 0),
    original_price: Number(m.original_price ?? m.price ?? 0),
    stock: Math.max(0, Math.floor(Number(m.stock || 0))),
    tier_index: Array.isArray(m.tier_index) ? m.tier_index : [],
    image_url: String(m.image_url || '').trim()
  })) : [];
  const imgUrls = Array.isArray(src.image_url_list)
    ? src.image_url_list.map((u) => String(u || '').trim()).filter(Boolean)
    : (src.image_url ? [String(src.image_url).trim()] : []);
  const imgIds = Array.isArray(src.image_id_list)
    ? src.image_id_list.map((u) => String(u || '').trim()).filter(Boolean)
    : [];
  const totalStock = models.length > 0
    ? models.reduce((s, m) => s + Number(m.stock || 0), 0)
    : Math.max(0, Math.floor(Number(src.stock || 0)));
  const minPrice = models.length > 0
    ? Math.min(...models.map((m) => Number(m.price || 0)).filter((n) => n >= 0))
    : Math.max(0, Number(src.price || 0));
  const maxOrig = models.length > 0
    ? Math.max(...models.map((m) => Number(m.original_price ?? m.price ?? 0)))
    : Math.max(minPrice, Number(src.original_price ?? src.price ?? 0));
  const shopId = String(src.shop_id || '').trim();
  const itemId = String(src.item_id || '').trim();
  const marketplace = String(src.marketplace || 'Shopee').trim() || 'Shopee';
  const id = String(src.id || (itemId ? `${marketplace.toLowerCase().replace(/\s+/g, '')}_${shopId || '0'}_${itemId}` : `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`));
  const attrs = Array.isArray(src.attribute_list) ? src.attribute_list.map((a) => ({
    attribute_id: a.attribute_id ?? 0,
    attribute_name: String(a.attribute_name || a.original_attribute_name || a.name || '').trim(),
    attribute_value: String(
      a.attribute_value !== undefined
        ? a.attribute_value
        : (a.attribute_value_list?.[0]?.original_value_name || a.attribute_value_list?.[0]?.value_id || a.value || '')
    ).trim()
  })).filter((a) => a.attribute_name || a.attribute_value) : [];

  return {
    id,
    source: src.source || (itemId && marketplace === 'Shopee' ? 'shopee_live' : 'local'),
    marketplace,
    shop_id: shopId,
    shop_name: String(src.shop_name || (shopId ? `Toko ${shopId}` : marketplace)).trim(),
    region: String(src.region || 'ID').trim(),
    item_id: itemId,
    item_sku: String(src.item_sku || src.sku || '').trim(),
    name: String(src.name || src.item_name || 'Produk Tanpa Judul').trim(),
    description: String(src.description || '').trim(),
    category_id: String(src.category_id || '').trim(),
    category_name: String(src.category_name || '').trim(),
    brand: {
      brand_id: Number(src.brand?.brand_id || 0),
      original_brand_name: String(src.brand?.original_brand_name || (typeof src.brand === 'string' ? src.brand : '') || '').trim()
    },
    attribute_list: attrs,
    image_url_list: imgUrls,
    image_id_list: imgIds,
    image_url: imgUrls[0] || '',
    price: Number.isFinite(minPrice) ? minPrice : 0,
    original_price: Number.isFinite(maxOrig) ? maxOrig : 0,
    stock: totalStock,
    weight: Math.max(0, Number(src.weight || 0)),
    dimension: {
      package_length: Math.max(0, Number(src.dimension?.package_length || 0)),
      package_width: Math.max(0, Number(src.dimension?.package_width || 0)),
      package_height: Math.max(0, Number(src.dimension?.package_height || 0))
    },
    pre_order: {
      is_pre_order: Boolean(src.pre_order?.is_pre_order),
      days_to_ship: Math.max(0, Number(src.pre_order?.days_to_ship || 0))
    },
    condition: String(src.condition || 'NEW').toUpperCase() === 'USED' ? 'USED' : 'NEW',
    has_model: models.length > 0 || Boolean(src.has_model),
    models_loaded: src.models_loaded !== false,
    tier_variation: Array.isArray(src.tier_variation) ? src.tier_variation : [],
    models,
    status: String(src.status || 'NORMAL').toUpperCase(),
    create_time: Number(src.create_time || 0),
    update_time: Number(src.update_time || Date.now() / 1000)
  };
}

function rebuildMergedProducts() {
  const map = new Map();
  for (const item of prodState.liveItems) {
    const norm = normalizeProductItem(item);
    if (prodState.deletedIds.has(norm.id)) continue;
    map.set(norm.id, norm);
  }
  for (const local of prodState.localItems) {
    const norm = normalizeProductItem(local);
    if (prodState.deletedIds.has(norm.id)) continue;
    if (map.has(norm.id)) {
      const live = map.get(norm.id);
      const localNewer = Number(norm.update_time || 0) >= Number(live.update_time || 0);
      map.set(norm.id, localNewer ? { ...live, ...norm, source: live.source } : { ...norm, ...live });
    } else {
      map.set(norm.id, norm);
    }
  }
  prodState.items = Array.from(map.values());
  const prodCountEl = document.getElementById('mobileMineProductCount');
  if (prodCountEl) prodCountEl.textContent = `${prodState.items.length} Produk`;
}

function convertFallbackStateProductsToItems() {
  const grouped = new Map();
  for (const p of (state.products || [])) {
    const sid = String(p.shop_id || '').trim();
    const iid = String(p.item_id || p.sku || p.id || '').trim();
    if (!iid) continue;
    const key = `shopee_${sid || '0'}_${iid}`;
    if (!grouped.has(key)) {
      grouped.set(key, {
        id: key,
        source: 'shopee_live',
        marketplace: 'Shopee',
        shop_id: sid,
        shop_name: getShopDisplayNameById(sid) || p.shop_name || (sid ? `Shopee ${sid}` : 'Shopee'),
        item_id: String(p.item_id || ''),
        item_sku: p.model_id ? '' : String(p.sku || ''),
        name: String(p.name || iid),
        image_url_list: p.image_url ? [p.image_url] : [],
        price: Number(p.price || 0),
        original_price: Number(p.original_price || p.price || 0),
        stock: Number(p.stock || 0),
        status: String(p.status || 'NORMAL').toUpperCase(),
        models: [],
        models_loaded: true
      });
    }
    if (p.model_id || (p.variation && p.variation !== '-')) {
      grouped.get(key).models.push({
        model_id: p.model_id || null,
        model_name: p.variation || '-',
        model_sku: p.sku || '',
        price: Number(p.price || 0),
        original_price: Number(p.original_price || p.price || 0),
        stock: Number(p.stock || 0)
      });
    }
  }
  return Array.from(grouped.values()).map(normalizeProductItem);
}

function getShopDisplayNameById(shopId) {
  const clean = String(shopId || '').trim();
  if (!clean) return '';
  const match = (state.authorizedStores || []).find((s) => String(s?.shop_id || '').trim() === clean);
  return match?.shop_name || match?.storeName || match?.name || '';
}

function getStoresForMarketplace(marketplace) {
  const mLow = String(marketplace || '').toLowerCase();
  const out = [];
  const seen = new Set();
  for (const s of (state.authorizedStores || [])) {
    const sm = String(s?.marketplace || 'Shopee').trim();
    if (mLow && mLow !== 'all' && sm.toLowerCase() !== mLow) continue;
    const sid = String(s?.shop_id || s?.id || '').trim();
    const sname = String(s?.shop_name || s?.storeName || s?.name || (sid ? `${sm} ${sid}` : sm)).trim();
    const key = `${sm}:${sid || sname}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ marketplace: sm, shop_id: sid, shop_name: sname });
  }
  return out;
}

function populateProdStoreSelect(selectId, marketplace, includeAllOption = false, fallbackLabel = '') {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  const prev = sel.value;
  const stores = getStoresForMarketplace(marketplace);
  const opts = [];
  if (includeAllOption) opts.push('<option value="All">Semua Toko</option>');
  for (const st of stores) {
    const val = st.shop_id || st.shop_name;
    opts.push(`<option value="${escHtml(val)}" data-shop-name="${escHtml(st.shop_name)}" data-mkt="${escHtml(st.marketplace)}">${escHtml(st.shop_name)} (${escHtml(st.marketplace)})</option>`);
  }
  if (!includeAllOption && stores.length === 0) {
    opts.push(`<option value="manual_${escHtml(String(marketplace || 'other').toLowerCase().replace(/\s+/g, '_'))}" data-shop-name="${escHtml(fallbackLabel || `${marketplace} Store`)}" data-mkt="${escHtml(marketplace || 'Other')}">${escHtml(fallbackLabel || `${marketplace} (Lokal / Manual)`)}</option>`);
  }
  sel.innerHTML = opts.join('');
  if (prev && Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
}

function populateProdFilterDropdowns() {
  const storeSel = document.getElementById('prodStoreFilter');
  if (storeSel) {
    const prev = prodState.filters.store;
    const seen = new Map();
    for (const s of getStoresForMarketplace(prodState.filters.marketplace)) {
      if (s.shop_id || s.shop_name) seen.set(s.shop_id || s.shop_name, s.shop_name);
    }
    for (const p of prodState.items) {
      if (prodState.filters.marketplace !== 'All' && p.marketplace !== prodState.filters.marketplace) continue;
      const k = p.shop_id || p.shop_name;
      if (k && !seen.has(k)) seen.set(k, p.shop_name || k);
    }
    storeSel.innerHTML = ['<option value="All">Semua Toko</option>']
      .concat(Array.from(seen.entries()).map(([k, name]) => `<option value="${escHtml(k)}">${escHtml(name)}</option>`))
      .join('');
    storeSel.value = seen.has(prev) ? prev : 'All';
    prodState.filters.store = storeSel.value;
  }

  const catSel = document.getElementById('prodCategoryFilter');
  if (catSel) {
    const prev = prodState.filters.category;
    const cats = new Map();
    for (const p of prodState.items) {
      const ck = p.category_id || p.category_name;
      if (!ck) continue;
      if (!cats.has(ck)) cats.set(ck, p.category_name || `Kategori #${p.category_id}`);
    }
    catSel.innerHTML = ['<option value="All">Semua Kategori</option>']
      .concat(Array.from(cats.entries()).sort((a, b) => a[1].localeCompare(b[1])).map(([k, lbl]) => `<option value="${escHtml(k)}">${escHtml(lbl)}</option>`))
      .join('');
    catSel.value = cats.has(prev) ? prev : 'All';
    prodState.filters.category = catSel.value;
  }
}

async function syncProductsFromAllStores(force = false) {
  if (prodState.loading) return;
  prodState.loading = true;
  setProdBanner('Menyinkronkan katalog produk dari semua toko terhubung...');

  const local = loadLocalProdCatalog();
  if (local.items.length > 0 && prodState.localItems.length === 0) {
    prodState.localItems = local.items.map(normalizeProductItem);
  }
  for (const id of local.deletedIds) prodState.deletedIds.add(String(id));

  const base = getEffectiveWorkerUrl();
  const warnings = [];
  let loadedRemote = false;

  if (base) {
    try {
      const catResp = await fetch(`${base}/api/products/catalog?uid=${encodeURIComponent(getProdUid())}`);
      if (catResp.ok) {
        const catData = await catResp.json();
        if (Array.isArray(catData?.items)) {
          const mergedLocal = new Map();
          for (const it of prodState.localItems) mergedLocal.set(it.id, it);
          for (const it of catData.items.map(normalizeProductItem)) {
            const cur = mergedLocal.get(it.id);
            if (!cur || Number(it.update_time || 0) >= Number(cur.update_time || 0)) mergedLocal.set(it.id, it);
          }
          prodState.localItems = Array.from(mergedLocal.values());
        }
        if (Array.isArray(catData?.deletedIds)) {
          for (const id of catData.deletedIds) prodState.deletedIds.add(String(id));
        }
      }
    } catch {}

    const shopTargets = Array.from(new Set(
      (state.authorizedStores || [])
        .filter((s) => String(s?.marketplace || 'Shopee').toLowerCase() === 'shopee')
        .map((s) => String(s?.shop_id || '').trim())
        .filter(Boolean)
    ));
    const fetchList = shopTargets.length > 0 ? shopTargets : [''];
    const liveCollected = [];

    for (let i = 0; i < fetchList.length; i += 3) {
      const batch = fetchList.slice(i, i + 3);
      await Promise.all(batch.map(async (shopId) => {
        let offset = 0;
        for (let pageTry = 0; pageTry < 5; pageTry++) {
          const qp = new URLSearchParams({
            status: 'ALL',
            rich: '1',
            page_size: '50',
            offset: String(offset)
          });
          if (shopId) qp.set('shop_id', shopId);
          try {
            const resp = await fetch(`${base}/api/shopee/products?${qp.toString()}`);
            const data = await resp.json().catch(() => ({}));
            if (Array.isArray(data?.errors) && data.errors.length > 0) {
              warnings.push(...data.errors.map((e) => `${e.shop_id || 'Shopee'}: ${e.message || e.error}`));
            }
            if (Array.isArray(data?.items) && data.items.length > 0) {
              loadedRemote = true;
              for (const it of data.items) {
                const displayName = getShopDisplayNameById(it.shop_id) || it.shop_name;
                liveCollected.push({ ...it, shop_name: displayName });
              }
            } else if (!data?.items && Array.isArray(data?.products) && data.products.length > 0) {
              loadedRemote = true;
              // Backward-compatibility if Worker hasn't been redeployed yet
              const tempMap = new Map();
              for (const p of data.products) {
                const key = `shopee_${p.shop_id || '0'}_${p.item_id || p.sku}`;
                if (!tempMap.has(key)) {
                  tempMap.set(key, {
                    id: key,
                    source: 'shopee_live',
                    marketplace: 'Shopee',
                    shop_id: String(p.shop_id || ''),
                    shop_name: getShopDisplayNameById(p.shop_id) || p.shop_name || `Shopee ${p.shop_id}`,
                    item_id: String(p.item_id || ''),
                    item_sku: p.model_id ? '' : String(p.sku || ''),
                    name: p.name,
                    image_url_list: p.image_url ? [p.image_url] : [],
                    price: Number(p.price || 0),
                    original_price: Number(p.original_price || p.price || 0),
                    stock: Number(p.stock || 0),
                    status: p.status || 'NORMAL',
                    models: [],
                    models_loaded: true
                  });
                }
                if (p.model_id || (p.variation && p.variation !== '-')) {
                  tempMap.get(key).models.push({
                    model_id: p.model_id,
                    model_name: p.variation || '-',
                    model_sku: p.sku || '',
                    price: Number(p.price || 0),
                    original_price: Number(p.original_price || p.price || 0),
                    stock: Number(p.stock || 0)
                  });
                }
              }
              liveCollected.push(...tempMap.values());
              break;
            }
            const hasNext = Boolean(data?.pagination?.has_next_page);
            if (!hasNext) break;
            offset = Number(data?.pagination?.next_offset || (offset + 50));
          } catch (err) {
            warnings.push(`${shopId || 'Shopee'}: ${err.message}`);
            break;
          }
        }
      }));
    }

    if (liveCollected.length > 0 || force) {
      const dedup = new Map();
      for (const it of liveCollected) dedup.set(it.id || `shopee_${it.shop_id}_${it.item_id}`, it);
      prodState.liveItems = Array.from(dedup.values());
    }
  } else {
    warnings.push('URL Cloudflare Worker belum diatur di Setting → Worker & Webhook.');
  }

  if (!loadedRemote && prodState.liveItems.length === 0 && (state.products || []).length > 0) {
    prodState.liveItems = convertFallbackStateProductsToItems();
  }

  prodState.loading = false;
  prodState.lastSyncAt = Date.now();
  rebuildMergedProducts();
  populateProdFilterDropdowns();
  renderProductsPage();
  if (warnings.length > 0) {
    setProdBanner(`Sinkron selesai dengan catatan: ${warnings.slice(0, 2).join(' · ')}`, prodState.items.length === 0);
  } else {
    setProdBanner('');
  }
}

function getFilteredProducts() {
  const f = prodState.filters;
  const q = String(f.search || '').trim().toLowerCase();
  const list = prodState.items.filter((p) => {
    if (f.marketplace !== 'All' && p.marketplace !== f.marketplace) return false;
    if (f.store !== 'All' && (p.shop_id || p.shop_name) !== f.store) return false;
    if (f.status === 'OOS' && Number(p.stock || 0) > 0) return false;
    else if (f.status === 'BANNED' && !['BANNED', 'REVIEWING', 'SHOPEE_DELETE'].includes(p.status)) return false;
    else if (!['All', 'OOS', 'BANNED'].includes(f.status) && p.status !== f.status) return false;
    if (f.category !== 'All' && (p.category_id || p.category_name) !== f.category) return false;
    if (q) {
      const hay = [
        p.name, p.item_sku, p.item_id, p.category_name, p.shop_name, p.marketplace,
        p.brand?.original_brand_name || '',
        ...(p.models || []).map((m) => `${m.model_name} ${m.model_sku}`)
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const s = f.sort || 'updated_desc';
  list.sort((a, b) => {
    if (s === 'name_asc') return a.name.localeCompare(b.name);
    if (s === 'name_desc') return b.name.localeCompare(a.name);
    if (s === 'price_asc') return a.price - b.price;
    if (s === 'price_desc') return b.price - a.price;
    if (s === 'stock_asc') return a.stock - b.stock;
    if (s === 'stock_desc') return b.stock - a.stock;
    if (s === 'sku_asc') return (a.item_sku || a.models?.[0]?.model_sku || '').localeCompare(b.item_sku || b.models?.[0]?.model_sku || '');
    return Number(b.update_time || 0) - Number(a.update_time || 0);
  });
  return list;
}

function getProdStatusDisplay(status) {
  const st = String(status || 'NORMAL').toUpperCase();
  if (st === 'NORMAL') return { label: 'Aktif', cls: 'normal' };
  if (st === 'UNLIST') return { label: 'Diarsipkan', cls: 'unlist' };
  if (st === 'DRAFT') return { label: 'Draft', cls: 'draft' };
  return { label: st, cls: 'banned' };
}

function renderProductsPage() {
  const tbody = document.getElementById('prodTableBody');
  const cardsEl = document.getElementById('prodCardsList');
  const pagEl = document.getElementById('prodPaginationBar');
  if (!tbody && !cardsEl) return;

  const filtered = getFilteredProducts();
  const total = prodState.items.length;
  const activeCount = prodState.items.filter((p) => p.status === 'NORMAL').length;
  const hiddenCount = prodState.items.filter((p) => p.status === 'UNLIST' || p.status === 'DRAFT').length;
  const oosCount = prodState.items.filter((p) => Number(p.stock || 0) <= 0).length;

  const setStat = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = String(v); };
  setStat('prodStatTotal', total);
  setStat('prodStatActive', activeCount);
  setStat('prodStatHidden', hiddenCount);
  setStat('prodStatOos', oosCount);
  setStat('prodStatSelected', prodState.selectedIds.size);

  const bulkBar = document.getElementById('prodBulkBar');
  if (bulkBar) {
    bulkBar.style.display = prodState.selectedIds.size > 0 ? 'flex' : 'none';
    const bTxt = document.getElementById('prodBulkCountText');
    if (bTxt) bTxt.textContent = `${prodState.selectedIds.size} produk terpilih`;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / prodState.pageSize));
  if (prodState.page > totalPages) prodState.page = totalPages;
  const start = (prodState.page - 1) * prodState.pageSize;
  const pageItems = filtered.slice(start, start + prodState.pageSize);

  const chkAll = document.getElementById('prodSelectAllPageChk');
  if (chkAll) {
    chkAll.checked = pageItems.length > 0 && pageItems.every((p) => prodState.selectedIds.has(p.id));
  }

  if (pageItems.length === 0) {
    const emptyHtml = `<div class="prod-empty-state">
      ${prodState.loading ? 'Memuat produk dari marketplace...' : 'Belum ada produk yang cocok. Klik <strong>Sync Semua Toko</strong> atau <strong>+ Tambah Produk</strong>.'}
    </div>`;
    if (tbody) tbody.innerHTML = `<tr><td colspan="8" style="padding:0;border:none;">${emptyHtml}</td></tr>`;
    if (cardsEl) cardsEl.innerHTML = emptyHtml;
    if (pagEl) pagEl.innerHTML = `<span>0 produk</span>`;
    return;
  }

  if (tbody) {
    const rows = [];
    for (const p of pageItems) {
      const checked = prodState.selectedIds.has(p.id);
      const expanded = prodState.expandedIds.has(p.id);
      const stInfo = getProdStatusDisplay(p.status);
      const thumb = p.image_url || PROD_PLACEHOLDER_SVG;
      const varCount = p.models.length;
      const metaBits = [
        p.item_id ? `ID ${escHtml(p.item_id)}` : 'Lokal',
        p.category_name ? escHtml(p.category_name) : (p.category_id ? `Kat ${escHtml(p.category_id)}` : ''),
        p.weight > 0 ? `${Math.round(p.weight)} g` : ''
      ].filter(Boolean).join(' · ');
      const skuLine = p.item_sku || (varCount > 0 ? (p.models[0].model_sku || '-') : '-');
      const priceRange = (() => {
        if (varCount > 1) {
          const ps = p.models.map((m) => m.price);
          const mn = Math.min(...ps);
          const mx = Math.max(...ps);
          return mn === mx ? fmtProdRp(mn) : `${fmtProdRp(mn)} – ${fmtProdRp(mx)}`;
        }
        return fmtProdRp(p.price);
      })();
      const delArmed = prodState.pendingDeleteId === p.id && (Date.now() - prodState.pendingDeleteAt) < 5000;

      rows.push(`<tr class="${checked ? 'prod-selected' : ''}" data-prod-row="${escHtml(p.id)}">
        <td><input type="checkbox" class="prod-row-chk" data-prod-id="${escHtml(p.id)}" ${checked ? 'checked' : ''} aria-label="Pilih ${escHtml(p.name)}" /></td>
        <td>
          <div class="prod-item-cell">
            <img src="${escHtml(thumb)}" alt="" class="prod-thumb" referrerpolicy="no-referrer" loading="lazy" onerror="this.onerror=null;this.src='${PROD_PLACEHOLDER_SVG}'" />
            <div style="min-width:0;flex:1;">
              <div class="prod-item-title">${escHtml(p.name)}</div>
              <div class="prod-item-meta">${metaBits}</div>
              ${varCount > 0 ? `<button type="button" class="prod-expand-btn" data-prod-toggle-var="${escHtml(p.id)}">${expanded ? '▾ Sembunyikan' : '▸ Lihat'} ${varCount} Variasi</button>` : ''}
            </div>
          </div>
        </td>
        <td>
          <div class="prod-mkt-label">${escHtml(p.marketplace)}</div>
          <div class="prod-store-sub">${escHtml(p.shop_name)}</div>
        </td>
        <td>
          <div class="prod-sku-text">${escHtml(skuLine)}</div>
          ${varCount > 0 ? `<div class="prod-store-sub">${varCount} variasi</div>` : ''}
        </td>
        <td style="text-align:right;">
          <div class="prod-price-main">${escHtml(priceRange)}</div>
          ${p.original_price > p.price ? `<div class="prod-price-orig">${escHtml(fmtProdRp(p.original_price))}</div>` : ''}
        </td>
        <td style="text-align:right;" class="tabular-num">
          <span style="font-weight:600;color:${p.stock <= 0 ? 'var(--danger)' : 'var(--text-main)'};">${p.stock}</span>
        </td>
        <td><span class="prod-status-text ${stInfo.cls}">${escHtml(stInfo.label)}</span></td>
        <td>
          <div class="prod-row-actions">
            <button type="button" class="prod-act-btn" data-prod-edit="${escHtml(p.id)}">Edit</button>
            <button type="button" class="prod-act-btn" data-prod-dup="${escHtml(p.id)}">Duplicate</button>
            <button type="button" class="prod-act-btn" data-prod-copy="${escHtml(p.id)}">Copy</button>
            <button type="button" class="prod-act-btn danger" data-prod-del="${escHtml(p.id)}">${delArmed ? 'Yakin Hapus?' : 'Hapus'}</button>
          </div>
        </td>
      </tr>`);

      if (expanded && varCount > 0) {
        for (const m of p.models) {
          rows.push(`<tr class="prod-var-subrow">
            <td></td>
            <td colspan="2" style="padding-left:28px;color:var(--text-main);">↳ <strong>${escHtml(m.model_name)}</strong></td>
            <td class="prod-sku-text">${escHtml(m.model_sku || '-')}</td>
            <td style="text-align:right;" class="tabular-num">${escHtml(fmtProdRp(m.price))}</td>
            <td style="text-align:right;" class="tabular-num"><span style="color:${m.stock <= 0 ? 'var(--danger)' : 'var(--text-main)'};">${m.stock}</span></td>
            <td colspan="2" style="color:var(--text-muted);font-size:11px;">${m.model_id ? `Model ID ${escHtml(m.model_id)}` : 'Lokal'}</td>
          </tr>`);
        }
      }
    }
    tbody.innerHTML = rows.join('');
  }

  if (cardsEl) {
    cardsEl.innerHTML = pageItems.map((p) => {
      const checked = prodState.selectedIds.has(p.id);
      const stInfo = getProdStatusDisplay(p.status);
      const thumb = p.image_url || PROD_PLACEHOLDER_SVG;
      const delArmed = prodState.pendingDeleteId === p.id && (Date.now() - prodState.pendingDeleteAt) < 5000;
      return `<div class="prod-mobile-card ${checked ? 'prod-selected' : ''}">
        <div class="prod-mobile-top">
          <input type="checkbox" class="prod-row-chk" data-prod-id="${escHtml(p.id)}" ${checked ? 'checked' : ''} style="margin-top:4px;" />
          <img src="${escHtml(thumb)}" alt="" class="prod-thumb" referrerpolicy="no-referrer" loading="lazy" onerror="this.onerror=null;this.src='${PROD_PLACEHOLDER_SVG}'" />
          <div style="min-width:0;flex:1;">
            <div class="prod-item-title">${escHtml(p.name)}</div>
            <div class="prod-item-meta">${escHtml(p.marketplace)} · ${escHtml(p.shop_name)}</div>
            <div class="prod-item-meta"><span class="prod-sku-text">${escHtml(p.item_sku || p.models?.[0]?.model_sku || '-')}</span> · <span class="prod-status-text ${stInfo.cls}">${escHtml(stInfo.label)}</span></div>
          </div>
        </div>
        <div class="prod-mobile-grid">
          <span class="prod-price-main">${escHtml(fmtProdRp(p.price))}</span>
          <span class="tabular-num" style="color:${p.stock <= 0 ? 'var(--danger)' : 'var(--text-main)'};">Stok: <strong>${p.stock}</strong>${p.models.length ? ` · ${p.models.length} var` : ''}</span>
        </div>
        <div class="prod-mobile-actions">
          <button type="button" class="prod-act-btn" data-prod-edit="${escHtml(p.id)}">Edit</button>
          <button type="button" class="prod-act-btn" data-prod-dup="${escHtml(p.id)}">Duplicate</button>
          <button type="button" class="prod-act-btn" data-prod-copy="${escHtml(p.id)}">Copy</button>
          <button type="button" class="prod-act-btn danger" data-prod-del="${escHtml(p.id)}">${delArmed ? 'Yakin?' : 'Hapus'}</button>
        </div>
      </div>`;
    }).join('');
  }

  if (pagEl) {
    pagEl.innerHTML = `
      <span>Menampilkan ${start + 1}–${Math.min(start + pageItems.length, filtered.length)} dari ${filtered.length} produk</span>
      <div style="display:flex;gap:6px;align-items:center;">
        <button type="button" class="btn btn-secondary btn-sm" id="prodPrevPageBtn" ${prodState.page <= 1 ? 'disabled' : ''}>← Sebelumnya</button>
        <span class="tabular-num" style="font-weight:600;">${prodState.page} / ${totalPages}</span>
        <button type="button" class="btn btn-secondary btn-sm" id="prodNextPageBtn" ${prodState.page >= totalPages ? 'disabled' : ''}>Berikutnya →</button>
      </div>
    `;
    onId('prodPrevPageBtn', 'click', () => { if (prodState.page > 1) { prodState.page--; renderProductsPage(); } });
    onId('prodNextPageBtn', 'click', () => { if (prodState.page < totalPages) { prodState.page++; renderProductsPage(); } });
  }
}

function initProductsPage() {
  if (!prodState.initialized) {
    prodState.initialized = true;
    const local = loadLocalProdCatalog();
    prodState.localItems = local.items.map(normalizeProductItem);
    for (const id of local.deletedIds) prodState.deletedIds.add(String(id));
    if (prodState.liveItems.length === 0 && (state.products || []).length > 0) {
      prodState.liveItems = convertFallbackStateProductsToItems();
    }
    rebuildMergedProducts();
    populateProdFilterDropdowns();
    renderProductsPage();
    syncProductsFromAllStores(false);
    return;
  }
  populateProdFilterDropdowns();
  renderProductsPage();
}

// --- Product Editor (Add / Edit / Duplicate) ---
function switchProdEditorTab(tabKey) {
  document.querySelectorAll('#prodEditorTabs .prod-tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.prodTab === tabKey));
  document.querySelectorAll('#productEditorModal .prod-tab-panel').forEach((p) => p.classList.toggle('active', p.id === `prodTab-${tabKey}`));
}

function renderProdEditorImages() {
  const grid = document.getElementById('prodEditImageGrid');
  if (!grid) return;
  if (prodState.editorImages.length === 0) {
    grid.innerHTML = '<div style="grid-column:1/-1;font-size:12px;color:var(--text-muted);padding:12px;text-align:center;border:1px dashed var(--border);border-radius:6px;">Belum ada gambar. Tambahkan URL atau upload file.</div>';
    return;
  }
  grid.innerHTML = prodState.editorImages.map((img, idx) => `
    <div class="prod-img-tile">
      ${idx === 0 ? '<div class="prod-img-cover-tag">Sampul Utama</div>' : ''}
      <img src="${escHtml(img.url || img.dataUrl || PROD_PLACEHOLDER_SVG)}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${PROD_PLACEHOLDER_SVG}'" />
      <div class="prod-img-tile-bar">
        <button type="button" data-img-left="${idx}" ${idx === 0 ? 'disabled' : ''}>‹</button>
        <button type="button" data-img-right="${idx}" ${idx === prodState.editorImages.length - 1 ? 'disabled' : ''}>›</button>
        <button type="button" data-img-del="${idx}" style="color:#B91C1C;">×</button>
      </div>
    </div>
  `).join('');
}

function renderProdEditorAttrs() {
  const el = document.getElementById('prodEditAttrList');
  if (!el) return;
  if (prodState.editorAttrs.length === 0) {
    el.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">Belum ada atribut.</div>';
    return;
  }
  el.innerHTML = prodState.editorAttrs.map((a, idx) => `
    <div class="prod-attr-row">
      <input type="text" class="erp-input" data-attr-name="${idx}" value="${escHtml(a.attribute_name)}" placeholder="Nama Atribut" />
      <input type="text" class="erp-input" data-attr-val="${idx}" value="${escHtml(a.attribute_value)}" placeholder="Nilai Atribut" />
      <button type="button" class="prod-act-btn danger" data-attr-del="${idx}">Hapus</button>
    </div>
  `).join('');
}

function renderProdEditorVars() {
  const el = document.getElementById('prodEditVarList');
  if (!el) return;
  if (prodState.editorVars.length === 0) {
    el.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">Produk tanpa variasi. Isi Harga & Stok di atas atau klik <strong>+ Tambah Variasi</strong>.</div>';
    return;
  }
  el.innerHTML = prodState.editorVars.map((v, idx) => `
    <div class="prod-var-row">
      <input type="text" class="erp-input" data-var-name="${idx}" value="${escHtml(v.model_name)}" placeholder="Nama Variasi (cth: 50ml)" />
      <input type="text" class="erp-input tabular-num" data-var-sku="${idx}" value="${escHtml(v.model_sku)}" placeholder="SKU Variasi" />
      <input type="number" class="erp-input tabular-num" data-var-price="${idx}" value="${Number(v.price || 0)}" placeholder="Harga" min="0" />
      <input type="number" class="erp-input tabular-num" data-var-stock="${idx}" value="${Number(v.stock || 0)}" placeholder="Stok" min="0" />
      <button type="button" class="prod-act-btn danger" data-var-del="${idx}">×</button>
    </div>
  `).join('');
}

async function openProductEditor(mode = 'add', productId = '') {
  const orig = productId ? prodState.items.find((x) => x.id === productId) : null;
  prodState.editorOriginal = mode === 'edit' && orig ? orig : null;
  const base = orig ? JSON.parse(JSON.stringify(orig)) : normalizeProductItem({ marketplace: 'Shopee', status: 'NORMAL', weight: 100 });
  if (mode === 'duplicate' && orig) {
    base.id = '';
    base.item_id = '';
    base.name = `${orig.name} (Copy)`.slice(0, 120);
    base.item_sku = orig.item_sku ? `${orig.item_sku}-COPY` : '';
    base.status = 'DRAFT';
    base.models = (base.models || []).map((m) => ({ ...m, model_id: null, model_sku: m.model_sku ? `${m.model_sku}-COPY` : '' }));
  }

  document.getElementById('prodEditMode').value = mode;
  document.getElementById('prodEditId').value = mode === 'edit' ? (base.id || '') : '';
  document.getElementById('prodEditorTitle').textContent = mode === 'edit' ? 'Edit Produk' : (mode === 'duplicate' ? 'Duplicate Produk' : 'Tambah Produk Baru');
  document.getElementById('prodEditMarketplace').value = base.marketplace || 'Shopee';
  populateProdStoreSelect('prodEditShopSelect', base.marketplace || 'Shopee', false, base.shop_name);
  if (base.shop_id) {
    const sel = document.getElementById('prodEditShopSelect');
    if (sel && Array.from(sel.options).some((o) => o.value === base.shop_id)) sel.value = base.shop_id;
  }
  document.getElementById('prodEditName').value = mode === 'add' ? '' : (base.name || '');
  document.getElementById('prodEditNameCount').textContent = String((document.getElementById('prodEditName').value || '').length);
  document.getElementById('prodEditSku').value = base.item_sku || '';
  document.getElementById('prodEditStatus').value = ['NORMAL', 'UNLIST', 'DRAFT'].includes(base.status) ? base.status : 'NORMAL';
  document.getElementById('prodEditCondition').value = base.condition || 'NEW';
  document.getElementById('prodEditPreOrder').checked = Boolean(base.pre_order?.is_pre_order);
  document.getElementById('prodEditDaysToShip').value = String(base.pre_order?.days_to_ship || 7);
  document.getElementById('prodEditDesc').value = base.description || '';
  document.getElementById('prodEditDescCount').textContent = String((base.description || '').length);
  document.getElementById('prodEditCategoryId').value = base.category_id || '';
  document.getElementById('prodEditCategoryName').value = base.category_name || '';
  document.getElementById('prodEditBrandName').value = base.brand?.original_brand_name || '';
  document.getElementById('prodEditBrandId').value = String(base.brand?.brand_id || 0);
  document.getElementById('prodEditPrice').value = String(base.price || 0);
  document.getElementById('prodEditOrigPrice').value = String(base.original_price || base.price || 0);
  document.getElementById('prodEditStock').value = String(base.stock || 0);
  document.getElementById('prodEditWeight').value = String(base.weight || 100);
  document.getElementById('prodEditLength').value = String(base.dimension?.package_length || 10);
  document.getElementById('prodEditWidth').value = String(base.dimension?.package_width || 10);
  document.getElementById('prodEditHeight').value = String(base.dimension?.package_height || 10);
  document.getElementById('prodEditorMsg').textContent = '';

  prodState.editorImages = (base.image_url_list || []).map((url, idx) => ({
    url,
    image_id: base.image_id_list?.[idx] || ''
  }));
  prodState.editorAttrs = (base.attribute_list || []).map((a) => ({ ...a }));
  prodState.editorVars = (base.models || []).map((m) => ({ ...m }));
  renderProdEditorImages();
  renderProdEditorAttrs();
  renderProdEditorVars();
  switchProdEditorTab('basic');
  openModal('productEditorModal');

  // If editing a live Shopee product, hydrate full description & models on demand
  if (mode === 'edit' && orig && orig.marketplace === 'Shopee' && orig.item_id && orig.shop_id && (!orig.description || (orig.has_model && !orig.models_loaded))) {
    const workerBase = getEffectiveWorkerUrl();
    if (workerBase) {
      document.getElementById('prodEditorMsg').textContent = 'Memuat detail lengkap dari Shopee...';
      try {
        const resp = await fetch(`${workerBase}/api/shopee/products/detail?shop_id=${encodeURIComponent(orig.shop_id)}&item_id=${encodeURIComponent(orig.item_id)}`);
        const d = await resp.json();
        if (d?.ok && d.item) {
          const desc = String(d.item.description || '').trim();
          if (desc && !document.getElementById('prodEditDesc').value) {
            document.getElementById('prodEditDesc').value = desc;
            document.getElementById('prodEditDescCount').textContent = String(desc.length);
          }
          if (Array.isArray(d.item.models) && d.item.models.length > 0 && prodState.editorVars.length === 0) {
            prodState.editorVars = d.item.models;
            renderProdEditorVars();
          }
          if (Array.isArray(d.item.attribute_list) && d.item.attribute_list.length > 0 && prodState.editorAttrs.length === 0) {
            prodState.editorAttrs = d.item.attribute_list.map((a) => ({
              attribute_id: a.attribute_id || 0,
              attribute_name: a.attribute_name || a.original_attribute_name || '',
              attribute_value: a.attribute_value_list?.[0]?.original_value_name || ''
            })).filter((a) => a.attribute_name);
            renderProdEditorAttrs();
          }
        }
        document.getElementById('prodEditorMsg').textContent = '';
      } catch {
        document.getElementById('prodEditorMsg').textContent = '';
      }
    }
  }
}

async function saveProductFromEditor() {
  const mode = document.getElementById('prodEditMode').value;
  const name = String(document.getElementById('prodEditName').value || '').trim();
  if (!name) {
    switchProdEditorTab('basic');
    showToast('Judul produk wajib diisi.');
    return;
  }
  const marketplace = document.getElementById('prodEditMarketplace').value || 'Shopee';
  const shopSel = document.getElementById('prodEditShopSelect');
  const shopId = String(shopSel?.value || '').trim();
  const shopName = shopSel?.selectedOptions?.[0]?.dataset?.shopName || getShopDisplayNameById(shopId) || marketplace;
  const pushShopee = Boolean(document.getElementById('prodEditPushShopee')?.checked);
  const msgEl = document.getElementById('prodEditorMsg');

  await withButtonLoading('prodEditorSaveBtn', 'Menyimpan...', async () => {
    const workerBase = getEffectiveWorkerUrl();
    const isRealShopeeStore = marketplace === 'Shopee' && /^\d+$/.test(shopId) && Boolean(workerBase);

    // Upload any new local images / URLs without image_id when pushing to Shopee
    const finalImageUrls = [];
    const finalImageIds = [];
    for (const img of prodState.editorImages.slice(0, 9)) {
      let url = img.url || img.dataUrl || '';
      let imageId = img.image_id || '';
      if (pushShopee && isRealShopeeStore && !imageId && (img.dataUrl || /^https?:\/\//i.test(url))) {
        try {
          if (msgEl) msgEl.textContent = 'Mengunggah gambar ke Shopee...';
          const upResp = await fetch(`${workerBase}/api/shopee/products/upload-image`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              shop_id: shopId,
              image_url: img.dataUrl ? '' : url,
              image_base64: img.dataUrl || '',
              filename: img.filename || 'product.jpg'
            })
          });
          const upData = await upResp.json().catch(() => ({}));
          if (upData?.ok && upData.image_id) {
            imageId = upData.image_id;
            if (upData.image_url) url = upData.image_url;
          }
        } catch {}
      }
      if (url) finalImageUrls.push(url);
      if (imageId) finalImageIds.push(imageId);
    }

    const vars = prodState.editorVars.filter((v) => String(v.model_name || '').trim());
    const basePrice = Math.max(0, Number(document.getElementById('prodEditPrice').value || 0));
    const origPrice = Math.max(basePrice, Number(document.getElementById('prodEditOrigPrice').value || basePrice));
    const baseStock = Math.max(0, Math.floor(Number(document.getElementById('prodEditStock').value || 0)));

    const productObj = normalizeProductItem({
      id: mode === 'edit' ? (document.getElementById('prodEditId').value || undefined) : `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      source: mode === 'edit' && prodState.editorOriginal ? prodState.editorOriginal.source : (isRealShopeeStore && pushShopee ? 'shopee_live' : 'local'),
      marketplace,
      shop_id: shopId,
      shop_name: shopName,
      item_id: mode === 'edit' ? (prodState.editorOriginal?.item_id || '') : '',
      item_sku: String(document.getElementById('prodEditSku').value || '').trim(),
      name,
      description: String(document.getElementById('prodEditDesc').value || '').trim(),
      category_id: String(document.getElementById('prodEditCategoryId').value || '').trim(),
      category_name: String(document.getElementById('prodEditCategoryName').value || '').trim(),
      brand: {
        brand_id: Number(document.getElementById('prodEditBrandId').value || 0),
        original_brand_name: String(document.getElementById('prodEditBrandName').value || '').trim()
      },
      attribute_list: prodState.editorAttrs.filter((a) => String(a.attribute_name || '').trim()),
      image_url_list: finalImageUrls,
      image_id_list: finalImageIds,
      price: vars.length > 0 ? Math.min(...vars.map((v) => Number(v.price || 0))) : basePrice,
      original_price: vars.length > 0 ? Math.max(...vars.map((v) => Number(v.original_price || v.price || 0))) : origPrice,
      stock: vars.length > 0 ? vars.reduce((s, v) => s + Number(v.stock || 0), 0) : baseStock,
      weight: Math.max(0, Number(document.getElementById('prodEditWeight').value || 100)),
      dimension: {
        package_length: Math.max(0, Number(document.getElementById('prodEditLength').value || 0)),
        package_width: Math.max(0, Number(document.getElementById('prodEditWidth').value || 0)),
        package_height: Math.max(0, Number(document.getElementById('prodEditHeight').value || 0))
      },
      pre_order: {
        is_pre_order: Boolean(document.getElementById('prodEditPreOrder').checked),
        days_to_ship: Number(document.getElementById('prodEditDaysToShip').value || 7)
      },
      condition: document.getElementById('prodEditCondition').value || 'NEW',
      models: vars,
      status: document.getElementById('prodEditStatus').value || 'NORMAL',
      update_time: Math.floor(Date.now() / 1000)
    });

    let remoteNote = '';
    if (pushShopee && isRealShopeeStore) {
      try {
        if (mode === 'edit' && productObj.item_id) {
          const changes = {
            name: productObj.name,
            description: productObj.description,
            item_sku: productObj.item_sku,
            weight: productObj.weight,
            dimension: productObj.dimension,
            pre_order: productObj.pre_order,
            status: productObj.status === 'DRAFT' ? undefined : productObj.status,
            price_list: vars.length > 0
              ? vars.filter((v) => v.model_id).map((v) => ({ model_id: v.model_id, original_price: v.original_price || v.price }))
              : [{ model_id: 0, original_price: origPrice }],
            stock_list: vars.length > 0
              ? vars.filter((v) => v.model_id).map((v) => ({ model_id: v.model_id, stock: v.stock }))
              : [{ model_id: 0, stock: baseStock }]
          };
          if (Number(productObj.category_id) > 0) changes.category_id = Number(productObj.category_id);
          if (finalImageIds.length > 0) changes.image_id_list = finalImageIds;
          if (productObj.brand.original_brand_name) changes.brand = productObj.brand;
          if (vars.some((v) => v.model_id)) {
            changes.model_list = vars.filter((v) => v.model_id).map((v) => ({ model_id: v.model_id, model_sku: v.model_sku }));
          }
          const resp = await fetch(`${workerBase}/api/shopee/products/update`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shop_id: shopId, item_id: Number(productObj.item_id), changes })
          });
          const res = await resp.json().catch(() => ({}));
          remoteNote = res.ok ? ' (Tersinkron ke Shopee)' : ` (Tersimpan lokal; catatan Shopee: ${res.error || 'cek Worker'})`;
        } else if (mode !== 'edit' && productObj.status !== 'DRAFT') {
          const resp = await fetch(`${workerBase}/api/shopee/products/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shop_id: shopId, item: productObj })
          });
          const res = await resp.json().catch(() => ({}));
          if (res?.ok && res.item_id) {
            productObj.item_id = String(res.item_id);
            productObj.id = `shopee_${shopId}_${res.item_id}`;
            productObj.source = 'shopee_live';
            remoteNote = ` (Dibuat di Shopee #${res.item_id})`;
          } else {
            remoteNote = ` (Disimpan lokal; catatan Shopee: ${res.message || res.error || 'cek kategori/gambar'})`;
          }
        }
      } catch (err) {
        remoteNote = ` (Disimpan lokal; gagal kirim ke Shopee: ${err.message})`;
      }
    }

    const idx = prodState.localItems.findIndex((x) => x.id === productObj.id);
    if (idx >= 0) prodState.localItems[idx] = productObj;
    else prodState.localItems.unshift(productObj);
    prodState.deletedIds.delete(productObj.id);

    rebuildMergedProducts();
    populateProdFilterDropdowns();
    renderProductsPage();
    await saveProdCatalog(true);
    closeModal('productEditorModal');
    showToast(`Produk "${productObj.name.slice(0, 32)}" disimpan${remoteNote}.`);
  });
}

// --- Delete Product (2-click safe confirmation without window.alert/confirm) ---
async function handleDeleteProduct(productId) {
  const item = prodState.items.find((x) => x.id === productId);
  if (!item) return;
  if (prodState.pendingDeleteId !== productId || (Date.now() - prodState.pendingDeleteAt) >= 5000) {
    prodState.pendingDeleteId = productId;
    prodState.pendingDeleteAt = Date.now();
    renderProductsPage();
    showToast('Klik "Yakin Hapus?" lagi dalam 5 detik untuk menghapus produk.');
    return;
  }
  prodState.pendingDeleteId = '';
  const workerBase = getEffectiveWorkerUrl();
  let remoteMsg = '';
  if (item.marketplace === 'Shopee' && item.item_id && /^\d+$/.test(item.shop_id) && workerBase && item.source === 'shopee_live') {
    try {
      const resp = await fetch(`${workerBase}/api/shopee/products/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shop_id: item.shop_id, item_id: Number(item.item_id) })
      });
      const res = await resp.json().catch(() => ({}));
      remoteMsg = res.ok ? ' (Dihapus dari Shopee)' : ` (Dihapus lokal; Shopee: ${res.message || res.error})`;
    } catch (err) {
      remoteMsg = ` (Dihapus lokal; Shopee gagal: ${err.message})`;
    }
  }
  prodState.deletedIds.add(item.id);
  prodState.localItems = prodState.localItems.filter((x) => x.id !== item.id);
  prodState.selectedIds.delete(item.id);
  rebuildMergedProducts();
  renderProductsPage();
  await saveProdCatalog(true);
  showToast(`Produk dihapus${remoteMsg}.`);
}

// --- Copy Product Modal (to Clipboard or Another Marketplace/Store) ---
function openProductCopyModal(ids) {
  const list = Array.isArray(ids) ? ids.filter((id) => prodState.items.some((x) => x.id === id)) : [];
  if (list.length === 0) return;
  prodState.copyIds = list;
  document.getElementById('prodCopyModalTitle').textContent = list.length === 1 ? 'Copy Produk' : `Copy ${list.length} Produk`;
  const first = prodState.items.find((x) => x.id === list[0]);
  document.getElementById('prodCopySummary').textContent = list.length === 1
    ? `${first.name} (${first.marketplace} · ${first.shop_name})`
    : `${list.length} produk siap disalin ke clipboard atau ke toko / marketplace lain.`;
  const mktSel = document.getElementById('prodCopyTargetMarketplace');
  populateProdStoreSelect('prodCopyTargetStore', mktSel?.value || 'Shopee', false, `${mktSel?.value || 'Shopee'} Store`);
  openModal('productCopyModal');
}

// --- Pure Bulk Edit Transformation Engine (also unit-testable) ---
function computeBulkEditedProduct(prod, rule) {
  const next = JSON.parse(JSON.stringify(prod));
  const changedFields = [];
  const roundTo = Math.max(1, Number(rule.priceRound || 1));
  const applyRound = (v) => Math.max(0, Math.round(v / roundTo) * roundTo);

  if (rule.title?.enabled) {
    const v1 = String(rule.title.val1 || '');
    const v2 = String(rule.title.val2 || '');
    let name = next.name;
    if (rule.title.mode === 'prefix') name = `${v1}${name}`;
    else if (rule.title.mode === 'suffix') name = `${name}${v1}`;
    else if (rule.title.mode === 'replace' && v1) name = name.split(v1).join(v2);
    else if (rule.title.mode === 'set' && v1) name = v1;
    name = name.trim().slice(0, 200);
    if (name !== next.name) { next.name = name; changedFields.push('Judul'); }
  }

  if (rule.desc?.enabled) {
    const v1 = String(rule.desc.val1 || '');
    const v2 = String(rule.desc.val2 || '');
    let desc = String(next.description || '');
    if (rule.desc.mode === 'append') desc = desc ? `${desc}\n\n${v1}` : v1;
    else if (rule.desc.mode === 'prepend') desc = desc ? `${v1}\n\n${desc}` : v1;
    else if (rule.desc.mode === 'replace' && v1) desc = desc.split(v1).join(v2);
    else if (rule.desc.mode === 'set') desc = v1;
    if (desc !== next.description) { next.description = desc; changedFields.push('Deskripsi'); }
  }

  if (rule.images?.enabled) {
    const urls = String(rule.images.urls || '')
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter((s) => /^https?:\/\//i.test(s) || /^data:image\//i.test(s));
    let list = Array.isArray(next.image_url_list) ? [...next.image_url_list] : [];
    if (rule.images.mode === 'clear') list = [];
    else if (rule.images.mode === 'replace') list = urls.slice(0, 9);
    else if (rule.images.mode === 'prepend') list = [...urls, ...list].slice(0, 9);
    else if (rule.images.mode === 'append') list = [...list, ...urls].slice(0, 9);
    next.image_url_list = list;
    next.image_url = list[0] || '';
    if (rule.images.mode === 'replace' || rule.images.mode === 'clear') next.image_id_list = [];
    changedFields.push('Gambar');
  }

  if (rule.category?.enabled) {
    if (rule.category.category_id) { next.category_id = String(rule.category.category_id).trim(); changedFields.push('Kategori'); }
    if (rule.category.category_name) { next.category_name = String(rule.category.category_name).trim(); if (!changedFields.includes('Kategori')) changedFields.push('Kategori'); }
    if (rule.category.brand_name) {
      next.brand = { brand_id: next.brand?.brand_id || 0, original_brand_name: String(rule.category.brand_name).trim() };
      changedFields.push('Merek');
    }
  }

  if (rule.attr?.enabled) {
    const aName = String(rule.attr.name || '').trim();
    const aVal = String(rule.attr.value || '').trim();
    let list = Array.isArray(next.attribute_list) ? [...next.attribute_list] : [];
    if (rule.attr.mode === 'replace' && aName) {
      list = [{ attribute_id: 0, attribute_name: aName, attribute_value: aVal }];
      changedFields.push('Atribut');
    } else if (rule.attr.mode === 'remove' && aName) {
      list = list.filter((a) => String(a.attribute_name || '').toLowerCase() !== aName.toLowerCase());
      changedFields.push('Atribut');
    } else if (rule.attr.mode === 'upsert' && aName) {
      const idx = list.findIndex((a) => String(a.attribute_name || '').toLowerCase() === aName.toLowerCase());
      if (idx >= 0) list[idx] = { ...list[idx], attribute_value: aVal };
      else list.push({ attribute_id: 0, attribute_name: aName, attribute_value: aVal });
      changedFields.push('Atribut');
    }
    next.attribute_list = list;
  }

  if (rule.sku?.enabled) {
    const v1 = String(rule.sku.val1 || '');
    const v2 = String(rule.sku.val2 || '');
    const txSku = (cur) => {
      const s = String(cur || '');
      if (rule.sku.mode === 'prefix') return `${v1}${s}`;
      if (rule.sku.mode === 'suffix') return `${s}${v1}`;
      if (rule.sku.mode === 'replace' && v1) return s.split(v1).join(v2);
      if (rule.sku.mode === 'set' && v1) return v1;
      return s;
    };
    next.item_sku = txSku(next.item_sku);
    if (rule.sku.includeModels && Array.isArray(next.models)) {
      next.models = next.models.map((m) => ({ ...m, model_sku: txSku(m.model_sku) }));
    }
    changedFields.push('SKU');
  }

  if (rule.price?.enabled && Number.isFinite(Number(rule.price.val))) {
    const amt = Number(rule.price.val);
    const txPrice = (cur) => {
      const p = Number(cur || 0);
      if (rule.price.mode === 'add_pct') return applyRound(p * (1 + amt / 100));
      if (rule.price.mode === 'sub_pct') return applyRound(p * (1 - amt / 100));
      if (rule.price.mode === 'add_amt') return applyRound(p + amt);
      if (rule.price.mode === 'sub_amt') return applyRound(p - amt);
      if (rule.price.mode === 'set') return applyRound(amt);
      return p;
    };
    next.price = Math.max(0, txPrice(next.price));
    next.original_price = Math.max(next.price, txPrice(next.original_price || prod.price));
    if (Array.isArray(next.models) && next.models.length > 0) {
      next.models = next.models.map((m) => {
        const np = Math.max(0, txPrice(m.price));
        return { ...m, price: np, original_price: Math.max(np, txPrice(m.original_price || m.price)) };
      });
      next.price = Math.min(...next.models.map((m) => m.price));
    }
    changedFields.push('Harga');
  }

  if (rule.stock?.enabled && Number.isFinite(Number(rule.stock.val))) {
    const amt = Math.max(0, Math.floor(Number(rule.stock.val)));
    const txStock = (cur) => {
      const s = Math.floor(Number(cur || 0));
      if (rule.stock.mode === 'add') return Math.max(0, s + amt);
      if (rule.stock.mode === 'sub') return Math.max(0, s - amt);
      return amt;
    };
    if (Array.isArray(next.models) && next.models.length > 0) {
      next.models = next.models.map((m) => ({ ...m, stock: txStock(m.stock) }));
      next.stock = next.models.reduce((acc, m) => acc + m.stock, 0);
    } else {
      next.stock = txStock(next.stock);
    }
    changedFields.push('Stok');
  }

  if (rule.shipping?.enabled) {
    if (Number(rule.shipping.weight) > 0) { next.weight = Number(rule.shipping.weight); changedFields.push('Berat'); }
    if (Number(rule.shipping.length) > 0 || Number(rule.shipping.width) > 0 || Number(rule.shipping.height) > 0) {
      next.dimension = {
        package_length: Number(rule.shipping.length) || next.dimension.package_length,
        package_width: Number(rule.shipping.width) || next.dimension.package_width,
        package_height: Number(rule.shipping.height) || next.dimension.package_height
      };
      changedFields.push('Dimensi');
    }
  }

  if (rule.status?.enabled) {
    if (rule.status.status) { next.status = rule.status.status; changedFields.push('Status'); }
    if (rule.status.preOrder === 'on') {
      next.pre_order = { is_pre_order: true, days_to_ship: Math.max(3, Math.min(30, Number(rule.status.daysToShip || 7))) };
      changedFields.push('Pre-Order');
    } else if (rule.status.preOrder === 'off') {
      next.pre_order = { is_pre_order: false, days_to_ship: 2 };
      changedFields.push('Pre-Order');
    }
  }

  next.update_time = Math.floor(Date.now() / 1000);
  return { next, changedFields };
}

function readBulkRuleFromForm() {
  return {
    title: {
      enabled: Boolean(document.getElementById('bkEnableTitle')?.checked),
      mode: document.getElementById('bkTitleMode')?.value || 'prefix',
      val1: document.getElementById('bkTitleVal1')?.value || '',
      val2: document.getElementById('bkTitleVal2')?.value || ''
    },
    desc: {
      enabled: Boolean(document.getElementById('bkEnableDesc')?.checked),
      mode: document.getElementById('bkDescMode')?.value || 'append',
      val1: document.getElementById('bkDescVal1')?.value || '',
      val2: document.getElementById('bkDescVal2')?.value || ''
    },
    images: {
      enabled: Boolean(document.getElementById('bkEnableImages')?.checked),
      mode: document.getElementById('bkImageMode')?.value || 'append',
      urls: document.getElementById('bkImageUrls')?.value || ''
    },
    category: {
      enabled: Boolean(document.getElementById('bkEnableCategory')?.checked),
      category_id: document.getElementById('bkCategoryId')?.value || '',
      category_name: document.getElementById('bkCategoryName')?.value || '',
      brand_name: document.getElementById('bkBrandName')?.value || ''
    },
    attr: {
      enabled: Boolean(document.getElementById('bkEnableAttr')?.checked),
      mode: document.getElementById('bkAttrMode')?.value || 'upsert',
      name: document.getElementById('bkAttrName')?.value || '',
      value: document.getElementById('bkAttrValue')?.value || ''
    },
    sku: {
      enabled: Boolean(document.getElementById('bkEnableSku')?.checked),
      mode: document.getElementById('bkSkuMode')?.value || 'prefix',
      val1: document.getElementById('bkSkuVal1')?.value || '',
      val2: document.getElementById('bkSkuVal2')?.value || '',
      includeModels: Boolean(document.getElementById('bkSkuIncludeModels')?.checked)
    },
    price: {
      enabled: Boolean(document.getElementById('bkEnablePrice')?.checked),
      mode: document.getElementById('bkPriceMode')?.value || 'add_pct',
      val: Number(document.getElementById('bkPriceVal')?.value || 0)
    },
    priceRound: Number(document.getElementById('bkPriceRound')?.value || 1),
    stock: {
      enabled: Boolean(document.getElementById('bkEnableStock')?.checked),
      mode: document.getElementById('bkStockMode')?.value || 'set',
      val: Number(document.getElementById('bkStockVal')?.value || 0)
    },
    shipping: {
      enabled: Boolean(document.getElementById('bkEnableShipping')?.checked),
      weight: Number(document.getElementById('bkWeight')?.value || 0),
      length: Number(document.getElementById('bkLength')?.value || 0),
      width: Number(document.getElementById('bkWidth')?.value || 0),
      height: Number(document.getElementById('bkHeight')?.value || 0)
    },
    status: {
      enabled: Boolean(document.getElementById('bkEnableStatus')?.checked),
      status: document.getElementById('bkStatusVal')?.value || '',
      preOrder: document.getElementById('bkPreOrderVal')?.value || '',
      daysToShip: Number(document.getElementById('bkDaysToShip')?.value || 7)
    }
  };
}

function renderBulkEditPreview() {
  const wrap = document.getElementById('prodBulkPreviewWrap');
  if (!wrap) return;
  const rule = readBulkRuleFromForm();
  const targets = prodState.items.filter((p) => prodState.selectedIds.has(p.id));
  if (targets.length === 0) {
    wrap.innerHTML = '<div style="padding:12px;color:var(--text-muted);font-size:12px;">Tidak ada produk terpilih.</div>';
    return;
  }
  const rows = targets.slice(0, 40).map((orig) => {
    const { next, changedFields } = computeBulkEditedProduct(orig, rule);
    const diffs = [];
    if (orig.name !== next.name) diffs.push(`<div><span class="prod-diff-old">${escHtml(orig.name)}</span> → <span class="prod-diff-new">${escHtml(next.name)}</span></div>`);
    if (orig.item_sku !== next.item_sku) diffs.push(`<div>SKU: <span class="prod-diff-old">${escHtml(orig.item_sku || '-')}</span> → <span class="prod-diff-new">${escHtml(next.item_sku || '-')}</span></div>`);
    if (orig.price !== next.price) diffs.push(`<div>Harga: <span class="prod-diff-old">${escHtml(fmtProdRp(orig.price))}</span> → <span class="prod-diff-new">${escHtml(fmtProdRp(next.price))}</span></div>`);
    if (orig.stock !== next.stock) diffs.push(`<div>Stok: <span class="prod-diff-old">${orig.stock}</span> → <span class="prod-diff-new">${next.stock}</span></div>`);
    if (orig.status !== next.status) diffs.push(`<div>Status: <span class="prod-diff-old">${escHtml(orig.status)}</span> → <span class="prod-diff-new">${escHtml(next.status)}</span></div>`);
    if (orig.weight !== next.weight) diffs.push(`<div>Berat: <span class="prod-diff-old">${orig.weight}g</span> → <span class="prod-diff-new">${next.weight}g</span></div>`);
    if (orig.description !== next.description) diffs.push(`<div>Deskripsi: <span class="prod-diff-new">${next.description.length} karakter (diperbarui)</span></div>`);
    if (orig.image_url_list.join('|') !== next.image_url_list.join('|')) diffs.push(`<div>Gambar: <span class="prod-diff-new">${next.image_url_list.length} gambar</span></div>`);
    if (changedFields.includes('Kategori') || changedFields.includes('Merek')) diffs.push(`<div>Kat/Merek: <span class="prod-diff-new">${escHtml(next.category_name || next.category_id || '-')} · ${escHtml(next.brand?.original_brand_name || '-')}</span></div>`);
    if (changedFields.includes('Atribut')) diffs.push(`<div>Atribut: <span class="prod-diff-new">${next.attribute_list.length} atribut</span></div>`);
    if (changedFields.includes('Pre-Order')) diffs.push(`<div>Pre-Order: <span class="prod-diff-new">${next.pre_order.is_pre_order ? `${next.pre_order.days_to_ship} hari` : 'Nonaktif'}</span></div>`);
    return `<tr>
      <td style="width:220px;"><strong>${escHtml(orig.name)}</strong><div style="color:var(--text-muted);font-size:10.5px;">${escHtml(orig.marketplace)} · ${escHtml(orig.shop_name)}</div></td>
      <td>${diffs.length ? diffs.join('') : '<span style="color:var(--text-muted);">Belum ada perubahan</span>'}</td>
    </tr>`;
  });
  wrap.innerHTML = `<table class="prod-preview-table"><thead><tr><th>Produk</th><th>Perubahan</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

async function applyBulkEditChanges() {
  const targets = prodState.items.filter((p) => prodState.selectedIds.has(p.id));
  if (targets.length === 0) return showToast('Pilih minimal 1 produk.');
  const rule = readBulkRuleFromForm();
  const pushShopee = Boolean(document.getElementById('bkPushShopee')?.checked);
  const workerBase = getEffectiveWorkerUrl();
  const progEl = document.getElementById('prodBulkProgress');
  const resEl = document.getElementById('prodBulkResultMsg');
  if (progEl) progEl.style.display = 'block';

  await withButtonLoading('prodBulkApplyBtn', 'Menerapkan...', async () => {
    let done = 0;
    let remoteOk = 0;
    let remoteFail = 0;

    for (let i = 0; i < targets.length; i += 3) {
      const batch = targets.slice(i, i + 3);
      await Promise.all(batch.map(async (orig) => {
        const { next, changedFields } = computeBulkEditedProduct(orig, rule);
        if (changedFields.length === 0) { done++; return; }

        if (pushShopee && orig.marketplace === 'Shopee' && orig.item_id && /^\d+$/.test(orig.shop_id) && workerBase && orig.source === 'shopee_live') {
          const changes = {};
          if (changedFields.includes('Judul')) changes.name = next.name;
          if (changedFields.includes('Deskripsi')) changes.description = next.description;
          if (changedFields.includes('SKU')) {
            changes.item_sku = next.item_sku;
            if (Array.isArray(next.models) && next.models.some((m) => m.model_id)) {
              changes.model_list = next.models.filter((m) => m.model_id).map((m) => ({ model_id: m.model_id, model_sku: m.model_sku }));
            }
          }
          if (changedFields.includes('Kategori') && Number(next.category_id) > 0) changes.category_id = Number(next.category_id);
          if (changedFields.includes('Merek')) changes.brand = next.brand;
          if (changedFields.includes('Berat')) changes.weight = next.weight;
          if (changedFields.includes('Dimensi')) changes.dimension = next.dimension;
          if (changedFields.includes('Status') && ['NORMAL', 'UNLIST'].includes(next.status)) changes.status = next.status;
          if (changedFields.includes('Pre-Order')) changes.pre_order = next.pre_order;
          if (changedFields.includes('Harga')) {
            changes.price_list = next.models.length > 0 && next.models.some((m) => m.model_id)
              ? next.models.filter((m) => m.model_id).map((m) => ({ model_id: m.model_id, original_price: m.original_price || m.price }))
              : [{ model_id: 0, original_price: next.original_price || next.price }];
          }
          if (changedFields.includes('Stok')) {
            changes.stock_list = next.models.length > 0 && next.models.some((m) => m.model_id)
              ? next.models.filter((m) => m.model_id).map((m) => ({ model_id: m.model_id, stock: m.stock }))
              : [{ model_id: 0, stock: next.stock }];
          }
          try {
            const resp = await fetch(`${workerBase}/api/shopee/products/update`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ shop_id: orig.shop_id, item_id: Number(orig.item_id), changes })
            });
            const r = await resp.json().catch(() => ({}));
            if (r?.ok) remoteOk++;
            else remoteFail++;
          } catch {
            remoteFail++;
          }
        }

        const idx = prodState.localItems.findIndex((x) => x.id === next.id);
        if (idx >= 0) prodState.localItems[idx] = next;
        else prodState.localItems.push(next);
        done++;
      }));
      if (progEl) progEl.textContent = `Memproses ${done} / ${targets.length} produk...`;
    }

    rebuildMergedProducts();
    populateProdFilterDropdowns();
    renderProductsPage();
    await saveProdCatalog(true);
    const summary = `Selesai: ${done} produk diperbarui${(remoteOk || remoteFail) ? ` · Shopee OK: ${remoteOk}, Gagal: ${remoteFail}` : ''}.`;
    if (resEl) resEl.textContent = summary;
    if (progEl) progEl.textContent = summary;
    showToast(summary);
  });
}

function exportProductsCsv() {
  const rows = prodState.selectedIds.size > 0
    ? prodState.items.filter((p) => prodState.selectedIds.has(p.id))
    : getFilteredProducts();
  if (rows.length === 0) return showToast('Tidak ada produk untuk diexport.');
  const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Marketplace', 'Toko', 'Item ID', 'Judul', 'SKU', 'Variasi', 'Harga', 'Stok', 'Status', 'Kategori', 'Berat (g)', 'Gambar'].map(csvEsc).join(',')];
  for (const p of rows) {
    if (p.models.length > 0) {
      for (const m of p.models) {
        lines.push([p.marketplace, p.shop_name, p.item_id, p.name, m.model_sku || p.item_sku, m.model_name, m.price, m.stock, p.status, p.category_name || p.category_id, p.weight, p.image_url].map(csvEsc).join(','));
      }
    } else {
      lines.push([p.marketplace, p.shop_name, p.item_id, p.name, p.item_sku, '-', p.price, p.stock, p.status, p.category_name || p.category_id, p.weight, p.image_url].map(csvEsc).join(','));
    }
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `nextseller-products-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  showToast(`Exported ${rows.length} produk ke CSV.`);
}

// --- Products Event Listeners ---
onId('prodSyncBtn', 'click', () => withButtonLoading('prodSyncBtn', 'Sync...', () => syncProductsFromAllStores(true)));
onId('prodAddBtn', 'click', () => openProductEditor('add'));
onId('prodExportCsvBtn', 'click', exportProductsCsv);
onId('prodSearchInput', 'input', (e) => { prodState.filters.search = e.target.value || ''; prodState.page = 1; renderProductsPage(); });
onId('prodMarketplaceFilter', 'change', (e) => { prodState.filters.marketplace = e.target.value; prodState.filters.store = 'All'; prodState.page = 1; populateProdFilterDropdowns(); renderProductsPage(); });
onId('prodStoreFilter', 'change', (e) => { prodState.filters.store = e.target.value; prodState.page = 1; renderProductsPage(); });
onId('prodStatusFilter', 'change', (e) => { prodState.filters.status = e.target.value; prodState.page = 1; renderProductsPage(); });
onId('prodCategoryFilter', 'change', (e) => { prodState.filters.category = e.target.value; prodState.page = 1; renderProductsPage(); });
onId('prodSortSelect', 'change', (e) => { prodState.filters.sort = e.target.value; prodState.page = 1; renderProductsPage(); });

onId('prodSelectAllPageChk', 'change', (e) => {
  const filtered = getFilteredProducts();
  const start = (prodState.page - 1) * prodState.pageSize;
  const pageItems = filtered.slice(start, start + prodState.pageSize);
  for (const p of pageItems) {
    if (e.target.checked) prodState.selectedIds.add(p.id);
    else prodState.selectedIds.delete(p.id);
  }
  renderProductsPage();
});
onId('prodSelectAllFilteredBtn', 'click', () => {
  for (const p of getFilteredProducts()) prodState.selectedIds.add(p.id);
  renderProductsPage();
});
onId('prodClearSelectionBtn', 'click', () => {
  prodState.selectedIds.clear();
  renderProductsPage();
});

onId('prodBulkEditBtn', 'click', () => {
  const selected = prodState.items.filter((p) => prodState.selectedIds.has(p.id));
  if (selected.length === 0) return showToast('Pilih minimal 1 produk untuk Edit Massal.');
  const sid = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const sessionKey = `nextseller_bulk_edit_session_${sid}`;
  try {
    localStorage.setItem(sessionKey, JSON.stringify({
      sid,
      uid: getProdUid(),
      workerUrl: getEffectiveWorkerUrl(),
      items: selected,
      createdAt: Date.now()
    }));
  } catch {
    showToast('Gagal menyiapkan sesi Edit Massal (memori browser penuh).');
    return;
  }
  const targetUrl = `${getSurfacePrefix()}/products/bulk-edit?sid=${encodeURIComponent(sid)}`;
  const a = document.createElement('a');
  a.href = targetUrl;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast(`Membuka Edit Massal untuk ${selected.length} produk di tab baru...`);
});
window.addEventListener('storage', (e) => {
  if (e.key === 'nextseller_products_updated_ping') {
    const local = loadLocalProdCatalog();
    prodState.localItems = local.items.map(normalizeProductItem);
    for (const id of local.deletedIds) prodState.deletedIds.add(String(id));
    rebuildMergedProducts();
    populateProdFilterDropdowns();
    renderProductsPage();
  }
});
onId('prodBulkPreviewBtn', 'click', renderBulkEditPreview);
onId('prodBulkApplyBtn', 'click', applyBulkEditChanges);
onId('prodBulkCopyStoreBtn', 'click', () => openProductCopyModal(Array.from(prodState.selectedIds)));
onId('prodBulkDuplicateBtn', 'click', async () => {
  const ids = Array.from(prodState.selectedIds);
  if (ids.length === 0) return;
  for (const id of ids) {
    const orig = prodState.items.find((x) => x.id === id);
    if (!orig) continue;
    const dup = normalizeProductItem({
      ...JSON.parse(JSON.stringify(orig)),
      id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      source: 'local',
      item_id: '',
      name: `${orig.name} (Copy)`.slice(0, 120),
      item_sku: orig.item_sku ? `${orig.item_sku}-COPY` : '',
      status: 'DRAFT',
      update_time: Math.floor(Date.now() / 1000)
    });
    prodState.localItems.unshift(dup);
  }
  rebuildMergedProducts();
  renderProductsPage();
  await saveProdCatalog(true);
  showToast(`${ids.length} produk berhasil diduplikasi sebagai Draft.`);
});
onId('prodBulkDeleteBtn', 'click', async () => {
  const ids = Array.from(prodState.selectedIds);
  if (ids.length === 0) return;
  if (prodState.pendingDeleteId !== '__BULK__' || (Date.now() - prodState.pendingDeleteAt) >= 5000) {
    prodState.pendingDeleteId = '__BULK__';
    prodState.pendingDeleteAt = Date.now();
    showToast(`Klik "Hapus" sekali lagi untuk menghapus ${ids.length} produk terpilih.`);
    return;
  }
  prodState.pendingDeleteId = '';
  for (const id of ids) {
    prodState.deletedIds.add(id);
    prodState.localItems = prodState.localItems.filter((x) => x.id !== id);
    prodState.selectedIds.delete(id);
  }
  rebuildMergedProducts();
  renderProductsPage();
  await saveProdCatalog(true);
  showToast(`${ids.length} produk dihapus dari katalog.`);
});

// Delegated clicks inside table & mobile cards
document.getElementById('module-products')?.addEventListener('click', (e) => {
  const toggleBtn = e.target.closest('[data-prod-toggle-var]');
  if (toggleBtn) {
    const id = toggleBtn.dataset.prodToggleVar;
    if (prodState.expandedIds.has(id)) prodState.expandedIds.delete(id);
    else prodState.expandedIds.add(id);
    renderProductsPage();
    return;
  }
  const editBtn = e.target.closest('[data-prod-edit]');
  if (editBtn) return openProductEditor('edit', editBtn.dataset.prodEdit);
  const dupBtn = e.target.closest('[data-prod-dup]');
  if (dupBtn) return openProductEditor('duplicate', dupBtn.dataset.prodDup);
  const copyBtn = e.target.closest('[data-prod-copy]');
  if (copyBtn) return openProductCopyModal([copyBtn.dataset.prodCopy]);
  const delBtn = e.target.closest('[data-prod-del]');
  if (delBtn) return handleDeleteProduct(delBtn.dataset.prodDel);
});
document.getElementById('module-products')?.addEventListener('change', (e) => {
  const chk = e.target.closest('.prod-row-chk');
  if (!chk) return;
  const id = chk.dataset.prodId;
  if (chk.checked) prodState.selectedIds.add(id);
  else prodState.selectedIds.delete(id);
  renderProductsPage();
});

// Editor modal events
onId('prodEditorTabs', 'click', (e) => {
  const btn = e.target.closest('[data-prod-tab]');
  if (btn) switchProdEditorTab(btn.dataset.prodTab);
});
onId('prodEditMarketplace', 'change', (e) => populateProdStoreSelect('prodEditShopSelect', e.target.value, false, `${e.target.value} Store`));
onId('prodEditName', 'input', (e) => { const c = document.getElementById('prodEditNameCount'); if (c) c.textContent = String((e.target.value || '').length); });
onId('prodEditDesc', 'input', (e) => { const c = document.getElementById('prodEditDescCount'); if (c) c.textContent = String((e.target.value || '').length); });
onId('prodEditorSaveBtn', 'click', saveProductFromEditor);

onId('prodEditAddImageUrlBtn', 'click', () => {
  const inp = document.getElementById('prodEditImageUrlInput');
  const url = String(inp?.value || '').trim();
  if (!/^https?:\/\//i.test(url)) return showToast('Masukkan URL gambar yang diawali http:// atau https://');
  if (prodState.editorImages.length >= 9) return showToast('Maksimal 9 gambar per produk.');
  prodState.editorImages.push({ url, image_id: '' });
  inp.value = '';
  renderProdEditorImages();
});
onId('prodEditImageFileInput', 'change', (e) => {
  const files = Array.from(e.target.files || []);
  for (const file of files) {
    if (prodState.editorImages.length >= 9) break;
    const reader = new FileReader();
    reader.onload = () => {
      prodState.editorImages.push({ url: '', dataUrl: String(reader.result || ''), filename: file.name, image_id: '' });
      renderProdEditorImages();
    };
    reader.readAsDataURL(file);
  }
  e.target.value = '';
});
onId('prodEditImageGrid', 'click', (e) => {
  const left = e.target.closest('[data-img-left]');
  if (left) {
    const i = Number(left.dataset.imgLeft);
    if (i > 0) { const t = prodState.editorImages[i - 1]; prodState.editorImages[i - 1] = prodState.editorImages[i]; prodState.editorImages[i] = t; renderProdEditorImages(); }
    return;
  }
  const right = e.target.closest('[data-img-right]');
  if (right) {
    const i = Number(right.dataset.imgRight);
    if (i < prodState.editorImages.length - 1) { const t = prodState.editorImages[i + 1]; prodState.editorImages[i + 1] = prodState.editorImages[i]; prodState.editorImages[i] = t; renderProdEditorImages(); }
    return;
  }
  const del = e.target.closest('[data-img-del]');
  if (del) { prodState.editorImages.splice(Number(del.dataset.imgDel), 1); renderProdEditorImages(); }
});

onId('prodEditAddAttrBtn', 'click', () => {
  prodState.editorAttrs.push({ attribute_id: 0, attribute_name: '', attribute_value: '' });
  renderProdEditorAttrs();
});
onId('prodEditAttrList', 'input', (e) => {
  if (e.target.dataset.attrName !== undefined) prodState.editorAttrs[Number(e.target.dataset.attrName)].attribute_name = e.target.value;
  if (e.target.dataset.attrVal !== undefined) prodState.editorAttrs[Number(e.target.dataset.attrVal)].attribute_value = e.target.value;
});
onId('prodEditAttrList', 'click', (e) => {
  const del = e.target.closest('[data-attr-del]');
  if (del) { prodState.editorAttrs.splice(Number(del.dataset.attrDel), 1); renderProdEditorAttrs(); }
});

onId('prodEditAddVarBtn', 'click', () => {
  prodState.editorVars.push({ model_id: null, model_name: '', model_sku: '', price: Number(document.getElementById('prodEditPrice')?.value || 0), original_price: Number(document.getElementById('prodEditOrigPrice')?.value || 0), stock: 0 });
  renderProdEditorVars();
});
onId('prodEditVarList', 'input', (e) => {
  if (e.target.dataset.varName !== undefined) prodState.editorVars[Number(e.target.dataset.varName)].model_name = e.target.value;
  if (e.target.dataset.varSku !== undefined) prodState.editorVars[Number(e.target.dataset.varSku)].model_sku = e.target.value;
  if (e.target.dataset.varPrice !== undefined) {
    const i = Number(e.target.dataset.varPrice);
    prodState.editorVars[i].price = Number(e.target.value || 0);
    prodState.editorVars[i].original_price = Math.max(prodState.editorVars[i].price, Number(prodState.editorVars[i].original_price || 0));
  }
  if (e.target.dataset.varStock !== undefined) prodState.editorVars[Number(e.target.dataset.varStock)].stock = Math.max(0, Math.floor(Number(e.target.value || 0)));
});
onId('prodEditVarList', 'click', (e) => {
  const del = e.target.closest('[data-var-del]');
  if (del) { prodState.editorVars.splice(Number(del.dataset.varDel), 1); renderProdEditorVars(); }
});

onId('prodLoadCategoriesBtn', 'click', async () => {
  const base = getEffectiveWorkerUrl();
  if (!base) return showToast('URL Cloudflare Worker belum diatur.');
  const shopId = document.getElementById('prodEditShopSelect')?.value || '';
  await withButtonLoading('prodLoadCategoriesBtn', 'Memuat...', async () => {
    try {
      const resp = await fetch(`${base}/api/shopee/categories?shop_id=${encodeURIComponent(/^\d+$/.test(shopId) ? shopId : '')}`);
      const d = await resp.json();
      const cats = Array.isArray(d?.categories) ? d.categories : [];
      prodState.categories = cats;
      const dl = document.getElementById('prodCategoryDatalist');
      if (dl) {
        dl.innerHTML = cats.slice(0, 600).map((c) => `<option value="${escHtml(c.display_category_name || c.original_category_name)}" data-cat-id="${c.category_id}">${c.category_id}</option>`).join('');
      }
      showToast(cats.length ? `${cats.length} kategori Shopee dimuat.` : (d?.message || 'Kategori Shopee kosong.'));
    } catch (err) {
      showToast('Gagal memuat kategori: ' + err.message);
    }
  });
});
onId('prodEditCategoryName', 'change', (e) => {
  const match = prodState.categories.find((c) => (c.display_category_name || c.original_category_name) === e.target.value);
  if (match) document.getElementById('prodEditCategoryId').value = String(match.category_id);
});
onId('prodLoadAttributesBtn', 'click', async () => {
  const base = getEffectiveWorkerUrl();
  const catId = String(document.getElementById('prodEditCategoryId')?.value || '').trim();
  if (!base || !catId) return showToast('Isi ID Kategori terlebih dahulu.');
  const shopId = document.getElementById('prodEditShopSelect')?.value || '';
  await withButtonLoading('prodLoadAttributesBtn', 'Memuat...', async () => {
    try {
      const resp = await fetch(`${base}/api/shopee/category-attributes?shop_id=${encodeURIComponent(/^\d+$/.test(shopId) ? shopId : '')}&category_id=${encodeURIComponent(catId)}`);
      const d = await resp.json();
      const attrs = Array.isArray(d?.attributes) ? d.attributes : [];
      if (attrs.length === 0) return showToast(d?.message || 'Tidak ada atribut tambahan untuk kategori ini.');
      for (const a of attrs.slice(0, 12)) {
        const name = a.name || a.display_attribute_name || a.original_attribute_name || '';
        if (!name || prodState.editorAttrs.some((x) => x.attribute_name === name)) continue;
        prodState.editorAttrs.push({
          attribute_id: a.attribute_id || 0,
          attribute_name: name,
          attribute_value: a.attribute_value_list?.[0]?.display_value_name || a.attribute_value_list?.[0]?.original_value_name || ''
        });
      }
      renderProdEditorAttrs();
      showToast(`${attrs.length} atribut kategori dimuat.`);
    } catch (err) {
      showToast('Gagal memuat atribut: ' + err.message);
    }
  });
});

// Copy modal events
onId('prodCopyTargetMarketplace', 'change', (e) => populateProdStoreSelect('prodCopyTargetStore', e.target.value, false, `${e.target.value} Store`));
onId('prodCopyClipboardTextBtn', 'click', async () => {
  const items = prodState.copyIds.map((id) => prodState.items.find((x) => x.id === id)).filter(Boolean);
  const txt = items.map((p) => [
    `Judul: ${p.name}`,
    `SKU: ${p.item_sku || '-'}`,
    `Harga: ${fmtProdRp(p.price)} | Stok: ${p.stock}`,
    `Marketplace: ${p.marketplace} (${p.shop_name})`,
    p.description ? `Deskripsi:\n${p.description}` : ''
  ].filter(Boolean).join('\n')).join('\n\n---\n\n');
  try { await navigator.clipboard.writeText(txt); showToast('Teks produk disalin ke clipboard.'); }
  catch { showToast('Gagal menyalin otomatis. Izinkan akses clipboard browser.'); }
});
onId('prodCopyClipboardJsonBtn', 'click', async () => {
  const items = prodState.copyIds.map((id) => prodState.items.find((x) => x.id === id)).filter(Boolean);
  try { await navigator.clipboard.writeText(JSON.stringify(items, null, 2)); showToast('Data JSON produk disalin ke clipboard.'); }
  catch { showToast('Gagal menyalin otomatis.'); }
});
onId('prodCopyConfirmBtn', 'click', async () => {
  const mkt = document.getElementById('prodCopyTargetMarketplace')?.value || 'Shopee';
  const storeSel = document.getElementById('prodCopyTargetStore');
  const shopId = String(storeSel?.value || '').trim();
  const shopName = storeSel?.selectedOptions?.[0]?.dataset?.shopName || `${mkt} Store`;
  const suffix = String(document.getElementById('prodCopySkuSuffix')?.value || '').trim();
  const status = document.getElementById('prodCopyStatus')?.value || 'DRAFT';
  let copied = 0;
  for (const id of prodState.copyIds) {
    const orig = prodState.items.find((x) => x.id === id);
    if (!orig) continue;
    const copy = normalizeProductItem({
      ...JSON.parse(JSON.stringify(orig)),
      id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      source: 'local',
      marketplace: mkt,
      shop_id: shopId,
      shop_name: shopName,
      item_id: '',
      item_sku: orig.item_sku ? `${orig.item_sku}${suffix}` : '',
      models: (orig.models || []).map((m) => ({ ...m, model_id: null, model_sku: m.model_sku ? `${m.model_sku}${suffix}` : '' })),
      status,
      update_time: Math.floor(Date.now() / 1000)
    });
    prodState.localItems.unshift(copy);
    copied++;
  }
  rebuildMergedProducts();
  populateProdFilterDropdowns();
  renderProductsPage();
  await saveProdCatalog(true);
  closeModal('productCopyModal');
  showToast(`${copied} produk berhasil di-copy ke ${mkt} (${shopName}).`);
});

// Auto-refresh bulk edit preview on any change
document.getElementById('productBulkEditModal')?.addEventListener('change', (e) => {
  if (e.target.id !== 'bkPushShopee') renderBulkEditPreview();
});

// Boot
updateAuthGateUI();
initFirebase();
