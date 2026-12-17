# Inventario Fast Market (v2 · Usuarios, Proveedores y Permisos)

Aplicación web móvil (PWA) para control de inventario, captura fotográfica de grupos/productos con cámara del teléfono y monitoreo de fechas de caducidad con control de acceso por roles y permisos granulares.

## Usuarios iniciales precargados

Puedes iniciar sesión inmediatamente y cambiar las contraseñas o crear nuevas cuentas para cada proveedor desde el botón superior **Cuenta**:

- **Administrador (`admin` / `admin123`)**: Acceso total, creación de usuarios/proveedores, edición de permisos granulares, ajuste del umbral global de días de aviso, importación/exportación Excel y eliminación.
- **Proveedor (`proveedor` / `prov123`)**: Puede registrar productos nuevos, tomar fotos con la cámara del celular, ingresar/actualizar fechas de caducidad y surtir entradas (`+ Stock` / `+ Lote`), sin permiso para borrar catálogo, retirar merma ajena ni cambiar configuraciones globales. Incluye opción de aislar a cada proveedor para que solo vea sus propios productos (`scope.own_supplier`).
- **Encargado de tienda (`encargado` / `tienda123`)**: Opera entradas, salidas (`− Stock`), fotos, fechas de caducidad, retiro por merma y descarga de reportes Excel.

## Cómo desplegar en Vercel

- **Opción A (Directo sin GitHub)**: En `https://vercel.com/new`, arrastra la carpeta descomprimida a la frase inferior **"or choose a file or a folder"**.
- **Opción B (Con tu repo `fastmarketadmin-arch/fastmarket`)**: Sube los archivos a la raíz del repositorio (de modo que `vercel.json`, `package.json` y `public/` estén en la raíz) y en Vercel haz clic en **Install** en el recuadro de GitHub para autorizar tu cuenta `fastmarketadmin-arch`, o pega `https://github.com/fastmarketadmin-arch/fastmarket` arriba en *Enter a git repository URL...* si el repositorio es público.
