import {
  getSupabaseEnv,
  buildSupabaseHeaders,
  readStoreMap,
  evaluateAndSendAutoPushes
} from './_push-core.js';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '12mb'
    }
  }
};

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const { url, key } = getSupabaseEnv();
  if (!url || !key) {
    return res.status(200).json({
      cloud: false,
      reason: 'missing_env',
      message: 'Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en Vercel.'
    });
  }

  const restEndpoint = `${url}/rest/v1/fast_market_store`;
  const headers = buildSupabaseHeaders(key);

  if (req.method === 'GET') {
    try {
      const resp = await fetch(`${restEndpoint}?select=key,data,updated_at,updated_by`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(15000)
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        const isMissingTable =
          resp.status === 404 ||
          errText.includes('42P01') ||
          errText.includes('PGRST205') ||
          errText.includes('Could not find the table');

        if (isMissingTable) {
          return res.status(200).json({
            cloud: false,
            reason: 'missing_table',
            httpStatus: resp.status,
            detail: errText.slice(0, 300),
            message: 'La tabla public.fast_market_store no existe en este proyecto de Supabase.'
          });
        }

        return res.status(200).json({
          cloud: false,
          reason: 'supabase_error',
          httpStatus: resp.status,
          detail: errText.slice(0, 300),
          message: 'Supabase rechazó la conexión. Revisa el detalle.'
        });
      }

      const rows = await resp.json();
      const map = {};
      for (const row of Array.isArray(rows) ? rows : []) {
        map[row.key] = row.data;
      }

      if (Array.isArray(map.push_subs) && map.push_subs.length > 0) {
        await evaluateAndSendAutoPushes({
          map,
          trigger: 'sync_get',
          actor: 'auto-slot'
        }).catch(() => {});
      }

      return res.status(200).json({
        cloud: true,
        items: Array.isArray(map.catalog) ? map.catalog : null,
        users: Array.isArray(map.users) ? map.users : null,
        settings: map.settings && typeof map.settings === 'object' ? map.settings : null
      });
    } catch (err) {
      return res.status(502).json({
        cloud: false,
        reason: 'network_error',
        error: 'No se pudo conectar a Supabase',
        detail: String(err && err.message ? err.message : err).slice(0, 200)
      });
    }
  }

  if (req.method === 'POST') {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const actor = String(body.actor || 'system').slice(0, 60);
      const nowIso = new Date().toISOString();
      const records = [];

      if (Array.isArray(body.items)) {
        records.push({ key: 'catalog', data: body.items, updated_by: actor, updated_at: nowIso });
      }
      if (Array.isArray(body.users)) {
        records.push({ key: 'users', data: body.users, updated_by: actor, updated_at: nowIso });
      }
      if (body.settings && typeof body.settings === 'object') {
        records.push({ key: 'settings', data: body.settings, updated_by: actor, updated_at: nowIso });
      }

      if (!records.length) {
        return res.status(400).json({ cloud: false, error: 'Sin datos para guardar' });
      }

      const resp = await fetch(`${restEndpoint}?on_conflict=key`, {
        method: 'POST',
        headers: {
          ...headers,
          Prefer: 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify(records),
        signal: AbortSignal.timeout(20000)
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        return res.status(502).json({
          cloud: false,
          httpStatus: resp.status,
          error: 'Error al guardar en Supabase',
          detail: errText.slice(0, 300)
        });
      }

      if (Array.isArray(body.items) || (body.settings && typeof body.settings === 'object')) {
        const store = await readStoreMap(['catalog', 'users', 'settings', 'vapid_keys', 'push_subs', 'push_log']).catch(() => ({ ok: false }));
        if (store && store.ok) {
          await evaluateAndSendAutoPushes({
            map: store.map,
            trigger: 'sync_post',
            actor
          }).catch(() => {});
        }
      }

      return res.status(200).json({ cloud: true, savedAt: nowIso });
    } catch (_) {
      return res.status(502).json({ cloud: false, error: 'Error de red al guardar en Supabase' });
    }
  }

  return res.status(405).json({ error: 'Método no permitido' });
}
