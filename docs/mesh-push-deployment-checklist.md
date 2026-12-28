# Checklist de despliegue del push de respaldo de malla

Cubre el despliegue del fallback push ciego para mensajes de malla
(`MeshInboxPushService`, tarea `pushMeshInbox` y publicación en
`push.job.message`). El contenido del mensaje nunca se envía al servidor de
push: solo se notifica al cliente para que despierte y haga el pull cifrado
normal.

El relay puede publicar de dos formas:

- **Delegación al servidor central (recomendado en despliegues separados):** el
  relay llama a `POST /mesh-push/inbox` del servidor central (público como
  `/api/mesh-push/inbox`) con un secreto compartido y un `MeshPushMessageJob`
  genérico; el servidor central conserva los tokens/credenciales y publica en
  su propio `fluxer_push` a través de su NATS.
- **Publicación NATS directa (monolítico):** si no hay endpoint central
  configurado, el worker publica el mismo job directamente en su NATS
  (`push.job.message`), que debe compartir con `fluxer_push`.

## 1. Validación previa

- [ ] El commit a desplegar está en `main` o `federation-upstream` y el workflow
  `Mesh Push Validation` terminó en verde (`biome`, `eslint`, typecheck de
  `fluxer_api` y suite de federación).
- [ ] La imagen de `fluxer_api` a desplegar incluye los archivos nuevos del
  fallback, el registro de `pushMeshInbox` en `WorkerTaskRegistry`,
  `WorkerLaneConfig` y `WorkerMain`, y el controlador `MeshPushController`.
- [ ] El servidor central ejecuta una versión de `fluxer_push` que acepta
  `MessageJob` en `push.job.message` y responde `{"ok":true}`; también acepta
  `guild_id: "0"` para DMs (se transforma a `null` en Web Push).
- [ ] El worker/servidor central puede conectar a su NATS core
  (`FLUXER_NATS_CORE_URL` y `FLUXER_NATS_AUTH_TOKEN` si aplica).
- [ ] El KV configurado (`FLUXER_KV_URL`) está operativo y permite `SET NX`,
  `SETEX` y `DEL`; no hay migración de Cassandra/Postgres para este cambio.
- [ ] El icono de la notificación resuelve a una URL pública accesible:
  `instance.branding.icon_url` o el fallback del CDN estático
  (`/avatars/0.png` o `/avatars/neutral/0.png` en self-hosted).
- [ ] FCM/UnifiedPush/Web Push ya están configurados y el cliente tiene permiso
  de notificaciones para la build que se va a publicar.
- [ ] El cliente Flutter que se publicará incluye los cambios de malla y el
  manejo de notificaciones genéricas; su CI (`Dart analyze` / tests de Flutter)
  está en verde.
- [ ] Hay una ventana de prueba en staging con al menos dos dispositivos o dos
  usuarios con nodos de malla activos y un tercer dispositivo offline.

## 2. Variables de entorno

Configurar en el proceso de `fluxer_api` correspondiente (los valores de config
se leen al arrancar):

| Variable | Dónde | Valor recomendado | Notas |
| --- | --- | --- | --- |
| `FLUXER_RELAY_MESH_ENABLED` | Relay | `true` | Requerido; con `FLUXER_SELF_HOSTED=true` puede inferirse, pero conviene hacerlo explícito. |
| `FLUXER_RELAY_MESH_NODES` | Relay | JSON existente | Allowlist actual de nodos estáticos; no cambia por este fallback. |
| `FLUXER_RELAY_MESH_REGISTRATION_SECRET` | Relay | secreto existente | Solo para registro/revocación de nodos; no se usa en el barrido de push. |
| `FLUXER_RELAY_MESH_PUSH_ENABLED` | Relay | `true` | Default `true` cuando Mesh está habilitado; poner `false` desactiva el barrido. |
| `FLUXER_RELAY_MESH_PUSH_DELAY_MS` | Relay | `60000` | Gracia antes de notificar (default 60s; rango `0..86400000`). |
| `FLUXER_RELAY_MESH_PUSH_CENTRAL_ENDPOINT` | Relay | `https://<central>/api/mesh-push/inbox` | URL completa `http(s)` del endpoint central. Si se configura, el relay deja de publicar por NATS. |
| `FLUXER_RELAY_MESH_PUSH_CENTRAL_SECRET` | Relay y central | secreto aleatorio compartido | Obligatorio si hay endpoint en el relay; en central activa `POST /mesh-push/inbox`. Debe ser el mismo valor en ambos procesos. Si el proceso central no hereda variables nuevas (imagen `fluxer` con `fluxerd`), montar el mismo valor como Docker secret en `/run/secrets/fluxer_relay_mesh_push_central_secret`; la config lo lee si la variable no llega. |
| `FLUXER_RELAY_MESH_PUSH_CENTRAL_TIMEOUT_MS` | Relay | `110000` | Default 110s; rango `1000..300000`. |
| `FLUXER_NATS_CORE_URL` / `FLUXER_NATS_AUTH_TOKEN` | Central | NATS existente | El servidor central publica en `push.job.message` de su NATS (donde escucha `fluxer_push`). |
| `FLUXER_KV_URL` | Central y relay | KV existente | Claims `mesh_relay:inbox_push:<sender>:<message>` con TTL; sin migración. |

Notas de operación:

- El cron `pushMeshInbox` corre cada 30s y solo se activa con Mesh y push
  habilitados. Un mensaje no se notifica hasta cumplir `pushDelayMs`.
- El claim en KV usa un lease máximo de 180s; si la delegación falla de forma
  reintentable se libera y se vuelve a intentar en el siguiente barrido. Si el
  servidor central responde `invalid_job` o `invalid_response`, el mensaje queda
  marcado como `rejected` y no se reintenta.
- El endpoint central exige el header `x-fluxer-mesh-push-auth` con el secreto
  compartido, valida el `MeshPushMessageJob` (máximo 65.536 bytes) y publica en
  `push.job.message`; las respuestas son `{"ok":true}` o
  `{"ok":false,"error":"<motivo>"}`.
- En central, el endpoint se monta en la API como `/mesh-push/inbox`; el edge
  público lo expone como `/api/mesh-push/inbox` (igual que el resto de `/api/*`).
  No usar `/internal/*` porque `InternalPathMiddleware` bloquea ese prefijo bajo
  `/api`.
- `cleanupFederationRelay` también se activa cuando solo Mesh está habilitado;
  verificar que el worker tenga ambas tareas habilitadas en la release.
- Si el secreto central se monta como archivo (`/run/secrets/fluxer_relay_mesh_push_central_secret`),
  debe ser legible por el usuario del contenedor (por ejemplo modo `0644`/`0444`);
  Compose puede preservar el modo del archivo del host y el API falla al arrancar si
  no puede leerlo.
- Los cambios en `env_file` o `secrets` requieren recrear el contenedor
  (`docker compose up -d --force-recreate <servicio>`); `docker restart` no
  recarga esas variables ni montajes.

## 3. Orden de despliegue

- [ ] Desplegar primero el servidor central con el nuevo `fluxer_api` y el
  secreto compartido (`FLUXER_RELAY_MESH_PUSH_CENTRAL_SECRET` o Docker secret
  `/run/secrets/fluxer_relay_mesh_push_central_secret`) y su `fluxer_push` con
  soporte para `push.job.message`; confirmar que el worker central obtiene
  respuestas del sujeto y que `/api/mesh-push/inbox` responde `401` sin secreto
  y `400` con un job inválido autenticado.
- [ ] Configurar en el relay `FLUXER_RELAY_MESH_PUSH_CENTRAL_ENDPOINT` y el
  mismo `FLUXER_RELAY_MESH_PUSH_CENTRAL_SECRET`; verificar conectividad del
  contenedor relay al edge/API central.
- [ ] Desplegar `fluxer_api`/worker del relay con
  `FLUXER_RELAY_MESH_PUSH_ENABLED=true` y el delay de staging (por ejemplo
  `30000` para pruebas, luego volver a `60000`).
- [ ] Verificar en logs del worker del relay que la tarea `pushMeshInbox` se
  ejecuta sin errores de configuración y que las llamadas al endpoint central
  devuelven `200`; en logs del central debe verse el publish a
  `push.job.message` y la respuesta de `fluxer_push`.
- [ ] Probar en staging completo el flujo de la sección 4 antes de habilitar en
  producción.
- [ ] En producción, desplegar con el mismo orden; si se quiere canary, arrancar
  primero con `FLUXER_RELAY_MESH_PUSH_ENABLED=false`, validar salud y luego
  reiniciar el worker del relay con `true`.

## 4. Verificación funcional staging/producción

- [ ] Enviar un mensaje de malla 1:1 desde A a B con B sin conexión y sin otro
  nodo que pueda entregarlo.
- [ ] Antes de `pushDelayMs`: no llega push; pasada la gracia, el worker registra
  `Queued mesh inbox fallback push` y llega una notificación genérica
  (`New mesh message` / `Open Fluxer to view this encrypted message.`).
- [ ] La notificación no contiene texto, remitente, guild, canal ni IDs del
  mensaje en título/cuerpo/icono; solo metadatos de navegación en el payload.
- [ ] En guild, el tap abre `/channels/<guildId>/<channelId>/<messageId>` y
  muestra el mensaje tras el pull. En DM, abre
  `/channels/@me/<channelId>/<messageId>`.
- [ ] Un mensaje con varios dispositivos del mismo usuario genera un solo
  `user_id` en el job; los dispositivos con ACK y el nodo remitente exacto no
  reciben push.
- [ ] Repetir con dos destinatarios distintos y confirmar un push por usuario y
  agrupación por `notification_tag: channel:<channelId>`.
- [ ] Un mensaje ya expirado, con espacio no-canal o con targets inválidos no
  genera push y no deja el claim colgado.
- [ ] Si se detiene el central o se simula fallo reintentable, el claim del
  relay se libera, el siguiente barrido reintenta y no se generan
  notificaciones duplicadas cuando el central está sano.
- [ ] Un payload rechazado por el central (`invalid_job`) queda en el log
  `Mesh inbox fallback push was rejected` y no se reintenta.
- [ ] Con `FLUXER_RELAY_MESH_PUSH_ENABLED=false` y reinicio del worker del relay,
  no se emiten pushes nuevos; los mensajes existentes siguen disponibles para
  pull/ACK normal.

## 5. Observabilidad y rollback

- [ ] Buscar en logs del worker del relay `pushMeshInbox`, `Failed to process
  mesh inbox fallback push`, `Failed to release mesh inbox push claim` y
  `Mesh inbox fallback push sweep completed with failures`.
- [ ] En logs del central buscar `Central mesh inbox push was not delivered`,
  `Central mesh inbox push publisher failed` y errores de publish en
  `push.job.message`.
- [ ] Confirmar que los logs solo muestran IDs de nodo/mensaje y conteos, nunca
  contenido cifrado o texto del mensaje.
- [ ] Revisar que las claves `mesh_relay:inbox_push:*` desaparecen por TTL y que
  no se acumulan claims `rejected` más allá de la retención del mensaje.
- [ ] Verificar que los clientes que reciben el push y hacen pull confirman ACK
  y dejan de recibir notificaciones repetidas.
- [ ] Rollback rápido: en el relay, reiniciar con
  `FLUXER_RELAY_MESH_PUSH_ENABLED=false` (la config se cachea al arrancar) o
  quitar `FLUXER_RELAY_MESH_PUSH_CENTRAL_ENDPOINT` para volver a NATS directo si
  comparte NATS; en central, quitar el secreto desactiva el endpoint. El relay,
  los mensajes y el KV no requieren limpieza manual; los claims expiran.

## 6. Evidencia de cierre

- [ ] Guardar commit, versión de imagen de `fluxer_api` y `fluxer_push`, fecha,
  variables no secretas usadas y resultados de staging.
- [ ] Adjuntar logs de la tarea `pushMeshInbox`, del endpoint central, captura
  de la notificación y del mensaje abierto tras el tap.
- [ ] Registrar cualquier diferencia entre este checklist y el comportamiento
  observado.
