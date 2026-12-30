/**
 * NextSeller OMS — Dedicated Full-Page Spreadsheet Bulk Edit
 * Selected products stack vertically; editable attributes run horizontally.
 * Row 2 of <thead> contains pencil icons for column-wide bulk edits.
 * Clicking any cell edits that single product/variation row inline.
 */

const PLACEHOLDER_SVG = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">' +
  '<rect width="96" height="96" fill="#F1F5F9"/>' +
  '<path d="M28 64l14-18 10 12 8-10 12 16H28z" fill="#CBD5E1"/>' +
  '<circle cx="38" cy="36" r="6" fill="#CBD5E1"/></svg>'
);

const PENCIL_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>';
const TRASH_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';

const COL_GROUPS = {
  basic: ['category', 'attribute', 'parentSku', 'description'],
  variant: ['sku', 'price', 'stock'],
  logistics: ['parcelSize', 'weight', 'shippingFee', 'preOrder', 'minQty', 'maxQty', 'wholesale', 'status']
};

const state = {
  sid: '',
  uid: 'default',
  workerUrl: '',
  originals: new Map(), // id -> deep snapshot JSON string
  rows: [],             // working editable product objects
  dirtyMap: new Map(),  // id -> Set<fieldKey>
  categories: [],
  activeCols: new Set([
    'parentSku', 'description',
    'sku', 'price', 'stock',
    'parcelSize', 'weight', 'shippingFee', 'preOrder', 'minQty', 'maxQty', 'wholesale'
  ]),
  activePopoverCol: '',
  modalContext: null
};

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtIdr(val) {
  const n = Math.round(Number(val || 0));
  return Number.isFinite(n) ? n.toLocaleString('id-ID') : '0';
}

function showToast(msg) {
  const el = document.getElementById('beToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), 3200);
}

function setBanner(msg, type = 'info') {
  const el = document.getElementById('beStatusBanner');
  if (!el) return;
  if (!msg) { el.hidden = true; el.textContent = ''; el.className = 'be-status-banner'; return; }
  el.textContent = msg;
  el.className = `be-status-banner${type === 'error' ? ' error' : (type === 'success' ? ' success' : '')}`;
  el.hidden = false;
}

function markDirty(id, fieldKey) {
  if (!state.dirtyMap.has(id)) state.dirtyMap.set(id, new Set());
  state.dirtyMap.get(id).add(fieldKey);
  updateDirtyCounters();
}

function isDirty(id, fieldKey) {
  return Boolean(state.dirtyMap.get(id)?.has(fieldKey));
}

function updateDirtyCounters() {
  const productsChanged = state.dirtyMap.size;
  let cellsChanged = 0;
  for (const s of state.dirtyMap.values()) cellsChanged += s.size;
  const dirtyEl = document.getElementById('beDirtySummary');
  if (dirtyEl) dirtyEl.textContent = productsChanged ? `${productsChanged} produk · ${cellsChanged} perubahan` : '0 perubahan';
  const hdrCount = document.getElementById('beHeaderCount');
  if (hdrCount) hdrCount.textContent = String(state.rows.length);
  const footInfo = document.getElementById('beFooterInfo');
  if (footInfo) {
    footInfo.textContent = productsChanged
      ? `${productsChanged} dari ${state.rows.length} produk memiliki perubahan belum disimpan.`
      : `Siap mengedit ${state.rows.length} produk.`;
  }
}

function normalizeRow(raw) {
  const src = raw && typeof raw === 'object' ? JSON.parse(JSON.stringify(raw)) : {};
  src.id = String(src.id || `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
  src.marketplace = String(src.marketplace || 'Shopee');
  src.shop_id = String(src.shop_id || '');
  src.shop_name = String(src.shop_name || src.marketplace);
  src.item_id = String(src.item_id || '');
  src.item_sku = String(src.item_sku || '');
  src.name = String(src.name || '');
  src.description = String(src.description || '');
  src.category_id = String(src.category_id || '');
  src.category_name = String(src.category_name || '');
  src.attribute_list = Array.isArray(src.attribute_list) ? src.attribute_list : [];
  src.image_url_list = Array.isArray(src.image_url_list) ? src.image_url_list.filter(Boolean) : (src.image_url ? [src.image_url] : []);
  src.image_id_list = Array.isArray(src.image_id_list) ? src.image_id_list : [];
  src.image_url = src.image_url_list[0] || '';
  src.models = Array.isArray(src.models) ? src.models : [];
  src.price = Number(src.price || 0);
  src.original_price = Number(src.original_price ?? src.price ?? 0);
  src.stock = Math.max(0, Math.floor(Number(src.stock || 0)));
  src.weight = Math.max(0, Number(src.weight || 0)); // grams
  src.dimension = {
    package_length: Math.max(0, Number(src.dimension?.package_length || 0)),
    package_width: Math.max(0, Number(src.dimension?.package_width || 0)),
    package_height: Math.max(0, Number(src.dimension?.package_height || 0))
  };
  src.pre_order = {
    is_pre_order: Boolean(src.pre_order?.is_pre_order),
    days_to_ship: Number(src.pre_order?.days_to_ship || 7)
  };
  src.min_purchase_qty = Number(src.min_purchase_qty || 0);
  src.max_purchase_qty = Number(src.max_purchase_qty || 0);
  src.wholesale = Array.isArray(src.wholesale) ? src.wholesale : [];
  src.logistic_info = Array.isArray(src.logistic_info) ? src.logistic_info : [];
  src.status = String(src.status || 'NORMAL').toUpperCase();
  return src;
}

function getEffectiveWorkerUrl() {
  return String(state.workerUrl || '').trim().replace(/\/+$/, '');
}

async function initSession() {
  const sp = new URLSearchParams(window.location.search);
  state.sid = sp.get('sid') || '';

  // Try runtime-config fallback for Worker URL
  try {
    const r = await fetch('/api/runtime-config');
    if (r.ok) {
      const cfg = await r.json().catch(() => ({}));
      if (cfg?.workerUrl && !state.workerUrl) state.workerUrl = cfg.workerUrl;
    }
  } catch {}

  let loadedItems = [];
  if (state.sid) {
    try {
      const raw = localStorage.getItem(`nextseller_bulk_edit_session_${state.sid}`);
      if (raw) {
        const sess = JSON.parse(raw);
        if (sess.uid) state.uid = sess.uid;
        if (sess.workerUrl) state.workerUrl = sess.workerUrl;
        if (Array.isArray(sess.items)) loadedItems = sess.items;
      }
    } catch {}
  }

  // Fallback if opened directly without sid
  if (loadedItems.length === 0) {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('nextseller_products_catalog_v1_')) {
          state.uid = k.replace('nextseller_products_catalog_v1_', '');
          const parsed = JSON.parse(localStorage.getItem(k) || '{}');
          if (Array.isArray(parsed.items) && parsed.items.length > 0) {
            loadedItems = parsed.items;
            break;
          }
        }
      }
    } catch {}
  }

  state.rows = loadedItems.map(normalizeRow);
  state.originals.clear();
  for (const row of state.rows) {
    state.originals.set(row.id, JSON.stringify(row));
  }

  syncFieldCheckboxes();
  renderTable();
  updateDirtyCounters();

  // Gently hydrate missing Shopee descriptions/attributes/models in background
  hydrateMissingShopeeDetails();
}

async function hydrateMissingShopeeDetails() {
  const base = getEffectiveWorkerUrl();
  if (!base) return;
  const need = state.rows.filter((r) => r.marketplace === 'Shopee' && r.item_id && /^\d+$/.test(r.shop_id) && (!r.description || (r.has_model && r.models.length === 0)));
  if (need.length === 0) return;
  let updated = 0;
  for (let i = 0; i < need.length && i < 15; i += 3) {
    const batch = need.slice(i, i + 3);
    await Promise.all(batch.map(async (row) => {
      try {
        const resp = await fetch(`${base}/api/shopee/products/detail?shop_id=${encodeURIComponent(row.shop_id)}&item_id=${encodeURIComponent(row.item_id)}`);
        const d = await resp.json().catch(() => ({}));
        if (!d?.ok || !d.item) return;
        const origSnap = JSON.parse(state.originals.get(row.id) || '{}');
        if (!row.description && d.item.description) {
          row.description = String(d.item.description).trim();
          origSnap.description = row.description;
          updated++;
        }
        if (row.models.length === 0 && Array.isArray(d.item.models) && d.item.models.length > 0) {
          row.models = d.item.models;
          origSnap.models = d.item.models;
          updated++;
        }
        if (row.attribute_list.length === 0 && Array.isArray(d.item.attribute_list) && d.item.attribute_list.length > 0) {
          row.attribute_list = d.item.attribute_list.map((a) => ({
            attribute_id: a.attribute_id || 0,
            attribute_name: a.attribute_name || a.original_attribute_name || '',
            attribute_value: a.attribute_value_list?.[0]?.original_value_name || ''
          })).filter((a) => a.attribute_name);
          origSnap.attribute_list = row.attribute_list;
          updated++;
        }
        state.originals.set(row.id, JSON.stringify(origSnap));
      } catch {}
    }));
  }
  if (updated > 0) renderTable();
}

function syncFieldCheckboxes() {
  document.querySelectorAll('[data-col]').forEach((cb) => {
    cb.checked = state.activeCols.has(cb.dataset.col);
  });
  for (const [grp, cols] of Object.entries(COL_GROUPS)) {
    const grpCb = document.querySelector(`[data-group="${grp}"]`);
    if (grpCb) grpCb.checked = cols.every((c) => state.activeCols.has(c));
  }
  const allCols = [...COL_GROUPS.basic, ...COL_GROUPS.variant, ...COL_GROUPS.logistics];
  const allCb = document.getElementById('beColAll');
  if (allCb) allCb.checked = allCols.every((c) => state.activeCols.has(c));
}

function hasAnyVariantCol() {
  return COL_GROUPS.variant.some((c) => state.activeCols.has(c));
}

function renderTable() {
  const thead = document.getElementById('beThead');
  const tbody = document.getElementById('beTbody');
  const scrollWrap = document.getElementById('beTableScroll');
  const emptyEl = document.getElementById('beEmptyState');
  if (!thead || !tbody) return;

  if (state.rows.length === 0) {
    scrollWrap.hidden = true;
    emptyEl.hidden = false;
    return;
  }
  scrollWrap.hidden = false;
  emptyEl.hidden = true;

  const show = (c) => state.activeCols.has(c);
  const showVariations = hasAnyVariantCol();

  const cols = [
    { key: 'image', title: 'Image', req: true, cls: 'col-sticky-img', bulk: ['pencil'] },
    { key: 'name', title: 'Product Name', req: true, cls: 'col-sticky-name', bulk: ['pencil'] },
    ...(show('category') ? [{ key: 'category', title: 'Category', width: '190px', bulk: ['pencil'] }] : []),
    ...(show('attribute') ? [{ key: 'attribute', title: 'Attribute', width: '130px', bulk: ['pencil'] }] : []),
    ...(show('description') ? [{ key: 'description', title: 'Description', req: true, width: '140px', bulk: ['pencil', 'trash'] }] : []),
    ...(show('parentSku') ? [{ key: 'parentSku', title: 'Parent SKU', width: '150px', bulk: ['pencil'] }] : []),
    ...(showVariations ? [{ key: 'variations', title: 'Variations', width: '150px', bulk: [] }] : []),
    ...(show('sku') ? [{ key: 'sku', title: 'SKU', width: '165px', bulk: ['pencil'] }] : []),
    ...(show('price') ? [{ key: 'price', title: 'Price', req: true, width: '175px', bulk: ['pencil', 'round'] }] : []),
    ...(show('stock') ? [{ key: 'stock', title: 'Stock', req: true, width: '115px', bulk: ['pencil'] }] : []),
    ...(show('parcelSize') ? [{ key: 'parcelSize', title: 'Parcel Size (cm)', width: '160px', bulk: ['pencil'] }] : []),
    ...(show('weight') ? [{ key: 'weight', title: 'Weight (kg)', req: true, width: '125px', bulk: ['pencil'] }] : []),
    ...(show('shippingFee') ? [{ key: 'shippingFee', title: 'Shipping Fee', req: true, width: '120px', bulk: [] }] : []),
    ...(show('preOrder') ? [{ key: 'preOrder', title: 'Pre-order', width: '125px', bulk: ['pencil'] }] : []),
    ...(show('minQty') ? [{ key: 'minQty', title: 'Min Purchase Qty', width: '125px', bulk: ['pencil'] }] : []),
    ...(show('maxQty') ? [{ key: 'maxQty', title: 'Max Purchase Qty', width: '125px', bulk: ['pencil'] }] : []),
    ...(show('wholesale') ? [{ key: 'wholesale', title: 'Wholesale Price', width: '135px', bulk: ['pencil', 'trash'] }] : []),
    ...(show('status') ? [{ key: 'status', title: 'Status', width: '120px', bulk: ['pencil'] }] : []),
    { key: 'operation', title: 'Operation', width: '80px', bulk: [] }
  ];

  const titleRow = cols.map((c) => {
    const style = c.width ? `style="min-width:${c.width};"` : '';
    return `<th class="${c.cls || ''}" ${style}>${esc(c.title)}${c.req ? '<span class="be-req">*</span>' : ''}</th>`;
  }).join('');

  const bulkRow = cols.map((c) => {
    const tools = (c.bulk || []).map((t) => {
      if (t === 'pencil') {
        return `<button type="button" class="be-pencil-btn" data-bulk-pencil="${c.key}" title="Bulk Edit ${esc(c.title)}">${PENCIL_SVG}</button>`;
      }
      if (t === 'trash') {
        return `<button type="button" class="be-pencil-btn danger" data-bulk-clear="${c.key}" title="Kosongkan semua ${esc(c.title)}">${TRASH_SVG}</button>`;
      }
      if (t === 'round') {
        return `<select class="be-mini-select" id="beRoundAllSel" title="Bulatkan semua harga">
          <option value="">Round ▾</option>
          <option value="100">Ke 100</option>
          <option value="500">Ke 500</option>
          <option value="1000">Ke 1.000</option>
        </select>`;
      }
      return '';
    }).join('');
    return `<th class="${c.cls || ''}"><div class="be-bulk-tools">${tools}</div></th>`;
  }).join('');

  thead.innerHTML = `<tr class="be-head-titles">${titleRow}</tr><tr class="be-head-bulk">${bulkRow}</tr>`;

  tbody.innerHTML = state.rows.map((row) => {
    const thumb = row.image_url_list[0] || PLACEHOLDER_SVG;
    const imgCount = row.image_url_list.length;
    const hasModels = row.models.length > 0;

    const cells = cols.map((c) => {
      const dirtyCls = isDirty(row.id, c.key) ? ' be-dirty' : '';
      switch (c.key) {
        case 'image':
          return `<td class="col-sticky-img${dirtyCls}">
            <div class="be-thumb-wrap" data-cell-modal="image" data-row-id="${esc(row.id)}" title="Klik untuk kelola gambar">
              <img src="${esc(thumb)}" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.onerror=null;this.src='${PLACEHOLDER_SVG}'" />
              <div class="be-thumb-overlay">${PENCIL_SVG}<span>(${imgCount})</span></div>
            </div>
          </td>`;

        case 'name':
          return `<td class="col-sticky-name${dirtyCls}">
            <textarea class="be-cell-textarea" rows="2" data-field="name" data-row-id="${esc(row.id)}" placeholder="Nama produk">${esc(row.name)}</textarea>
            <div class="be-store-tag">${esc(row.shop_name)} | ${esc(row.marketplace)}</div>
          </td>`;

        case 'category':
          return `<td class="${dirtyCls}">
            <input type="text" class="be-cell-input" data-field="category_name" data-row-id="${esc(row.id)}" list="beCategoryDatalist" value="${esc(row.category_name || (row.category_id ? `#${row.category_id}` : ''))}" placeholder="+ Pilih kategori" />
            ${row.category_id ? `<div class="be-muted be-mono">ID: ${esc(row.category_id)}</div>` : ''}
          </td>`;

        case 'attribute':
          return `<td class="${dirtyCls}">
            <button type="button" class="be-link-btn" data-cell-modal="attribute" data-row-id="${esc(row.id)}">
              ${row.attribute_list.length > 0 ? `${row.attribute_list.length} atribut` : '+ Add'}
            </button>
          </td>`;

        case 'description':
          return `<td class="${dirtyCls}">
            <button type="button" class="be-link-btn" data-cell-modal="description" data-row-id="${esc(row.id)}" title="${esc((row.description || '').slice(0, 140))}">Details</button>
            <div class="be-muted">${row.description ? `${row.description.length} kar` : 'Kosong'}</div>
          </td>`;

        case 'parentSku':
          return `<td class="${dirtyCls}">
            <input type="text" class="be-cell-input be-mono" data-field="item_sku" data-row-id="${esc(row.id)}" value="${esc(row.item_sku)}" placeholder="+ Add" />
          </td>`;

        case 'variations':
          if (!hasModels) return `<td><span class="be-muted">--</span></td>`;
          return `<td><div class="be-var-stack">${row.models.map((m) => `<div class="be-var-line">${esc(m.model_name || '-')}</div>`).join('')}</div></td>`;

        case 'sku':
          if (!hasModels) return `<td class="${dirtyCls}"><span class="be-muted">--</span></td>`;
          return `<td class="${dirtyCls}"><div class="be-var-stack">${row.models.map((m, i) => `
            <div class="be-var-line"><input type="text" class="be-cell-input be-mono" data-var-field="model_sku" data-var-idx="${i}" data-row-id="${esc(row.id)}" value="${esc(m.model_sku || '')}" placeholder="SKU variasi" /></div>
          `).join('')}</div></td>`;

        case 'price':
          if (!hasModels) {
            return `<td class="${dirtyCls}"><div class="be-price-wrap"><span class="be-currency">IDR</span><input type="number" class="be-cell-input be-num" min="0" step="100" data-field="price" data-row-id="${esc(row.id)}" value="${Number(row.original_price || row.price || 0)}" /></div></td>`;
          }
          return `<td class="${dirtyCls}"><div class="be-var-stack">${row.models.map((m, i) => `
            <div class="be-var-line"><div class="be-price-wrap"><span class="be-currency">IDR</span><input type="number" class="be-cell-input be-num" min="0" step="100" data-var-field="price" data-var-idx="${i}" data-row-id="${esc(row.id)}" value="${Number(m.original_price || m.price || 0)}" /></div></div>
          `).join('')}</div></td>`;

        case 'stock':
          if (!hasModels) {
            return `<td class="${dirtyCls}"><input type="number" class="be-cell-input be-num" min="0" step="1" data-field="stock" data-row-id="${esc(row.id)}" value="${Number(row.stock || 0)}" /></td>`;
          }
          return `<td class="${dirtyCls}"><div class="be-var-stack">${row.models.map((m, i) => `
            <div class="be-var-line"><input type="number" class="be-cell-input be-num" min="0" step="1" data-var-field="stock" data-var-idx="${i}" data-row-id="${esc(row.id)}" value="${Number(m.stock || 0)}" /></div>
          `).join('')}</div></td>`;

        case 'parcelSize': {
          const d = row.dimension || {};
          const hasDim = d.package_length > 0 || d.package_width > 0 || d.package_height > 0;
          return `<td class="${dirtyCls}">
            <button type="button" class="be-link-btn be-mono" data-cell-modal="parcelSize" data-row-id="${esc(row.id)}">
              ${hasDim ? `${d.package_length}×${d.package_width}×${d.package_height}` : '+ Add'}
            </button>
          </td>`;
        }

        case 'weight': {
          const kg = (Number(row.weight || 0) / 1000).toFixed(3);
          return `<td class="${dirtyCls}"><input type="number" class="be-cell-input be-num" min="0.001" step="0.01" data-field="weight_kg" data-row-id="${esc(row.id)}" value="${kg}" /></td>`;
        }

        case 'shippingFee': {
          const cCount = (row.logistic_info || []).filter((l) => l.enabled !== false).length;
          return `<td>
            <div class="be-muted">${cCount > 0 ? `${cCount} options` : 'Default'}</div>
            <button type="button" class="be-link-btn" data-cell-modal="parcelSize" data-row-id="${esc(row.id)}" style="font-size:11.5px;">Edit</button>
          </td>`;
        }

        case 'preOrder':
          return `<td class="${dirtyCls}">
            <button type="button" class="be-link-btn" data-cell-modal="preOrder" data-row-id="${esc(row.id)}">
              ${row.pre_order?.is_pre_order ? `Ya (${row.pre_order.days_to_ship}h)` : 'No'}
            </button>
          </td>`;

        case 'minQty':
          return `<td class="${dirtyCls}"><input type="number" class="be-cell-input be-num" min="0" step="1" data-field="min_purchase_qty" data-row-id="${esc(row.id)}" value="${row.min_purchase_qty || ''}" placeholder="--" /></td>`;

        case 'maxQty':
          return `<td class="${dirtyCls}"><input type="number" class="be-cell-input be-num" min="0" step="1" data-field="max_purchase_qty" data-row-id="${esc(row.id)}" value="${row.max_purchase_qty || ''}" placeholder="--" /></td>`;

        case 'wholesale':
          return `<td class="${dirtyCls}">
            <button type="button" class="be-link-btn" data-cell-modal="wholesale" data-row-id="${esc(row.id)}">
              ${row.wholesale.length > 0 ? `${row.wholesale.length} tier` : '+ Add'}
            </button>
          </td>`;

        case 'status':
          return `<td class="${dirtyCls}">
            <select class="be-cell-select" data-field="status" data-row-id="${esc(row.id)}">
              <option value="NORMAL" ${row.status === 'NORMAL' ? 'selected' : ''}>Aktif</option>
              <option value="UNLIST" ${row.status === 'UNLIST' ? 'selected' : ''}>Unlist</option>
              <option value="DRAFT" ${row.status === 'DRAFT' ? 'selected' : ''}>Draft</option>
            </select>
          </td>`;

        case 'operation':
          return `<td style="text-align:center;">
            <button type="button" class="be-pencil-btn danger" data-remove-row="${esc(row.id)}" title="Keluarkan produk dari sesi edit ini">${TRASH_SVG}</button>
          </td>`;

        default:
          return '<td>--</td>';
      }
    }).join('');

    return `<tr data-row-tr="${esc(row.id)}">${cells}</tr>`;
  }).join('');
}

// --- Anchored Column Bulk Edit Popover (Pencil Icon) ---
function openBulkPopover(colKey, anchorEl) {
  state.activePopoverCol = colKey;
  const pop = document.getElementById('beBulkPopover');
  const titleEl = document.getElementById('bePopoverTitle');
  const bodyEl = document.getElementById('bePopoverBody');
  const labels = {
    image: 'Bulk Edit Gambar (Semua Baris)',
    name: 'Bulk Edit Product Name',
    category: 'Bulk Edit Category',
    attribute: 'Bulk Edit Attribute',
    description: 'Bulk Edit Description',
    parentSku: 'Bulk Edit Parent SKU',
    sku: 'Bulk Edit SKU Variasi',
    price: 'Bulk Edit Price',
    stock: 'Bulk Edit Stock',
    parcelSize: 'Bulk Edit Parcel Size (cm)',
    weight: 'Bulk Edit Weight (kg)',
    preOrder: 'Bulk Edit Pre-order',
    minQty: 'Bulk Edit Min Purchase Qty',
    maxQty: 'Bulk Edit Max Purchase Qty',
    wholesale: 'Bulk Edit Wholesale Price',
    status: 'Bulk Edit Status Produk'
  };
  titleEl.textContent = labels[colKey] || 'Bulk Edit';

  if (colKey === 'image') {
    bodyEl.innerHTML = `
      <select class="be-form-select" id="bpImgMode">
        <option value="append">Tambah ke akhir daftar gambar</option>
        <option value="prepend">Tambah sebagai sampul utama</option>
        <option value="replace">Ganti semua gambar</option>
        <option value="clear">Kosongkan semua gambar</option>
      </select>
      <textarea class="be-form-textarea" id="bpImgUrls" rows="3" placeholder="Masukkan URL gambar (pisahkan baris baru atau koma)"></textarea>
    `;
  } else if (colKey === 'name' || colKey === 'parentSku' || colKey === 'sku') {
    bodyEl.innerHTML = `
      <select class="be-form-select" id="bpTextMode">
        <option value="prefix">Tambah Awalan (Prefix)</option>
        <option value="suffix">Tambah Akhiran (Suffix)</option>
        <option value="replace">Cari &amp; Ganti Teks</option>
        <option value="set">Ganti Semua Nilai</option>
      </select>
      <input type="text" class="be-form-input" id="bpTextVal1" placeholder="Teks / Kata dicari" />
      <input type="text" class="be-form-input" id="bpTextVal2" placeholder="Pengganti (khusus mode Cari &amp; Ganti)" />
    `;
  } else if (colKey === 'description') {
    bodyEl.innerHTML = `
      <select class="be-form-select" id="bpDescMode">
        <option value="append">Tambah di Bawah</option>
        <option value="prepend">Tambah di Atas</option>
        <option value="replace">Cari &amp; Ganti Teks</option>
        <option value="set">Ganti Semua Deskripsi</option>
      </select>
      <textarea class="be-form-textarea" id="bpDescVal1" rows="3" placeholder="Teks deskripsi / kata dicari"></textarea>
      <textarea class="be-form-textarea" id="bpDescVal2" rows="2" placeholder="Teks pengganti (mode Cari &amp; Ganti)"></textarea>
    `;
  } else if (colKey === 'category') {
    bodyEl.innerHTML = `
      <label class="be-form-label">ID Kategori</label>
      <input type="text" class="be-form-input" id="bpCatId" placeholder="Contoh: 100123" />
      <label class="be-form-label">Nama Kategori</label>
      <input type="text" class="be-form-input" id="bpCatName" list="beCategoryDatalist" placeholder="Cari / ketik nama kategori" />
    `;
  } else if (colKey === 'attribute') {
    bodyEl.innerHTML = `
      <select class="be-form-select" id="bpAttrMode">
        <option value="upsert">Tambah / Update Atribut</option>
        <option value="remove">Hapus Atribut by Nama</option>
        <option value="replace">Ganti Semua Atribut</option>
      </select>
      <input type="text" class="be-form-input" id="bpAttrName" placeholder="Nama atribut (cth: Aroma)" />
      <input type="text" class="be-form-input" id="bpAttrVal" placeholder="Nilai atribut (cth: Woody)" />
    `;
  } else if (colKey === 'price') {
    bodyEl.innerHTML = `
      <select class="be-form-select" id="bpPriceMode">
        <option value="set">Set Harga Tetap (IDR)</option>
        <option value="add_pct">Naikkan Persentase (+%)</option>
        <option value="sub_pct">Turunkan Persentase (-%)</option>
        <option value="add_amt">Tambah Nominal (+Rp)</option>
        <option value="sub_amt">Kurangi Nominal (-Rp)</option>
      </select>
      <input type="number" class="be-form-input be-num" id="bpPriceVal" min="0" step="1" placeholder="Nilai" />
      <select class="be-form-select" id="bpPriceRound">
        <option value="1">Tanpa pembulatan</option>
        <option value="100">Bulatkan ke 100</option>
        <option value="500">Bulatkan ke 500</option>
        <option value="1000">Bulatkan ke 1.000</option>
      </select>
    `;
  } else if (colKey === 'stock') {
    bodyEl.innerHTML = `
      <select class="be-form-select" id="bpStockMode">
        <option value="set">Set Stok Tetap</option>
        <option value="add">Tambah Stok (+)</option>
        <option value="sub">Kurangi Stok (-)</option>
      </select>
      <input type="number" class="be-form-input be-num" id="bpStockVal" min="0" step="1" placeholder="Jumlah stok" />
    `;
  } else if (colKey === 'parcelSize') {
    bodyEl.innerHTML = `
      <div class="be-form-row">
        <div><label class="be-form-label">Panjang (cm)</label><input type="number" class="be-form-input be-num" id="bpLen" min="1" value="10" /></div>
        <div><label class="be-form-label">Lebar (cm)</label><input type="number" class="be-form-input be-num" id="bpWid" min="1" value="10" /></div>
        <div><label class="be-form-label">Tinggi (cm)</label><input type="number" class="be-form-input be-num" id="bpHei" min="1" value="10" /></div>
      </div>
    `;
  } else if (colKey === 'weight') {
    bodyEl.innerHTML = `
      <label class="be-form-label">Berat untuk semua produk (kg)</label>
      <input type="number" class="be-form-input be-num" id="bpWeightKg" min="0.01" step="0.01" value="0.300" />
    `;
  } else if (colKey === 'preOrder') {
    bodyEl.innerHTML = `
      <select class="be-form-select" id="bpPoMode">
        <option value="off">Nonaktifkan Pre-order (No)</option>
        <option value="on">Aktifkan Pre-order (Yes)</option>
      </select>
      <label class="be-form-label">Lama pengemasan (hari, 3–30)</label>
      <input type="number" class="be-form-input be-num" id="bpPoDays" min="3" max="30" value="7" />
    `;
  } else if (colKey === 'minQty' || colKey === 'maxQty') {
    bodyEl.innerHTML = `
      <label class="be-form-label">${colKey === 'minQty' ? 'Minimal Pembelian' : 'Maksimal Pembelian'} (0 = kosongkan)</label>
      <input type="number" class="be-form-input be-num" id="bpQtyVal" min="0" step="1" value="1" />
    `;
  } else if (colKey === 'wholesale') {
    bodyEl.innerHTML = `
      <div class="be-form-row">
        <div><label class="be-form-label">Min Qty</label><input type="number" class="be-form-input be-num" id="bpWsMin" min="2" value="5" /></div>
        <div><label class="be-form-label">Max Qty</label><input type="number" class="be-form-input be-num" id="bpWsMax" min="2" value="20" /></div>
      </div>
      <label class="be-form-label">Harga Grosir (IDR)</label>
      <input type="number" class="be-form-input be-num" id="bpWsPrice" min="100" step="100" placeholder="Contoh: 100000" />
    `;
  } else if (colKey === 'status') {
    bodyEl.innerHTML = `
      <select class="be-form-select" id="bpStatusVal">
        <option value="NORMAL">Aktif / Normal</option>
        <option value="UNLIST">Diarsipkan (Unlist)</option>
        <option value="DRAFT">Draft / Lokal</option>
      </select>
    `;
  }

  pop.hidden = false;
  const rect = anchorEl.getBoundingClientRect();
  const popW = pop.offsetWidth || 340;
  let left = rect.left;
  if (left + popW > window.innerWidth - 12) left = Math.max(12, window.innerWidth - popW - 12);
  const top = Math.min(window.innerHeight - 260, rect.bottom + 6);
  pop.style.left = `${Math.max(12, left)}px`;
  pop.style.top = `${Math.max(60, top)}px`;
}

function closeBulkPopover() {
  document.getElementById('beBulkPopover').hidden = true;
  state.activePopoverCol = '';
}

function applyBulkPopover() {
  const col = state.activePopoverCol;
  if (!col) return;

  const txText = (cur, mode, v1, v2) => {
    const s = String(cur || '');
    if (mode === 'prefix') return `${v1}${s}`;
    if (mode === 'suffix') return `${s}${v1}`;
    if (mode === 'replace' && v1) return s.split(v1).join(v2);
    if (mode === 'set') return v1;
    return s;
  };

  for (const row of state.rows) {
    if (col === 'image') {
      const mode = document.getElementById('bpImgMode').value;
      const urls = String(document.getElementById('bpImgUrls').value || '')
        .split(/[\n,]+/).map((s) => s.trim()).filter((s) => /^https?:\/\//i.test(s) || /^data:image\//i.test(s));
      if (mode === 'clear') { row.image_url_list = []; row.image_id_list = []; }
      else if (mode === 'replace') { row.image_url_list = urls.slice(0, 9); row.image_id_list = []; }
      else if (mode === 'prepend') row.image_url_list = [...urls, ...row.image_url_list].slice(0, 9);
      else if (mode === 'append') row.image_url_list = [...row.image_url_list, ...urls].slice(0, 9);
      row.image_url = row.image_url_list[0] || '';
      markDirty(row.id, 'image');
    } else if (col === 'name') {
      const m = document.getElementById('bpTextMode').value;
      const v1 = document.getElementById('bpTextVal1').value;
      const v2 = document.getElementById('bpTextVal2').value;
      row.name = txText(row.name, m, v1, v2).trim().slice(0, 200);
      markDirty(row.id, 'name');
    } else if (col === 'parentSku') {
      const m = document.getElementById('bpTextMode').value;
      const v1 = document.getElementById('bpTextVal1').value;
      const v2 = document.getElementById('bpTextVal2').value;
      row.item_sku = txText(row.item_sku, m, v1, v2).trim();
      markDirty(row.id, 'parentSku');
    } else if (col === 'sku') {
      if (row.models.length === 0) continue;
      const m = document.getElementById('bpTextMode').value;
      const v1 = document.getElementById('bpTextVal1').value;
      const v2 = document.getElementById('bpTextVal2').value;
      row.models.forEach((mod) => { mod.model_sku = txText(mod.model_sku, m, v1, v2).trim(); });
      markDirty(row.id, 'sku');
    } else if (col === 'description') {
      const m = document.getElementById('bpDescMode').value;
      const v1 = document.getElementById('bpDescVal1').value;
      const v2 = document.getElementById('bpDescVal2').value;
      if (m === 'append') row.description = row.description ? `${row.description}\n\n${v1}` : v1;
      else if (m === 'prepend') row.description = row.description ? `${v1}\n\n${row.description}` : v1;
      else if (m === 'replace' && v1) row.description = row.description.split(v1).join(v2);
      else if (m === 'set') row.description = v1;
      markDirty(row.id, 'description');
    } else if (col === 'category') {
      const cid = String(document.getElementById('bpCatId').value || '').trim();
      const cname = String(document.getElementById('bpCatName').value || '').trim();
      if (cid) row.category_id = cid;
      if (cname) row.category_name = cname;
      markDirty(row.id, 'category');
    } else if (col === 'attribute') {
      const mode = document.getElementById('bpAttrMode').value;
      const aName = String(document.getElementById('bpAttrName').value || '').trim();
      const aVal = String(document.getElementById('bpAttrVal').value || '').trim();
      if (!aName) continue;
      if (mode === 'replace') row.attribute_list = [{ attribute_id: 0, attribute_name: aName, attribute_value: aVal }];
      else if (mode === 'remove') row.attribute_list = row.attribute_list.filter((a) => String(a.attribute_name || '').toLowerCase() !== aName.toLowerCase());
      else {
        const idx = row.attribute_list.findIndex((a) => String(a.attribute_name || '').toLowerCase() === aName.toLowerCase());
        if (idx >= 0) row.attribute_list[idx].attribute_value = aVal;
        else row.attribute_list.push({ attribute_id: 0, attribute_name: aName, attribute_value: aVal });
      }
      markDirty(row.id, 'attribute');
    } else if (col === 'price') {
      const mode = document.getElementById('bpPriceMode').value;
      const val = Number(document.getElementById('bpPriceVal').value || 0);
      const rTo = Math.max(1, Number(document.getElementById('bpPriceRound').value || 1));
      const calc = (cur) => {
        const p = Number(cur || 0);
        let n = p;
        if (mode === 'set') n = val;
        else if (mode === 'add_pct') n = p * (1 + val / 100);
        else if (mode === 'sub_pct') n = p * (1 - val / 100);
        else if (mode === 'add_amt') n = p + val;
        else if (mode === 'sub_amt') n = p - val;
        return Math.max(0, Math.round(n / rTo) * rTo);
      };
      if (row.models.length > 0) {
        row.models.forEach((mod) => {
          const np = calc(mod.original_price || mod.price);
          mod.price = np; mod.original_price = np;
        });
        row.price = Math.min(...row.models.map((m) => m.price));
        row.original_price = Math.max(...row.models.map((m) => m.original_price));
      } else {
        const np = calc(row.original_price || row.price);
        row.price = np; row.original_price = np;
      }
      markDirty(row.id, 'price');
    } else if (col === 'stock') {
      const mode = document.getElementById('bpStockMode').value;
      const val = Math.max(0, Math.floor(Number(document.getElementById('bpStockVal').value || 0)));
      const calc = (cur) => mode === 'add' ? Math.max(0, Number(cur || 0) + val) : (mode === 'sub' ? Math.max(0, Number(cur || 0) - val) : val);
      if (row.models.length > 0) {
        row.models.forEach((mod) => { mod.stock = calc(mod.stock); });
        row.stock = row.models.reduce((s, m) => s + m.stock, 0);
      } else {
        row.stock = calc(row.stock);
      }
      markDirty(row.id, 'stock');
    } else if (col === 'parcelSize') {
      row.dimension = {
        package_length: Math.max(1, Number(document.getElementById('bpLen').value || 10)),
        package_width: Math.max(1, Number(document.getElementById('bpWid').value || 10)),
        package_height: Math.max(1, Number(document.getElementById('bpHei').value || 10))
      };
      markDirty(row.id, 'parcelSize');
    } else if (col === 'weight') {
      const kg = Math.max(0.01, Number(document.getElementById('bpWeightKg').value || 0.1));
      row.weight = Math.round(kg * 1000);
      markDirty(row.id, 'weight');
    } else if (col === 'preOrder') {
      const on = document.getElementById('bpPoMode').value === 'on';
      row.pre_order = { is_pre_order: on, days_to_ship: on ? Math.max(3, Math.min(30, Number(document.getElementById('bpPoDays').value || 7))) : 2 };
      markDirty(row.id, 'preOrder');
    } else if (col === 'minQty') {
      row.min_purchase_qty = Math.max(0, Math.floor(Number(document.getElementById('bpQtyVal').value || 0)));
      markDirty(row.id, 'minQty');
    } else if (col === 'maxQty') {
      row.max_purchase_qty = Math.max(0, Math.floor(Number(document.getElementById('bpQtyVal').value || 0)));
      markDirty(row.id, 'maxQty');
    } else if (col === 'wholesale') {
      const min = Math.max(2, Math.floor(Number(document.getElementById('bpWsMin').value || 2)));
      const max = Math.max(min, Math.floor(Number(document.getElementById('bpWsMax').value || min + 10)));
      const unit_price = Math.max(100, Number(document.getElementById('bpWsPrice').value || 0));
      if (unit_price > 0) {
        row.wholesale = [{ min_count: min, max_count: max, unit_price }];
        markDirty(row.id, 'wholesale');
      }
    } else if (col === 'status') {
      row.status = document.getElementById('bpStatusVal').value;
      markDirty(row.id, 'status');
    }
  }

  closeBulkPopover();
  renderTable();
  showToast(`Bulk edit diterapkan ke ${state.rows.length} produk.`);
}

// --- Single-Row Detail Modal (Image / Description / Attribute / Parcel Size / Pre-order / Wholesale) ---
function openCellModal(type, rowId) {
  const row = state.rows.find((r) => r.id === rowId);
  if (!row) return;
  state.modalContext = { type, rowId, tempImages: [...row.image_url_list], tempAttrs: row.attribute_list.map((a) => ({ ...a })), tempWs: row.wholesale.map((w) => ({ ...w })) };
  const titleEl = document.getElementById('beCellModalTitle');
  const bodyEl = document.getElementById('beCellModalBody');

  if (type === 'image') {
    titleEl.textContent = `Kelola Gambar — ${row.name.slice(0, 42)}`;
    const renderImgBody = () => {
      bodyEl.innerHTML = `
        <div class="be-form-row">
          <input type="url" class="be-form-input" id="cmImgUrl" placeholder="Tempel URL gambar (https://...)" />
          <button type="button" class="be-btn be-btn-secondary be-btn-sm" id="cmAddImgBtn">Tambah</button>
          <label class="be-btn be-btn-secondary be-btn-sm" style="cursor:pointer;">Upload<input type="file" id="cmImgFile" accept="image/*" multiple hidden /></label>
        </div>
        <div class="be-img-grid" id="cmImgGrid">
          ${state.modalContext.tempImages.map((u, idx) => `
            <div class="be-img-tile">
              <img src="${esc(u)}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${PLACEHOLDER_SVG}'" />
              <div class="be-img-tile-bar">
                <button type="button" data-cm-left="${idx}" ${idx === 0 ? 'disabled' : ''}>‹</button>
                <button type="button" data-cm-right="${idx}" ${idx === state.modalContext.tempImages.length - 1 ? 'disabled' : ''}>›</button>
                <button type="button" data-cm-del="${idx}" style="color:#dc2626;">×</button>
              </div>
            </div>
          `).join('') || '<div class="be-muted" style="grid-column:1/-1;text-align:center;padding:18px;">Belum ada gambar</div>'}
        </div>
      `;
      document.getElementById('cmAddImgBtn')?.addEventListener('click', () => {
        const u = String(document.getElementById('cmImgUrl').value || '').trim();
        if (!/^https?:\/\//i.test(u)) return showToast('Masukkan URL http/https valid.');
        if (state.modalContext.tempImages.length >= 9) return showToast('Maksimal 9 gambar.');
        state.modalContext.tempImages.push(u);
        renderImgBody();
      });
      document.getElementById('cmImgFile')?.addEventListener('change', (e) => {
        for (const f of Array.from(e.target.files || [])) {
          if (state.modalContext.tempImages.length >= 9) break;
          const r = new FileReader();
          r.onload = () => { state.modalContext.tempImages.push(String(r.result || '')); renderImgBody(); };
          r.readAsDataURL(f);
        }
      });
      document.getElementById('cmImgGrid')?.addEventListener('click', (e) => {
        const l = e.target.closest('[data-cm-left]');
        if (l) { const i = Number(l.dataset.cmLeft); if (i > 0) { const arr = state.modalContext.tempImages; [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]]; renderImgBody(); } return; }
        const ri = e.target.closest('[data-cm-right]');
        if (ri) { const i = Number(ri.dataset.cmRight); const arr = state.modalContext.tempImages; if (i < arr.length - 1) { [arr[i], arr[i + 1]] = [arr[i + 1], arr[i]]; renderImgBody(); } return; }
        const d = e.target.closest('[data-cm-del]');
        if (d) { state.modalContext.tempImages.splice(Number(d.dataset.cmDel), 1); renderImgBody(); }
      });
    };
    renderImgBody();
  } else if (type === 'description') {
    titleEl.textContent = `Deskripsi — ${row.name.slice(0, 42)}`;
    bodyEl.innerHTML = `<textarea class="be-form-textarea" id="cmDesc" rows="10" placeholder="Tuliskan deskripsi lengkap produk">${esc(row.description)}</textarea>`;
  } else if (type === 'attribute') {
    titleEl.textContent = `Atribut — ${row.name.slice(0, 42)}`;
    const renderAttrBody = () => {
      bodyEl.innerHTML = `
        <button type="button" class="be-btn be-btn-secondary be-btn-sm" id="cmAddAttrBtn" style="align-self:flex-start;">+ Tambah Atribut</button>
        <div id="cmAttrList" style="display:flex;flex-direction:column;gap:6px;">
          ${state.modalContext.tempAttrs.map((a, i) => `
            <div class="be-form-row">
              <input type="text" class="be-form-input" data-cm-aname="${i}" value="${esc(a.attribute_name)}" placeholder="Nama Atribut" />
              <input type="text" class="be-form-input" data-cm-aval="${i}" value="${esc(a.attribute_value)}" placeholder="Nilai Atribut" />
              <button type="button" class="be-pencil-btn danger" data-cm-adel="${i}">${TRASH_SVG}</button>
            </div>
          `).join('') || '<div class="be-muted">Belum ada atribut.</div>'}
        </div>
      `;
      document.getElementById('cmAddAttrBtn')?.addEventListener('click', () => {
        state.modalContext.tempAttrs.push({ attribute_id: 0, attribute_name: '', attribute_value: '' });
        renderAttrBody();
      });
      document.getElementById('cmAttrList')?.addEventListener('input', (e) => {
        if (e.target.dataset.cmAname !== undefined) state.modalContext.tempAttrs[Number(e.target.dataset.cmAname)].attribute_name = e.target.value;
        if (e.target.dataset.cmAval !== undefined) state.modalContext.tempAttrs[Number(e.target.dataset.cmAval)].attribute_value = e.target.value;
      });
      document.getElementById('cmAttrList')?.addEventListener('click', (e) => {
        const d = e.target.closest('[data-cm-adel]');
        if (d) { state.modalContext.tempAttrs.splice(Number(d.dataset.cmAdel), 1); renderAttrBody(); }
      });
    };
    renderAttrBody();
  } else if (type === 'parcelSize') {
    titleEl.textContent = `Ukuran Paket (cm) — ${row.name.slice(0, 40)}`;
    const d = row.dimension || {};
    bodyEl.innerHTML = `
      <div class="be-form-row">
        <div><label class="be-form-label">Panjang (cm)</label><input type="number" class="be-form-input be-num" id="cmLen" min="1" value="${d.package_length || 10}" /></div>
        <div><label class="be-form-label">Lebar (cm)</label><input type="number" class="be-form-input be-num" id="cmWid" min="1" value="${d.package_width || 10}" /></div>
        <div><label class="be-form-label">Tinggi (cm)</label><input type="number" class="be-form-input be-num" id="cmHei" min="1" value="${d.package_height || 10}" /></div>
      </div>
    `;
  } else if (type === 'preOrder') {
    titleEl.textContent = `Pre-order — ${row.name.slice(0, 40)}`;
    bodyEl.innerHTML = `
      <select class="be-form-select" id="cmPoOn">
        <option value="off" ${!row.pre_order?.is_pre_order ? 'selected' : ''}>No (Bukan Pre-order)</option>
        <option value="on" ${row.pre_order?.is_pre_order ? 'selected' : ''}>Yes (Pre-order)</option>
      </select>
      <label class="be-form-label">Hari Pengemasan (3–30 hari)</label>
      <input type="number" class="be-form-input be-num" id="cmPoDays" min="3" max="30" value="${row.pre_order?.days_to_ship || 7}" />
    `;
  } else if (type === 'wholesale') {
    titleEl.textContent = `Harga Grosir — ${row.name.slice(0, 40)}`;
    const first = row.wholesale[0] || { min_count: 5, max_count: 20, unit_price: Math.round((row.price || 10000) * 0.9) };
    bodyEl.innerHTML = `
      <div class="be-form-row">
        <div><label class="be-form-label">Min Qty</label><input type="number" class="be-form-input be-num" id="cmWsMin" min="2" value="${first.min_count}" /></div>
        <div><label class="be-form-label">Max Qty</label><input type="number" class="be-form-input be-num" id="cmWsMax" min="2" value="${first.max_count}" /></div>
      </div>
      <label class="be-form-label">Harga Grosir (IDR) — isi 0 untuk hapus</label>
      <input type="number" class="be-form-input be-num" id="cmWsPrice" min="0" step="100" value="${first.unit_price || 0}" />
    `;
  }

  document.getElementById('beCellModal').hidden = false;
}

function saveCellModal() {
  const ctx = state.modalContext;
  if (!ctx) return;
  const row = state.rows.find((r) => r.id === ctx.rowId);
  if (!row) return;

  if (ctx.type === 'image') {
    row.image_url_list = ctx.tempImages.slice(0, 9);
    row.image_url = row.image_url_list[0] || '';
    row.image_id_list = [];
    markDirty(row.id, 'image');
  } else if (ctx.type === 'description') {
    row.description = String(document.getElementById('cmDesc')?.value || '');
    markDirty(row.id, 'description');
  } else if (ctx.type === 'attribute') {
    row.attribute_list = ctx.tempAttrs.filter((a) => String(a.attribute_name || '').trim());
    markDirty(row.id, 'attribute');
  } else if (ctx.type === 'parcelSize') {
    row.dimension = {
      package_length: Math.max(1, Number(document.getElementById('cmLen')?.value || 10)),
      package_width: Math.max(1, Number(document.getElementById('cmWid')?.value || 10)),
      package_height: Math.max(1, Number(document.getElementById('cmHei')?.value || 10))
    };
    markDirty(row.id, 'parcelSize');
  } else if (ctx.type === 'preOrder') {
    const on = document.getElementById('cmPoOn')?.value === 'on';
    row.pre_order = { is_pre_order: on, days_to_ship: on ? Math.max(3, Math.min(30, Number(document.getElementById('cmPoDays')?.value || 7))) : 2 };
    markDirty(row.id, 'preOrder');
  } else if (ctx.type === 'wholesale') {
    const unit = Number(document.getElementById('cmWsPrice')?.value || 0);
    if (unit <= 0) row.wholesale = [];
    else {
      const min = Math.max(2, Number(document.getElementById('cmWsMin')?.value || 2));
      const max = Math.max(min, Number(document.getElementById('cmWsMax')?.value || min + 10));
      row.wholesale = [{ min_count: min, max_count: max, unit_price: unit }];
    }
    markDirty(row.id, 'wholesale');
  }

  document.getElementById('beCellModal').hidden = true;
  state.modalContext = null;
  renderTable();
}

// --- Save All Modified Rows to Shopee API + R2/KV + localStorage ---
async function saveAllChanges() {
  const dirtyIds = Array.from(state.dirtyMap.keys());
  if (dirtyIds.length === 0) {
    showToast('Belum ada perubahan untuk disimpan.');
    return;
  }

  const pushShopee = Boolean(document.getElementById('bePushShopeeChk')?.checked);
  const base = getEffectiveWorkerUrl();
  const topBtn = document.getElementById('beSaveTopBtn');
  const botBtn = document.getElementById('beSaveBtn');
  if (topBtn) topBtn.disabled = true;
  if (botBtn) botBtn.disabled = true;
  setBanner(`Menyimpan ${dirtyIds.length} produk...`);

  let done = 0;
  let shopeeOk = 0;
  let shopeeFail = 0;
  const targets = dirtyIds.map((id) => state.rows.find((r) => r.id === id)).filter(Boolean);

  for (let i = 0; i < targets.length; i += 3) {
    const batch = targets.slice(i, i + 3);
    await Promise.all(batch.map(async (row) => {
      const fields = state.dirtyMap.get(row.id) || new Set();
      row.update_time = Math.floor(Date.now() / 1000);

      if (pushShopee && base && row.marketplace === 'Shopee' && row.item_id && /^\d+$/.test(row.shop_id)) {
        const changes = {};
        if (fields.has('name')) changes.name = row.name;
        if (fields.has('description')) changes.description = row.description;
        if (fields.has('parentSku')) changes.item_sku = row.item_sku;
        if (fields.has('category') && Number(row.category_id) > 0) changes.category_id = Number(row.category_id);
        if (fields.has('weight') && row.weight > 0) changes.weight = row.weight;
        if (fields.has('parcelSize')) changes.dimension = row.dimension;
        if (fields.has('preOrder')) changes.pre_order = row.pre_order;
        if (fields.has('status') && ['NORMAL', 'UNLIST'].includes(row.status)) changes.status = row.status;
        if (fields.has('sku') && row.models.some((m) => m.model_id)) {
          changes.model_list = row.models.filter((m) => m.model_id).map((m) => ({ model_id: m.model_id, model_sku: m.model_sku || '' }));
        }
        if (fields.has('price')) {
          changes.price_list = row.models.length > 0 && row.models.some((m) => m.model_id)
            ? row.models.filter((m) => m.model_id).map((m) => ({ model_id: m.model_id, original_price: m.original_price || m.price }))
            : [{ model_id: 0, original_price: row.original_price || row.price }];
        }
        if (fields.has('stock')) {
          changes.stock_list = row.models.length > 0 && row.models.some((m) => m.model_id)
            ? row.models.filter((m) => m.model_id).map((m) => ({ model_id: m.model_id, stock: m.stock }))
            : [{ model_id: 0, stock: row.stock }];
        }
        if (Object.keys(changes).length > 0) {
          try {
            const resp = await fetch(`${base}/api/shopee/products/update`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ shop_id: row.shop_id, item_id: Number(row.item_id), changes })
            });
            const res = await resp.json().catch(() => ({}));
            if (res?.ok) shopeeOk++;
            else shopeeFail++;
          } catch {
            shopeeFail++;
          }
        }
      }
      done++;
    }));
    setBanner(`Menyimpan ${done} / ${targets.length} produk...`);
  }

  // Persist into main product catalog localStorage + Worker R2/KV
  const catKey = `nextseller_products_catalog_v1_${state.uid}`;
  let existing = { items: [], deletedIds: [] };
  try {
    const raw = localStorage.getItem(catKey);
    if (raw) existing = JSON.parse(raw);
  } catch {}
  const map = new Map((Array.isArray(existing.items) ? existing.items : []).map((it) => [it.id, it]));
  for (const row of targets) map.set(row.id, row);
  const payload = {
    items: Array.from(map.values()).slice(0, 2000),
    deletedIds: Array.isArray(existing.deletedIds) ? existing.deletedIds : [],
    updatedAt: Date.now()
  };
  try {
    localStorage.setItem(catKey, JSON.stringify(payload));
    localStorage.setItem('nextseller_products_updated_ping', String(Date.now()));
  } catch {}

  if (base) {
    try {
      await fetch(`${base}/api/products/catalog`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: state.uid, ...payload })
      });
    } catch {}
  }

  for (const row of targets) state.originals.set(row.id, JSON.stringify(row));
  state.dirtyMap.clear();
  if (topBtn) topBtn.disabled = false;
  if (botBtn) botBtn.disabled = false;
  renderTable();
  updateDirtyCounters();
  const msg = `Berhasil menyimpan ${done} produk${(shopeeOk || shopeeFail) ? ` · Shopee OK: ${shopeeOk}, Gagal: ${shopeeFail}` : ''}.`;
  setBanner(msg, shopeeFail > 0 ? 'error' : 'success');
  showToast(msg);
}

// --- Event Wiring ---
document.getElementById('beColAll')?.addEventListener('change', (e) => {
  const allCols = [...COL_GROUPS.basic, ...COL_GROUPS.variant, ...COL_GROUPS.logistics];
  if (e.target.checked) allCols.forEach((c) => state.activeCols.add(c));
  else allCols.forEach((c) => state.activeCols.delete(c));
  syncFieldCheckboxes();
  renderTable();
});

document.querySelectorAll('[data-group]').forEach((cb) => {
  cb.addEventListener('change', () => {
    const cols = COL_GROUPS[cb.dataset.group] || [];
    if (cb.checked) cols.forEach((c) => state.activeCols.add(c));
    else cols.forEach((c) => state.activeCols.delete(c));
    syncFieldCheckboxes();
    renderTable();
  });
});

document.querySelectorAll('[data-col]').forEach((cb) => {
  cb.addEventListener('change', () => {
    if (cb.checked) state.activeCols.add(cb.dataset.col);
    else state.activeCols.delete(cb.dataset.col);
    syncFieldCheckboxes();
    renderTable();
  });
});

document.getElementById('beThead')?.addEventListener('click', (e) => {
  const pencil = e.target.closest('[data-bulk-pencil]');
  if (pencil) {
    openBulkPopover(pencil.dataset.bulkPencil, pencil);
    return;
  }
  const clr = e.target.closest('[data-bulk-clear]');
  if (clr) {
    const k = clr.dataset.bulkClear;
    for (const row of state.rows) {
      if (k === 'description') { row.description = ''; markDirty(row.id, 'description'); }
      if (k === 'wholesale') { row.wholesale = []; markDirty(row.id, 'wholesale'); }
    }
    renderTable();
    showToast(`Semua ${k === 'description' ? 'deskripsi' : 'harga grosir'} dikosongkan.`);
  }
});

document.getElementById('beThead')?.addEventListener('change', (e) => {
  if (e.target.id === 'beRoundAllSel' && e.target.value) {
    const rTo = Math.max(1, Number(e.target.value));
    for (const row of state.rows) {
      if (row.models.length > 0) {
        row.models.forEach((m) => {
          const np = Math.round(Number(m.original_price || m.price || 0) / rTo) * rTo;
          m.price = np; m.original_price = np;
        });
        row.price = Math.min(...row.models.map((m) => m.price));
        row.original_price = Math.max(...row.models.map((m) => m.original_price));
      } else {
        const np = Math.round(Number(row.original_price || row.price || 0) / rTo) * rTo;
        row.price = np; row.original_price = np;
      }
      markDirty(row.id, 'price');
    }
    e.target.value = '';
    renderTable();
    showToast(`Semua harga dibulatkan ke kelipatan ${rTo}.`);
  }
});

document.getElementById('beTbody')?.addEventListener('input', (e) => {
  const rowId = e.target.dataset.rowId;
  if (!rowId) return;
  const row = state.rows.find((r) => r.id === rowId);
  if (!row) return;

  if (e.target.dataset.varField) {
    const vf = e.target.dataset.varField;
    const idx = Number(e.target.dataset.varIdx);
    const mod = row.models[idx];
    if (!mod) return;
    if (vf === 'model_sku') { mod.model_sku = e.target.value; markDirty(row.id, 'sku'); }
    else if (vf === 'price') {
      const p = Math.max(0, Number(e.target.value || 0));
      mod.price = p; mod.original_price = p;
      row.price = Math.min(...row.models.map((m) => m.price));
      row.original_price = Math.max(...row.models.map((m) => m.original_price));
      markDirty(row.id, 'price');
    } else if (vf === 'stock') {
      mod.stock = Math.max(0, Math.floor(Number(e.target.value || 0)));
      row.stock = row.models.reduce((s, m) => s + Number(m.stock || 0), 0);
      markDirty(row.id, 'stock');
    }
    e.target.closest('td')?.classList.add('be-dirty');
    return;
  }

  const f = e.target.dataset.field;
  if (!f) return;
  if (f === 'name') { row.name = e.target.value; markDirty(row.id, 'name'); }
  else if (f === 'item_sku') { row.item_sku = e.target.value; markDirty(row.id, 'parentSku'); }
  else if (f === 'category_name') {
    row.category_name = e.target.value;
    const match = state.categories.find((c) => (c.display_category_name || c.original_category_name) === e.target.value);
    if (match) row.category_id = String(match.category_id);
    markDirty(row.id, 'category');
  } else if (f === 'price') {
    const p = Math.max(0, Number(e.target.value || 0));
    row.price = p; row.original_price = p;
    markDirty(row.id, 'price');
  } else if (f === 'stock') {
    row.stock = Math.max(0, Math.floor(Number(e.target.value || 0)));
    markDirty(row.id, 'stock');
  } else if (f === 'weight_kg') {
    row.weight = Math.max(1, Math.round(Number(e.target.value || 0) * 1000));
    markDirty(row.id, 'weight');
  } else if (f === 'min_purchase_qty') {
    row.min_purchase_qty = Math.max(0, Math.floor(Number(e.target.value || 0)));
    markDirty(row.id, 'minQty');
  } else if (f === 'max_purchase_qty') {
    row.max_purchase_qty = Math.max(0, Math.floor(Number(e.target.value || 0)));
    markDirty(row.id, 'maxQty');
  } else if (f === 'status') {
    row.status = e.target.value;
    markDirty(row.id, 'status');
  }
  e.target.closest('td')?.classList.add('be-dirty');
});

document.getElementById('beTbody')?.addEventListener('change', (e) => {
  if (e.target.dataset.field === 'status') {
    const row = state.rows.find((r) => r.id === e.target.dataset.rowId);
    if (row) { row.status = e.target.value; markDirty(row.id, 'status'); e.target.closest('td')?.classList.add('be-dirty'); }
  }
});

document.getElementById('beTbody')?.addEventListener('click', (e) => {
  const modalBtn = e.target.closest('[data-cell-modal]');
  if (modalBtn) { openCellModal(modalBtn.dataset.cellModal, modalBtn.dataset.rowId); return; }
  const remBtn = e.target.closest('[data-remove-row]');
  if (remBtn) {
    const id = remBtn.dataset.removeRow;
    state.rows = state.rows.filter((r) => r.id !== id);
    state.dirtyMap.delete(id);
    renderTable();
    updateDirtyCounters();
  }
});

document.getElementById('bePopoverClose')?.addEventListener('click', closeBulkPopover);
document.getElementById('bePopoverCancel')?.addEventListener('click', closeBulkPopover);
document.getElementById('bePopoverApply')?.addEventListener('click', applyBulkPopover);
document.addEventListener('click', (e) => {
  const pop = document.getElementById('beBulkPopover');
  if (!pop || pop.hidden) return;
  if (pop.contains(e.target) || e.target.closest('[data-bulk-pencil]')) return;
  closeBulkPopover();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeBulkPopover();
    const cm = document.getElementById('beCellModal');
    if (cm && !cm.hidden) cm.hidden = true;
  }
});
if (window.location.pathname.startsWith('/m/')) {
  const backLink = document.getElementById('beBackLink');
  if (backLink) backLink.href = '/m/products';
}

document.getElementById('beCellModalClose')?.addEventListener('click', () => { document.getElementById('beCellModal').hidden = true; });
document.getElementById('beCellModalCancel')?.addEventListener('click', () => { document.getElementById('beCellModal').hidden = true; });
document.getElementById('beCellModalSave')?.addEventListener('click', saveCellModal);

document.getElementById('beSaveTopBtn')?.addEventListener('click', saveAllChanges);
document.getElementById('beSaveBtn')?.addEventListener('click', saveAllChanges);
document.getElementById('beResetBtn')?.addEventListener('click', () => {
  state.rows = state.rows.map((r) => normalizeRow(JSON.parse(state.originals.get(r.id) || JSON.stringify(r))));
  state.dirtyMap.clear();
  renderTable();
  updateDirtyCounters();
  showToast('Semua perubahan dikembalikan ke awal.');
});
document.getElementById('beCloseBtn')?.addEventListener('click', () => {
  if (window.history.length > 1 && !window.opener) window.location.href = '/web/products';
  else window.close();
});

document.getElementById('beLoadCatsBtn')?.addEventListener('click', async () => {
  const base = getEffectiveWorkerUrl();
  if (!base) return showToast('URL Cloudflare Worker belum tersedia.');
  const shopRow = state.rows.find((r) => r.marketplace === 'Shopee' && /^\d+$/.test(r.shop_id));
  try {
    const resp = await fetch(`${base}/api/shopee/categories?shop_id=${encodeURIComponent(shopRow?.shop_id || '')}`);
    const d = await resp.json();
    const cats = Array.isArray(d?.categories) ? d.categories : [];
    state.categories = cats;
    const dl = document.getElementById('beCategoryDatalist');
    if (dl) {
      dl.innerHTML = cats.slice(0, 600).map((c) => `<option value="${esc(c.display_category_name || c.original_category_name)}">${c.category_id}</option>`).join('');
    }
    showToast(cats.length ? `${cats.length} kategori Shopee dimuat.` : (d?.message || 'Kategori kosong.'));
  } catch (err) {
    showToast('Gagal memuat kategori: ' + err.message);
  }
});

initSession();
