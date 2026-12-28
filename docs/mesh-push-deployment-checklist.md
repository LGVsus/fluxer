# Checklist de despliegue del push de respaldo de malla

Cubre el despliegue del fallback push ciego para mensajes de malla
(`MeshInboxPushService`, `NatsMeshMessageJobPublisher`, tarea `pushMeshInbox` y
sujeto NATS `push.job.message`). El contenido del mensaje nunca se envía al
servidor de push: solo se notifica al cliente para que despierte y haga el pull
cifrado normal.

## 1. Validación previa

- [ ] El commit a desplegar está en `main` o `federation-upstream` y el workflow
  `Mesh Push Validation` terminó en verde (`biome`, `eslint`, typecheck de
  `fluxer_api` y suite de federación).
- [ ] La imagen de `fluxer_api` a desplegar incluye los archivos nuevos del
  fallback y el registro de `pushMeshInbox` en `WorkerTaskRegistry`,
  `WorkerLaneConfig` y `WorkerMain`.
- [ ] La versión desplegada de `fluxer_push` acepta `MessageJob` en
  `push.job.message` y responde `{"ok":true}`; también debe aceptar
  `guild_id: "0"` para DMs (se transforma a `null` en Web Push).
- [ ] El worker de `fluxer_api` puede conectar al NATS core configurado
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

Configurar en el worker/API de `fluxer_api` (los valores de config se leen al
arrancar el proceso):

| Variable | Valor recomendado | Notas |
| --- | --- | --- |
| `FLUXER_RELAY_MESH_ENABLED` | `true` | Requerido; con `FLUXER_SELF_HOSTED=true` puede inferirse, pero conviene hacerlo explícito. |
| `FLUXER_RELAY_MESH_NODES` | JSON existente | Allowlist actual de nodos estáticos; no cambia por este fallback. |
| `FLUXER_RELAY_MESH_REGISTRATION_SECRET` | secreto existente | Solo para registro/revocación de nodos; no se usa en el barrido de push. |
| `FLUXER_RELAY_MESH_PUSH_ENABLED` | `true` | Default `true` cuando Mesh está habilitado; poner `false` desactiva el barrido. |
| `FLUXER_RELAY_MESH_PUSH_DELAY_MS` | `60000` | Gracia antes de notificar (default 60s; rango `0..86400000`). |
| `FLUXER_NATS_CORE_URL` / `FLUXER_NATS_AUTH_TOKEN` | NATS existente | Necesarios para publicar en `push.job.message`. |
| `FLUXER_KV_URL` | KV existente | Claims `mesh_relay:inbox_push:<sender>:<message>` con TTL; sin migración. |

Notas de operación:

- El cron `pushMeshInbox` corre cada 30s y solo se activa con Mesh y push
  habilitados. Un mensaje no se notifica hasta cumplir `pushDelayMs`.
- El claim en KV usa un lease máximo de 180s; si el push falla de forma
  reintentable se libera y se vuelve a intentar en el siguiente barrido. Si
  `fluxer_push` responde `invalid_job` o `invalid_response`, el mensaje queda
  marcado como `rejected` y no se reintenta.
- `cleanupFederationRelay` también se activa cuando solo Mesh está habilitado;
  verificar que el worker tenga ambas tareas habilitadas en la release.

## 3. Orden de despliegue

- [ ] Desplegar primero `fluxer_push` con soporte para `push.job.message` y
  `MessageJob`; confirmar que el worker puede obtener respuestas del sujeto.
- [ ] Desplegar `fluxer_api`/worker con `FLUXER_RELAY_MESH_PUSH_ENABLED=true` y
  el delay de staging (por ejemplo `30000` para pruebas, luego volver a `60000`).
- [ ] Verificar en logs del worker que la tarea `pushMeshInbox` se ejecuta sin
  errores de configuración y que `push.job.message` tiene respondedores.
- [ ] Probar en staging completo el flujo de la sección 4 antes de habilitar en
  producción.
- [ ] En producción, desplegar con el mismo orden; si se quiere canary, arrancar
  primero con `FLUXER_RELAY_MESH_PUSH_ENABLED=false`, validar salud y luego
  reiniciar el worker con `true`.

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
- [ ] Si se detiene `fluxer_push` o se simula fallo reintentable, el claim se
  libera, el siguiente barrido reintenta y no se generan notificaciones
  duplicadas cuando `fluxer_push` está sano.
- [ ] Un payload rechazado por `fluxer_push` (`invalid_job`) queda en el log
  `Mesh inbox fallback push was rejected` y no se reintenta.
- [ ] Con `FLUXER_RELAY_MESH_PUSH_ENABLED=false` y reinicio del worker, no se
  emiten pushes nuevos; los mensajes existentes siguen disponibles para pull/ACK
  normal.

## 5. Observabilidad y rollback

- [ ] Buscar en logs del worker `pushMeshInbox`, `Failed to process mesh inbox
  fallback push`, `Failed to release mesh inbox push claim` y
  `Mesh inbox fallback push sweep completed with failures`.
- [ ] Confirmar que los logs solo muestran IDs de nodo/mensaje y conteos, nunca
  contenido cifrado o texto del mensaje.
- [ ] Revisar que las claves `mesh_relay:inbox_push:*` desaparecen por TTL y que
  no se acumulan claims `rejected` más allá de la retención del mensaje.
- [ ] Verificar que los clientes que reciben el push y hacen pull confirman ACK
  y dejan de recibir notificaciones repetidas.
- [ ] Rollback rápido: reiniciar el worker con
  `FLUXER_RELAY_MESH_PUSH_ENABLED=false` (la config se cachea al arrancar) o
  volver a la imagen anterior. El relay, los mensajes y el KV no requieren
  limpieza manual; los claims expiran.

## 6. Evidencia de cierre

- [ ] Guardar commit, versión de imagen de `fluxer_api` y `fluxer_push`, fecha,
  variables no secretas usadas y resultados de staging.
- [ ] Adjuntar logs de la tarea `pushMeshInbox`, captura de la notificación y del
  mensaje abierto tras el tap.
- [ ] Registrar cualquier diferencia entre este checklist y el comportamiento
  observado.
