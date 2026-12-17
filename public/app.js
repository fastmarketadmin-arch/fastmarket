/* Inventario Fast Market - Core Logic, IndexedDB, Camera & Expiry Engine */
(function () {
  'use strict';

  const DB_NAME = 'fastmarket_db_v1';
  const DB_VERSION = 1;
  const STORE_KV = 'kv';
  const KEY_ITEMS = 'catalog_items_v1';
  const KEY_SETTINGS = 'catalog_settings_v1';

  const state = {
    items: [],
    diasAviso: 15,
    activeTab: 'activos',
    search: '',
    activosFilter: 'all',
    activosSort: 'fefo',
    invFilter: 'all',
    invSort: 'id_asc',
    editingId: null,
    formActivo: true,
    formPhotoData: '',
    duplicateCandidateId: null,
    detailId: null,
    lightboxId: null,
    undoSnapshot: null,
    undoTimer: null,
    // Camera state
    camStream: null,
    camFacing: 'environment',
    camAspect: '16:10', // '16:10' group/shelf or '4:3' single item
    camTorchOn: false,
    camCapturedData: '',
    camTargetMode: 'form' // 'form' | 'new_with_photo' | 'quick_card_photo'
  };

  let quickPhotoTargetId = null;

  /* -------------------- IndexedDB + LocalStorage Persistence -------------------- */
  function openDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('IndexedDB no disponible'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KV)) {
          db.createObjectStore(STORE_KV);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function dbGet(key) {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_KV, 'readonly');
        const req = tx.objectStore(STORE_KV).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : undefined;
    }
  }

  async function dbSet(key, val) {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_KV, 'readwrite');
        tx.objectStore(STORE_KV).put(val, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      try {
        localStorage.setItem(key, JSON.stringify(val));
      } catch (err) {
        console.warn('Almacenamiento local lleno:', err);
      }
    }
  }

  async function persistAll() {
    await dbSet(KEY_ITEMS, state.items);
    await dbSet(KEY_SETTINGS, { diasAviso: state.diasAviso });
  }

  function cloneSeed() {
    const raw = Array.isArray(window.FASTMARKET_SEED_DATA) ? window.FASTMARKET_SEED_DATA : [];
    return JSON.parse(JSON.stringify(raw));
  }

  /* -------------------- Date & Expiry Engine -------------------- */
  function todayLocalMidnight() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  function parseIsoDateLocal(isoStr) {
    if (!isoStr || typeof isoStr !== 'string') return null;
    const clean = isoStr.trim().slice(0, 10);
    const parts = clean.split('-');
    if (parts.length !== 3) return null;
    const y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10) - 1;
    const d = parseInt(parts[2], 10);
    if (isNaN(y) || isNaN(m) || isNaN(d)) return null;
    return new Date(y, m, d);
  }

  function formatDateHuman(isoStr) {
    const dt = parseIsoDateLocal(isoStr);
    if (!dt) return 'Sin fecha';
    return dt.toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function addDaysIso(days) {
    const dt = todayLocalMidnight();
    dt.setDate(dt.getDate() + days);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function evaluateExpiry(item) {
    const threshold = state.diasAviso;
    if (!item.fechaCaducidad) {
      return {
        code: 'nodate',
        label: 'Sin Fecha',
        daysLeft: null,
        relativeText: 'Sin caducidad registrada',
        inAlertWindow: false,
        barPct: 0,
        barColor: '#94A3B8'
      };
    }
    const dt = parseIsoDateLocal(item.fechaCaducidad);
    if (!dt) {
      return {
        code: 'nodate',
        label: 'Sin Fecha',
        daysLeft: null,
        relativeText: 'Sin caducidad registrada',
        inAlertWindow: false,
        barPct: 0,
        barColor: '#94A3B8'
      };
    }
    const diffMs = dt.getTime() - todayLocalMidnight().getTime();
    const daysLeft = Math.round(diffMs / 86400000);

    if (daysLeft < 0) {
      const abs = Math.abs(daysLeft);
      return {
        code: 'expired',
        label: 'Caducado',
        daysLeft,
        relativeText: abs === 1 ? 'Caducó ayer' : `Caducó hace ${abs} días`,
        inAlertWindow: true,
        barPct: 100,
        barColor: '#DC2626'
      };
    }
    if (daysLeft === 0) {
      return {
        code: 'urgent',
        label: 'Vence hoy',
        daysLeft: 0,
        relativeText: 'Caduca hoy mismo',
        inAlertWindow: true,
        barPct: 8,
        barColor: '#EA580C'
      };
    }
    const urgentCutoff = Math.min(7, threshold);
    if (daysLeft <= urgentCutoff) {
      return {
        code: 'urgent',
        label: `Urgente · ${daysLeft}d`,
        daysLeft,
        relativeText: daysLeft === 1 ? 'Vence mañana' : `Vence en ${daysLeft} días`,
        inAlertWindow: true,
        barPct: Math.max(12, Math.round((daysLeft / Math.max(threshold, 15)) * 100)),
        barColor: '#EA580C'
      };
    }
    if (daysLeft <= threshold) {
      return {
        code: 'warning',
        label: `Por caducar · ${daysLeft}d`,
        daysLeft,
        relativeText: `Vence en ${daysLeft} días`,
        inAlertWindow: true,
        barPct: Math.min(85, Math.max(25, Math.round((daysLeft / Math.max(threshold * 1.5, 30)) * 100))),
        barColor: '#D97706'
      };
    }
    return {
      code: 'valid',
      label: 'Vigente',
      daysLeft,
      relativeText: `Faltan ${daysLeft} días`,
      inAlertWindow: false,
      barPct: Math.min(100, Math.max(45, Math.round((daysLeft / 90) * 100))),
      barColor: '#059669'
    };
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function matchesSearch(item) {
    if (!state.search) return true;
    const q = state.search.toLowerCase().trim();
    const byName = (item.nombre || '').toLowerCase().includes(q);
    const byId = String(item.id) === q.replace(/^#/, '') || `#${item.id}`.includes(q);
    const byCode = (item.codigo || '').toLowerCase().includes(q);
    return byName || byId || byCode;
  }

  function nextProductId() {
    if (!state.items.length) return 1;
    return Math.max(...state.items.map((i) => Number(i.id) || 0)) + 1;
  }

  /* -------------------- Undo & Toast -------------------- */
  function saveUndoSnapshot() {
    state.undoSnapshot = JSON.parse(JSON.stringify(state.items));
  }

  function showToast(msg, allowUndo = false) {
    const bar = document.getElementById('toastBar');
    const txt = document.getElementById('toastMsg');
    const undoBtn = document.getElementById('btnToastUndo');
    txt.textContent = msg;
    undoBtn.style.display = allowUndo && state.undoSnapshot ? 'inline-block' : 'none';
    bar.classList.add('show');
    if (state.undoTimer) clearTimeout(state.undoTimer);
    state.undoTimer = setTimeout(() => {
      bar.classList.remove('show');
    }, 4500);
  }

  async function performUndo() {
    if (!state.undoSnapshot) return;
    state.items = state.undoSnapshot;
    state.undoSnapshot = null;
    await persistAll();
    renderAll();
    showToast('Cambio deshecho', false);
  }

  function appendLog(item, tipo, detalle) {
    if (!Array.isArray(item.historial)) item.historial = [];
    const nowIso = new Date().toISOString();
    item.actualizadoEn = nowIso;
    item.historial.unshift({
      fecha: nowIso,
      tipo,
      detalle
    });
    if (item.historial.length > 40) item.historial.length = 40;
  }

  /* -------------------- Sorting Helpers -------------------- */
  function sortItems(list, mode) {
    const arr = list.slice();
    arr.sort((a, b) => {
      if (mode === 'id_asc') return (a.id || 0) - (b.id || 0);
      if (mode === 'id_desc') return (b.id || 0) - (a.id || 0);
      if (mode === 'name_asc') return (a.nombre || '').localeCompare(b.nombre || '', 'es');
      if (mode === 'stock_asc') {
        const sa = a.stock === null || a.stock === undefined ? 999999 : a.stock;
        const sb = b.stock === null || b.stock === undefined ? 999999 : b.stock;
        if (sa !== sb) return sa - sb;
      }
      // Default 'fefo' (First Expired, First Out)
      const ea = evaluateExpiry(a);
      const eb = evaluateExpiry(b);
      const da = ea.daysLeft === null ? 999999 : ea.daysLeft;
      const db = eb.daysLeft === null ? 999999 : eb.daysLeft;
      if (da !== db) return da - db;
      return (a.nombre || '').localeCompare(b.nombre || '', 'es');
    });
    return arr;
  }

  /* -------------------- Card Renderer -------------------- */
  function renderProductCard(item, contextTab) {
    const exp = evaluateExpiry(item);
    const statusClass = item.activo ? `status-${exp.code}` : 'is-inactive';
    const stockDisplay = item.stock !== null && item.stock !== undefined ? `${item.stock} pzs` : 'En piso';
    const stockClass = item.stock !== null && item.stock !== undefined ? '' : 'uncounted';

    const thumbHtml = item.foto
      ? `<img src="${escapeHtml(item.foto)}" alt="${escapeHtml(item.nombre)}" class="p-thumb" loading="lazy" data-action="zoom" data-id="${item.id}">`
      : `<button type="button" class="p-no-photo-btn" data-action="quick-photo" data-id="${item.id}" title="Tomar foto con cámara">
           <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
           <span>+ Foto</span>
         </button>`;

    let pillHtml = `<span class="state-pill ${exp.code}">${escapeHtml(exp.label)}</span>`;
    if (!item.activo) {
      pillHtml = `<span class="state-pill inactive-tag">Inactivo</span>`;
    }

    const lifeBarHtml = item.activo && item.fechaCaducidad
      ? `<div class="life-track"><div class="life-fill" style="width:${exp.barPct}%;background:${exp.barColor};"></div></div>`
      : '';

    let footerActionsHtml = '';
    if (contextTab === 'caducar') {
      footerActionsHtml = `
        <div class="stepper">
          <button type="button" class="step-btn" data-action="dec" data-id="${item.id}" title="Descontar 1 unidad">−</button>
          <span class="step-val ${stockClass}">${escapeHtml(stockDisplay)}</span>
          <button type="button" class="step-btn" data-action="inc" data-id="${item.id}" title="Sumar 1 unidad">+</button>
        </div>
        <div class="card-btns">
          <button type="button" class="mini-btn danger-soft" data-action="merma" data-id="${item.id}" title="Retirar de piso por caducidad / merma">Retirar</button>
          <button type="button" class="mini-btn accent" data-action="restock" data-id="${item.id}">+ Lote</button>
        </div>
      `;
    } else if (!item.activo) {
      footerActionsHtml = `
        <span style="font-size:0.75rem;font-weight:700;color:var(--text-light);">Historial (${exp.label})</span>
        <div class="card-btns">
          <button type="button" class="mini-btn" data-action="edit" data-id="${item.id}">Editar</button>
          <button type="button" class="mini-btn accent" data-action="restock" data-id="${item.id}">+ Surtir entrada</button>
        </div>
      `;
    } else {
      footerActionsHtml = `
        <div class="stepper">
          <button type="button" class="step-btn" data-action="dec" data-id="${item.id}" title="Restar o dar de baja">−</button>
          <span class="step-val ${stockClass}">${escapeHtml(stockDisplay)}</span>
          <button type="button" class="step-btn" data-action="inc" data-id="${item.id}" title="Sumar unidad">+</button>
        </div>
        <div class="card-btns">
          <button type="button" class="mini-btn" data-action="edit" data-id="${item.id}">Editar</button>
          <button type="button" class="mini-btn accent" data-action="restock" data-id="${item.id}">+ Lote</button>
        </div>
      `;
    }

    return `
      <article class="p-card ${statusClass}">
        <div class="p-top">
          <div class="p-thumb-wrap">${thumbHtml}</div>
          <div class="p-body">
            <div class="p-meta-line">
              <span class="p-id">#${item.id}${item.codigo ? ' · ' + escapeHtml(item.codigo) : ''}</span>
              ${pillHtml}
            </div>
            <h3 class="p-name" data-action="detail" data-id="${item.id}">${escapeHtml(item.nombre)}</h3>
            <div class="p-date-row">
              <span>Cad: <strong>${escapeHtml(formatDateHuman(item.fechaCaducidad))}</strong></span>
              <span>· ${escapeHtml(exp.relativeText)}</span>
            </div>
          </div>
        </div>
        ${lifeBarHtml}
        <div class="p-actions">
          ${footerActionsHtml}
        </div>
      </article>
    `;
  }

  /* -------------------- Full Render Cycle -------------------- */
  function renderAll() {
    const activeItems = state.items.filter((i) => i.activo);
    const alertItems = activeItems.filter((i) => evaluateExpiry(i).inAlertWindow);
    const expiredActiveCount = activeItems.filter((i) => evaluateExpiry(i).code === 'expired').length;
    const validActiveCount = activeItems.filter((i) => evaluateExpiry(i).code === 'valid').length;
    const noPhotoActiveCount = activeItems.filter((i) => !i.foto).length;

    // Header & Badges
    document.getElementById('headerSubStats').textContent =
      `${activeItems.length} en existencia · ${alertItems.length} en alerta · ${state.items.length} en catálogo`;
    document.getElementById('thresholdPillLabel').textContent = `Aviso: ${state.diasAviso}d`;

    ['dBadgeActivos', 'mBadgeActivos'].forEach((id) => {
      document.getElementById(id).textContent = activeItems.length;
    });
    ['dBadgeCaducar', 'mBadgeCaducar'].forEach((id) => {
      const el = document.getElementById(id);
      el.textContent = alertItems.length;
      el.classList.toggle('danger', alertItems.length > 0);
    });
    ['dBadgeInventario', 'mBadgeInventario'].forEach((id) => {
      document.getElementById(id).textContent = state.items.length;
    });

    // TAB 1: ACTIVOS
    document.getElementById('activosKpiGrid').innerHTML = `
      <button type="button" class="kpi-card ${state.activosFilter === 'all' ? 'active-filter' : ''}" data-akpi="all">
        <span class="kpi-label">En existencia</span>
        <span class="kpi-val">${activeItems.length}</span>
      </button>
      <button type="button" class="kpi-card kpi-valid ${state.activosFilter === 'valid' ? 'active-filter' : ''}" data-akpi="valid">
        <span class="kpi-label">Vigentes</span>
        <span class="kpi-val">${validActiveCount}</span>
      </button>
      <button type="button" class="kpi-card ${expiredActiveCount > 0 ? 'kpi-danger' : 'kpi-warn'} ${state.activosFilter === 'alert' ? 'active-filter' : ''}" data-akpi="alert">
        <span class="kpi-label">Alerta (≤${state.diasAviso}d)</span>
        <span class="kpi-val">${alertItems.length}</span>
      </button>
      <button type="button" class="kpi-card ${state.activosFilter === 'nophoto' ? 'active-filter' : ''}" data-akpi="nophoto">
        <span class="kpi-label">Sin foto</span>
        <span class="kpi-val">${noPhotoActiveCount}</span>
      </button>
    `;

    document.querySelectorAll('#activosFilterChips .chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.af === state.activosFilter);
    });

    let filteredActivos = activeItems.filter(matchesSearch);
    if (state.activosFilter === 'alert') {
      filteredActivos = filteredActivos.filter((i) => evaluateExpiry(i).inAlertWindow);
    } else if (state.activosFilter === 'valid') {
      filteredActivos = filteredActivos.filter((i) => evaluateExpiry(i).code === 'valid');
    } else if (state.activosFilter === 'nophoto') {
      filteredActivos = filteredActivos.filter((i) => !i.foto);
    }
    filteredActivos = sortItems(filteredActivos, state.activosSort);

    const activosListEl = document.getElementById('activosList');
    if (!filteredActivos.length) {
      activosListEl.innerHTML = `
        <div class="empty-box" style="grid-column: 1 / -1;">
          <h3>No hay productos activos con este filtro</h3>
          <p>Registra una entrada nueva con cámara o limpia el filtro de búsqueda.</p>
          <button type="button" class="btn-primary" id="btnEmptyActivosAdd">+ Registrar producto con foto</button>
        </div>
      `;
    } else {
      activosListEl.innerHTML = filteredActivos.map((item) => renderProductCard(item, 'activos')).join('');
    }

    // TAB 2: POR CADUCAR
    document.getElementById('caducarBannerTitle').textContent =
      `Aviso general activado: ${state.diasAviso} días antes de caducar`;
    document.querySelectorAll('.tb-chip[data-setdays]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.setdays) === state.diasAviso);
    });

    const searchedAlerts = sortItems(alertItems.filter(matchesSearch), 'fefo');
    const grpExpired = searchedAlerts.filter((i) => evaluateExpiry(i).code === 'expired');
    const grpUrgent = searchedAlerts.filter((i) => evaluateExpiry(i).code === 'urgent');
    const grpWarning = searchedAlerts.filter((i) => evaluateExpiry(i).code === 'warning');

    const caducarEl = document.getElementById('caducarContent');
    if (!searchedAlerts.length) {
      caducarEl.innerHTML = `
        <div class="empty-box">
          <h3>Todo tu piso está en regla</h3>
          <p>Ningún producto activo vence en los próximos <strong>${state.diasAviso} días</strong>.</p>
        </div>
      `;
    } else {
      let sectionsHtml = '';
      if (grpExpired.length) {
        sectionsHtml += `
          <div class="alert-section">
            <div class="alert-sec-head">
              <h3 class="alert-sec-title"><span class="dot red"></span> Caducados aún activos en piso (${grpExpired.length})</h3>
            </div>
            <div class="products-grid">${grpExpired.map((i) => renderProductCard(i, 'caducar')).join('')}</div>
          </div>
        `;
      }
      if (grpUrgent.length) {
        sectionsHtml += `
          <div class="alert-section">
            <div class="alert-sec-head">
              <h3 class="alert-sec-title"><span class="dot orange"></span> Urgentes · próximos 7 días (${grpUrgent.length})</h3>
            </div>
            <div class="products-grid">${grpUrgent.map((i) => renderProductCard(i, 'caducar')).join('')}</div>
          </div>
        `;
      }
      if (grpWarning.length) {
        sectionsHtml += `
          <div class="alert-section">
            <div class="alert-sec-head">
              <h3 class="alert-sec-title"><span class="dot amber"></span> Próximos a vencer · hasta ${state.diasAviso} días (${grpWarning.length})</h3>
            </div>
            <div class="products-grid">${grpWarning.map((i) => renderProductCard(i, 'caducar')).join('')}</div>
          </div>
        `;
      }
      caducarEl.innerHTML = sectionsHtml;
    }

    // TAB 3: INVENTARIO (Historial completo)
    const inactiveCount = state.items.length - activeItems.length;
    const totalNoPhoto = state.items.filter((i) => !i.foto).length;

    document.getElementById('inventarioKpiGrid').innerHTML = `
      <button type="button" class="kpi-card ${state.invFilter === 'all' ? 'active-filter' : ''}" data-ikpi="all">
        <span class="kpi-label">Total histórico</span>
        <span class="kpi-val">${state.items.length}</span>
      </button>
      <button type="button" class="kpi-card kpi-valid ${state.invFilter === 'active' ? 'active-filter' : ''}" data-ikpi="active">
        <span class="kpi-label">Activos hoy</span>
        <span class="kpi-val">${activeItems.length}</span>
      </button>
      <button type="button" class="kpi-card ${state.invFilter === 'inactive' ? 'active-filter' : ''}" data-ikpi="inactive">
        <span class="kpi-label">Inactivos / Baja</span>
        <span class="kpi-val">${inactiveCount}</span>
      </button>
      <button type="button" class="kpi-card ${state.invFilter === 'nophoto' ? 'active-filter' : ''}" data-ikpi="nophoto">
        <span class="kpi-label">Sin foto</span>
        <span class="kpi-val">${totalNoPhoto}</span>
      </button>
    `;

    document.querySelectorAll('#invFilterChips .chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.if === state.invFilter);
    });

    const invListEl = document.getElementById('inventarioList');
    const bitacoraEl = document.getElementById('bitacoraContainer');

    if (state.invFilter === 'bitacora') {
      invListEl.style.display = 'none';
      bitacoraEl.style.display = 'flex';
      renderBitacora(bitacoraEl);
    } else {
      invListEl.style.display = 'grid';
      bitacoraEl.style.display = 'none';

      let invFiltered = state.items.filter(matchesSearch);
      if (state.invFilter === 'active') invFiltered = invFiltered.filter((i) => i.activo);
      else if (state.invFilter === 'inactive') invFiltered = invFiltered.filter((i) => !i.activo);
      else if (state.invFilter === 'nophoto') invFiltered = invFiltered.filter((i) => !i.foto);

      invFiltered = sortItems(invFiltered, state.invSort);
      if (!invFiltered.length) {
        invListEl.innerHTML = `
          <div class="empty-box" style="grid-column: 1 / -1;">
            <h3>Sin resultados en el historial</h3>
            <p>Prueba con otra palabra clave o cambia el filtro superior.</p>
          </div>
        `;
      } else {
        invListEl.innerHTML = invFiltered.map((i) => renderProductCard(i, 'inventario')).join('');
      }
    }
  }

  function renderBitacora(container) {
    const events = [];
    state.items.forEach((item) => {
      if (!matchesSearch(item)) return;
      (item.historial || []).forEach((h) => {
        events.push({
          id: item.id,
          nombre: item.nombre,
          fecha: h.fecha,
          detalle: h.detalle
        });
      });
    });
    events.sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
    const top = events.slice(0, 80);
    if (!top.length) {
      container.innerHTML = `<div class="empty-box"><h3>Sin movimientos registrados</h3></div>`;
      return;
    }
    container.innerHTML = top
      .map((ev) => {
        const d = new Date(ev.fecha);
        const fStr = isNaN(d.getTime())
          ? ''
          : d.toLocaleString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
        return `
          <div class="log-item">
            <div class="log-main">
              <span class="log-title">#${ev.id} · ${escapeHtml(ev.nombre)}</span>
              <span class="log-detail">${escapeHtml(ev.detalle)}</span>
            </div>
            <span class="log-time">${escapeHtml(fStr)}</span>
          </div>
        `;
      })
      .join('');
  }

  /* -------------------- Quick Stock & Merma Actions -------------------- */
  async function adjustStock(id, delta) {
    const item = state.items.find((x) => x.id === id);
    if (!item) return;
    saveUndoSnapshot();

    if (delta > 0) {
      const current = item.stock === null || item.stock === undefined ? 1 : item.stock;
      item.stock = current + delta;
      item.activo = true;
      appendLog(item, 'entrada', `Entrada rápida (+${delta}) · Stock actual: ${item.stock}`);
      await persistAll();
      renderAll();
      showToast(`${item.nombre}: Stock ${item.stock}`, true);
    } else {
      if (item.stock === null || item.stock === undefined) {
        // Uncounted active item -> mark sold out / inactive cleanly
        item.stock = 0;
        item.activo = false;
        appendLog(item, 'baja', 'Agotado en piso → movido a Inactivo');
        await persistAll();
        renderAll();
        showToast(`${item.nombre} marcado como agotado`, true);
        return;
      }
      const next = Math.max(0, item.stock + delta);
      item.stock = next;
      if (next === 0) {
        item.activo = false;
        appendLog(item, 'agotado', 'Stock llegó a 0 → movido automáticamente a Inactivo');
        showToast(`${item.nombre} agotado (Inactivo)`, true);
      } else {
        appendLog(item, 'salida', `Salida rápida (${delta}) · Stock actual: ${item.stock}`);
        showToast(`${item.nombre}: Stock ${item.stock}`, true);
      }
      await persistAll();
      renderAll();
    }
  }

  async function retirarPorMerma(id) {
    const item = state.items.find((x) => x.id === id);
    if (!item) return;
    saveUndoSnapshot();
    const prevStock = item.stock !== null && item.stock !== undefined ? `${item.stock} pzs` : 'lote en piso';
    item.activo = false;
    item.stock = 0;
    appendLog(item, 'merma', `Retirado por caducidad / merma (${prevStock})`);
    await persistAll();
    renderAll();
    showToast(`Retirado de piso: ${item.nombre}`, true);
  }

  /* -------------------- Product Modal (Alta / Edición / Surtido) -------------------- */
  function setFormActivoUI(isActive) {
    state.formActivo = Boolean(isActive);
    document.getElementById('btnSegActivo').classList.toggle('active-on', state.formActivo);
    document.getElementById('btnSegInactivo').classList.toggle('inactive-on', !state.formActivo);
  }

  function setFormPhotoUI(dataUrl) {
    state.formPhotoData = dataUrl || '';
    const img = document.getElementById('formPhotoImg');
    const empty = document.getElementById('formPhotoEmpty');
    const rem = document.getElementById('btnRemoveFormPhoto');
    if (state.formPhotoData) {
      img.src = state.formPhotoData;
      img.style.display = 'block';
      empty.style.display = 'none';
      rem.style.display = 'inline-block';
    } else {
      img.src = '';
      img.style.display = 'none';
      empty.style.display = 'flex';
      rem.style.display = 'none';
    }
  }

  function updateFormComputedExpiry() {
    const fecha = document.getElementById('fFecha').value;
    const preview = evaluateExpiry({ fechaCaducidad: fecha, activo: state.formActivo });
    const box = document.getElementById('fComputedState');
    box.textContent = fecha ? `${preview.label} (${preview.relativeText})` : 'Sin Fecha';
    box.style.color =
      preview.code === 'expired'
        ? '#DC2626'
        : preview.code === 'urgent'
        ? '#EA580C'
        : preview.code === 'warning'
        ? '#B45309'
        : preview.code === 'valid'
        ? '#059669'
        : '#64748B';
  }

  function openProductModal(mode, itemId = null, preloadedPhoto = '') {
    const modal = document.getElementById('productModal');
    const title = document.getElementById('productModalTitle');
    const delBtn = document.getElementById('btnDeleteProduct');
    document.getElementById('dupBanner').classList.remove('visible');
    state.duplicateCandidateId = null;

    if (mode === 'new') {
      state.editingId = null;
      title.textContent = preloadedPhoto ? 'Foto lista · Completar registro' : 'Registrar nuevo producto / lote';
      document.getElementById('fId').value = nextProductId();
      document.getElementById('fNombre').value = '';
      document.getElementById('fFecha').value = '';
      document.getElementById('fStock').value = '1';
      document.getElementById('fCodigo').value = '';
      setFormActivoUI(true);
      setFormPhotoUI(preloadedPhoto);
      delBtn.style.display = 'none';
    } else {
      const item = state.items.find((x) => x.id === itemId);
      if (!item) return;
      state.editingId = item.id;
      title.textContent = mode === 'restock' ? `Surtir nuevo lote · #${item.id}` : `Editar producto · #${item.id}`;
      document.getElementById('fId').value = item.id;
      document.getElementById('fNombre').value = item.nombre || '';
      document.getElementById('fFecha').value = item.fechaCaducidad || '';
      document.getElementById('fCodigo').value = item.codigo || '';
      if (mode === 'restock') {
        const nextStock = item.stock && item.stock > 0 ? item.stock + 1 : 1;
        document.getElementById('fStock').value = String(nextStock);
        setFormActivoUI(true);
      } else {
        document.getElementById('fStock').value =
          item.stock !== null && item.stock !== undefined ? String(item.stock) : '';
        setFormActivoUI(item.activo);
      }
      setFormPhotoUI(preloadedPhoto || item.foto || '');
      delBtn.style.display = mode === 'edit' ? 'inline-flex' : 'none';
    }

    updateFormComputedExpiry();
    modal.classList.add('open');
    if (mode === 'new') {
      setTimeout(() => document.getElementById('fNombre').focus(), 120);
    } else if (mode === 'restock') {
      setTimeout(() => document.getElementById('fFecha').focus(), 120);
    }
  }

  function closeProductModal() {
    document.getElementById('productModal').classList.remove('open');
  }

  async function handleProductFormSubmit(e) {
    e.preventDefault();
    const nombre = document.getElementById('fNombre').value.trim();
    if (!nombre) return;
    const fechaCaducidad = document.getElementById('fFecha').value || '';
    const stockRaw = document.getElementById('fStock').value.trim();
    const stock = stockRaw === '' ? null : Math.max(0, parseInt(stockRaw, 10) || 0);
    const codigo = document.getElementById('fCodigo').value.trim();
    let activo = state.formActivo;
    if (stock === 0) activo = false;

    saveUndoSnapshot();

    if (state.editingId === null) {
      const newItem = {
        id: nextProductId(),
        nombre,
        foto: state.formPhotoData || '',
        fechaCaducidad,
        stock,
        codigo,
        activo,
        actualizadoEn: new Date().toISOString(),
        historial: []
      };
      appendLog(
        newItem,
        'alta',
        `Registrado (${activo ? 'Activo' : 'Inactivo'}${stock !== null ? ' · Stock ' + stock : ''}${fechaCaducidad ? ' · Cad. ' + fechaCaducidad : ''})`
      );
      state.items.push(newItem);
      await persistAll();
      closeProductModal();
      renderAll();
      showToast(`Registrado: ${newItem.nombre}`, true);
    } else {
      const item = state.items.find((x) => x.id === state.editingId);
      if (!item) return;
      item.nombre = nombre;
      item.foto = state.formPhotoData || '';
      item.fechaCaducidad = fechaCaducidad;
      item.stock = stock;
      item.codigo = codigo;
      item.activo = activo;
      appendLog(
        item,
        'edicion',
        `Actualizado (${activo ? 'Activo' : 'Inactivo'}${stock !== null ? ' · Stock ' + stock : ''}${fechaCaducidad ? ' · Cad. ' + fechaCaducidad : ''})`
      );
      await persistAll();
      closeProductModal();
      renderAll();
      showToast(`Actualizado: ${item.nombre}`, true);
    }
  }

  /* -------------------- Image Compression & Camera Engine -------------------- */
  function compressImageElement(imgSource, maxDim = 1280, quality = 0.82) {
    const srcW = imgSource.videoWidth || imgSource.naturalWidth || imgSource.width;
    const srcH = imgSource.videoHeight || imgSource.naturalHeight || imgSource.height;
    if (!srcW || !srcH) return '';

    let targetW = srcW;
    let targetH = srcH;
    if (srcW > maxDim || srcH > maxDim) {
      if (srcW >= srcH) {
        targetW = maxDim;
        targetH = Math.round((srcH / srcW) * maxDim);
      } else {
        targetH = maxDim;
        targetW = Math.round((srcW / srcH) * maxDim);
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(imgSource, 0, 0, targetW, targetH);
    return canvas.toDataURL('image/jpeg', quality);
  }

  function processFileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (!file) {
        reject(new Error('Sin archivo'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          resolve(compressImageElement(img, 1280, 0.82));
        };
        img.onerror = () => reject(new Error('Imagen no válida'));
        img.src = reader.result;
      };
      reader.onerror = () => reject(new Error('Error al leer imagen'));
      reader.readAsDataURL(file);
    });
  }

  function stopCameraStream() {
    if (state.camStream) {
      state.camStream.getTracks().forEach((t) => t.stop());
      state.camStream = null;
    }
    state.camTorchOn = false;
    const torchBtn = document.getElementById('btnToggleTorch');
    torchBtn.style.display = 'none';
    torchBtn.classList.remove('torch-on');
  }

  async function startLiveCamera(targetMode = 'form') {
    state.camTargetMode = targetMode;
    state.camCapturedData = '';

    // Reset modal UI to live video view
    const modal = document.getElementById('liveCameraModal');
    const video = document.getElementById('liveCamVideo');
    const shotImg = document.getElementById('liveCamPreview');
    const guide = document.getElementById('camFrameGuide');

    video.style.display = 'block';
    shotImg.style.display = 'none';
    guide.style.display = 'flex';
    document.getElementById('camLiveControls').style.display = 'flex';
    document.getElementById('camConfirmControls').style.display = 'none';

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      // Fallback immediately to native OS camera input on unsupported contexts
      document.getElementById('nativeCameraInput').click();
      return;
    }

    stopCameraStream();
    modal.classList.add('open');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: state.camFacing },
          width: { ideal: 1600 },
          height: { ideal: 1200 }
        }
      });
      state.camStream = stream;
      video.srcObject = stream;
      await video.play().catch(() => {});

      // Check hardware torch capability on mobile rear camera
      const track = stream.getVideoTracks()[0];
      if (track && typeof track.getCapabilities === 'function') {
        const caps = track.getCapabilities();
        if (caps && caps.torch) {
          document.getElementById('btnToggleTorch').style.display = 'inline-flex';
        }
      }
    } catch (err) {
      console.warn('Visor WebRTC no disponible o sin permiso, abriendo cámara nativa:', err);
      closeLiveCamera();
      document.getElementById('nativeCameraInput').click();
    }
  }

  function closeLiveCamera() {
    stopCameraStream();
    document.getElementById('liveCameraModal').classList.remove('open');
  }

  async function toggleTorch() {
    if (!state.camStream) return;
    const track = state.camStream.getVideoTracks()[0];
    if (!track) return;
    try {
      state.camTorchOn = !state.camTorchOn;
      await track.applyConstraints({ advanced: [{ torch: state.camTorchOn }] });
      document.getElementById('btnToggleTorch').classList.toggle('torch-on', state.camTorchOn);
    } catch (_) {
      state.camTorchOn = false;
    }
  }

  function captureLiveFrame() {
    const video = document.getElementById('liveCamVideo');
    if (!video.videoWidth) return;
    const dataUrl = compressImageElement(video, 1280, 0.84);
    if (!dataUrl) return;
    state.camCapturedData = dataUrl;

    const shotImg = document.getElementById('liveCamPreview');
    shotImg.src = dataUrl;
    video.style.display = 'none';
    shotImg.style.display = 'block';
    document.getElementById('camFrameGuide').style.display = 'none';
    document.getElementById('camLiveControls').style.display = 'none';
    document.getElementById('camConfirmControls').style.display = 'flex';
  }

  async function applyCapturedPhoto(dataUrl) {
    if (!dataUrl) return;
    const mode = state.camTargetMode;
    closeLiveCamera();

    if (mode === 'new_with_photo') {
      openProductModal('new', null, dataUrl);
    } else if (mode === 'quick_card_photo' && quickPhotoTargetId !== null) {
      const item = state.items.find((x) => x.id === quickPhotoTargetId);
      quickPhotoTargetId = null;
      if (item) {
        saveUndoSnapshot();
        item.foto = dataUrl;
        appendLog(item, 'foto', 'Fotografía actualizada con cámara');
        await persistAll();
        renderAll();
        showToast(`Foto guardada en ${item.nombre}`, true);
      }
    } else {
      setFormPhotoUI(dataUrl);
    }
  }

  /* -------------------- Detail Sheet & Lightbox -------------------- */
  function openDetailModal(id) {
    const item = state.items.find((x) => x.id === id);
    if (!item) return;
    state.detailId = item.id;
    const exp = evaluateExpiry(item);
    document.getElementById('detailModalTitle').textContent = `#${item.id} · ${item.nombre}`;

    const imgHtml = item.foto
      ? `<img src="${escapeHtml(item.foto)}" alt="${escapeHtml(item.nombre)}" style="width:100%;max-height:220px;object-fit:contain;border-radius:14px;background:#0F172A;">`
      : '';

    const logsHtml = (item.historial || [])
      .map((h) => {
        const d = new Date(h.fecha);
        const fStr = isNaN(d.getTime())
          ? ''
          : d.toLocaleString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
        return `<div class="log-item"><span class="log-detail">${escapeHtml(h.detalle)}</span><span class="log-time">${escapeHtml(fStr)}</span></div>`;
      })
      .join('');

    document.getElementById('detailModalBody').innerHTML = `
      ${imgHtml}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <div class="data-action-card">
          <span class="kpi-label">Estado en tienda</span>
          <strong>${item.activo ? 'Activo (En piso)' : 'Inactivo / Agotado'}</strong>
        </div>
        <div class="data-action-card">
          <span class="kpi-label">Stock registrado</span>
          <strong>${item.stock !== null && item.stock !== undefined ? item.stock + ' unidades' : 'En piso (sin conteo)'}</strong>
        </div>
        <div class="data-action-card">
          <span class="kpi-label">Fecha de caducidad</span>
          <strong>${escapeHtml(formatDateHuman(item.fechaCaducidad))}</strong>
        </div>
        <div class="data-action-card">
          <span class="kpi-label">Diagnóstico (${state.diasAviso}d)</span>
          <strong>${escapeHtml(exp.label)} · ${escapeHtml(exp.relativeText)}</strong>
        </div>
      </div>
      <div>
        <h4 style="margin:4px 0 8px;font-size:0.86rem;">Historial del producto</h4>
        <div class="log-list">${logsHtml || '<span class="log-detail">Sin movimientos</span>'}</div>
      </div>
    `;
    document.getElementById('detailModal').classList.add('open');
  }

  function openLightbox(id) {
    const item = state.items.find((x) => x.id === id);
    if (!item || !item.foto) return;
    state.lightboxId = item.id;
    document.getElementById('lightboxTitle').textContent = `#${item.id} · ${item.nombre}`;
    document.getElementById('lightboxImg').src = item.foto;
    document.getElementById('photoLightbox').classList.add('open');
  }

  /* -------------------- Excel / CSV / JSON Import & Export -------------------- */
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function exportCsv() {
    const headers = ['ID_Producto', 'Nombre del Producto', 'Fecha de Caducidad', 'Estado', 'Stock', 'Codigo', 'Activo'];
    const rows = state.items.map((item) => {
      const exp = evaluateExpiry(item);
      const cells = [
        item.id,
        item.nombre || '',
        item.fechaCaducidad || '',
        item.activo ? exp.label : 'Inactivo',
        item.stock !== null && item.stock !== undefined ? item.stock : '',
        item.codigo || '',
        item.activo ? 'TRUE' : 'FALSE'
      ];
      return cells
        .map((c) => {
          const s = String(c);
          return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(',');
    });
    const csvContent = '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
    downloadBlob(new Blob([csvContent], { type: 'text/csv;charset=utf-8' }), 'Inventario_Fast_Market.csv');
    showToast('Excel CSV descargado');
  }

  function exportJson() {
    const payload = {
      app: 'Inventario Fast Market',
      exportedAt: new Date().toISOString(),
      diasAviso: state.diasAviso,
      items: state.items
    };
    downloadBlob(
      new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
      'Respaldo_Fast_Market.json'
    );
    showToast('Respaldo JSON descargado');
  }

  function normalizeDateCell(val) {
    if (!val) return '';
    if (val instanceof Date && !isNaN(val.getTime())) {
      return val.toISOString().slice(0, 10);
    }
    const s = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (mdy) {
      return `${mdy[3]}-${mdy[1].padStart(2, '0')}-${mdy[2].padStart(2, '0')}`;
    }
    return '';
  }

  async function importRowsArray(rows) {
    if (!rows || rows.length < 2) return;
    const headers = rows[0].map((h) => String(h || '').trim().toLowerCase());
    const idxId = headers.findIndex((h) => h.includes('id'));
    const idxName = headers.findIndex((h) => h.includes('nombre') || h.includes('producto'));
    const idxDate = headers.findIndex((h) => h.includes('caducidad') || h.includes('fecha'));
    const idxStock = headers.findIndex((h) => h.includes('stock') || h.includes('cantidad'));
    const idxCode = headers.findIndex((h) => h.includes('codigo') || h.includes('código') || h.includes('sku'));
    const idxActivo = headers.findIndex((h) => h.includes('activo'));
    const idxFoto = headers.findIndex((h) => h.includes('foto') || h.includes('imagen'));

    if (idxName === -1) {
      showToast('No se encontró la columna Nombre del Producto');
      return;
    }

    saveUndoSnapshot();
    let updated = 0;
    let added = 0;

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!row || !row[idxName]) continue;
      const nombre = String(row[idxName]).trim();
      if (!nombre) continue;

      const rawId = idxId >= 0 && row[idxId] !== null && row[idxId] !== '' ? parseInt(row[idxId], 10) : null;
      const fechaCaducidad = idxDate >= 0 ? normalizeDateCell(row[idxDate]) : '';
      const rawStock = idxStock >= 0 ? row[idxStock] : null;
      const stock =
        rawStock === null || rawStock === undefined || String(rawStock).trim() === ''
          ? null
          : Math.max(0, parseInt(rawStock, 10) || 0);
      const codigo = idxCode >= 0 && row[idxCode] ? String(row[idxCode]).trim() : '';
      let activo = true;
      if (idxActivo >= 0 && row[idxActivo] !== null && row[idxActivo] !== undefined) {
        const av = String(row[idxActivo]).trim().toLowerCase();
        activo = av === 'true' || av === '1' || av === 'activo' || av === 'sí' || av === 'si';
      }

      let fotoPath = '';
      if (idxFoto >= 0 && row[idxFoto]) {
        const base = String(row[idxFoto]).trim().split('/').pop();
        if (base) fotoPath = `./images/${base}`;
      }

      const existing =
        (rawId && state.items.find((x) => x.id === rawId)) ||
        state.items.find((x) => (x.nombre || '').toLowerCase() === nombre.toLowerCase());

      if (existing) {
        existing.nombre = nombre;
        if (fechaCaducidad) existing.fechaCaducidad = fechaCaducidad;
        existing.stock = stock;
        if (codigo) existing.codigo = codigo;
        existing.activo = activo;
        if (!existing.foto && fotoPath) existing.foto = fotoPath;
        appendLog(existing, 'import', 'Actualizado desde archivo Excel/CSV');
        updated++;
      } else {
        const item = {
          id: rawId || nextProductId(),
          nombre,
          foto: fotoPath,
          fechaCaducidad,
          stock,
          codigo,
          activo,
          actualizadoEn: new Date().toISOString(),
          historial: [{ fecha: new Date().toISOString(), tipo: 'import', detalle: 'Importado desde Excel/CSV' }]
        };
        state.items.push(item);
        added++;
      }
    }

    await persistAll();
    renderAll();
    document.getElementById('dataModal').classList.remove('open');
    showToast(`Importación lista: ${added} nuevos, ${updated} actualizados`, true);
  }

  async function handleImportFile(file) {
    if (!file) return;
    const name = file.name.toLowerCase();
    try {
      if (name.endsWith('.json')) {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : parsed.items;
        if (Array.isArray(list)) {
          saveUndoSnapshot();
          state.items = list;
          if (parsed.diasAviso) state.diasAviso = Number(parsed.diasAviso) || 15;
          await persistAll();
          renderAll();
          document.getElementById('dataModal').classList.remove('open');
          showToast(`Respaldo restaurado (${list.length} productos)`, true);
        }
        return;
      }
      if (name.endsWith('.xlsx') && typeof window.readXlsxFile === 'function') {
        const rows = await window.readXlsxFile(file);
        await importRowsArray(rows);
        return;
      }
      if (name.endsWith('.csv')) {
        const text = await file.text();
        const rows = text
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .map((line) => line.split(',').map((c) => c.replace(/^"|"$/g, '').trim()));
        await importRowsArray(rows);
      }
    } catch (err) {
      console.error(err);
      showToast('No se pudo leer el archivo seleccionado');
    }
  }

  /* -------------------- Tab Switching & Events -------------------- */
  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `panel-${tabName}`);
    });
    document.querySelectorAll('.d-tab, .b-nav-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function setGlobalThreshold(days) {
    const clean = Math.min(365, Math.max(1, parseInt(days, 10) || 15));
    state.diasAviso = clean;
    await persistAll();
    renderAll();
    showToast(`Aviso general ajustado a ${clean} días`);
  }

  function bindEvents() {
    // Navigation tabs (Desktop + Mobile Bottom Nav)
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Search input
    const searchInput = document.getElementById('searchInput');
    const clearBtn = document.getElementById('btnClearSearch');
    searchInput.addEventListener('input', () => {
      state.search = searchInput.value;
      clearBtn.classList.toggle('visible', state.search.length > 0);
      renderAll();
    });
    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      state.search = '';
      clearBtn.classList.remove('visible');
      renderAll();
    });

    // Activos filters & sort
    document.getElementById('activosFilterChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-af]');
      if (!chip) return;
      state.activosFilter = chip.dataset.af;
      renderAll();
    });
    document.getElementById('activosKpiGrid').addEventListener('click', (e) => {
      const card = e.target.closest('[data-akpi]');
      if (!card) return;
      state.activosFilter = card.dataset.akpi;
      renderAll();
    });
    document.getElementById('activosSortSelect').addEventListener('change', (e) => {
      state.activosSort = e.target.value;
      renderAll();
    });

    // Inventario filters & sort
    document.getElementById('invFilterChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-if]');
      if (!chip) return;
      state.invFilter = chip.dataset.if;
      renderAll();
    });
    document.getElementById('inventarioKpiGrid').addEventListener('click', (e) => {
      const card = e.target.closest('[data-ikpi]');
      if (!card) return;
      state.invFilter = card.dataset.ikpi;
      renderAll();
    });
    document.getElementById('invSortSelect').addEventListener('change', (e) => {
      state.invSort = e.target.value;
      renderAll();
    });

    // Delegated Card Actions across all 3 screens
    document.querySelector('.main-container').addEventListener('click', (e) => {
      if (e.target.id === 'btnEmptyActivosAdd') {
        startLiveCamera('new_with_photo');
        return;
      }
      const quickDays = e.target.closest('[data-setdays]');
      if (quickDays) {
        setGlobalThreshold(quickDays.dataset.setdays);
        return;
      }
      if (e.target.id === 'btnCustomDaysInline') {
        openThresholdModal();
        return;
      }

      const actEl = e.target.closest('[data-action]');
      if (!actEl) return;
      const id = Number(actEl.dataset.id);
      const action = actEl.dataset.action;

      if (action === 'inc') adjustStock(id, 1);
      else if (action === 'dec') adjustStock(id, -1);
      else if (action === 'merma') retirarPorMerma(id);
      else if (action === 'edit') openProductModal('edit', id);
      else if (action === 'restock') openProductModal('restock', id);
      else if (action === 'detail') openDetailModal(id);
      else if (action === 'zoom') openLightbox(id);
      else if (action === 'quick-photo') {
        quickPhotoTargetId = id;
        startLiveCamera('quick_card_photo');
      }
    });

    // Primary Add & Photo+Add buttons (Mobile FAB + Desktop CTA)
    document.getElementById('btnFabAdd').addEventListener('click', () => openProductModal('new'));
    document.getElementById('btnDesktopAdd').addEventListener('click', () => openProductModal('new'));
    document.getElementById('btnFabPhotoAdd').addEventListener('click', () => {
      state.camTargetMode = 'new_with_photo';
      startLiveCamera('new_with_photo');
    });
    document.getElementById('btnDesktopPhotoAdd').addEventListener('click', () => {
      state.camTargetMode = 'new_with_photo';
      startLiveCamera('new_with_photo');
    });

    // Product Form Events
    document.getElementById('btnCloseProductModal').addEventListener('click', closeProductModal);
    document.getElementById('btnCancelProduct').addEventListener('click', closeProductModal);
    document.getElementById('productForm').addEventListener('submit', handleProductFormSubmit);

    document.getElementById('btnSegActivo').addEventListener('click', () => setFormActivoUI(true));
    document.getElementById('btnSegInactivo').addEventListener('click', () => setFormActivoUI(false));
    document.getElementById('fFecha').addEventListener('change', updateFormComputedExpiry);

    document.querySelectorAll('.qd-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.adddays;
        document.getElementById('fFecha').value = val === 'clear' ? '' : addDaysIso(Number(val));
        updateFormComputedExpiry();
      });
    });

    // Duplicate detection on typing product name in New mode
    document.getElementById('fNombre').addEventListener('input', (e) => {
      if (state.editingId !== null) return;
      const q = e.target.value.trim().toLowerCase();
      const banner = document.getElementById('dupBanner');
      if (q.length < 3) {
        banner.classList.remove('visible');
        return;
      }
      const match = state.items.find((x) => (x.nombre || '').toLowerCase() === q);
      if (match) {
        state.duplicateCandidateId = match.id;
        document.getElementById('dupBannerText').textContent =
          `Ya existe "${match.nombre}" (#${match.id}) en catálogo.`;
        banner.classList.add('visible');
      } else {
        banner.classList.remove('visible');
      }
    });

    document.getElementById('btnLoadDuplicate').addEventListener('click', () => {
      if (state.duplicateCandidateId) {
        const keepPhoto = state.formPhotoData;
        openProductModal('restock', state.duplicateCandidateId, keepPhoto);
      }
    });

    document.getElementById('btnDeleteProduct').addEventListener('click', async () => {
      if (state.editingId === null) return;
      const idx = state.items.findIndex((x) => x.id === state.editingId);
      if (idx === -1) return;
      saveUndoSnapshot();
      const removed = state.items.splice(idx, 1)[0];
      await persistAll();
      closeProductModal();
      renderAll();
      showToast(`Eliminado: ${removed.nombre}`, true);
    });

    // Form Photo Controls
    document.getElementById('btnRemoveFormPhoto').addEventListener('click', () => setFormPhotoUI(''));
    document.getElementById('btnOpenLiveCamFromForm').addEventListener('click', () => {
      state.camTargetMode = 'form';
      startLiveCamera('form');
    });
    document.getElementById('btnTriggerNativeCam').addEventListener('click', () => {
      state.camTargetMode = 'form';
      document.getElementById('nativeCameraInput').click();
    });
    document.getElementById('btnTriggerGallery').addEventListener('click', () => {
      state.camTargetMode = 'form';
      document.getElementById('galleryFileInput').click();
    });

    document.getElementById('nativeCameraInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const dataUrl = await processFileToDataUrl(file);
      await applyCapturedPhoto(dataUrl);
    });

    document.getElementById('galleryFileInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const dataUrl = await processFileToDataUrl(file);
      await applyCapturedPhoto(dataUrl);
    });

    // Live Camera Modal Controls
    document.getElementById('btnCloseLiveCamera').addEventListener('click', closeLiveCamera);
    document.getElementById('btnTakeShot').addEventListener('click', captureLiveFrame);
    document.getElementById('btnRetakeShot').addEventListener('click', () => {
      state.camCapturedData = '';
      document.getElementById('liveCamVideo').style.display = 'block';
      document.getElementById('liveCamPreview').style.display = 'none';
      document.getElementById('camFrameGuide').style.display = 'flex';
      document.getElementById('camLiveControls').style.display = 'flex';
      document.getElementById('camConfirmControls').style.display = 'none';
    });
    document.getElementById('btnUseShot').addEventListener('click', () => {
      applyCapturedPhoto(state.camCapturedData);
    });
    document.getElementById('btnSwitchFacing').addEventListener('click', () => {
      state.camFacing = state.camFacing === 'environment' ? 'user' : 'environment';
      startLiveCamera(state.camTargetMode);
    });
    document.getElementById('btnToggleTorch').addEventListener('click', toggleTorch);
    document.getElementById('btnToggleAspect').addEventListener('click', (e) => {
      const guide = document.getElementById('camFrameGuide');
      const hint = document.getElementById('camGuideHint');
      if (state.camAspect === '16:10') {
        state.camAspect = '4:3';
        guide.classList.add('ratio-4-3');
        e.currentTarget.textContent = 'Encuadre: Producto 4:3';
        hint.textContent = 'Encuadra el producto individual';
      } else {
        state.camAspect = '16:10';
        guide.classList.remove('ratio-4-3');
        e.currentTarget.textContent = 'Encuadre: Grupo 16:9';
        hint.textContent = 'Encuadra el grupo o lote en el estante';
      }
    });
    document.getElementById('btnFallbackNativeFromModal').addEventListener('click', () => {
      const keepMode = state.camTargetMode;
      closeLiveCamera();
      state.camTargetMode = keepMode;
      document.getElementById('nativeCameraInput').click();
    });
    document.getElementById('btnPickGalleryFromModal').addEventListener('click', () => {
      const keepMode = state.camTargetMode;
      closeLiveCamera();
      state.camTargetMode = keepMode;
      document.getElementById('galleryFileInput').click();
    });

    // Global Warning Threshold Modal
    function openThresholdModal() {
      document.getElementById('thresholdRange').value = Math.min(120, state.diasAviso);
      document.getElementById('thresholdNumberInput').value = state.diasAviso;
      document.getElementById('thresholdPreviewVal').textContent = `${state.diasAviso} días`;
      document.getElementById('thresholdModal').classList.add('open');
    }
    document.getElementById('btnOpenThreshold').addEventListener('click', openThresholdModal);
    document.getElementById('btnCloseThresholdModal').addEventListener('click', () => {
      document.getElementById('thresholdModal').classList.remove('open');
    });
    document.getElementById('btnCancelThreshold').addEventListener('click', () => {
      document.getElementById('thresholdModal').classList.remove('open');
    });
    document.getElementById('thresholdRange').addEventListener('input', (e) => {
      document.getElementById('thresholdNumberInput').value = e.target.value;
      document.getElementById('thresholdPreviewVal').textContent = `${e.target.value} días`;
    });
    document.getElementById('thresholdNumberInput').addEventListener('input', (e) => {
      const v = Math.max(1, Math.min(365, parseInt(e.target.value, 10) || 15));
      document.getElementById('thresholdRange').value = Math.min(120, v);
      document.getElementById('thresholdPreviewVal').textContent = `${v} días`;
    });
    document.querySelectorAll('.preset-days-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = Number(btn.dataset.preset);
        document.getElementById('thresholdNumberInput').value = d;
        document.getElementById('thresholdRange').value = d;
        document.getElementById('thresholdPreviewVal').textContent = `${d} días`;
      });
    });
    document.getElementById('btnSaveThreshold').addEventListener('click', async () => {
      const v = document.getElementById('thresholdNumberInput').value;
      await setGlobalThreshold(v);
      document.getElementById('thresholdModal').classList.remove('open');
    });

    // Data / Excel / Backup Modal
    document.getElementById('btnOpenDataModal').addEventListener('click', () => {
      document.getElementById('dataModal').classList.add('open');
    });
    document.getElementById('btnCloseDataModal').addEventListener('click', () => {
      document.getElementById('dataModal').classList.remove('open');
    });
    document.getElementById('btnExportCsv').addEventListener('click', exportCsv);
    document.getElementById('btnExportJson').addEventListener('click', exportJson);
    document.getElementById('btnTriggerImport').addEventListener('click', () => {
      document.getElementById('importFileInput').click();
    });
    document.getElementById('importFileInput').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) handleImportFile(f);
    });
    document.getElementById('btnResetSeed').addEventListener('click', async () => {
      saveUndoSnapshot();
      state.items = cloneSeed();
      state.diasAviso = 15;
      await persistAll();
      renderAll();
      document.getElementById('dataModal').classList.remove('open');
      showToast('Catálogo original restaurado (73 productos)', true);
    });

    // Detail Modal & Lightbox
    document.getElementById('btnCloseDetailModal').addEventListener('click', () => {
      document.getElementById('detailModal').classList.remove('open');
    });
    document.getElementById('btnDetailEdit').addEventListener('click', () => {
      document.getElementById('detailModal').classList.remove('open');
      if (state.detailId !== null) openProductModal('edit', state.detailId);
    });
    document.getElementById('btnDetailRestock').addEventListener('click', () => {
      document.getElementById('detailModal').classList.remove('open');
      if (state.detailId !== null) openProductModal('restock', state.detailId);
    });

    document.getElementById('btnCloseLightbox').addEventListener('click', () => {
      document.getElementById('photoLightbox').classList.remove('open');
    });
    document.getElementById('btnReplacePhotoFromLightbox').addEventListener('click', () => {
      document.getElementById('photoLightbox').classList.remove('open');
      if (state.lightboxId !== null) {
        quickPhotoTargetId = state.lightboxId;
        startLiveCamera('quick_card_photo');
      }
    });

    // Undo button
    document.getElementById('btnToastUndo').addEventListener('click', performUndo);

    // Close modals when tapping backdrop
    ['productModal', 'thresholdModal', 'dataModal', 'detailModal'].forEach((mid) => {
      const el = document.getElementById(mid);
      el.addEventListener('click', (e) => {
        if (e.target === el) el.classList.remove('open');
      });
    });
  }

  /* -------------------- Bootstrap -------------------- */
  async function init() {
    const savedSettings = await dbGet(KEY_SETTINGS);
    if (savedSettings && savedSettings.diasAviso) {
      state.diasAviso = Math.max(1, Math.min(365, Number(savedSettings.diasAviso) || 15));
    }

    const savedItems = await dbGet(KEY_ITEMS);
    if (Array.isArray(savedItems) && savedItems.length > 0) {
      state.items = savedItems;
    } else {
      state.items = cloneSeed();
      await persistAll();
    }

    bindEvents();
    renderAll();

    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
