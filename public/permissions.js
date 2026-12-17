/* Inventario Fast Market - Sistema de Usuarios y Permisos Granulares (Estilo Control Operativo) */
(function () {
  'use strict';

  const PERMISSION_GROUPS = [
    {
      title: 'Qué puede consultar',
      items: [
        ['activos.view', 'Productos activos en existencia (Activos)'],
        ['caducar.view', 'Próximos a caducar y alertas de vencimiento'],
        ['inventario.view', 'Catálogo completo e historial (Inventario)'],
        ['bitacora.view', 'Historial de movimientos de los productos visibles']
      ]
    },
    {
      title: 'Qué puede modificar',
      items: [
        ['products.create', 'Registrar nuevos productos y lotes'],
        ['products.edit', 'Editar datos generales, código y proveedor'],
        ['expiry.edit', 'Cambiar fechas de caducidad'],
        ['products.photo', 'Tomar fotografías con cámara o subir de galería'],
        ['stock.in', 'Capturar entradas y surtir (+ Stock / + Lote)'],
        ['stock.out', 'Descontar salidas o ventas (− Stock)'],
        ['merma.retire', 'Retirar productos por caducidad o merma'],
        ['products.delete', 'Eliminar productos del catálogo'],
        ['threshold.edit', 'Cambiar días de aviso general antes de caducar'],
        ['scope.own_supplier', 'Vista aislada de proveedor (solo sus entregas)']
      ]
    },
    {
      title: 'Fotografías, Excel y respaldos',
      items: [
        ['photos.view', 'Consultar fotografías y abrir vista ampliada (Ver)'],
        ['data.export', 'Descargar los datos que puede consultar (Excel CSV / JSON)'],
        ['excel.read', 'Leer e importar hojas de Excel (.xlsx / .csv)'],
        ['data.import', 'Restaurar un respaldo completo (.json)']
      ]
    }
  ];

  const ALL_KEYS = PERMISSION_GROUPS.flatMap((g) => g.items.map((i) => i[0]));
  const VIEW_KEYS = ['activos.view', 'caducar.view', 'inventario.view'];
  const WRITE_KEYS = [
    'products.create',
    'products.edit',
    'expiry.edit',
    'products.photo',
    'stock.in',
    'stock.out',
    'merma.retire',
    'products.delete',
    'threshold.edit',
    'excel.read',
    'data.import'
  ];

  const READ_ONLY_DEFAULTS = () =>
    Object.fromEntries(
      ALL_KEYS.map((k) => [
        k,
        ['activos.view', 'caducar.view', 'inventario.view', 'bitacora.view', 'photos.view'].includes(k)
      ])
    );

  const ROLE_PRESETS = {
    admin: {
      label: 'Administrador principal',
      badgeClass: 'role-admin',
      description: 'Control total del sistema, usuarios, proveedores, respaldos y configuración.',
      permissions: () => Object.fromEntries(ALL_KEYS.map((k) => [k, true]))
    },
    proveedor: {
      label: 'Proveedor',
      badgeClass: 'role-supplier',
      description: 'Registra productos, toma fotos en anaquel, captura fechas de caducidad y surte entradas.',
      permissions: () => ({
        'activos.view': true,
        'caducar.view': true,
        'inventario.view': true,
        'bitacora.view': false,
        'products.create': true,
        'products.edit': true,
        'expiry.edit': true,
        'products.photo': true,
        'stock.in': true,
        'stock.out': false,
        'merma.retire': false,
        'products.delete': false,
        'threshold.edit': false,
        'scope.own_supplier': false,
        'photos.view': true,
        'data.export': false,
        'excel.read': false,
        'data.import': false
      })
    },
    encargado: {
      label: 'Encargado de tienda',
      badgeClass: 'role-staff',
      description: 'Opera entradas, salidas, fotos, fechas de caducidad, retiro de merma y exportación Excel.',
      permissions: () => ({
        'activos.view': true,
        'caducar.view': true,
        'inventario.view': true,
        'bitacora.view': true,
        'products.create': true,
        'products.edit': true,
        'expiry.edit': true,
        'products.photo': true,
        'stock.in': true,
        'stock.out': true,
        'merma.retire': true,
        'products.delete': false,
        'threshold.edit': true,
        'scope.own_supplier': false,
        'photos.view': true,
        'data.export': true,
        'excel.read': true,
        'data.import': false
      })
    },
    lectura: {
      label: 'Solo lectura',
      badgeClass: 'role-readonly',
      description: 'Consulta existencias y próximos a caducar sin modificar inventario.',
      permissions: READ_ONLY_DEFAULTS
    }
  };

  const DEPENDENCIES = {
    'products.create': ['activos.view'],
    'products.edit': ['activos.view'],
    'expiry.edit': ['activos.view'],
    'products.photo': ['activos.view', 'photos.view'],
    'stock.in': ['activos.view'],
    'stock.out': ['activos.view'],
    'merma.retire': ['caducar.view'],
    'products.delete': ['inventario.view'],
    'bitacora.view': ['inventario.view'],
    'excel.read': ['inventario.view'],
    'data.import': ['activos.view', 'caducar.view', 'inventario.view']
  };

  function effectivePermissions(account) {
    if (!account) return Object.fromEntries(ALL_KEYS.map((k) => [k, false]));
    if (account.role === 'admin') {
      return Object.fromEntries(ALL_KEYS.map((k) => [k, true]));
    }
    const base = (ROLE_PRESETS[account.role] || ROLE_PRESETS.lectura).permissions();
    const custom = account.permissions && typeof account.permissions === 'object' ? account.permissions : {};
    const legacy = {
      'photos.view': true,
      'excel.read': custom['data.import'] === true || base['excel.read'] === true
    };
    return Object.fromEntries(
      ALL_KEYS.map((k) => [
        k,
        k in custom ? custom[k] === true : k in base ? base[k] === true : legacy[k] === true
      ])
    );
  }

  function allows(account, key) {
    if (!account || account.enabled === false) return false;
    if (key === 'users.manage') return account.role === 'admin';
    return effectivePermissions(account)[key] === true;
  }

  function hasAnyWrite(permsOrAccount) {
    const p =
      permsOrAccount && ('username' in permsOrAccount || 'role' in permsOrAccount)
        ? effectivePermissions(permsOrAccount)
        : permsOrAccount || {};
    return WRITE_KEYS.some((k) => p[k] === true);
  }

  function describeAccessBadge(account) {
    if (!account) return { text: 'Sin sesión', cls: 'role-readonly' };
    if (account.role === 'admin') return { text: 'Administrador principal', cls: 'role-admin' };
    if (account.enabled === false) return { text: 'Acceso desactivado', cls: 'role-disabled' };
    const p = effectivePermissions(account);
    if (!hasAnyWrite(p)) return { text: 'Solo lectura', cls: 'role-readonly' };
    if (account.role === 'proveedor' || (!p['stock.out'] && !p['merma.retire'] && (p['products.create'] || p['stock.in']))) {
      return { text: 'Proveedor', cls: 'role-supplier' };
    }
    return { text: 'Personalizado', cls: 'role-staff' };
  }

  function togglePermissionWithDeps(currentPerms, key, checked) {
    const result = Object.fromEntries(ALL_KEYS.map((k) => [k, currentPerms[k] === true]));
    result[key] = Boolean(checked);

    if (checked) {
      const grant = (k) => {
        result[k] = true;
        for (const dep of DEPENDENCIES[k] || []) grant(dep);
      };
      grant(key);
      if (!VIEW_KEYS.some((v) => result[v])) {
        result['activos.view'] = true;
      }
    } else {
      let changed;
      do {
        changed = false;
        for (const k of ALL_KEYS) {
          if (result[k] && (DEPENDENCIES[k] || []).some((dep) => !result[dep])) {
            result[k] = false;
            changed = true;
          }
        }
      } while (changed);
    }
    return result;
  }

  async function hashPassword(password, salt) {
    const cleanSalt = salt || 'fm_default_salt_2026';
    const raw = `${cleanSalt}::${password}`;
    if (window.crypto && window.crypto.subtle) {
      const buf = new TextEncoder().encode(raw);
      const digest = await window.crypto.subtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
    let h = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'fnv1a_' + (h >>> 0).toString(16);
  }

  function randomSalt() {
    if (window.crypto && window.crypto.getRandomValues) {
      const arr = new Uint8Array(12);
      window.crypto.getRandomValues(arr);
      return Array.from(arr)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
    return 'salt_' + Date.now().toString(36);
  }

  async function buildDefaultUsers() {
    const s1 = 'fm_salt_admin_01';
    const s2 = 'fm_salt_prov_02';
    const s3 = 'fm_salt_piso_03';
    return [
      {
        username: 'admin',
        displayName: 'admin',
        empresa: 'Fast Market',
        role: 'admin',
        enabled: true,
        salt: s1,
        passwordHash: await hashPassword('admin123', s1),
        permissions: ROLE_PRESETS.admin.permissions(),
        createdAt: '2026-12-17T08:00:00.000Z'
      },
      {
        username: 'proveedor',
        displayName: 'proveedor',
        empresa: 'Proveedor Externo',
        role: 'proveedor',
        enabled: true,
        salt: s2,
        passwordHash: await hashPassword('prov123', s2),
        permissions: ROLE_PRESETS.proveedor.permissions(),
        createdAt: '2026-12-17T08:00:00.000Z'
      },
      {
        username: 'encargado',
        displayName: 'encargado',
        empresa: 'Fast Market',
        role: 'encargado',
        enabled: true,
        salt: s3,
        passwordHash: await hashPassword('tienda123', s3),
        permissions: ROLE_PRESETS.encargado.permissions(),
        createdAt: '2026-12-17T08:00:00.000Z'
      }
    ];
  }

  window.FastMarketAccess = {
    PERMISSION_GROUPS,
    ALL_KEYS,
    WRITE_KEYS,
    READ_ONLY_DEFAULTS,
    ROLE_PRESETS,
    effectivePermissions,
    allows,
    hasAnyWrite,
    describeAccessBadge,
    togglePermissionWithDeps,
    hashPassword,
    randomSalt,
    buildDefaultUsers
  };
})();
