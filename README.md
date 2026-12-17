# Inventario Fast Market

Aplicación web progresiva (PWA) optimizada para teléfono y escritorio para gestionar existencias, captura fotográfica de productos o grupos en anaquel y alertas globales de fechas de caducidad.

Incluye la migración completa desde AppSheet:
- **73 productos reales** precargados en `public/seed-data.js` (`54` activos y `19` en historial inactivo).
- **60 fotografías reales** vinculadas automáticamente en `public/images/`.

## Pantallas principales (3 pestañas independientes)

1. **Activos**: Productos actualmente en existencia en tienda (`Activo = true`), ordenados por fecha de caducidad más próxima (**FEFO**), ajuste rápido de stock (`−` / `+`), surtido de nuevos lotes y captura rápida de foto para los productos pendientes de imagen.
2. **Por caducar**: Monitoreo gobernado por un **umbral global configurable** (`15 días` por defecto, con opciones de `7d`, `15d`, `30d` o personalizado `1–120 días`). Separa productos caducados aún activos, urgentes y próximos a vencer.
3. **Inventario**: Catálogo maestro e historial completo de productos (activos, inactivos/agotados, sin foto), más bitácora cronológica de movimientos y reactivación/surtido en un toque.

## Captura fotográfica desde el teléfono

- **Botón `Foto + Alta`**: Abre directamente el visor de cámara trasera del teléfono (con guía de encuadre `Grupo / Anaquel 16:9` o `Producto 4:3` y soporte de linterna cuando el dispositivo lo permite), comprime la toma en alta nitidez y abre el formulario listo para guardar.
- **Doble modo compatible con iPhone y Android**: Visor WebRTC en vivo integrado + disparo directo de la cámara nativa del sistema (`capture="environment"`) y carga desde galería.
- **Almacenamiento de alta capacidad**: Persistencia local en `IndexedDB` (`fastmarket_db_v1`) para guardar cientos de fotos tomadas desde el celular sin el límite de 5 MB de `localStorage`.

## Despliegue rápido en Vercel / GitHub

1. Sube esta carpeta a un repositorio de GitHub o impórtala directamente en **Vercel**.
2. Vercel detectará `vercel.json` (`outputDirectory: "public"`, `buildCommand: "npm run build"`) con encabezados `Permissions-Policy: camera=(self)` y `HTTPS` habilitado para que la cámara funcione de inmediato en móvil.
3. En tu teléfono, abre el enlace y elige **"Agregar a pantalla de inicio"** para usarla como aplicación instalada.
