/* Inventario Fast Market v2 - RBAC Usuarios/Proveedores, Cámara Móvil, Caducidades e IndexedDB */
(function () {
  'use strict';

  const Access = window.FastMarketAccess;
  const DB_NAME = 'fastmarket_db_v1';
  const DB_VERSION = 2;
  const STORE_KV = 'kv';
  const KEY_ITEMS = 'catalog_items_v2';
  const KEY_SETTINGS = 'catalog_settings_v2';
  const KEY_USERS = 'catalog_users_v2';
  const KEY_SESSION = 'fastmarket_active_session_v2';

  const state = {
    items: [],
    users: [],
    currentUser: null,
    diasAviso: 15,
    activeTab: 'activos',
    search: '',
    activosFilter: 'all',
    activosSort: 'fefo',
    invFilter: 'all',
    invSort: 'id_asc',
    editingId: null,
    editingFormMode: 'new',
    formActivo: true,
    formPhotoData: '',
    duplicateCandidateId: null,
    detailId: null,
    lightboxId: null,
    undoSnapshot: null,
    undoTimer: null,
    // Admin user editor state
    editingUsername: null,
    editorPermsDraft: {},
    // Camera state
    camStream: null,
    camFacing: 'environment',
    camAspect: '1:1',
    camTorchOn: false,
    camCapturedData: '',
    camTargetMode: 'form'
  };

  let quickPhotoTargetId = null;

  /* -------------------- Permission Check Helpers -------------------- */
  function can(permKey) {
    return Access.allows(state.currentUser, permKey);
  }

  function isAdmin() {
    return Boolean(state.currentUser && state.currentUser.role === 'admin');
  }

  function isOwnItem(item) {
    if (!state.currentUser || !item) return false;
    const u = state.currentUser.username.toLowerCase();
    const emp = (state.currentUser.empresa || '').trim().toLowerCase();
    if ((item.creadoPor || '').toLowerCase() === u) return true;
    if ((item.actualizadoPor || '').toLowerCase() === u) return true;
    if (emp && (item.proveedor || '').trim().toLowerCase() === emp) return true;
    return false;
  }

  function canAccessItem(item) {
    if (!state.currentUser) return false;
    if (isAdmin()) return true;
    if (can('scope.own_supplier')) {
      return isOwnItem(item);
    }
    return true;
  }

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

  let cloudEnabled = false;
  let cloudSyncInFlight = false;

  async function pushToCloud() {
    if (!cloudEnabled) return;
    try {
      cloudSyncInFlight = true;
      await fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: state.items,
          users: state.users,
          settings: { diasAviso: state.diasAviso },
          actor: state.currentUser ? state.currentUser.username : 'system'
        })
      });
    } catch (_) {
      // Offline fallback: IndexedDB already has the latest state
    } finally {
      cloudSyncInFlight = false;
    }
  }

  async function pullFromCloud(silent = false) {
    if (cloudSyncInFlight) return null;
    try {
      const resp = await fetch('/api/sync', { method: 'GET', cache: 'no-store' });
      if (!resp.ok) return null;
      const payload = await resp.json();
      if (!payload || !payload.cloud) {
        cloudEnabled = false;
        return null;
      }
      cloudEnabled = true;
      return payload;
    } catch (_) {
      return null;
    }
  }

  async function persistAll() {
    await dbSet(KEY_ITEMS, state.items);
    await dbSet(KEY_SETTINGS, { diasAviso: state.diasAviso });
    await dbSet(KEY_USERS, state.users);
    await pushToCloud();
  }

  function cloneSeed() {
    const raw = Array.isArray(window.FASTMARKET_SEED_DATA) ? window.FASTMARKET_SEED_DATA : [];
    return JSON.parse(JSON.stringify(raw));
  }

  /* -------------------- Authentication & Session Flow -------------------- */
  function showLoginScreen(errorMsg = '') {
    const screen = document.getElementById('authScreen');
    const errBox = document.getElementById('loginErrorBox');
    if (errorMsg) {
      errBox.textContent = errorMsg;
      errBox.classList.add('visible');
    } else {
      errBox.classList.remove('visible');
    }
    screen.classList.add('open');
  }

  function hideLoginScreen() {
    document.getElementById('authScreen').classList.remove('open');
    document.getElementById('loginErrorBox').classList.remove('visible');
  }

  function buildGuestAccount() {
    return {
      username: '__visitante__',
      displayName: 'Visitante',
      empresa: '',
      role: 'lectura',
      isGuest: true,
      enabled: true,
      permissions: Access.READ_ONLY_DEFAULTS()
    };
  }

  function enterGuestMode() {
    state.currentUser = buildGuestAccount();
    localStorage.setItem(KEY_SESSION, JSON.stringify({ username: '__visitante__', ts: Date.now() }));
    hideLoginScreen();
    applyPermissionVisibility();
    renderAll();
    showToast('Modo visitante (solo lectura)');
  }

  async function attemptLogin(usernameInput, passwordInput) {
    const uname = String(usernameInput || '').trim().toLowerCase();
    const pass = String(passwordInput || '');
    const account = state.users.find((u) => u.username.toLowerCase() === uname);
    if (!account) {
      showLoginScreen('Usuario o contraseña incorrectos.');
      return false;
    }
    if (account.enabled === false) {
      showLoginScreen('Esta cuenta está desactivada. Contacta al administrador.');
      return false;
    }
    const computedHash = await Access.hashPassword(pass, account.salt);
    if (computedHash !== account.passwordHash) {
      showLoginScreen('Usuario o contraseña incorrectos.');
      return false;
    }

    state.currentUser = account;
    localStorage.setItem(KEY_SESSION, JSON.stringify({ username: account.username, ts: Date.now() }));
    hideLoginScreen();
    applyPermissionVisibility();
    renderAll();
    syncExistingPushSubscription(true).then(() => maybeFireLocalOpenNotification());
    showToast(`Bienvenido, ${account.displayName || account.username}`);
    return true;
  }

  function logoutSession() {
    state.currentUser = null;
    localStorage.removeItem(KEY_SESSION);
    document.getElementById('usersModal').classList.remove('open');
    document.getElementById('loginPass').value = '';
    showLoginScreen();
  }

  /* -------------------- Web Push + Local Alert + iOS Install Engine -------------------- */
  const KEY_PUSH_BANNER_HIDE = 'fastmarket_hide_push_banner_v14';
  const KEY_LOCAL_NOTIF_LOG = 'fastmarket_local_notif_log_v14';
  let swRegistrationRef = null;
  let activePushSub = null;
  let pushBusy = false;

  function isIosDevice() {
    const ua = navigator.userAgent || '';
    const iOS = /iPad|iPhone|iPod/.test(ua);
    const iPadOS = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
    return iOS || iPadOS;
  }

  function isStandalonePwa() {
    return Boolean(
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
      window.navigator.standalone === true
    );
  }

  function isWebPushSupported() {
    return Boolean('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  async function ensureSwReady() {
    if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return null;
    if (swRegistrationRef) return swRegistrationRef;
    try {
      swRegistrationRef = await navigator.serviceWorker.register('./sw.js');
      await navigator.serviceWorker.ready;
      return swRegistrationRef;
    } catch (_) {
      return null;
    }
  }

  let pushChecked = false;

  async function syncExistingPushSubscription(registerWithServer = false) {
    if (!isWebPushSupported()) {
      pushChecked = true;
      activePushSub = null;
      refreshPushUiState();
      return null;
    }
    const reg = await ensureSwReady();
    if (!reg || !reg.pushManager) {
      pushChecked = true;
      activePushSub = null;
      refreshPushUiState();
      return null;
    }
    try {
      activePushSub = await reg.pushManager.getSubscription();
      pushChecked = true;
      refreshPushUiState();
      if (activePushSub && registerWithServer && state.currentUser && !state.currentUser.isGuest) {
        await fetch('/api/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'subscribe',
            subscription: activePushSub.toJSON(),
            username: state.currentUser.username,
            role: state.currentUser.role,
            empresa: state.currentUser.empresa || '',
            deviceLabel: isIosDevice() ? 'iOS PWA' : 'Móvil/Web'
          })
        }).catch(() => {});
      }
    } catch (_) {
      activePushSub = null;
    }
    pushChecked = true;
    refreshPushUiState();
    return activePushSub;
  }

  function refreshPushUiState() {
    const u = state.currentUser;
    const bellDot = document.getElementById('pushBellDot');
    const banner = document.getElementById('pushSmartBanner');
    const bannerTitle = document.getElementById('pushSmartBannerTitle');
    const bannerDesc = document.getElementById('pushSmartBannerDesc');
    const bannerBtn = document.getElementById('btnSmartBannerAction');

    const statusText = document.getElementById('pushStatusText');
    const statusBadge = document.getElementById('pushStatusBadge');
    const iosGuide = document.getElementById('iosInstallGuide');
    const toggleBtn = document.getElementById('btnTogglePushSub');
    const secRow = document.getElementById('pushSecondaryActions');
    const bcastBtn = document.getElementById('btnBroadcastPushNow');

    const visibleAlertCount = u
      ? state.items.filter((i) => i.activo && canAccessItem(i) && evaluateExpiry(i).inAlertWindow).length
      : 0;

    if (bellDot) {
      if (activePushSub) {
        bellDot.style.display = 'inline-block';
        bellDot.className = visibleAlertCount > 0 ? 'push-bell-dot' : 'push-bell-dot is-active-ok';
      } else if (visibleAlertCount > 0) {
        bellDot.style.display = 'inline-block';
        bellDot.className = 'push-bell-dot';
      } else {
        bellDot.style.display = 'none';
      }
    }

    const iosNeedsInstall = isIosDevice() && !isStandalonePwa();
    const perm = ('Notification' in window) ? Notification.permission : 'unsupported';

    if (iosNeedsInstall) {
      if (iosGuide) iosGuide.style.display = 'block';
      if (statusBadge) {
        statusBadge.textContent = 'Instalar en inicio';
        statusBadge.className = 'psc-badge warn';
      }
      if (statusText) {
        statusText.textContent = 'Agrega Fast Market a tu pantalla de inicio en Safari para desbloquear notificaciones en iPhone.';
      }
      if (toggleBtn) {
        toggleBtn.style.display = 'none';
      }
      if (secRow) secRow.style.display = 'none';
    } else if (!isWebPushSupported()) {
      if (iosGuide) iosGuide.style.display = isIosDevice() ? 'block' : 'none';
      if (statusBadge) {
        statusBadge.textContent = 'No compatible';
        statusBadge.className = 'psc-badge';
      }
      if (statusText) {
        statusText.textContent = isIosDevice()
          ? 'Requiere iOS 16.4+ y abrir la app desde el ícono en pantalla de inicio.'
          : 'Este navegador no soporta notificaciones Push en segundo plano.';
      }
      if (toggleBtn) toggleBtn.style.display = 'none';
      if (secRow) secRow.style.display = 'none';
    } else if (perm === 'denied') {
      if (iosGuide) iosGuide.style.display = 'none';
      if (statusBadge) {
        statusBadge.textContent = 'Bloqueadas';
        statusBadge.className = 'psc-badge warn';
      }
      if (statusText) {
        statusText.textContent = 'Permiso bloqueado en el teléfono. Habilita Notificaciones en Ajustes del navegador o del sistema.';
      }
      if (toggleBtn) toggleBtn.style.display = 'none';
      if (secRow) secRow.style.display = 'none';
    } else if (activePushSub) {
      if (iosGuide) iosGuide.style.display = 'none';
      if (statusBadge) {
        statusBadge.textContent = 'Activas';
        statusBadge.className = 'psc-badge on';
      }
      if (statusText) {
        statusText.textContent = 'Este dispositivo recibe alertas 2 veces al día y en movimientos con riesgo de caducidad.';
      }
      if (toggleBtn) {
        toggleBtn.style.display = 'inline-flex';
        toggleBtn.className = 'btn-secondary';
        toggleBtn.textContent = 'Desactivar en este celular';
      }
      if (secRow) {
        secRow.style.display = 'grid';
        const showAdminBcast = isAdmin();
        if (bcastBtn) bcastBtn.style.display = showAdminBcast ? 'inline-flex' : 'none';
        secRow.className = showAdminBcast ? 'psc-sec-row' : 'psc-sec-row single-col';
      }
    } else {
      if (iosGuide) iosGuide.style.display = 'none';
      if (statusBadge) {
        statusBadge.textContent = 'Inactivo';
        statusBadge.className = 'psc-badge';
      }
      if (statusText) {
        statusText.textContent = 'Actívalas para recibir avisos en tu celular aunque la app esté cerrada.';
      }
      if (toggleBtn) {
        toggleBtn.style.display = 'inline-flex';
        toggleBtn.className = 'btn-primary';
        toggleBtn.textContent = 'Activar alertas en este celular';
      }
      if (secRow) secRow.style.display = 'none';
    }

    // Smart top banner (non-intrusive, dismissible, hidden for guests or once subscribed)
    if (banner) {
      const dismissed = sessionStorage.getItem(KEY_PUSH_BANNER_HIDE) === '1' || localStorage.getItem(KEY_PUSH_BANNER_HIDE) === '1';
      if (!pushChecked || !u || u.isGuest || activePushSub || dismissed || perm === 'denied') {
        banner.style.display = 'none';
      } else if (iosNeedsInstall) {
        banner.className = 'push-smart-banner ios-mode';
        bannerTitle.textContent = 'Instala Fast Market en tu iPhone';
        bannerDesc.textContent = 'Toca Compartir ↑ y "Agregar a pantalla de inicio" para recibir notificaciones de caducidad.';
        bannerBtn.textContent = 'Ver pasos';
        banner.style.display = 'flex';
      } else if (isWebPushSupported()) {
        banner.className = 'push-smart-banner';
        bannerTitle.textContent = 'Activa notificaciones de caducidad';
        bannerDesc.textContent = 'Recibe avisos en tu celular 2 veces al día y al registrar lotes por vencer.';
        bannerBtn.textContent = 'Activar';
        banner.style.display = 'flex';
      } else {
        banner.style.display = 'none';
      }
    }
  }

  async function togglePushSubscription() {
    if (pushBusy) return;
    if (isIosDevice() && !isStandalonePwa()) {
      document.getElementById('thresholdModal').classList.add('open');
      refreshPushUiState();
      return;
    }
    if (!isWebPushSupported()) {
      showToast('Este navegador no soporta notificaciones Push');
      return;
    }

    pushBusy = true;
    const toggleBtn = document.getElementById('btnTogglePushSub');
    if (toggleBtn) toggleBtn.disabled = true;

    try {
      const reg = await ensureSwReady();
      if (!reg || !reg.pushManager) {
        showToast('No se pudo inicializar el servicio de alertas');
        return;
      }

      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        const ep = existing.endpoint;
        await existing.unsubscribe().catch(() => {});
        activePushSub = null;
        await fetch('/api/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'unsubscribe',
            endpoint: ep,
            username: state.currentUser ? state.currentUser.username : 'user'
          })
        }).catch(() => {});
        refreshPushUiState();
        showToast('Alertas desactivadas en este dispositivo');
        return;
      }

      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        refreshPushUiState();
        showToast('Debes permitir notificaciones en tu teléfono');
        return;
      }

      const keyResp = await fetch('/api/push', { method: 'GET', cache: 'no-store' });
      const keyData = await keyResp.json().catch(() => null);
      if (!keyData || !keyData.ready || !keyData.publicKey) {
        showToast('Conecta Supabase en Vercel para activar Push en segundo plano');
        refreshPushUiState();
        return;
      }

      const newSub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyData.publicKey)
      });

      const subResp = await fetch('/api/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'subscribe',
          subscription: newSub.toJSON(),
          username: state.currentUser ? state.currentUser.username : 'user',
          role: state.currentUser ? state.currentUser.role : 'lectura',
          empresa: (state.currentUser && state.currentUser.empresa) || '',
          deviceLabel: isIosDevice() ? 'iOS PWA' : 'Móvil/Web'
        })
      });

      if (!subResp.ok) {
        showToast('Error al guardar suscripción en la nube');
        return;
      }

      activePushSub = newSub;
      refreshPushUiState();
      showToast('¡Alertas activadas en este celular!');

      // Send an immediate confirmation / summary push right away
      await sendTestPushToMyDevice(true);
    } catch (_) {
      showToast('No se pudieron activar las notificaciones en este dispositivo');
    } finally {
      pushBusy = false;
      if (toggleBtn) toggleBtn.disabled = false;
      refreshPushUiState();
    }
  }

  async function sendTestPushToMyDevice(silentToast = false) {
    if (!activePushSub) {
      await syncExistingPushSubscription(false);
    }
    if (!activePushSub) {
      showToast('Primero activa las alertas en este celular');
      return;
    }
    try {
      const resp = await fetch('/api/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'test',
          subscription: activePushSub.toJSON(),
          username: state.currentUser ? state.currentUser.username : 'admin',
          role: state.currentUser ? state.currentUser.role : 'admin',
          empresa: (state.currentUser && state.currentUser.empresa) || ''
        })
      });
      const out = await resp.json().catch(() => ({}));
      if (out && out.ok && !silentToast) {
        showToast('Notificación de prueba enviada');
      } else if (!out.ok && !silentToast) {
        showToast('No llegó la prueba; intenta desactivar y volver a activar');
      }
    } catch (_) {
      if (!silentToast) showToast('Error de red al enviar prueba');
    }
  }

  async function broadcastManualPushAlert() {
    if (!isAdmin()) return;
    try {
      const resp = await fetch('/api/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'broadcast',
          username: state.currentUser ? state.currentUser.username : 'admin'
        })
      });
      const out = await resp.json().catch(() => ({}));
      if (out && out.sent > 0) {
        showToast(`Alerta enviada a ${out.sent} dispositivo(s)`);
      } else if (out && out.reason === 'no_risk_items') {
        showToast('No hay productos por caducar en este momento');
      } else {
        showToast('No hay dispositivos suscritos o sin lotes en alerta');
      }
    } catch (_) {
      showToast('Error al enviar aviso general');
    }
  }

  async function maybeFireLocalOpenNotification() {
    // Option 1 local fallback: fires at most 2x/day (morning & afternoon) or on new local risk items when Notification permission is granted and Web Push subscription isn't handling it
    if (!state.currentUser || state.currentUser.isGuest) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (activePushSub) return; // Server Web Push already handles 2x/day + movement pushes cleanly

    const riskItems = state.items.filter((i) => i.activo && canAccessItem(i) && evaluateExpiry(i).inAlertWindow);
    if (!riskItems.length) return;

    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const slot = now.getHours() < 15 ? 'am' : 'pm';
    const sig = `${todayKey}-${slot}-${riskItems.map((i) => `${i.id}:${i.fechaCaducidad}`).join(',')}`;

    let prevSig = '';
    try {
      prevSig = localStorage.getItem(KEY_LOCAL_NOTIF_LOG) || '';
    } catch (_) {}
    if (prevSig === sig) return;

    try {
      localStorage.setItem(KEY_LOCAL_NOTIF_LOG, sig);
    } catch (_) {}

    const expiredCount = riskItems.filter((i) => evaluateExpiry(i).code === 'expired').length;
    const soonCount = riskItems.length - expiredCount;
    const parts = [];
    if (expiredCount > 0) parts.push(`${expiredCount} caducado(s)`);
    if (soonCount > 0) parts.push(`${soonCount} próximo(s) a vencer`);

    const title = `⚠️ Fast Market: ${parts.join(' · ')}`;
    const body = riskItems
      .slice(0, 3)
      .map((i) => `${i.nombre} (${evaluateExpiry(i).label})`)
      .join(', ');

    const reg = await ensureSwReady();
    if (reg && reg.showNotification) {
      reg.showNotification(title, {
        body,
        icon: './brand/app-icon-192.png',
        badge: './brand/favicon-64.png',
        tag: `fm-local-${todayKey}-${slot}`,
        data: { url: './?tab=caducar', tab: 'caducar' }
      }).catch(() => {});
    }
  }

  function applyPermissionVisibility() {
    const u = state.currentUser;
    if (!u) return;

    const roleMeta = Access.ROLE_PRESETS[u.role] || Access.ROLE_PRESETS.lectura;
    document.getElementById('activeUserLabel').textContent = u.displayName || u.username;
    const dot = document.getElementById('activeRoleDot');
    dot.className = `role-dot ${roleMeta.badgeClass}`;

    // Tab visibility based on view permissions
    const canActivos = can('activos.view');
    const canCaducar = can('caducar.view');
    const canInv = can('inventario.view');

    document.getElementById('dTabActivos').style.display = canActivos ? 'inline-flex' : 'none';
    document.getElementById('mTabActivos').style.display = canActivos ? 'flex' : 'none';
    document.getElementById('dTabCaducar').style.display = canCaducar ? 'inline-flex' : 'none';
    document.getElementById('mTabCaducar').style.display = canCaducar ? 'flex' : 'none';
    document.getElementById('dTabInventario').style.display = canInv ? 'inline-flex' : 'none';
    document.getElementById('mTabInventario').style.display = canInv ? 'flex' : 'none';

    document.getElementById('chipBitacora').style.display = can('bitacora.view') ? 'inline-block' : 'none';

    const isSupplierRole = u.role === 'proveedor';
    document.getElementById('chipActivosMine').style.display = isSupplierRole ? 'inline-block' : 'none';
    document.getElementById('chipInvMine').style.display = isSupplierRole ? 'inline-block' : 'none';

    // Add / Camera FABs & Desktop CTAs
    const canCreate = can('products.create');
    const canPhoto = can('products.photo');
    document.getElementById('btnDesktopAdd').style.display = canCreate ? 'inline-flex' : 'none';
    document.getElementById('btnFabAdd').style.display = canCreate ? 'inline-flex' : 'none';
    document.getElementById('btnDesktopPhotoAdd').style.display = canCreate && canPhoto ? 'inline-flex' : 'none';
    document.getElementById('btnFabPhotoAdd').style.display = canCreate && canPhoto ? 'inline-flex' : 'none';
    document.getElementById('btnSearchCamera').style.display = canCreate && canPhoto ? 'inline-flex' : 'none';
    document.getElementById('mobileFabCluster').style.display = (canCreate || canPhoto) ? '' : 'none';

    // Threshold & Alerts Bell button (all logged-in accounts can configure notifications; only threshold.edit can change days)
    const canEditDays = can('threshold.edit');
    document.getElementById('btnOpenThreshold').style.display = u.isGuest ? 'none' : 'inline-flex';
    document.getElementById('thresholdQuickBtnsWrap').style.display = canEditDays ? 'flex' : 'none';
    const threshCfgSec = document.getElementById('thresholdConfigSection');
    if (threshCfgSec) threshCfgSec.style.display = canEditDays ? 'flex' : 'none';
    const btnSaveThresh = document.getElementById('btnSaveThreshold');
    if (btnSaveThresh) btnSaveThresh.style.display = canEditDays ? 'inline-flex' : 'none';
    refreshPushUiState();

    const canAnyData = can('data.export') || can('excel.read') || can('data.import');
    document.getElementById('btnOpenDataModal').style.display = canAnyData ? 'inline-flex' : 'none';
    document.getElementById('cardExportData').style.display = can('data.export') ? 'flex' : 'none';
    document.getElementById('cardImportData').style.display = (can('excel.read') || can('data.import')) ? 'flex' : 'none';
    document.getElementById('cardResetData').style.display = isAdmin() ? 'flex' : 'none';

    // Ensure current tab is allowed
    const allowedTabs = [];
    if (canActivos) allowedTabs.push('activos');
    if (canCaducar) allowedTabs.push('caducar');
    if (canInv) allowedTabs.push('inventario');
    if (allowedTabs.length && !allowedTabs.includes(state.activeTab)) {
      switchTab(allowedTabs[0]);
    }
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
        label: 'Sin fecha',
        daysLeft: null,
        relativeText: '',
        inAlertWindow: false,
        barPct: 0,
        barColor: '#94A3B8'
      };
    }
    const dt = parseIsoDateLocal(item.fechaCaducidad);
    if (!dt) {
      return {
        code: 'nodate',
        label: 'Sin fecha',
        daysLeft: null,
        relativeText: '',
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
        relativeText: `-${abs}d`,
        inAlertWindow: true,
        barPct: 100,
        barColor: '#DC2626'
      };
    }
    if (daysLeft === 0) {
      return {
        code: 'urgent',
        label: 'Hoy',
        daysLeft: 0,
        relativeText: 'Hoy',
        inAlertWindow: true,
        barPct: 8,
        barColor: '#EA580C'
      };
    }
    const urgentCutoff = Math.min(7, threshold);
    if (daysLeft <= urgentCutoff) {
      return {
        code: 'urgent',
        label: `${daysLeft}d`,
        daysLeft,
        relativeText: `${daysLeft}d`,
        inAlertWindow: true,
        barPct: Math.max(12, Math.round((daysLeft / Math.max(threshold, 15)) * 100)),
        barColor: '#EA580C'
      };
    }
    if (daysLeft <= threshold) {
      return {
        code: 'warning',
        label: `${daysLeft}d`,
        daysLeft,
        relativeText: `${daysLeft}d`,
        inAlertWindow: true,
        barPct: Math.min(85, Math.max(25, Math.round((daysLeft / Math.max(threshold * 1.5, 30)) * 100))),
        barColor: '#D97706'
      };
    }
    return {
      code: 'valid',
      label: 'Vigente',
      daysLeft,
      relativeText: `${daysLeft}d`,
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
    const byProv = (item.proveedor || '').toLowerCase().includes(q);
    return byName || byId || byCode || byProv;
  }

  function nextProductId() {
    if (!state.items.length) return 1;
    return Math.max(...state.items.map((i) => Number(i.id) || 0)) + 1;
  }

  /* -------------------- Undo & Audit Log -------------------- */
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

  function actorTag() {
    if (!state.currentUser) return 'sistema';
    const name = state.currentUser.displayName || state.currentUser.username;
    const emp = state.currentUser.empresa ? ` (${state.currentUser.empresa})` : '';
    return `${name}${emp}`;
  }

  function appendLog(item, tipo, detalle) {
    if (!Array.isArray(item.historial)) item.historial = [];
    const nowIso = new Date().toISOString();
    item.actualizadoEn = nowIso;
    if (state.currentUser) {
      item.actualizadoPor = state.currentUser.username;
    }
    item.historial.unshift({
      fecha: nowIso,
      tipo,
      actor: actorTag(),
      detalle: `${detalle} · por ${actorTag()}`
    });
    if (item.historial.length > 45) item.historial.length = 45;
  }

  /* -------------------- Sorting -------------------- */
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
      const ea = evaluateExpiry(a);
      const eb = evaluateExpiry(b);
      const da = ea.daysLeft === null ? 999999 : ea.daysLeft;
      const db = eb.daysLeft === null ? 999999 : eb.daysLeft;
      if (da !== db) return da - db;
      return (a.nombre || '').localeCompare(b.nombre || '', 'es');
    });
    return arr;
  }

  /* -------------------- Multi-Batch (Lotes / Múltiples Fechas) Helpers -------------------- */
  function getItemBatches(item) {
    if (Array.isArray(item.lotes) && item.lotes.length > 0) {
      return item.lotes
        .filter((b) => b && (b.cantidad === null || b.cantidad === undefined || Number(b.cantidad) > 0))
        .map((b) => ({
          fecha: b.fecha || '',
          cantidad: b.cantidad === null || b.cantidad === undefined ? 1 : Math.max(1, parseInt(b.cantidad, 10) || 1)
        }))
        .sort((a, b) => {
          if (!a.fecha && !b.fecha) return 0;
          if (!a.fecha) return 1;
          if (!b.fecha) return -1;
          return a.fecha.localeCompare(b.fecha);
        });
    }
    return [];
  }

  function mergeDuplicateBatchDates(rawList) {
    const map = new Map();
    for (const row of rawList) {
      const f = (row.fecha || '').trim().slice(0, 10);
      const q = Math.max(1, parseInt(row.cantidad, 10) || 1);
      map.set(f, (map.get(f) || 0) + q);
    }
    return Array.from(map.entries())
      .map(([fecha, cantidad]) => ({ fecha, cantidad }))
      .sort((a, b) => {
        if (!a.fecha && !b.fecha) return 0;
        if (!a.fecha) return 1;
        if (!b.fecha) return -1;
        return a.fecha.localeCompare(b.fecha);
      });
  }

  function syncItemFromBatches(item) {
    if (!Array.isArray(item.lotes)) return;
    const clean = mergeDuplicateBatchDates(item.lotes.filter((b) => (parseInt(b.cantidad, 10) || 0) > 0));
    item.lotes = clean;
    if (clean.length === 0) {
      item.stock = 0;
      item.activo = false;
    } else {
      item.stock = clean.reduce((sum, b) => sum + b.cantidad, 0);
      const dated = clean.find((b) => b.fecha);
      item.fechaCaducidad = dated ? dated.fecha : '';
      item.activo = true;
    }
  }

  function syncMultiBatchFormUI(justEnteredMulti = false) {
    const extraRows = document.querySelectorAll('#extraBatchesList .extra-batch-row');
    const primaryRow = document.getElementById('primaryDateRow');
    const primaryQty = document.getElementById('fPrimaryQty');
    const spacer = document.getElementById('primaryDateSpacer');
    const stockInput = document.getElementById('fStock');
    if (!primaryRow || !primaryQty || !stockInput) return;

    const isMulti = extraRows.length > 0;
    primaryRow.classList.toggle('multi-mode', isMulti);
    primaryQty.style.display = isMulti ? 'block' : 'none';
    if (spacer) spacer.style.display = isMulti ? 'block' : 'none';

    if (isMulti) {
      if (justEnteredMulti) {
        const curStock = parseInt(stockInput.value, 10);
        primaryQty.value = String(curStock > 0 ? curStock : 1);
      }
      let total = Math.max(1, parseInt(primaryQty.value, 10) || 1);
      extraRows.forEach((r) => {
        total += Math.max(1, parseInt(r.querySelector('.eb-qty')?.value, 10) || 1);
      });
      stockInput.value = String(total);
      stockInput.readOnly = true;
    } else {
      if (stockInput.readOnly) {
        stockInput.readOnly = false;
        const pVal = parseInt(primaryQty.value, 10);
        if (pVal > 0) stockInput.value = String(pVal);
      }
    }
    updateFormComputedExpiry();
  }

  function addExtraBatchRowUI(fechaVal = '', qtyVal = '1') {
    const container = document.getElementById('extraBatchesList');
    if (!container) return;
    const wasSingle = container.querySelectorAll('.extra-batch-row').length === 0;
    const row = document.createElement('div');
    row.className = 'extra-batch-row';
    row.innerHTML = `
      <input type="date" class="eb-date" value="${escapeHtml(fechaVal)}">
      <input type="number" class="eb-qty" min="1" step="1" value="${escapeHtml(qtyVal)}" aria-label="Cantidad">
      <button type="button" class="extra-batch-del" title="Quitar">✕</button>
    `;
    row.querySelector('.eb-qty').addEventListener('input', () => syncMultiBatchFormUI(false));
    row.querySelector('.eb-date').addEventListener('change', () => updateFormComputedExpiry());
    row.querySelector('.extra-batch-del').addEventListener('click', () => {
      row.remove();
      syncMultiBatchFormUI(false);
    });
    container.appendChild(row);
    syncMultiBatchFormUI(wasSingle);
  }

  function readExtraBatchRowsUI() {
    const rows = document.querySelectorAll('#extraBatchesList .extra-batch-row');
    const out = [];
    rows.forEach((r) => {
      const f = r.querySelector('.eb-date')?.value || '';
      const q = Math.max(1, parseInt(r.querySelector('.eb-qty')?.value, 10) || 1);
      out.push({ fecha: f, cantidad: q });
    });
    return out;
  }

  /* -------------------- Product Card Renderer (Respects Permissions!) -------------------- */
  function renderProductCard(item, contextTab) {
    const exp = evaluateExpiry(item);
    const statusClass = item.activo ? `status-${exp.code}` : 'is-inactive';
    const stockDisplay = item.stock !== null && item.stock !== undefined ? `${item.stock}` : '—';
    const stockClass = item.stock !== null && item.stock !== undefined ? '' : 'uncounted';

    const allowPhoto = can('products.photo');
    const allowStockIn = can('stock.in');
    const allowStockOut = can('stock.out');
    const allowEdit = can('products.edit') || can('expiry.edit');
    const allowMerma = can('merma.retire');

    let thumbHtml = '';
    if (item.foto) {
      thumbHtml = `<img src="${escapeHtml(item.foto)}" alt="${escapeHtml(item.nombre)}" class="p-thumb" loading="lazy" data-action="zoom" data-id="${item.id}">`;
    } else if (allowPhoto) {
      thumbHtml = `
        <button type="button" class="p-no-photo-btn" data-action="quick-photo" data-id="${item.id}" title="Tomar foto con cámara">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
          <span>+ Foto</span>
        </button>`;
    } else {
      thumbHtml = `<span style="font-size:0.68rem;color:var(--text-light);font-weight:700;">Sin foto</span>`;
    }

    let pillHtml = `<span class="state-pill ${exp.code}">${escapeHtml(exp.label)}</span>`;
    if (!item.activo) {
      pillHtml = `<span class="state-pill inactive-tag">Inactivo</span>`;
    }

    const supplierBadge = item.proveedor
      ? `<span class="supplier-tag">${escapeHtml(item.proveedor)}</span>`
      : '';

    const lifeBarHtml = item.activo && item.fechaCaducidad
      ? `<div class="life-track"><div class="life-fill" style="width:${exp.barPct}%;background:${exp.barColor};"></div></div>`
      : '';

    const stepperHtml = `
      <div class="stepper">
        ${allowStockOut ? `<button type="button" class="step-btn" data-action="dec" data-id="${item.id}" title="Descontar unidad">−</button>` : ''}
        <button type="button" class="step-val ${stockClass}" data-action="set-stock" data-id="${item.id}" title="Toca para escribir cantidad exacta">${escapeHtml(stockDisplay)}</button>
        ${allowStockIn ? `<button type="button" class="step-btn" data-action="inc" data-id="${item.id}" title="Sumar unidad">+</button>` : ''}
      </div>
    `;

    let rightBtnsHtml = '';
    if (contextTab === 'caducar') {
      rightBtnsHtml = `
        <div class="card-btns">
          ${allowMerma ? `<button type="button" class="mini-btn danger-soft" data-action="merma" data-id="${item.id}">Retirar</button>` : ''}
          ${allowStockIn || can('expiry.edit') ? `<button type="button" class="mini-btn accent" data-action="restock" data-id="${item.id}">+ Lote</button>` : ''}
        </div>
      `;
    } else if (!item.activo) {
      rightBtnsHtml = `
        <div class="card-btns">
          ${allowEdit ? `<button type="button" class="mini-btn" data-action="edit" data-id="${item.id}">Editar</button>` : ''}
          ${allowStockIn ? `<button type="button" class="mini-btn accent" data-action="restock" data-id="${item.id}">+ Surtir</button>` : ''}
        </div>
      `;
    } else {
      rightBtnsHtml = `
        <div class="card-btns">
          ${allowEdit ? `<button type="button" class="mini-btn" data-action="edit" data-id="${item.id}">Editar</button>` : ''}
          ${allowStockIn ? `<button type="button" class="mini-btn accent" data-action="restock" data-id="${item.id}">+ Lote</button>` : ''}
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
              <span>${escapeHtml(formatDateHuman(item.fechaCaducidad))}</span>
              ${getItemBatches(item).length > 1 ? `<button type="button" class="batches-pill-btn" data-action="detail" data-id="${item.id}">${getItemBatches(item).length} fechas ▾</button>` : ''}
              ${supplierBadge}
            </div>
          </div>
        </div>
        ${lifeBarHtml}
        <div class="p-actions">
          ${!item.activo ? `<span></span>` : stepperHtml}
          ${rightBtnsHtml}
        </div>
      </article>
    `;
  }

  /* -------------------- Main Render Cycle -------------------- */
  function renderExpiredAlert() {
    const panel = document.getElementById('panel-activos');
    let btn = document.getElementById('expiredAlert');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'expiredAlert';
      btn.addEventListener('click', () => switchTab('caducar'));
      panel.prepend(btn);
    }
    const n = state.items.filter((x) => x.activo && canAccessItem(x) && evaluateExpiry(x).daysLeft < 0 && x.fechaCaducidad).length;
    btn.hidden = !n || !can('caducar.view');
    btn.textContent = n === 1 ? '1 caducado en existencia' : `${n} caducados en existencia`;
  }

  function renderAll() {
    renderExpiredAlert();
    if (!state.currentUser) return;

    const visibleItems = state.items.filter(canAccessItem);
    const activeItems = visibleItems.filter((i) => i.activo);
    const alertItems = activeItems.filter((i) => evaluateExpiry(i).inAlertWindow);
    const expiredActiveCount = activeItems.filter((i) => evaluateExpiry(i).code === 'expired').length;
    const validActiveCount = activeItems.filter((i) => evaluateExpiry(i).code === 'valid').length;
    const noPhotoActiveCount = activeItems.filter((i) => !i.foto).length;

    document.getElementById('headerSubStats').textContent =
      `Inventario · ${activeItems.length} activos`;
    document.getElementById('thresholdPillLabel').textContent = `${state.diasAviso}d`;
    refreshPushUiState();

    ['dBadgeActivos', 'mBadgeActivos'].forEach((id) => {
      document.getElementById(id).textContent = activeItems.length;
    });
    ['dBadgeCaducar', 'mBadgeCaducar'].forEach((id) => {
      const el = document.getElementById(id);
      el.textContent = alertItems.length;
      el.classList.toggle('danger', alertItems.length > 0);
    });
    ['dBadgeInventario', 'mBadgeInventario'].forEach((id) => {
      document.getElementById(id).textContent = visibleItems.length;
    });

    // TAB 1: ACTIVOS
    document.getElementById('activosKpiGrid').innerHTML = `
      <button type="button" class="kpi-card ${state.activosFilter === 'all' ? 'active-filter' : ''}" data-akpi="all">
        <span class="kpi-label">Activos</span>
        <span class="kpi-val">${activeItems.length}</span>
      </button>
      <button type="button" class="kpi-card kpi-valid ${state.activosFilter === 'valid' ? 'active-filter' : ''}" data-akpi="valid">
        <span class="kpi-label">Vigentes</span>
        <span class="kpi-val">${validActiveCount}</span>
      </button>
      <button type="button" class="kpi-card ${expiredActiveCount > 0 ? 'kpi-danger' : 'kpi-warn'} ${state.activosFilter === 'alert' ? 'active-filter' : ''}" data-akpi="alert">
        <span class="kpi-label">Por caducar</span>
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
    if (state.activosFilter === 'mine') {
      filteredActivos = filteredActivos.filter(isOwnItem);
    } else if (state.activosFilter === 'alert') {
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
          <h3>Sin productos</h3>
          ${can('products.create') ? '<button type="button" class="btn-primary" id="btnEmptyActivosAdd" style="margin-top:8px;">+ Nuevo</button>' : ''}
        </div>
      `;
    } else {
      activosListEl.innerHTML = filteredActivos.map((item) => renderProductCard(item, 'activos')).join('');
    }

    // TAB 2: POR CADUCAR
    document.getElementById('caducarBannerTitle').textContent =
      `Aviso: ${state.diasAviso} días`;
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
          <h3>Sin alertas</h3>
        </div>
      `;
    } else {
      let sectionsHtml = '';
      if (grpExpired.length) {
        sectionsHtml += `
          <div class="alert-section">
            <div class="alert-sec-head">
              <h3 class="alert-sec-title"><span class="dot red"></span> Caducados (${grpExpired.length})</h3>
            </div>
            <div class="products-grid">${grpExpired.map((i) => renderProductCard(i, 'caducar')).join('')}</div>
          </div>
        `;
      }
      if (grpUrgent.length) {
        sectionsHtml += `
          <div class="alert-section">
            <div class="alert-sec-head">
              <h3 class="alert-sec-title"><span class="dot orange"></span> Próximos 7 días (${grpUrgent.length})</h3>
            </div>
            <div class="products-grid">${grpUrgent.map((i) => renderProductCard(i, 'caducar')).join('')}</div>
          </div>
        `;
      }
      if (grpWarning.length) {
        sectionsHtml += `
          <div class="alert-section">
            <div class="alert-sec-head">
              <h3 class="alert-sec-title"><span class="dot amber"></span> Próximos ${state.diasAviso} días (${grpWarning.length})</h3>
            </div>
            <div class="products-grid">${grpWarning.map((i) => renderProductCard(i, 'caducar')).join('')}</div>
          </div>
        `;
      }
      caducarEl.innerHTML = sectionsHtml;
    }

    // TAB 3: INVENTARIO
    const inactiveCount = visibleItems.length - activeItems.length;
    const totalNoPhoto = visibleItems.filter((i) => !i.foto).length;

    document.getElementById('inventarioKpiGrid').innerHTML = `
      <button type="button" class="kpi-card ${state.invFilter === 'all' ? 'active-filter' : ''}" data-ikpi="all">
        <span class="kpi-label">Total</span>
        <span class="kpi-val">${visibleItems.length}</span>
      </button>
      <button type="button" class="kpi-card kpi-valid ${state.invFilter === 'active' ? 'active-filter' : ''}" data-ikpi="active">
        <span class="kpi-label">Activos</span>
        <span class="kpi-val">${activeItems.length}</span>
      </button>
      <button type="button" class="kpi-card ${state.invFilter === 'inactive' ? 'active-filter' : ''}" data-ikpi="inactive">
        <span class="kpi-label">Inactivos</span>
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

    if (state.invFilter === 'bitacora' && can('bitacora.view')) {
      invListEl.style.display = 'none';
      bitacoraEl.style.display = 'flex';
      renderBitacora(bitacoraEl, visibleItems);
    } else {
      invListEl.style.display = 'grid';
      bitacoraEl.style.display = 'none';

      let invFiltered = visibleItems.filter(matchesSearch);
      if (state.invFilter === 'mine') invFiltered = invFiltered.filter(isOwnItem);
      else if (state.invFilter === 'active') invFiltered = invFiltered.filter((i) => i.activo);
      else if (state.invFilter === 'inactive') invFiltered = invFiltered.filter((i) => !i.activo);
      else if (state.invFilter === 'nophoto') invFiltered = invFiltered.filter((i) => !i.foto);

      invFiltered = sortItems(invFiltered, state.invSort);
      if (!invFiltered.length) {
        invListEl.innerHTML = `
          <div class="empty-box" style="grid-column: 1 / -1;">
            <h3>Sin resultados</h3>
          </div>
        `;
      } else {
        invListEl.innerHTML = invFiltered.map((i) => renderProductCard(i, 'inventario')).join('');
      }
    }
  }

  function renderBitacora(container, visibleItems) {
    const events = [];
    visibleItems.forEach((item) => {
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
    const top = events.slice(0, 90);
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

  /* -------------------- Stock & Merma Actions (Permission Guarded) -------------------- */
  async function adjustStock(id, delta) {
    if (delta > 0 && !can('stock.in')) {
      showToast('Tu usuario no tiene permiso para sumar stock');
      return;
    }
    if (delta < 0 && !can('stock.out')) {
      showToast('Tu usuario no tiene permiso para descontar salidas');
      return;
    }

    const item = state.items.find((x) => x.id === id);
    if (!item || !canAccessItem(item)) return;
    saveUndoSnapshot();

    const batches = getItemBatches(item);
    if (batches.length > 0) {
      if (delta > 0) {
        batches[0].cantidad += delta;
        item.lotes = batches;
        syncItemFromBatches(item);
        appendLog(item, 'entrada', `+${delta} · Stock: ${item.stock}`);
      } else {
        batches[0].cantidad = Math.max(0, batches[0].cantidad + delta);
        item.lotes = batches;
        syncItemFromBatches(item);
        appendLog(item, item.stock === 0 ? 'agotado' : 'salida', `${delta} · Stock: ${item.stock}`);
      }
      await persistAll();
      renderAll();
      showToast(`${item.nombre}: ${item.stock}`, true);
      return;
    }

    if (delta > 0) {
      const current = item.stock === null || item.stock === undefined ? (item.activo ? 1 : 0) : item.stock;
      item.stock = current + delta;
      item.activo = true;
      appendLog(item, 'entrada', `+${delta} · Stock: ${item.stock}`);
      await persistAll();
      renderAll();
      showToast(`${item.nombre}: ${item.stock}`, true);
    } else {
      if (item.stock === null || item.stock === undefined) {
        item.stock = 0;
        item.activo = false;
        appendLog(item, 'baja', 'Agotado');
        await persistAll();
        renderAll();
        showToast(`${item.nombre} agotado`, true);
        return;
      }
      const next = Math.max(0, item.stock + delta);
      item.stock = next;
      if (next === 0) {
        item.activo = false;
        appendLog(item, 'agotado', 'Stock 0');
        showToast(`${item.nombre} agotado`, true);
      } else {
        appendLog(item, 'salida', `${delta} · Stock: ${item.stock}`);
        showToast(`${item.nombre}: ${item.stock}`, true);
      }
      await persistAll();
      renderAll();
    }
  }

  async function retirarPorMerma(id) {
    if (!can('merma.retire')) {
      showToast('No tienes permiso para retirar merma');
      return;
    }
    const item = state.items.find((x) => x.id === id);
    if (!item || !canAccessItem(item)) return;
    saveUndoSnapshot();
    const batches = getItemBatches(item);
    if (batches.length > 1) {
      const removedBatch = batches.shift();
      item.lotes = batches;
      syncItemFromBatches(item);
      appendLog(item, 'merma', `Lote retirado (${removedBatch.cantidad} · ${removedBatch.fecha || 'Sin fecha'})`);
      await persistAll();
      renderAll();
      showToast(`Lote retirado de ${item.nombre}`, true);
      return;
    }
    const prevStock = item.stock !== null && item.stock !== undefined ? `${item.stock} pzs` : 'lote';
    item.lotes = [];
    item.activo = false;
    item.stock = 0;
    appendLog(item, 'merma', `Retirado por merma (${prevStock})`);
    await persistAll();
    renderAll();
    showToast(`Retirado: ${item.nombre}`, true);
  }

  async function promptExactStock(id) {
    if (!can('stock.in') && !can('stock.out')) return;
    const item = state.items.find((x) => x.id === id);
    if (!item || !canAccessItem(item)) return;
    if (getItemBatches(item).length > 1) {
      openDetailModal(id);
      return;
    }
    const currentStr = item.stock !== null && item.stock !== undefined ? String(item.stock) : '';
    const ans = window.prompt(`Stock (${item.nombre}):`, currentStr);
    if (ans === null) return;
    const clean = ans.trim();
    saveUndoSnapshot();
    if (clean === '') {
      item.stock = null;
      appendLog(item, 'edicion', 'Stock dejado sin conteo fijo');
    } else {
      const num = Math.max(0, parseInt(clean, 10) || 0);
      if (!can('stock.out') && item.stock !== null && num < item.stock) {
        showToast('Tu usuario solo puede incrementar existencias');
        return;
      }
      item.stock = num;
      if (num === 0 && can('stock.out')) {
        item.activo = false;
        appendLog(item, 'agotado', 'Stock ajustado a 0 → movido a Inactivo');
      } else {
        if (num > 0) item.activo = true;
        appendLog(item, 'edicion', `Stock ajustado manualmente a ${num} pzs`);
      }
    }
    await persistAll();
    renderAll();
    showToast(`Stock actualizado: ${item.nombre}`, true);
  }

  /* -------------------- Product Form Modal (Supplier & Admin Aware) -------------------- */
  function setFormActivoUI(isActive) {
    state.formActivo = Boolean(isActive);
    document.getElementById('btnSegActivo').classList.toggle('active-on', state.formActivo);
    document.getElementById('btnSegInactivo').classList.toggle('inactive-on', !state.formActivo);
  }

  function setFormPhotoUI(dataUrl) {
    state.formPhotoData = dataUrl || '';
    const img = document.getElementById('formPhotoImg');
    const blurBg = document.getElementById('formPhotoBlurBg');
    const empty = document.getElementById('formPhotoEmpty');
    const rem = document.getElementById('btnRemoveFormPhoto');
    const rot = document.getElementById('btnRotateFormPhoto');
    if (state.formPhotoData) {
      img.src = state.formPhotoData;
      img.style.display = 'block';
      if (blurBg) {
        blurBg.src = state.formPhotoData;
        blurBg.style.display = 'block';
      }
      empty.style.display = 'none';
      const allowP = can('products.photo');
      rem.style.display = allowP ? 'inline-block' : 'none';
      if (rot) rot.style.display = allowP ? 'inline-block' : 'none';
    } else {
      img.src = '';
      img.style.display = 'none';
      if (blurBg) {
        blurBg.src = '';
        blurBg.style.display = 'none';
      }
      empty.style.display = 'flex';
      rem.style.display = 'none';
      if (rot) rot.style.display = 'none';
    }
  }

  function rotateDataUrl90(dataUrl) {
    return new Promise((resolve) => {
      if (!dataUrl) { resolve(''); return; }
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalHeight || img.height;
        canvas.height = img.naturalWidth || img.width;
        const ctx = canvas.getContext('2d');
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(img, -(img.naturalWidth || img.width) / 2, -(img.naturalHeight || img.height) / 2);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  function updateFormComputedExpiry() {
    const dates = [];
    const mainF = document.getElementById('fFecha')?.value || '';
    if (mainF) dates.push(mainF);
    document.querySelectorAll('#extraBatchesList .eb-date').forEach((inp) => {
      if (inp.value) dates.push(inp.value);
    });
    dates.sort();
    const fecha = dates[0] || '';
    const preview = evaluateExpiry({ fechaCaducidad: fecha, activo: state.formActivo });
    const box = document.getElementById('fComputedState');
    const cleanWord = !fecha
      ? 'Sin fecha'
      : preview.code === 'expired'
      ? 'Caducado'
      : preview.code === 'valid'
      ? 'Vigente'
      : 'Por caducar';
    box.textContent = cleanWord;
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

  /* ---------- Escáner de códigos de barras ---------- */
  function startScanner(onCode) {
    if (!window.ZXing || !navigator.mediaDevices) { showToast('Este navegador no permite escanear'); return; }
    const box = document.createElement('div');
    box.className = 'scan-layer';
    box.innerHTML = '<video playsinline muted></video><div class="scan-frame"></div><p>Centra el código de barras en el recuadro</p><button type="button">Cancelar</button>';
    document.body.appendChild(box);
    const reader = new ZXing.BrowserMultiFormatReader();
    let done = false;
    const close = () => { done = true; reader.reset(); box.remove(); };
    box.querySelector('button').addEventListener('click', close);
    reader.decodeFromConstraints({ video: { facingMode: 'environment' } }, box.querySelector('video'), (result) => {
      if (!result || done) return;
      close();
      if (navigator.vibrate) navigator.vibrate(80);
      onCode(result.getText().trim());
    }).then(() => { if (done) reader.reset(); })
      .catch(() => { close(); showToast('No se pudo abrir la cámara. Revisa el permiso'); });
  }

  function scanProduct() {
    startScanner((code) => {
      const item = state.items.find((x) => String(x.codigo || '').trim() === code && canAccessItem(x));
      if (item) { openDetailModal(item.id); return; }
      openProductModal('new');
      if (can('products.create')) {
        document.getElementById('fCodigo').value = code;
        showToast('Código nuevo: completa nombre y fecha');
      }
    });
  }

  function openProductModal(mode, itemId = null, preloadedPhoto = '') {
    if (mode === 'new' && !can('products.create')) {
      showToast('Tu cuenta no tiene permiso para crear nuevos productos');
      return;
    }
    if (mode === 'restock' && !can('stock.in') && !can('expiry.edit')) {
      showToast('Tu cuenta no tiene permiso para surtir lotes');
      return;
    }
    if (mode === 'edit' && !can('products.edit') && !can('expiry.edit')) {
      showToast('Tu cuenta no tiene permiso para editar productos');
      return;
    }

    state.editingFormMode = mode;
    const modal = document.getElementById('productModal');
    const title = document.getElementById('productModalTitle');
    const delBtn = document.getElementById('btnDeleteProduct');
    document.getElementById('dupBanner').classList.remove('visible');
    document.getElementById('extraBatchesList').innerHTML = '';
    document.getElementById('fStock').readOnly = false;
    document.getElementById('fPrimaryQty').value = '1';
    syncMultiBatchFormUI(false);
    state.duplicateCandidateId = null;

    // Apply field-level locks based on granular permissions
    const allowPhoto = can('products.photo');
    const allowEditInfo = mode === 'new' ? can('products.create') : can('products.edit');
    const allowExpiry = can('expiry.edit');
    const allowStockIn = can('stock.in');
    const allowStockOut = can('stock.out');

    document.getElementById('formPhotoButtons').style.display = allowPhoto ? 'grid' : 'none';
    document.getElementById('fNombre').readOnly = !allowEditInfo;
    document.getElementById('fCodigo').readOnly = !allowEditInfo;
    document.getElementById('fFecha').disabled = !allowExpiry;
    document.getElementById('quickDatesRow').style.display = allowExpiry ? 'flex' : 'none';
    document.getElementById('btnAddExtraBatchRow').style.display = (allowExpiry && allowStockIn) ? 'inline-flex' : 'none';
    document.getElementById('fStock').disabled = !(allowStockIn || allowStockOut);
    document.getElementById('btnSegInactivo').disabled = !allowStockOut && !isAdmin();

    const defaultSupplierName =
      state.currentUser && state.currentUser.role === 'proveedor'
        ? state.currentUser.empresa || ''
        : '';

    if (mode === 'new') {
      state.editingId = null;
      title.textContent = 'Nuevo producto';
      document.getElementById('fId').value = nextProductId();
      document.getElementById('fNombre').value = '';
      document.getElementById('fFecha').value = '';
      document.getElementById('fStock').value = '1';
      document.getElementById('fCodigo').value = '';
      document.getElementById('fProveedor').value = defaultSupplierName;
      setFormActivoUI(true);
      setFormPhotoUI(preloadedPhoto);
      delBtn.style.display = 'none';
    } else {
      const item = state.items.find((x) => x.id === itemId);
      if (!item || !canAccessItem(item)) return;
      state.editingId = item.id;
      title.textContent = mode === 'restock' ? `Surtir #${item.id}` : `Editar #${item.id}`;
      document.getElementById('fId').value = item.id;
      document.getElementById('fNombre').value = item.nombre || '';
      document.getElementById('fFecha').value = item.fechaCaducidad || '';
      document.getElementById('fCodigo').value = item.codigo || '';
      document.getElementById('fProveedor').value = item.proveedor || defaultSupplierName;
      const existingBatches = getItemBatches(item);
      if (mode === 'restock') {
        if (existingBatches.length > 0) {
          document.getElementById('fFecha').value = existingBatches[0].fecha || '';
          document.getElementById('fPrimaryQty').value = String(existingBatches[0].cantidad);
          document.getElementById('fStock').value = String(existingBatches[0].cantidad);
          for (let bi = 1; bi < existingBatches.length; bi++) {
            addExtraBatchRowUI(existingBatches[bi].fecha, existingBatches[bi].cantidad);
          }
          addExtraBatchRowUI('', '1');
        } else {
          const nextStock = item.stock && item.stock > 0 ? item.stock + 1 : 1;
          document.getElementById('fStock').value = String(nextStock);
        }
        setFormActivoUI(true);
      } else {
        if (existingBatches.length > 1) {
          document.getElementById('fFecha').value = existingBatches[0].fecha || '';
          document.getElementById('fPrimaryQty').value = String(existingBatches[0].cantidad);
          document.getElementById('fStock').value = String(existingBatches[0].cantidad);
          for (let bi = 1; bi < existingBatches.length; bi++) {
            addExtraBatchRowUI(existingBatches[bi].fecha, existingBatches[bi].cantidad);
          }
        } else {
          document.getElementById('fStock').value =
            item.stock !== null && item.stock !== undefined ? String(item.stock) : '';
        }
        setFormActivoUI(item.activo);
      }
      setFormPhotoUI(preloadedPhoto || item.foto || '');
      delBtn.style.display = mode === 'edit' && can('products.delete') ? 'inline-flex' : 'none';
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
    let stock = stockRaw === '' ? null : Math.max(0, parseInt(stockRaw, 10) || 0);
    const codigo = document.getElementById('fCodigo').value.trim();
    const proveedor = document.getElementById('fProveedor').value.trim();
    let activo = state.formActivo;

    saveUndoSnapshot();

    if (state.editingId === null) {
      if (!can('products.create')) return;
      if (stock === 0) activo = false;
      const extraRows = readExtraBatchRowsUI();
      const newItem = {
        id: nextProductId(),
        nombre,
        foto: state.formPhotoData || '',
        fechaCaducidad,
        stock,
        codigo,
        proveedor,
        creadoPor: state.currentUser ? state.currentUser.username : 'admin',
        activo,
        actualizadoEn: new Date().toISOString(),
        historial: []
      };
      if (extraRows.length > 0) {
        const firstQty = Math.max(1, parseInt(document.getElementById('fPrimaryQty')?.value, 10) || 1);
        newItem.lotes = mergeDuplicateBatchDates([{ fecha: fechaCaducidad, cantidad: firstQty }, ...extraRows]);
        syncItemFromBatches(newItem);
      }
      appendLog(
        newItem,
        'alta',
        `Registrado (${activo ? 'Activo' : 'Inactivo'}${stock !== null ? ' · Stock ' + stock : ''}${fechaCaducidad ? ' · Cad. ' + fechaCaducidad : ''}${proveedor ? ' · Prov. ' + proveedor : ''})`
      );
      state.items.push(newItem);
      await persistAll();
      closeProductModal();
      renderAll();
      showToast(`Registrado: ${newItem.nombre}`, true);
    } else {
      const item = state.items.find((x) => x.id === state.editingId);
      if (!item || !canAccessItem(item)) return;

      // Enforce supplier rule: without stock.out, stock cannot be decreased
      if (!can('stock.out') && item.stock !== null && stock !== null && stock < item.stock) {
        stock = item.stock;
      }
      if (!can('stock.out') && item.activo && !activo) {
        activo = true;
      }
      if (stock === 0 && can('stock.out')) {
        activo = false;
      } else if (stock !== null && stock > 0 && state.editingFormMode === 'restock') {
        activo = true;
      }

      if (can('products.edit')) {
        item.nombre = nombre;
        item.codigo = codigo;
      }
      if (can('expiry.edit')) {
        item.fechaCaducidad = fechaCaducidad;
      }
      if (can('products.photo')) {
        item.foto = state.formPhotoData || '';
      }
      if (can('stock.in') || can('stock.out')) {
        item.stock = stock;
      }
      if (proveedor || can('products.edit')) {
        item.proveedor = proveedor;
      }
      item.activo = activo;
      const extraRows = readExtraBatchRowsUI();
      if (extraRows.length > 0) {
        const firstQty = Math.max(1, parseInt(document.getElementById('fPrimaryQty')?.value, 10) || 1);
        item.lotes = mergeDuplicateBatchDates([{ fecha: fechaCaducidad, cantidad: firstQty }, ...extraRows]);
        syncItemFromBatches(item);
      } else if (Array.isArray(item.lotes) && item.lotes.length > 0) {
        if (stock !== null && stock > 0) {
          item.lotes = [{ fecha: fechaCaducidad, cantidad: stock }];
        } else {
          item.lotes = [];
        }
      }

      appendLog(
        item,
        state.editingFormMode === 'restock' ? 'surtido' : 'edicion',
        `${state.editingFormMode === 'restock' ? 'Lote surtido' : 'Actualizado'} (${activo ? 'Activo' : 'Inactivo'}${stock !== null ? ' · Stock ' + stock : ''}${fechaCaducidad ? ' · Cad. ' + fechaCaducidad : ''})`
      );
      await persistAll();
      closeProductModal();
      renderAll();
      showToast(`Guardado: ${item.nombre}`, true);
    }
  }

  /* -------------------- Users & Permissions UI (Estilo Control Operativo) -------------------- */
  let newUserPermEditor = null;

  function createPermissionEditor(initialPerms, disabled = false) {
    const root = document.createElement('div');
    root.className = 'permissions-editor';

    let value = {
      ...Object.fromEntries(Access.ALL_KEYS.map((k) => [k, false])),
      ...initialPerms
    };
    const inputs = new Map();

    const syncCheckboxes = () => {
      for (const [k, box] of inputs.entries()) {
        box.checked = value[k] === true;
      }
    };

    if (!disabled) {
      const bar = document.createElement('div');
      bar.className = 'permission-presets-bar';

      const btnReadonly = document.createElement('button');
      btnReadonly.type = 'button';
      btnReadonly.className = 'btn-outline-clean';
      btnReadonly.textContent = 'Solo lectura';
      btnReadonly.addEventListener('click', () => {
        value = Access.READ_ONLY_DEFAULTS();
        syncCheckboxes();
      });

      const btnSupplier = document.createElement('button');
      btnSupplier.type = 'button';
      btnSupplier.className = 'btn-outline-clean';
      btnSupplier.textContent = 'Proveedor';
      btnSupplier.addEventListener('click', () => {
        value = Access.ROLE_PRESETS.proveedor.permissions();
        syncCheckboxes();
      });

      const btnStaff = document.createElement('button');
      btnStaff.type = 'button';
      btnStaff.className = 'btn-outline-clean';
      btnStaff.textContent = 'Encargado';
      btnStaff.addEventListener('click', () => {
        value = Access.ROLE_PRESETS.encargado.permissions();
        syncCheckboxes();
      });

      bar.append(btnReadonly, btnSupplier, btnStaff);
      root.append(bar);
    }

    for (const group of Access.PERMISSION_GROUPS) {
      const fieldset = document.createElement('fieldset');
      fieldset.disabled = disabled;
      const legend = document.createElement('legend');
      legend.textContent = group.title;
      fieldset.append(legend);

      const grid = document.createElement('div');
      grid.className = 'permissions-grid';

      for (const [key, label] of group.items) {
        const lbl = document.createElement('label');
        lbl.className = 'permission-item';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = value[key] === true;
        input.dataset.permission = key;
        input.addEventListener('change', () => {
          value = Access.togglePermissionWithDeps(value, key, input.checked);
          syncCheckboxes();
        });
        inputs.set(key, input);
        lbl.append(input, document.createTextNode(label));
        grid.append(lbl);
      }

      fieldset.append(grid);
      root.append(fieldset);
    }



    root.readPermissions = () =>
      Object.fromEntries(Access.ALL_KEYS.map((k) => [k, Boolean(inputs.get(k)?.checked)]));
    root.setPermissions = (nextObj) => {
      value = {
        ...Object.fromEntries(Access.ALL_KEYS.map((k) => [k, false])),
        ...nextObj
      };
      syncCheckboxes();
    };

    return root;
  }

  function inferRoleFromPermissions(perms, currentRole) {
    if (currentRole === 'admin') return 'admin';
    if (!Access.hasAnyWrite(perms)) return 'lectura';
    if (!perms['stock.out'] && !perms['merma.retire'] && (perms['products.create'] || perms['stock.in'])) {
      return 'proveedor';
    }
    return 'encargado';
  }

  function renderSettingsUsers() {
    const listEl = document.getElementById('settings-user-list');
    listEl.replaceChildren();

    const currentU = state.currentUser;
    if (!currentU) return;

    const adminMode = isAdmin();
    const visibleAccounts = currentU.isGuest
      ? []
      : adminMode
      ? state.users
      : state.users.filter((x) => x.username === currentU.username);

    for (const user of visibleAccounts) {
      const card = document.createElement('article');
      card.className = 'account-card';

      const top = document.createElement('div');
      top.className = 'account-heading';

      const leftTitle = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = user.username;
      leftTitle.append(strong);
      if (user.empresa) {
        const sub = document.createElement('span');
        sub.className = 'account-sub';
        sub.textContent = `· ${user.empresa}`;
        leftTitle.append(sub);
      }

      const badgeInfo = Access.describeAccessBadge(user);
      const badge = document.createElement('span');
      badge.className = `role-tag ${badgeInfo.cls}`;
      badge.textContent = badgeInfo.text;

      top.append(leftTitle, badge);
      card.append(top);

      const actionsRow = document.createElement('div');
      actionsRow.className = 'row-btns';

      const passBox = document.createElement('div');
      passBox.className = 'inline-pass-box';
      passBox.style.display = 'none';

      const passInput = document.createElement('input');
      passInput.type = 'password';
      passInput.placeholder = 'Nueva contraseña';

      const passSaveBtn = document.createElement('button');
      passSaveBtn.type = 'button';
      passSaveBtn.className = 'btn-navy-create';
      passSaveBtn.style.height = '36px';
      passSaveBtn.textContent = 'Guardar clave';
      passSaveBtn.addEventListener('click', async () => {
        const np = passInput.value;
        if (!np || np.length < 4) {
          showToast('La contraseña debe tener al menos 4 caracteres');
          return;
        }
        user.salt = Access.randomSalt();
        user.passwordHash = await Access.hashPassword(np, user.salt);
        await persistAll();
        passInput.value = '';
        passBox.style.display = 'none';
        showToast(`Contraseña actualizada para ${user.username}`);
      });

      passBox.append(passInput, passSaveBtn);

      const btnChangePass = document.createElement('button');
      btnChangePass.type = 'button';
      btnChangePass.className = 'btn-outline-clean';
      btnChangePass.textContent =
        user.username === currentU.username ? 'Cambiar mi contraseña' : 'Cambiar contraseña';
      btnChangePass.addEventListener('click', () => {
        passBox.style.display = passBox.style.display === 'none' ? 'flex' : 'none';
        if (passBox.style.display === 'flex') passInput.focus();
      });
      actionsRow.append(btnChangePass);

      if (adminMode && user.role !== 'admin') {
        const btnRemove = document.createElement('button');
        btnRemove.type = 'button';
        btnRemove.className = 'btn-text-danger';
        btnRemove.textContent = 'Quitar usuario';
        btnRemove.addEventListener('click', async () => {
          if (!window.confirm(`¿Quitar al usuario "${user.username}"?`)) return;
          state.users = state.users.filter((x) => x.username !== user.username);
          await persistAll();
          renderSettingsUsers();
          showToast(`Usuario ${user.username} eliminado`);
        });
        actionsRow.append(btnRemove);
      }

      if (adminMode) {
        const details = document.createElement('details');
        details.className = 'account-permissions';
        const summary = document.createElement('summary');
        summary.textContent = 'Permisos y acceso';
        details.append(summary);

        const enabledLabel = document.createElement('label');
        enabledLabel.className = 'permission-item';
        const enabledCheck = document.createElement('input');
        enabledCheck.type = 'checkbox';
        enabledCheck.checked = user.enabled !== false;
        enabledCheck.disabled = user.role === 'admin';
        enabledLabel.append(enabledCheck, document.createTextNode('Activo'));
        details.append(enabledLabel);

        const empWrap = document.createElement('div');
        empWrap.className = 'clean-mf';
        empWrap.style.margin = '6px 0 8px';
        empWrap.style.maxWidth = '320px';
        const empLbl = document.createElement('label');
        empLbl.textContent = 'Proveedor';
        const empInp = document.createElement('input');
        empInp.type = 'text';
        empInp.value = user.empresa || '';
        empInp.placeholder = '';
        empWrap.append(empLbl, empInp);
        details.append(empWrap);

        const editor = createPermissionEditor(
          Access.effectivePermissions(user),
          user.role === 'admin'
        );
        details.append(editor);

        const statusP = document.createElement('p');
        statusP.className = 'permission-status';
        statusP.setAttribute('role', 'status');

        if (user.role === 'admin') {
          statusP.textContent = '';
        } else {
          const btnSavePerms = document.createElement('button');
          btnSavePerms.type = 'button';
          btnSavePerms.className = 'btn-navy-create';
          btnSavePerms.textContent = 'Guardar';
          btnSavePerms.addEventListener('click', async () => {
            const nextPerms = editor.readPermissions();
            user.permissions = nextPerms;
            user.enabled = enabledCheck.checked;
            user.empresa = empInp.value.trim();
            user.role = inferRoleFromPermissions(nextPerms, user.role);
            await persistAll();

            const updatedBadge = Access.describeAccessBadge(user);
            badge.className = `role-tag ${updatedBadge.cls}`;
            badge.textContent = updatedBadge.text;
            statusP.classList.remove('is-error');
            statusP.textContent = 'Guardado';

            if (state.currentUser && state.currentUser.username === user.username) {
              state.currentUser = user;
              applyPermissionVisibility();
              renderAll();
            }
            showToast(`Permisos guardados para ${user.username}`);
          });
          details.append(btnSavePerms);
        }

        details.append(statusP);
        card.append(details);
      }

      card.append(actionsRow, passBox);
      listEl.append(card);
    }

    const newSec = document.getElementById('new-user-section');
    const switchHintBtn = document.getElementById('btnSwitchToAdminHint');
    if (adminMode) {
      newSec.style.display = 'block';
      switchHintBtn.style.display = 'none';
      const mount = document.getElementById('new-user-permissions');
      if (!newUserPermEditor) {
        newUserPermEditor = createPermissionEditor(Access.READ_ONLY_DEFAULTS(), false);
        mount.replaceChildren(newUserPermEditor);
      }
    } else {
      newSec.style.display = 'none';
      switchHintBtn.style.display = 'inline-flex';
    }
  }

  function openUsersModal() {
    const u = state.currentUser;
    if (!u) return;
    const badgeInfo = Access.describeAccessBadge(u);
    const labelName = u.isGuest ? 'Visitante' : u.username;
    document.getElementById('currentAccountSummary').textContent =
      `${labelName}${u.empresa ? ' (' + u.empresa + ')' : ''} · ${badgeInfo.text}`;
    document.getElementById('new-user-status').textContent = '';
    renderSettingsUsers();
    document.getElementById('usersModal').classList.add('open');
  }

  async function handleCreateNewUser(e) {
    e.preventDefault();
    if (!isAdmin()) return;

    const uInput = document.getElementById('new-user-name');
    const pInput = document.getElementById('new-user-pass');
    const empInput = document.getElementById('new-user-empresa');
    const enabledCheck = document.getElementById('new-user-enabled');
    const statusEl = document.getElementById('new-user-status');

    const rawUser = uInput.value.trim().toLowerCase().replace(/\s+/g, '');
    const rawPass = pInput.value;
    const empresa = empInput.value.trim();

    if (!/^[a-z0-9_.-]{2,32}$/.test(rawUser)) {
      statusEl.classList.add('is-error');
      statusEl.textContent = 'Usa entre 2 y 32 letras o números sin espacios para el usuario.';
      return;
    }
    if (state.users.some((x) => x.username.toLowerCase() === rawUser)) {
      statusEl.classList.add('is-error');
      statusEl.textContent = `El usuario "${rawUser}" ya existe en la lista.`;
      return;
    }
    if (!rawPass || rawPass.length < 4) {
      statusEl.classList.add('is-error');
      statusEl.textContent = 'La contraseña debe tener al menos 4 caracteres.';
      return;
    }

    const perms = newUserPermEditor ? newUserPermEditor.readPermissions() : Access.READ_ONLY_DEFAULTS();
    const role = inferRoleFromPermissions(perms, 'proveedor');
    const salt = Access.randomSalt();
    const passwordHash = await Access.hashPassword(rawPass, salt);

    state.users.push({
      username: rawUser,
      displayName: rawUser,
      empresa,
      role,
      enabled: enabledCheck.checked,
      salt,
      passwordHash,
      permissions: perms,
      createdAt: new Date().toISOString()
    });

    await persistAll();

    uInput.value = '';
    pInput.value = '';
    empInput.value = '';
    enabledCheck.checked = true;
    if (newUserPermEditor) {
      newUserPermEditor.setPermissions(Access.READ_ONLY_DEFAULTS());
    }

    statusEl.classList.remove('is-error');
    statusEl.textContent = 'Usuario creado';
    renderSettingsUsers();
    showToast(`Usuario @${rawUser} creado`);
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

  async function processFileToDataUrl(file) {
    if (!file) throw new Error('Sin archivo');
    if (typeof window.createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
        const out = compressImageElement(bmp, 1280, 0.84);
        if (typeof bmp.close === 'function') bmp.close();
        if (out) return out;
      } catch (_) {}
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => resolve(compressImageElement(img, 1280, 0.84));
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

  function isMobileDevice() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
      (navigator.maxTouchPoints > 1 && window.innerWidth < 900);
  }

  function triggerInstantCamera(targetMode = 'new_with_photo') {
    if (!can('products.photo')) {
      showToast('Sin permiso para capturar fotos');
      return;
    }
    // Always open the 1:1 WebRTC live viewer first so phone camera watermarks are avoided
    startLiveCamera(targetMode);
  }

  async function startLiveCamera(targetMode = 'form') {
    if (!can('products.photo')) {
      showToast('Sin permiso para capturar fotos');
      return;
    }
    state.camTargetMode = targetMode;
    state.camCapturedData = '';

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
      const inp = document.getElementById('nativeCameraInput');
      inp.value = '';
      inp.click();
      return;
    }

    stopCameraStream();
    modal.classList.add('open');

    try {
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: state.camFacing },
            width: { ideal: 1280 },
            height: { ideal: 960 }
          }
        });
      } catch (_) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      }
      state.camStream = stream;
      video.srcObject = stream;
      await video.play().catch(() => {});

      const track = stream.getVideoTracks()[0];
      if (track && typeof track.getCapabilities === 'function') {
        const caps = track.getCapabilities();
        if (caps && caps.torch) {
          document.getElementById('btnToggleTorch').style.display = 'inline-flex';
        }
      }
    } catch (err) {
      console.warn('Visor WebRTC sin permiso o bloqueado:', err);
      closeLiveCamera();
      if (targetMode === 'new_with_photo') {
        openProductModal('new');
      }
      showToast('Toca "Tomar foto" para abrir la cámara del teléfono');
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
    if (!video.videoWidth || !video.videoHeight) return;

    // Crop accurately to what the user framed inside #camFrameGuide on screen
    let dataUrl = '';
    const guide = document.getElementById('camFrameGuide');
    const vRect = video.getBoundingClientRect();
    const gRect = guide ? guide.getBoundingClientRect() : null;

    if (gRect && vRect.width > 0 && vRect.height > 0 && gRect.width > 0 && gRect.height > 0) {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const scale = Math.max(vRect.width / vw, vRect.height / vh);
      const renderedW = vw * scale;
      const renderedH = vh * scale;
      const offsetX = (renderedW - vRect.width) / 2;
      const offsetY = (renderedH - vRect.height) / 2;

      const relX = (gRect.left - vRect.left) + offsetX;
      const relY = (gRect.top - vRect.top) + offsetY;

      const sx = Math.max(0, Math.round(relX / scale));
      const sy = Math.max(0, Math.round(relY / scale));
      const sw = Math.min(vw - sx, Math.round(gRect.width / scale));
      const sh = Math.min(vh - sy, Math.round(gRect.height / scale));

      if (sw > 60 && sh > 60) {
        const maxDim = 1280;
        let tw = sw;
        let th = sh;
        if (sw > maxDim || sh > maxDim) {
          if (sw >= sh) { tw = maxDim; th = Math.round((sh / sw) * maxDim); }
          else { th = maxDim; tw = Math.round((sw / sh) * maxDim); }
        }
        const canvas = document.createElement('canvas');
        canvas.width = tw;
        canvas.height = th;
        canvas.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, tw, th);
        dataUrl = canvas.toDataURL('image/jpeg', 0.85);
      }
    }

    if (!dataUrl) {
      dataUrl = compressImageElement(video, 1280, 0.84);
    }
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
      if (item && canAccessItem(item)) {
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
    if (!item || !canAccessItem(item)) return;
    state.detailId = item.id;
    const exp = evaluateExpiry(item);
    document.getElementById('detailModalTitle').textContent = `#${item.id} · ${item.nombre}`;

    document.getElementById('btnDetailEdit').style.display =
      can('products.edit') || can('expiry.edit') ? 'inline-flex' : 'none';
    document.getElementById('btnDetailRestock').style.display =
      can('stock.in') || can('expiry.edit') ? 'inline-flex' : 'none';

    const imgHtml = item.foto && can('photos.view')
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

    const displayBatches = getItemBatches(item).length > 0
      ? getItemBatches(item)
      : (item.activo ? [{ fecha: item.fechaCaducidad || '', cantidad: item.stock !== null && item.stock !== undefined ? item.stock : 1 }] : []);

    const batchesRowsHtml = displayBatches.map((b, idx) => {
      const bexp = evaluateExpiry({ fechaCaducidad: b.fecha, activo: true });
      return `
        <div class="detail-batch-row">
          <div class="detail-batch-info">
            <span class="detail-batch-date">${escapeHtml(formatDateHuman(b.fecha))}</span>
            <span class="state-pill ${bexp.code}" style="width:fit-content;">${escapeHtml(bexp.label)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <div class="stepper">
              ${can('stock.out') ? `<button type="button" class="step-btn" data-bact="dec" data-bidx="${idx}">−</button>` : ''}
              <span class="step-val">${b.cantidad}</span>
              ${can('stock.in') ? `<button type="button" class="step-btn" data-bact="inc" data-bidx="${idx}">+</button>` : ''}
            </div>
            ${can('stock.out') ? `<button type="button" class="extra-batch-del" data-bact="del" data-bidx="${idx}" title="Quitar lote">✕</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    const addBatchFormHtml = (can('stock.in') || can('expiry.edit')) ? `
      <div class="detail-batch-add-form">
        <input type="date" id="detailNewBatchDate" aria-label="Fecha">
        <input type="number" id="detailNewBatchQty" min="1" step="1" value="1" aria-label="Cantidad">
        <button type="button" class="mini-btn accent" id="btnDetailAddBatch" style="height:36px;">+ Agregar</button>
      </div>
    ` : '';

    document.getElementById('detailModalBody').innerHTML = `
      ${imgHtml}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <div class="data-action-card">
          <span class="kpi-label">Estado</span>
          <strong>${item.activo ? 'Activo' : 'Inactivo'}</strong>
        </div>
        <div class="data-action-card">
          <span class="kpi-label">Stock total</span>
          <strong>${item.stock !== null && item.stock !== undefined ? item.stock : '—'}</strong>
        </div>
      </div>
      <div>
        <h4 style="margin:4px 0 8px;font-size:0.86rem;">Fechas / Lotes (${displayBatches.length})</h4>
        <div class="detail-batches-wrap" id="detailBatchesList">
          ${batchesRowsHtml || '<span class="log-detail">Sin lotes activos</span>'}
        </div>
        ${addBatchFormHtml}
      </div>
      <div>
        <h4 style="margin:4px 0 8px;font-size:0.86rem;">Historial</h4>
        <div class="log-list">${logsHtml || '<span class="log-detail">Sin movimientos</span>'}</div>
      </div>
    `;
    document.getElementById('detailModal').classList.add('open');
  }

  function openLightbox(id) {
    if (!can('photos.view')) { showToast('Tu cuenta no tiene permiso para ampliar fotografías'); return; }
    const item = state.items.find((x) => x.id === id);
    if (!item || !item.foto || !canAccessItem(item)) return;
    state.lightboxId = item.id;
    document.getElementById('lightboxTitle').textContent = `#${item.id} · ${item.nombre}`;
    document.getElementById('lightboxImg').src = item.foto;
    document.getElementById('btnReplacePhotoFromLightbox').style.display =
      can('products.photo') ? 'inline-flex' : 'none';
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
    if (!can('data.export')) return;
    const headers = ['ID_Producto', 'Nombre del Producto', 'Fecha de Caducidad', 'Estado', 'Stock', 'Codigo', 'Proveedor', 'Activo'];
    const rows = state.items.filter(canAccessItem).map((item) => {
      const exp = evaluateExpiry(item);
      const cells = [
        item.id,
        item.nombre || '',
        item.fechaCaducidad || '',
        item.activo ? exp.label : 'Inactivo',
        item.stock !== null && item.stock !== undefined ? item.stock : '',
        item.codigo || '',
        item.proveedor || '',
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
    if (!can('data.export')) return;
    const payload = {
      app: 'Inventario Fast Market',
      exportedAt: new Date().toISOString(),
      diasAviso: state.diasAviso,
      items: state.items,
      users: isAdmin() ? state.users : undefined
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
      const [d, m] = Number(mdy[2]) > 12 ? [mdy[2], mdy[1]] : [mdy[1], mdy[2]];
      return `${mdy[3]}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    }
    return '';
  }

  async function importRowsArray(rows) {
    if (!can('excel.read') && !can('data.import')) return;
    if (!rows || rows.length < 2) return;
    const headers = rows[0].map((h) => String(h || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase());
    const col = (...names) => {
      for (const n of names) { const i = headers.indexOf(n); if (i >= 0) return i; }
      return headers.findIndex((h) => names.some((n) => h.startsWith(n + ' ')));
    };
    const idxId = col('id_producto', 'id producto', 'id');
    const idxName = col('nombre del producto', 'nombre', 'producto');
    const idxDate = col('fecha de caducidad', 'fecha caducidad', 'caducidad', 'fecha');
    const idxStock = col('stock', 'cantidad');
    const idxCode = col('codigo', 'sku', 'codigo de barras');
    const idxProv = col('proveedor', 'marca');
    const idxActivo = col('activo');
    const idxFoto = col('foto', 'imagen');

    if (idxName === -1) {
      showToast('No se encontró la columna Nombre del Producto');
      return;
    }

    const names = new Set(state.items.map((x) => (x.nombre || '').toLowerCase()));
    const ids = new Set(state.items.map((x) => x.id));
    const data = rows.slice(1).filter((r) => r && String(r[idxName] || '').trim());
    const known = data.filter((r) => (idxId >= 0 && ids.has(parseInt(r[idxId], 10))) || names.has(String(r[idxName]).trim().toLowerCase())).length;
    if (!window.confirm(`El archivo tiene ${data.length} productos: ${known} se actualizan y ${data.length - known} son nuevos. ¿Importar?`)) return;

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
      const proveedor = idxProv >= 0 && row[idxProv] ? String(row[idxProv]).trim() : '';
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
        if (idxStock >= 0) existing.stock = stock;
        if (codigo) existing.codigo = codigo;
        if (proveedor) existing.proveedor = proveedor;
        if (idxActivo >= 0) existing.activo = activo;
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
          proveedor,
          creadoPor: state.currentUser ? state.currentUser.username : 'admin',
          activo,
          actualizadoEn: new Date().toISOString(),
          historial: []
        };
        appendLog(item, 'import', 'Importado desde Excel/CSV');
        state.items.push(item);
        added++;
      }
    }

    await persistAll();
    renderAll();
    document.getElementById('dataModal').classList.remove('open');
    showToast(`Importación lista: ${added} nuevos, ${updated} actualizados`, true);
  }

  function parseCsv(text) {
    const rows = [[]];
    let cell = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === ',') { rows[rows.length - 1].push(cell.trim()); cell = ''; }
      else if (c === '\n') { rows[rows.length - 1].push(cell.trim()); cell = ''; rows.push([]); }
      else if (c !== '\r') cell += c;
    }
    rows[rows.length - 1].push(cell.trim());
    return rows.filter((r) => r.some(Boolean));
  }

  async function handleImportFile(file) {
    if (!file) return;
    const name = file.name.toLowerCase();
    try {
      if (name.endsWith('.json')) {
        if (!can('data.import')) { showToast('Se requiere permiso para restaurar respaldos completos (.json)'); return; }
        const text = await file.text();
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : parsed.items;
        if (Array.isArray(list)) {
          saveUndoSnapshot();
          state.items = list;
          if (parsed.diasAviso) state.diasAviso = Number(parsed.diasAviso) || 15;
          if (isAdmin() && Array.isArray(parsed.users) && parsed.users.length) {
            state.users = parsed.users;
          }
          await persistAll();
          renderAll();
          document.getElementById('dataModal').classList.remove('open');
          showToast(`Respaldo restaurado (${list.length} productos)`, true);
        }
        return;
      }
      if (name.endsWith('.xlsx') && typeof window.readXlsxFile === 'function') {
        const rows = await window.readXlsxFile(file);
        await importRowsArray(Array.isArray(rows[0]?.data) ? rows[0].data : rows);
        return;
      }
      if (name.endsWith('.csv')) {
        const text = await file.text();
        const rows = parseCsv(text.replace(/^\uFEFF/, ''));
        await importRowsArray(rows);
      }
    } catch (err) {
      console.error(err);
      showToast('No se pudo leer el archivo seleccionado');
    }
  }

  /* -------------------- Navigation & Event Bindings -------------------- */
  function switchTab(tabName) {
    if (tabName === 'activos' && !can('activos.view')) return;
    if (tabName === 'caducar' && !can('caducar.view')) return;
    if (tabName === 'inventario' && !can('inventario.view')) return;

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
    if (!can('threshold.edit')) return;
    const clean = Math.min(365, Math.max(1, parseInt(days, 10) || 15));
    state.diasAviso = clean;
    await persistAll();
    renderAll();
    showToast(`Aviso general ajustado a ${clean} días`);
  }

  function bindEvents() {
    // Login form & quick demo buttons
    document.getElementById('btnGuestLogin').addEventListener('click', enterGuestMode);
    document.getElementById('loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      await attemptLogin(
        document.getElementById('loginUser').value,
        document.getElementById('loginPass').value
      );
    });


    // Users & Permissions Modal
    document.getElementById('btnOpenUsersModal').addEventListener('click', openUsersModal);
    document.getElementById('btnCloseUsersModal').addEventListener('click', () => {
      document.getElementById('usersModal').classList.remove('open');
    });
    document.getElementById('btnLogout').addEventListener('click', logoutSession);
    document.getElementById('btnSwitchToAdminHint').addEventListener('click', () => {
      logoutSession();
      document.getElementById('loginUser').value = 'admin';
      document.getElementById('loginPass').focus();
    });
    document.getElementById('newUserForm').addEventListener('submit', handleCreateNewUser);

    // Supplier banner quick add
    document.getElementById('btnSupplierQuickNew').addEventListener('click', () => {
      if (can('products.photo')) triggerInstantCamera('new_with_photo');
      else openProductModal('new');
    });

    // Tabs
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Search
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

    // Filters & Sorts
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
    const SORT_CATALOG = {
      activos: {
        title: 'Ordenar',
        options: [
          { value: 'fefo', label: 'Caducidad', short: 'Caducidad' },
          { value: 'stock_asc', label: 'Stock', short: 'Stock' },
          { value: 'name_asc', label: 'Nombre (A-Z)', short: 'A-Z' },
          { value: 'id_desc', label: 'Recientes', short: 'Recientes' }
        ]
      },
      inventario: {
        title: 'Ordenar',
        options: [
          { value: 'id_asc', label: 'ID (1 → N)', short: 'ID' },
          { value: 'id_desc', label: 'Recientes', short: 'Recientes' },
          { value: 'name_asc', label: 'Nombre (A-Z)', short: 'A-Z' },
          { value: 'fefo', label: 'Caducidad', short: 'Caducidad' }
        ]
      }
    };

    let currentSortTarget = 'activos';

    function updateSortLabels() {
      const aOpt = SORT_CATALOG.activos.options.find((o) => o.value === state.activosSort) || SORT_CATALOG.activos.options[0];
      const iOpt = SORT_CATALOG.inventario.options.find((o) => o.value === state.invSort) || SORT_CATALOG.inventario.options[0];
      document.getElementById('activosSortLabel').textContent = aOpt.short;
      document.getElementById('invSortLabel').textContent = iOpt.short;
    }

    function openSortSheet(target) {
      currentSortTarget = target;
      const cfg = SORT_CATALOG[target];
      const activeVal = target === 'activos' ? state.activosSort : state.invSort;
      document.getElementById('sortModalTitle').textContent = cfg.title;
      const listEl = document.getElementById('sortOptionsList');
      listEl.innerHTML = cfg.options
        .map((opt) => {
          const sel = opt.value === activeVal;
          return `
            <button type="button" class="sort-option-item ${sel ? 'selected' : ''}" data-sortval="${opt.value}">
              <span>${escapeHtml(opt.label)}</span>
              <span class="sort-option-check">✓</span>
            </button>
          `;
        })
        .join('');
      document.getElementById('sortModal').classList.add('open');
      syncModalBodyClass();
    }

    document.getElementById('btnActivosSort').addEventListener('click', () => openSortSheet('activos'));
    document.getElementById('btnInvSort').addEventListener('click', () => openSortSheet('inventario'));
    document.getElementById('btnCloseSortModal').addEventListener('click', () => {
      document.getElementById('sortModal').classList.remove('open');
      syncModalBodyClass();
    });
    document.getElementById('sortOptionsList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sortval]');
      if (!btn) return;
      const val = btn.dataset.sortval;
      if (currentSortTarget === 'activos') state.activosSort = val;
      else state.invSort = val;
      updateSortLabels();
      document.getElementById('sortModal').classList.remove('open');
      syncModalBodyClass();
      renderAll();
    });
    updateSortLabels();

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

    // Main Card Delegated Actions
    document.querySelector('.main-container').addEventListener('click', (e) => {
      if (e.target.id === 'btnEmptyActivosAdd') {
        if (can('products.photo')) triggerInstantCamera('new_with_photo');
        else openProductModal('new');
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
      else if (action === 'set-stock') promptExactStock(id);
      else if (action === 'dec') adjustStock(id, -1);
      else if (action === 'merma') retirarPorMerma(id);
      else if (action === 'edit') openProductModal('edit', id);
      else if (action === 'restock') openProductModal('restock', id);
      else if (action === 'detail') openDetailModal(id);
      else if (action === 'zoom') openLightbox(id);
      else if (action === 'quick-photo') {
        quickPhotoTargetId = id;
        triggerInstantCamera('quick_card_photo');
      }
    });

    // FAB & Desktop CTAs
    document.getElementById('btnFabScan').addEventListener('click', scanProduct);
    document.getElementById('btnScanField').addEventListener('click', () => {
      const field = document.getElementById('fCodigo');
      if (!field.readOnly) startScanner((code) => { field.value = code; });
    });
    document.getElementById('btnFabAdd').addEventListener('click', () => openProductModal('new'));
    document.getElementById('btnDesktopAdd').addEventListener('click', () => openProductModal('new'));
    document.getElementById('btnFabPhotoAdd').addEventListener('click', () => triggerInstantCamera('new_with_photo'));
    document.getElementById('btnSearchCamera').addEventListener('click', () => triggerInstantCamera('new_with_photo'));
    document.getElementById('btnDesktopPhotoAdd').addEventListener('click', () => triggerInstantCamera('new_with_photo'));

    // Product Form
    document.getElementById('btnCloseProductModal').addEventListener('click', closeProductModal);
    document.getElementById('btnCancelProduct').addEventListener('click', closeProductModal);
    document.getElementById('productForm').addEventListener('submit', handleProductFormSubmit);
    document.getElementById('btnSegActivo').addEventListener('click', () => setFormActivoUI(true));
    document.getElementById('btnSegInactivo').addEventListener('click', () => {
      if (!can('stock.out') && !isAdmin()) {
        showToast('Solo personal de piso o admin puede dar de baja productos');
        return;
      }
      setFormActivoUI(false);
    });
    document.getElementById('fFecha').addEventListener('change', updateFormComputedExpiry);
    document.getElementById('fPrimaryQty').addEventListener('input', () => syncMultiBatchFormUI(false));
    document.getElementById('btnAddExtraBatchRow').addEventListener('click', () => {
      if (!can('expiry.edit') && !can('stock.in')) return;
      addExtraBatchRowUI('', '1');
    });

    document.querySelectorAll('.qd-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!can('expiry.edit')) return;
        const val = btn.dataset.adddays;
        document.getElementById('fFecha').value = val === 'clear' ? '' : addDaysIso(Number(val));
        updateFormComputedExpiry();
      });
    });

    document.getElementById('fNombre').addEventListener('input', (e) => {
      if (state.editingId !== null) return;
      const q = e.target.value.trim().toLowerCase();
      const banner = document.getElementById('dupBanner');
      if (q.length < 3) {
        banner.classList.remove('visible');
        return;
      }
      const match = state.items.find((x) => canAccessItem(x) && (x.nombre || '').toLowerCase() === q);
      if (match) {
        state.duplicateCandidateId = match.id;
        document.getElementById('dupBannerText').textContent =
          `Ya existe #${match.id} ${match.nombre}`;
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
      if (state.editingId === null || !can('products.delete')) return;
      const idx = state.items.findIndex((x) => x.id === state.editingId);
      if (idx === -1) return;
      saveUndoSnapshot();
      const removed = state.items.splice(idx, 1)[0];
      await persistAll();
      closeProductModal();
      renderAll();
      showToast(`Eliminado: ${removed.nombre}`, true);
    });

    // Photo Controls
    document.getElementById('btnRemoveFormPhoto').addEventListener('click', () => setFormPhotoUI(''));
    document.getElementById('btnRotateFormPhoto').addEventListener('click', async () => {
      if (!state.formPhotoData) return;
      const rotated = await rotateDataUrl90(state.formPhotoData);
      setFormPhotoUI(rotated);
    });
    document.getElementById('btnOpenLiveCamFromForm').addEventListener('click', () => startLiveCamera('form'));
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

    // Live Camera Modal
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
      if (state.camAspect === '1:1') {
        state.camAspect = '4:3';
        guide.classList.add('ratio-4-3');
        e.currentTarget.textContent = '4:3';
      } else {
        state.camAspect = '1:1';
        guide.classList.remove('ratio-4-3');
        e.currentTarget.textContent = '1:1';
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

    // Threshold & Push Alerts Modal
    function openThresholdModal() {
      if (!state.currentUser || state.currentUser.isGuest) return;
      document.getElementById('thresholdRange').value = Math.min(120, state.diasAviso);
      document.getElementById('thresholdNumberInput').value = state.diasAviso;
      document.getElementById('thresholdPreviewVal').textContent = `${state.diasAviso} días`;
      syncExistingPushSubscription(false);
      refreshPushUiState();
      document.getElementById('thresholdModal').classList.add('open');
    }
    document.getElementById('btnTogglePushSub').addEventListener('click', togglePushSubscription);
    document.getElementById('btnTestPushNow').addEventListener('click', () => sendTestPushToMyDevice(false));
    document.getElementById('btnBroadcastPushNow').addEventListener('click', broadcastManualPushAlert);
    document.getElementById('btnSmartBannerAction').addEventListener('click', () => {
      if (isIosDevice() && !isStandalonePwa()) {
        openThresholdModal();
      } else {
        togglePushSubscription();
      }
    });
    document.getElementById('btnSmartBannerDismiss').addEventListener('click', () => {
      sessionStorage.setItem(KEY_PUSH_BANNER_HIDE, '1');
      document.getElementById('pushSmartBanner').style.display = 'none';
    });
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

    // Data Modal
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
      if (!isAdmin()) return;
      saveUndoSnapshot();
      state.items = cloneSeed();
      state.diasAviso = 15;
      await persistAll();
      renderAll();
      document.getElementById('dataModal').classList.remove('open');
      showToast('Catálogo original restaurado (73 productos)', true);
    });

    // Detail & Lightbox
    document.getElementById('detailModalBody').addEventListener('click', async (e) => {
      if (state.detailId === null) return;
      const item = state.items.find((x) => x.id === state.detailId);
      if (!item || !canAccessItem(item)) return;

      const addBtn = e.target.closest('#btnDetailAddBatch');
      if (addBtn) {
        if (!can('stock.in') && !can('expiry.edit')) return;
        const fechaVal = document.getElementById('detailNewBatchDate')?.value || '';
        const qtyVal = Math.max(1, parseInt(document.getElementById('detailNewBatchQty')?.value, 10) || 1);
        saveUndoSnapshot();
        const cur = getItemBatches(item).length > 0
          ? getItemBatches(item)
          : (item.activo ? [{ fecha: item.fechaCaducidad || '', cantidad: item.stock !== null && item.stock !== undefined && item.stock > 0 ? item.stock : 1 }] : []);
        cur.push({ fecha: fechaVal, cantidad: qtyVal });
        item.lotes = cur;
        syncItemFromBatches(item);
        appendLog(item, 'surtido', `+${qtyVal} (${fechaVal || 'Sin fecha'})`);
        await persistAll();
        renderAll();
        openDetailModal(item.id);
        showToast('Lote agregado', true);
        return;
      }

      const bactBtn = e.target.closest('[data-bact]');
      if (!bactBtn) return;
      const act = bactBtn.dataset.bact;
      const idx = parseInt(bactBtn.dataset.bidx, 10);
      if (isNaN(idx)) return;

      const cur = getItemBatches(item).length > 0
        ? getItemBatches(item)
        : (item.activo ? [{ fecha: item.fechaCaducidad || '', cantidad: item.stock !== null && item.stock !== undefined && item.stock > 0 ? item.stock : 1 }] : []);
      if (!cur[idx]) return;

      saveUndoSnapshot();
      if (act === 'inc' && can('stock.in')) {
        cur[idx].cantidad += 1;
      } else if (act === 'dec' && can('stock.out')) {
        cur[idx].cantidad = Math.max(0, cur[idx].cantidad - 1);
      } else if (act === 'del' && can('stock.out')) {
        cur.splice(idx, 1);
      } else {
        return;
      }

      item.lotes = cur;
      syncItemFromBatches(item);
      appendLog(item, 'edicion', `Lotes actualizados · Stock: ${item.stock}`);
      await persistAll();
      renderAll();
      openDetailModal(item.id);
    });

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
      if (state.lightboxId !== null && can('products.photo')) {
        quickPhotoTargetId = state.lightboxId;
        triggerInstantCamera('quick_card_photo');
      }
    });

    // Undo
    document.getElementById('btnToastUndo').addEventListener('click', performUndo);

    function syncModalBodyClass() {
      const anyOpen = Boolean(document.querySelector('.modal-backdrop.open, .camera-modal.open, .lightbox.open'));
      document.body.classList.toggle('any-modal-open', anyOpen);
    }

    // Observe modal open state changes automatically so FABs never bleed over or clutter
    const modalObserver = new MutationObserver(syncModalBodyClass);
    ['productModal', 'usersModal', 'thresholdModal', 'dataModal', 'detailModal', 'sortModal', 'liveCameraModal', 'photoLightbox'].forEach((mid) => {
      const el = document.getElementById(mid);
      if (el) modalObserver.observe(el, { attributes: true, attributeFilter: ['class'] });
    });

    // Smart auto-hide FABs when scrolling down to inspect bottom cards; show on scroll up or top
    let lastScrollY = window.scrollY;
    window.addEventListener('scroll', () => {
      const currY = window.scrollY;
      const fab = document.getElementById('mobileFabCluster');
      if (!fab) return;
      if (currY > 110 && currY - lastScrollY > 10) {
        fab.classList.add('fab-hidden');
      } else if (lastScrollY - currY > 8 || currY <= 80) {
        fab.classList.remove('fab-hidden');
      }
      lastScrollY = currY;
    }, { passive: true });

    // Backdrop click close
    ['productModal', 'usersModal', 'thresholdModal', 'dataModal', 'detailModal', 'sortModal'].forEach((mid) => {
      const el = document.getElementById(mid);
      el.addEventListener('click', (e) => {
        if (e.target === el) {
          el.classList.remove('open');
          syncModalBodyClass();
        }
      });
    });
  }

  /* -------------------- Bootstrap -------------------- */
  async function init() {
    // 1. Load local cache first for instant startup
    const savedSettings = await dbGet(KEY_SETTINGS);
    if (savedSettings && savedSettings.diasAviso) {
      state.diasAviso = Math.max(1, Math.min(365, Number(savedSettings.diasAviso) || 15));
    }

    const savedUsers = await dbGet(KEY_USERS);
    if (Array.isArray(savedUsers) && savedUsers.length > 0) {
      state.users = savedUsers;
    } else {
      state.users = await Access.buildDefaultUsers();
    }

    const savedItems = await dbGet(KEY_ITEMS);
    if (Array.isArray(savedItems) && savedItems.length > 0) {
      state.items = savedItems;
    } else {
      state.items = cloneSeed();
    }

    // 2. Sync with Supabase cloud if configured
    const remote = await pullFromCloud();
    if (remote && remote.cloud) {
      let needsInitialPush = false;
      if (remote.settings && remote.settings.diasAviso) {
        state.diasAviso = Math.max(1, Math.min(365, Number(remote.settings.diasAviso) || 15));
      } else {
        needsInitialPush = true;
      }
      if (Array.isArray(remote.users) && remote.users.length > 0) {
        state.users = remote.users;
      } else {
        needsInitialPush = true;
      }
      if (Array.isArray(remote.items) && remote.items.length > 0) {
        state.items = remote.items;
      } else {
        needsInitialPush = true;
      }

      await dbSet(KEY_ITEMS, state.items);
      await dbSet(KEY_SETTINGS, { diasAviso: state.diasAviso });
      await dbSet(KEY_USERS, state.users);
      if (needsInitialPush) {
        await pushToCloud();
      }
    } else {
      await dbSet(KEY_ITEMS, state.items);
      await dbSet(KEY_SETTINGS, { diasAviso: state.diasAviso });
      await dbSet(KEY_USERS, state.users);
    }

    bindEvents();

    // 3. Background cloud refresh every 15s when idle (no modal open)
    setInterval(async () => {
      if (!cloudEnabled || !state.currentUser || document.hidden) return;
      if (document.querySelector('.modal-backdrop.open, .camera-modal.open, .lightbox.open')) return;
      const latest = await pullFromCloud(true);
      if (!latest || !latest.cloud) return;
      let changed = false;
      if (Array.isArray(latest.items) && JSON.stringify(latest.items) !== JSON.stringify(state.items)) {
        state.items = latest.items;
        changed = true;
      }
      if (Array.isArray(latest.users) && JSON.stringify(latest.users) !== JSON.stringify(state.users)) {
        state.users = latest.users;
        if (!state.currentUser.isGuest) {
          const refreshedMe = state.users.find((u) => u.username === state.currentUser.username);
          if (!refreshedMe || refreshedMe.enabled === false) {
            logoutSession();
            return;
          }
          state.currentUser = refreshedMe;
          applyPermissionVisibility();
        }
        changed = true;
      }
      if (latest.settings && Number(latest.settings.diasAviso) !== state.diasAviso) {
        state.diasAviso = Math.max(1, Math.min(365, Number(latest.settings.diasAviso) || 15));
        changed = true;
      }
      if (changed) {
        await dbSet(KEY_ITEMS, state.items);
        await dbSet(KEY_SETTINGS, { diasAviso: state.diasAviso });
        await dbSet(KEY_USERS, state.users);
        renderAll();
      }
    }, 15000);

    // Restore active session if valid
    let restoredAccount = null;
    try {
      const rawSess = localStorage.getItem(KEY_SESSION);
      if (rawSess) {
        const sess = JSON.parse(rawSess);
        if (sess.username === '__visitante__') {
          restoredAccount = buildGuestAccount();
        } else {
          const found = state.users.find(
            (u) => u.username === sess.username && u.enabled !== false
          );
          if (found) restoredAccount = found;
        }
      }
    } catch (_) {}

    const urlParams = new URLSearchParams(window.location.search);
    const requestedTab = urlParams.get('tab');

    if (restoredAccount) {
      state.currentUser = restoredAccount;
      hideLoginScreen();
      applyPermissionVisibility();
      if (requestedTab === 'caducar' && can('caducar.view')) {
        switchTab('caducar');
      }
      renderAll();
    } else {
      showLoginScreen();
    }

    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.addEventListener('message', (ev) => {
        if (ev.data && ev.data.type === 'FAST_MARKET_OPEN_TAB' && ev.data.tab) {
          if (state.currentUser && can(`${ev.data.tab}.view`)) {
            switchTab(ev.data.tab);
            renderAll();
          }
        }
      });
      ensureSwReady().then(() => {
        syncExistingPushSubscription(Boolean(restoredAccount && !restoredAccount.isGuest))
          .then(() => maybeFireLocalOpenNotification());
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
