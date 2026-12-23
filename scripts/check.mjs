import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const requiredFiles = [
  'public/index.html',
  'public/app.css',
  'public/permissions.js',
  'public/app.js',
  'public/seed-data.js',
  'public/manifest.json',
  'public/sw.js',
  'api/_push-core.js',
  'api/sync.js',
  'api/push.js',
  'api/push-cron.js'
];

for (const file of requiredFiles) {
  if (!existsSync(file)) {
    throw new Error(`Falta archivo requerido: ${file}`);
  }
}

for (const jsFile of [
  'public/permissions.js',
  'public/app.js',
  'public/seed-data.js',
  'public/sw.js',
  'api/_push-core.js',
  'api/sync.js',
  'api/push.js',
  'api/push-cron.js'
]) {
  execFileSync(process.execPath, ['--check', jsFile], { stdio: 'inherit' });
}

console.log('Inventario Fast Market v14 (Supabase + Notificaciones Push + iOS PWA) listo para despliegue.');
