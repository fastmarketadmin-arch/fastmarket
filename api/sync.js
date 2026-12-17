export const config = {
  api: {
    bodyParser: {
      sizeLimit: '12mb'
    }
  }
};

function getSupabaseEnv() {
  const url = (
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ''
  ).trim().replace(/\/+$/, '');
  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    ''
  ).trim();
  return { url, key };
}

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
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json'
  };

  if (req.method === 'GET') {
    try {
      const resp = await fetch(`${restEndpoint}?select=key,data,updated_at,updated_by`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(15000)
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        if (resp.status === 404 || errText.includes('42P01') || errText.includes('fast_market_store')) {
          return res.status(200).json({
            cloud: false,
            reason: 'missing_table',
            message: 'Ejecuta supabase/migrations/001_fast_market.sql en Supabase SQL Editor.'
          });
        }
        return res.status(502).json({ cloud: false, error: 'Error al leer Supabase', detail: errText.slice(0, 200) });
      }

      const rows = await resp.json();
      const map = {};
      for (const row of Array.isArray(rows) ? rows : []) {
        map[row.key] = row.data;
      }

      return res.status(200).json({
        cloud: true,
        items: Array.isArray(map.catalog) ? map.catalog : null,
        users: Array.isArray(map.users) ? map.users : null,
        settings: map.settings && typeof map.settings === 'object' ? map.settings : null
      });
    } catch (err) {
      return res.status(502).json({ cloud: false, error: 'No se pudo conectar a Supabase' });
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
        return res.status(502).json({ cloud: false, error: 'Error al guardar en Supabase', detail: errText.slice(0, 200) });
      }

      return res.status(200).json({ cloud: true, savedAt: nowIso });
    } catch (err) {
      return res.status(502).json({ cloud: false, error: 'Error de red al guardar en Supabase' });
    }
  }

  return res.status(405).json({ error: 'Método no permitido' });
}
