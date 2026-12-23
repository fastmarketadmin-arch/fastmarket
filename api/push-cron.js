import { readStoreMap, evaluateAndSendAutoPushes } from './_push-core.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const cronSecret = (process.env.CRON_SECRET || '').trim();
  if (cronSecret) {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ ok: false, error: 'No autorizado' });
    }
  }

  try {
    const store = await readStoreMap(['catalog', 'users', 'settings', 'vapid_keys', 'push_subs', 'push_log']);
    if (!store.ok) {
      return res.status(200).json({ ok: false, reason: store.reason || 'supabase_error' });
    }

    const result = await evaluateAndSendAutoPushes({
      map: store.map,
      trigger: 'cron',
      actor: 'cron'
    });

    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: String(err && err.message ? err.message : err).slice(0, 200)
    });
  }
}
