import webpush from 'web-push';

const wp = webpush.default || webpush;
const STORE_TZ = process.env.STORE_TIMEZONE || 'America/Tijuana';

export function getSupabaseEnv() {
  const url = (
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ''
  )
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/rest\/v1$/i, '')
    .replace(/\/+$/, '');

  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    ''
  ).trim();

  return { url, key };
}

export function buildSupabaseHeaders(key) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json'
  };
}

export async function readStoreMap(keys = null) {
  const { url, key } = getSupabaseEnv();
  if (!url || !key) {
    return { ok: false, reason: 'missing_env', status: 200, map: {} };
  }
  const restEndpoint = `${url}/rest/v1/fast_market_store`;
  let query = '?select=key,data,updated_at,updated_by';
  if (Array.isArray(keys) && keys.length > 0) {
    const cleanKeys = keys.map((k) => String(k).replace(/[^a-zA-Z0-9_-]/g, '')).filter(Boolean);
    if (cleanKeys.length > 0) {
      query += `&key=in.(${cleanKeys.join(',')})`;
    }
  }

  const resp = await fetch(`${restEndpoint}${query}`, {
    method: 'GET',
    headers: buildSupabaseHeaders(key),
    signal: AbortSignal.timeout(15000)
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    return { ok: false, status: resp.status, errText, map: {} };
  }

  const rows = await resp.json();
  const map = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    map[row.key] = row.data;
  }
  return { ok: true, status: 200, map };
}

export async function upsertStoreRecords(records, ignoreDuplicates = false) {
  const { url, key } = getSupabaseEnv();
  if (!url || !key || !Array.isArray(records) || !records.length) {
    return { ok: false };
  }
  const restEndpoint = `${url}/rest/v1/fast_market_store?on_conflict=key`;
  const prefer = ignoreDuplicates
    ? 'resolution=ignore-duplicates,return=minimal'
    : 'resolution=merge-duplicates,return=minimal';

  const resp = await fetch(restEndpoint, {
    method: 'POST',
    headers: {
      ...buildSupabaseHeaders(key),
      Prefer: prefer
    },
    body: JSON.stringify(records),
    signal: AbortSignal.timeout(15000)
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    return { ok: false, status: resp.status, errText };
  }
  return { ok: true };
}

export async function getOrCreateVapidKeys(existingMap = null) {
  const envPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = (process.env.VAPID_SUBJECT || 'mailto:alertas@fastmarket.app').trim();

  if (envPub && envPriv) {
    return { publicKey: envPub, privateKey: envPriv, subject };
  }

  let stored = existingMap && existingMap.vapid_keys ? existingMap.vapid_keys : null;
  if (!stored || !stored.publicKey || !stored.privateKey) {
    const res = await readStoreMap(['vapid_keys']);
    if (!res.ok) return null;
    stored = res.map.vapid_keys || null;
  }

  if (stored && stored.publicKey && stored.privateKey) {
    return { publicKey: stored.publicKey, privateKey: stored.privateKey, subject };
  }

  const generated = wp.generateVAPIDKeys();
  const record = {
    key: 'vapid_keys',
    data: {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      createdAt: new Date().toISOString()
    },
    updated_by: 'system-vapid',
    updated_at: new Date().toISOString()
  };

  await upsertStoreRecords([record], true);
  const verify = await readStoreMap(['vapid_keys']);
  const finalKeys = (verify.ok && verify.map.vapid_keys) ? verify.map.vapid_keys : record.data;
  if (!finalKeys || !finalKeys.publicKey || !finalKeys.privateKey) return null;

  return {
    publicKey: finalKeys.publicKey,
    privateKey: finalKeys.privateKey,
    subject
  };
}

export function getLocalClock(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: STORE_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(now);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
    const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
    const hour = parseInt(get('hour'), 10) % 24;
    return { dateStr, hour };
  } catch (_) {
    const iso = now.toISOString();
    return { dateStr: iso.slice(0, 10), hour: now.getUTCHours() };
  }
}

function parseIsoDayMs(isoStr) {
  if (!isoStr || typeof isoStr !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoStr.trim());
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function evaluateCatalogRisk(items, diasAviso = 15, todayDateStr = null) {
  const threshold = Math.max(1, Math.min(365, Number(diasAviso) || 15));
  const urgentCutoff = Math.min(7, threshold);
  const clock = todayDateStr ? { dateStr: todayDateStr } : getLocalClock();
  const todayMs = parseIsoDayMs(clock.dateStr);
  const entries = [];

  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.activo === false) continue;
    if (item.stock !== null && item.stock !== undefined && Number(item.stock) <= 0) continue;

    const rawBatches = Array.isArray(item.lotes) && item.lotes.length > 0
      ? item.lotes.filter((b) => b && (Number(b.cantidad) || 0) > 0 && b.fecha)
      : (item.fechaCaducidad ? [{ fecha: item.fechaCaducidad, cantidad: item.stock ?? 1 }] : []);

    for (const batch of rawBatches) {
      const expMs = parseIsoDayMs(batch.fecha);
      if (expMs === null || todayMs === null) continue;
      const daysLeft = Math.round((expMs - todayMs) / 86400000);
      if (daysLeft > threshold) continue;

      let code = 'soon';
      if (daysLeft < 0) code = 'expired';
      else if (daysLeft === 0) code = 'today';
      else if (daysLeft <= urgentCutoff) code = 'urgent';

      entries.push({
        sig: `${item.id}|${batch.fecha}|${code}`,
        id: item.id,
        nombre: item.nombre || `Producto #${item.id}`,
        fecha: batch.fecha,
        cantidad: Number(batch.cantidad) || 1,
        daysLeft,
        code,
        proveedor: item.proveedor || '',
        creadoPor: item.creadoPor || '',
        actualizadoPor: item.actualizadoPor || ''
      });
    }
  }

  entries.sort((a, b) => a.daysLeft - b.daysLeft || String(a.nombre).localeCompare(String(b.nombre)));
  return entries;
}

function filterEntriesForSubscriber(entries, sub, usersList = []) {
  if (!sub || !sub.username || sub.username === '__visitante__') return entries;
  const userObj = Array.isArray(usersList)
    ? usersList.find((u) => String(u.username || '').toLowerCase() === String(sub.username).toLowerCase())
    : null;

  const role = (userObj && userObj.role) || sub.role || 'lectura';
  if (role === 'admin' || role === 'encargado' || role === 'lectura') return entries;

  const ownOnly = Boolean(
    role === 'proveedor' ||
    (userObj && userObj.permissions && userObj.permissions['scope.own_supplier'])
  );
  if (!ownOnly) return entries;

  const uname = String(sub.username).toLowerCase();
  const emp = String((userObj && userObj.empresa) || sub.empresa || '').trim().toLowerCase();

  return entries.filter((e) => {
    if (String(e.creadoPor || '').toLowerCase() === uname) return true;
    if (String(e.actualizadoPor || '').toLowerCase() === uname) return true;
    if (emp && String(e.proveedor || '').trim().toLowerCase() === emp) return true;
    return false;
  });
}

function formatDaysTag(daysLeft) {
  if (daysLeft < 0) return `caducado hace ${Math.abs(daysLeft)}d`;
  if (daysLeft === 0) return 'vence HOY';
  if (daysLeft === 1) return 'vence mañana';
  return `vence en ${daysLeft}d`;
}

export function buildDigestNotification(entries, diasAviso, slotLabel = 'Resumen') {
  const expired = entries.filter((e) => e.daysLeft < 0);
  const today = entries.filter((e) => e.daysLeft === 0);
  const soon = entries.filter((e) => e.daysLeft > 0);

  const parts = [];
  if (expired.length > 0) parts.push(`${expired.length} caducado${expired.length === 1 ? '' : 's'}`);
  if (today.length > 0) parts.push(`${today.length} vence${today.length === 1 ? '' : 'n'} hoy`);
  if (soon.length > 0) parts.push(`${soon.length} por caducar (≤${diasAviso}d)`);

  const previewNames = entries
    .slice(0, 3)
    .map((e) => `${e.nombre} (${formatDaysTag(e.daysLeft)})`)
    .join(', ');
  const extraCount = entries.length > 3 ? ` y ${entries.length - 3} más` : '';

  const title = expired.length > 0 || today.length > 0
    ? `⚠️ Fast Market: ${parts.join(' · ')}`
    : `🔔 Fast Market (${slotLabel}): ${parts.join(' · ')}`;

  const body = `${previewNames}${extraCount}. Toca para abrir Por caducar.`;
  return {
    title,
    body,
    urgent: expired.length > 0 || today.length > 0
  };
}

export function buildMovementNotification(newEntries) {
  if (newEntries.length === 1) {
    const e = newEntries[0];
    const prefix = e.daysLeft <= 0 ? '⚠️ Alerta de caducidad' : '🔔 Lote próximo a caducar';
    return {
      title: `${prefix}: ${e.nombre}`,
      body: `${e.cantidad} pza(s) · ${formatDaysTag(e.daysLeft)} (${e.fecha}). Toca para revisar.`,
      urgent: e.daysLeft <= 3
    };
  }
  const preview = newEntries
    .slice(0, 3)
    .map((e) => `${e.nombre} (${formatDaysTag(e.daysLeft)})`)
    .join(', ');
  const extra = newEntries.length > 3 ? ` y ${newEntries.length - 3} más` : '';
  return {
    title: `🔔 ${newEntries.length} lotes por caducar registrados`,
    body: `${preview}${extra}. Toca para revisar.`,
    urgent: newEntries.some((e) => e.daysLeft <= 0)
  };
}

export async function dispatchPushToSubscribers({
  subs,
  users,
  vapid,
  buildPayloadForSub
}) {
  if (!vapid || !Array.isArray(subs) || subs.length === 0) {
    return { sent: 0, removed: 0, activeSubs: subs || [] };
  }

  wp.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);

  const deadEndpoints = new Set();
  let sent = 0;

  await Promise.all(
    subs.map(async (sub) => {
      if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
        if (sub && sub.endpoint) deadEndpoints.add(sub.endpoint);
        return;
      }
      const payloadObj = buildPayloadForSub(sub, users);
      if (!payloadObj) return;

      try {
        await wp.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          JSON.stringify(payloadObj),
          { TTL: 43200, urgency: payloadObj.urgent ? 'high' : 'normal' }
        );
        sent += 1;
      } catch (err) {
        const code = err && err.statusCode;
        if (code === 404 || code === 410) {
          deadEndpoints.add(sub.endpoint);
        }
      }
    })
  );

  let activeSubs = subs;
  if (deadEndpoints.size > 0) {
    activeSubs = subs.filter((s) => s && !deadEndpoints.has(s.endpoint));
    await upsertStoreRecords([
      {
        key: 'push_subs',
        data: activeSubs,
        updated_by: 'push-prune',
        updated_at: new Date().toISOString()
      }
    ]);
  }

  return { sent, removed: deadEndpoints.size, activeSubs };
}

export async function evaluateAndSendAutoPushes({
  map,
  trigger = 'sync',
  actor = 'system'
}) {
  const subs = Array.isArray(map.push_subs) ? map.push_subs : [];
  if (subs.length === 0) {
    return { sent: 0, reason: 'no_subscribers' };
  }

  const items = Array.isArray(map.catalog) ? map.catalog : [];
  const users = Array.isArray(map.users) ? map.users : [];
  const diasAviso = Math.max(1, Math.min(365, Number(map.settings && map.settings.diasAviso) || 15));
  const clock = getLocalClock();
  const todayStr = clock.dateStr;

  const entries = evaluateCatalogRisk(items, diasAviso, todayStr);
  const rawLog = (map.push_log && typeof map.push_log === 'object') ? map.push_log : {};
  const alertedMap = (rawLog.date === todayStr && rawLog.alerted && typeof rawLog.alerted === 'object')
    ? { ...rawLog.alerted }
    : {};

  let morningSlotDate = rawLog.morningSlotDate || '';
  let eveningSlotDate = rawLog.eveningSlotDate || '';

  if (entries.length === 0) {
    return { sent: 0, reason: 'no_risk_items', riskCount: 0 };
  }

  let digestSlot = null;
  if (trigger === 'manual') {
    digestSlot = 'manual';
  } else if (trigger === 'cron') {
    if (clock.hour < 14 && morningSlotDate !== todayStr) {
      digestSlot = 'morning';
    } else if (clock.hour >= 14 && eveningSlotDate !== todayStr) {
      digestSlot = 'evening';
    } else if (morningSlotDate !== todayStr) {
      digestSlot = 'morning';
    }
  } else {
    if (clock.hour >= 7 && clock.hour < 17 && morningSlotDate !== todayStr) {
      digestSlot = 'morning';
    } else if (clock.hour >= 17 && eveningSlotDate !== todayStr) {
      digestSlot = 'evening';
    }
  }

  const newRiskEntries = trigger === 'sync_post'
    ? entries.filter((e) => !alertedMap[e.sig])
    : [];

  if (!digestSlot && newRiskEntries.length === 0) {
    return { sent: 0, reason: 'already_notified_for_slot', riskCount: entries.length };
  }

  for (const e of entries) {
    if (digestSlot || !alertedMap[e.sig]) {
      alertedMap[e.sig] = new Date().toISOString();
    }
  }
  if (digestSlot === 'morning') morningSlotDate = todayStr;
  if (digestSlot === 'evening') eveningSlotDate = todayStr;

  const updatedLog = {
    date: todayStr,
    morningSlotDate,
    eveningSlotDate,
    alerted: alertedMap,
    lastPushAt: new Date().toISOString(),
    lastTrigger: digestSlot || 'movement'
  };

  await upsertStoreRecords([
    {
      key: 'push_log',
      data: updatedLog,
      updated_by: actor,
      updated_at: updatedLog.lastPushAt
    }
  ]);

  const vapid = await getOrCreateVapidKeys(map);
  if (!vapid) {
    return { sent: 0, reason: 'vapid_unavailable' };
  }

  if (digestSlot) {
    const slotLabel = digestSlot === 'morning'
      ? 'Corte mañana'
      : digestSlot === 'evening'
      ? 'Corte tarde'
      : 'Aviso general';

    const tag = digestSlot === 'manual'
      ? `fm-manual-${Date.now()}`
      : `fm-digest-${todayStr}-${digestSlot}`;

    const result = await dispatchPushToSubscribers({
      subs,
      users,
      vapid,
      buildPayloadForSub: (sub, uList) => {
        const scoped = filterEntriesForSubscriber(entries, sub, uList);
        if (!scoped.length) return null;
        const msg = buildDigestNotification(scoped, diasAviso, slotLabel);
        return {
          title: msg.title,
          body: msg.body,
          tag,
          renotify: true,
          urgent: msg.urgent,
          url: './?tab=caducar'
        };
      }
    });

    return { sent: result.sent, mode: digestSlot, riskCount: entries.length };
  }

  const moveTag = `fm-move-${todayStr}-${newRiskEntries[0].id}-${newRiskEntries.length}`;
  const result = await dispatchPushToSubscribers({
    subs,
    users,
    vapid,
    buildPayloadForSub: (sub, uList) => {
      const scopedNew = filterEntriesForSubscriber(newRiskEntries, sub, uList);
      if (!scopedNew.length) return null;
      const msg = buildMovementNotification(scopedNew);
      return {
        title: msg.title,
        body: msg.body,
        tag: moveTag,
        renotify: true,
        urgent: msg.urgent,
        url: './?tab=caducar'
      };
    }
  });

  return { sent: result.sent, mode: 'movement', newRiskCount: newRiskEntries.length };
}
