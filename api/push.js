import {
  readStoreMap,
  upsertStoreRecords,
  getOrCreateVapidKeys,
  evaluateCatalogRisk,
  buildDigestNotification,
  dispatchPushToSubscribers,
  evaluateAndSendAutoPushes
} from './_push-core.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'GET') {
    try {
      const store = await readStoreMap(['vapid_keys', 'push_subs']);
      if (!store.ok) {
        return res.status(200).json({
          ready: false,
          reason: store.reason || 'supabase_unavailable'
        });
      }
      const vapid = await getOrCreateVapidKeys(store.map);
      if (!vapid || !vapid.publicKey) {
        return res.status(200).json({ ready: false, reason: 'vapid_error' });
      }
      const subs = Array.isArray(store.map.push_subs) ? store.map.push_subs : [];
      return res.status(200).json({
        ready: true,
        publicKey: vapid.publicKey,
        subscribersCount: subs.length
      });
    } catch (_) {
      return res.status(500).json({ ready: false, error: 'Error al preparar notificaciones' });
    }
  }

  if (req.method === 'POST') {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const action = String(body.action || '');

      const store = await readStoreMap(['catalog', 'users', 'settings', 'vapid_keys', 'push_subs', 'push_log']);
      if (!store.ok) {
        return res.status(502).json({ ok: false, error: 'Supabase no disponible para notificaciones' });
      }

      let subs = Array.isArray(store.map.push_subs) ? store.map.push_subs : [];

      if (action === 'subscribe') {
        const sub = body.subscription;
        if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
          return res.status(400).json({ ok: false, error: 'Suscripción Push inválida' });
        }
        const entry = {
          endpoint: String(sub.endpoint),
          keys: {
            p256dh: String(sub.keys.p256dh),
            auth: String(sub.keys.auth)
          },
          username: String(body.username || 'admin').slice(0, 60),
          role: String(body.role || 'lectura').slice(0, 30),
          empresa: String(body.empresa || '').slice(0, 80),
          deviceLabel: String(body.deviceLabel || '').slice(0, 80),
          updatedAt: new Date().toISOString()
        };

        subs = subs.filter((s) => s && s.endpoint !== entry.endpoint);
        subs.push(entry);
        if (subs.length > 150) subs = subs.slice(-150);

        await upsertStoreRecords([
          {
            key: 'push_subs',
            data: subs,
            updated_by: entry.username,
            updated_at: entry.updatedAt
          }
        ]);

        return res.status(200).json({ ok: true, subscribersCount: subs.length });
      }

      if (action === 'unsubscribe') {
        const endpoint = String(body.endpoint || '');
        if (endpoint) {
          subs = subs.filter((s) => s && s.endpoint !== endpoint);
          await upsertStoreRecords([
            {
              key: 'push_subs',
              data: subs,
              updated_by: String(body.username || 'user').slice(0, 60),
              updated_at: new Date().toISOString()
            }
          ]);
        }
        return res.status(200).json({ ok: true, subscribersCount: subs.length });
      }

      if (action === 'test') {
        const sub = body.subscription;
        if (!sub || !sub.endpoint || !sub.keys) {
          return res.status(400).json({ ok: false, error: 'Falta suscripción activa en este teléfono' });
        }
        const vapid = await getOrCreateVapidKeys(store.map);
        if (!vapid) {
          return res.status(500).json({ ok: false, error: 'No se pudieron obtener llaves VAPID' });
        }

        const diasAviso = Math.max(1, Math.min(365, Number(store.map.settings && store.map.settings.diasAviso) || 15));
        const entries = evaluateCatalogRisk(store.map.catalog || [], diasAviso);
        const targetSub = {
          endpoint: sub.endpoint,
          keys: sub.keys,
          username: String(body.username || 'admin'),
          role: String(body.role || 'admin'),
          empresa: String(body.empresa || '')
        };

        const result = await dispatchPushToSubscribers({
          subs: [targetSub],
          users: store.map.users || [],
          vapid,
          buildPayloadForSub: (s, uList) => {
            const msg = entries.length > 0
              ? buildDigestNotification(entries, diasAviso, 'Prueba')
              : {
                  title: '✅ Alertas Fast Market activadas',
                  body: `Recibirás avisos 2 veces al día y en movimientos cuando algo esté a ≤${diasAviso} días de caducar.`,
                  urgent: false
                };
            return {
              title: msg.title,
              body: msg.body,
              tag: `fm-test-${Date.now()}`,
              renotify: true,
              urgent: msg.urgent,
              url: './?tab=caducar'
            };
          }
        });

        return res.status(200).json({ ok: result.sent > 0, sent: result.sent });
      }

      if (action === 'broadcast') {
        const out = await evaluateAndSendAutoPushes({
          map: store.map,
          trigger: 'manual',
          actor: String(body.username || 'admin').slice(0, 60)
        });
        return res.status(200).json({ ok: true, ...out });
      }

      return res.status(400).json({ ok: false, error: 'Acción no reconocida' });
    } catch (_) {
      return res.status(500).json({ ok: false, error: 'Error interno al procesar notificación' });
    }
  }

  return res.status(405).json({ error: 'Método no permitido' });
}
