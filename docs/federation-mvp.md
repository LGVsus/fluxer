# Federación en Fluxer: diseño del MVP

Estado: borrador de diseño
Rama: `feat/federation-mvp`
Objetivo: que dos instancias independientes de Fluxer intercambien mensajes de texto
con entrega duradera, incluso si la instancia receptora está desconectada.

Este documento fija las decisiones antes de tocar código. Si una decisión cambia,
se actualiza aquí primero.

---

## 1. Alcance

### Dentro del MVP

- Mensajes de texto en canales de guild.
- Dos instancias con confianza explícita (allowlist de pares).
- Eventos firmados, persistentes y reintentables.
- Confirmación de entrega (ACK) tras escritura durable en el receptor.
- Idempotencia: reenviar un evento no crea duplicados.
- Tombstones para edición y borrado.
- Representación local de entidades remotas (guild, canal, usuario, mensaje).

### Fuera del MVP

- P2P entre clientes y sincronización en segundo plano en móviles.
- Emojis, stickers, archivos y adjuntos.
- Presencia, voz y vídeo.
- Descubrimiento global de instancias.
- Migración de cuentas entre instancias.
- Cifrado extremo a extremo.
- Recuperación de cuentas y antiabuso a gran escala.

Voz y vídeo siguen usando la arquitectura actual (WebRTC/SFU). No se convierten en
malla P2P.

---

## 2. Decisiones cerradas

| Tema | Decisión v1 | Motivo |
| --- | --- | --- |
| Unidad federada | Mensajes de texto | Es el caso con menos dependencias de medios y el más fácil de verificar |
| Propiedad del dato | Cada instancia es dueña de sus usuarios, guilds y mensajes | Evita escritura distribuida y conflictos de autoridad |
| Copia remota | El receptor guarda una copia/referencia para renderizar | La fuente de verdad sigue siendo la instancia de origen |
| Identidad de usuario | `usuario@dominio-de-instancia` en eventos | Namespacing sin cambiar los IDs internos |
| Identidad de instancia | Par de claves Ed25519 por instancia | Firmar eventos y autenticar servidores sin sesiones |
| Descubrimiento | Allowlist explícita de pares y claves fijadas | Un prototipo no necesita descubrimiento abierto |
| Transporte | HTTPS `POST` de eventos entre instancias | Simple, depurable y compatible con cualquier host |
| Autenticación | Firma Ed25519 sobre el evento canónico | No se expone NATS ni sesiones internas |
| Entrega | At-least-once + aplicación idempotente | Tolerar caídas sin perder eventos |
| Confirmación | ACK solo después de escritura durable | Evita borrar del outbox antes de tiempo |
| Fuera de línea | El emisor reintenta; el receptor conserva en inbox | No se borra un evento porque nadie esté conectado |
| Retención | Política explícita y configurable (30 días por defecto) | Un relay "temporal" que borra al entregar pierde datos |
| Ventana de actividad | Solo para avisar/sincronizar, nunca para bloquear el envío local | El usuario puede seguir escribiendo en local |
| Borrado | Evento tombstone; no se promete borrado físico remoto | En distribuido no se puede garantizar |
| Auth y sesiones | Se quedan como están, por instancia | Alta coherencia y seguridad |
| IDs remotos | Clave compuesta `(origin, remote_id)` + ID local sustituto | Evitar colisiones de snowflakes entre instancias |
| Medios y llamadas | Sin cambios | No condicionar el chat federado a la malla de medios |

Ninguna función central (login, cuotas, revocación) se elimina en esta etapa.

---

## 3. Flujo actual del mensaje

Ruta de escritura, toda en `fluxer_api`:

1. `POST /channels/:channel_id/messages` en
   `fluxer_api/src/api/channel/controllers/MessageController.ts:205`.
2. `MessageRequestService.sendMessage` en
   `fluxer_api/src/api/channel/services/message/MessageRequestService.ts:175`.
3. `MessageSendService.sendMessage` en
   `fluxer_api/src/api/channel/services/message/MessageSendService.ts:619`.
4. Se genera el snowflake del mensaje en `MessageSendService.ts:266`.
5. Se persiste con `persistenceService.createMessage` en `MessageSendService.ts:852`.
6. Se despacha por el gateway en `MessageSendService.ts:931`.
7. Se emite actividad local en `MessageSendService.ts:954`.

Ruta de lectura/formateo:

- `MessageResponseDataService` pide respuestas al sujeto NATS `svc.messages`
  (`MessageResponseDataService.ts:21`).
- El servicio Rust `fluxer_messages` responde con `MessagesRouter`
  (`fluxer_messages/src/router_impl.rs:26`).

Los mensajes se guardan en tablas Cassandra/Scylla definidas en
`fluxer_api/src/api/Tables.ts` y usadas por
`fluxer_api/src/api/channel/repositories/message/MessageDataRepository.ts`.
El esquema de desarrollo se regenera en `tools/dev/cassandra_target_schema.json`.

**Importante:** NATS y el gateway son buses internos. No se exponen a instancias
externas. La federación es un protocolo HTTP entre servidores.

---

## 4. Arquitectura propuesta (MVP en TypeScript)

```
Instancia A                                            Instancia B
┌──────────────────────────┐      HTTPS firmado      ┌──────────────────────────┐
│ MessageSendService       │                         │ POST /federation/v1/events│
│   └─ commit mensaje      │                         │   ├─ verificar firma      │
│   └─ insert outbox       │ ──────────────────────▶ │   ├─ dedupe por event_id  │
│ FederationOutbox worker  │ ◀────────────────────── │   ├─ persistir inbox      │
│   └─ reintento + ACK     │        ACK 202          │   └─ aplicar evento       │
└──────────────────────────┘                         │ FederationApplyService    │
                                                     │   └─ gateway interno      │
                                                     └──────────────────────────┘
```

Se implementa primero en `fluxer_api` porque la escritura ya vive ahí y el servidor
HTTP existe. Si más adelante hace falta rendimiento o aislamiento, se extrae a un
crate Rust `fluxer_federation` que hable con la API por un contrato interno.

### Estructura de archivos

```
fluxer_api/src/api/federation/
  FederationConfig.ts          # env, allowlist, retención, timeouts
  FederationCrypto.ts          # Ed25519, canonicalización, verificación
  FederationEvent.ts           # tipos y validación del envelope
  FederationController.ts      # POST /federation/v1/events y /handshake
  FederationOutbox.ts          # worker de envío y reintentos
  FederationInbox.ts           # persistencia, dedupe y cursores
  FederationPeerRepository.ts  # pares, claves y estado
  FederationApplyService.ts    # validación de autor y aplicación local
  FederationMirrorService.ts   # guilds/canales espejo reales
  FederationRemoteRepository.ts# mapeo (origin, remote_id) -> id local
  FederationMessageGatewayDispatcher.ts # adaptador al gateway local
```

---

## 5. Puntos de integración

### 5.1 Emisión (salida)

En `MessageSendService.sendMessage`, **después** de `createMessage`
(`MessageSendService.ts:852`) y **sin bloquear** el envío local:

- Insertar el evento `message.create` en el outbox de federación.
- Ideal: en la misma transacción/operación durable que el mensaje.
- Si no es posible en el almacenamiento actual, insertar inmediatamente después y
  añadir un barrido de reconciliación que detecte mensajes sin evento.
- El fallo de federación nunca debe hacer fallar la respuesta al usuario. Debe
  emitir métrica y log, y quedar `pending`.

No enviar antes del commit local.

### 5.2 Recepción (entrada)

Ruta nueva `POST /federation/v1/events`, **fuera** de `LoginRequired`
(se autentica por firma, no por sesión):

1. Limitar tamaño y leer el envelope.
2. Buscar el par y su clave por `origin` + `key_id`.
3. Verificar firma, `occurred_at` dentro de una ventana y `seq`/replay.
4. Persistir en inbox con unicidad `(origin, event_id)`.
5. Responder `202` solo tras escritura durable.
6. Aplicar de forma asíncrona:
   - validar autor y pertenencia,
   - mapear entidades remotas a IDs locales sustitutos,
   - guardar el mensaje remoto,
   - despachar al gateway local con `gatewayService`.

Duplicados devuelven `200/202` sin reaplicar. Firma inválida devuelve `401/422` y
no se persiste como aplicable.

### 5.3 Aplicación y gateway

El gateway local se reutiliza para que la interfaz reciba el mensaje remoto.
No se conecta el bus interno a terceros.

### 5.4 Configuración

Añadir a `config/env/development.env` y a la documentación del operador:

```
FLUXER_FEDERATION_ENABLED=false
FLUXER_FEDERATION_INSTANCE_ID=localhost
FLUXER_FEDERATION_PRIVATE_KEY=<base64 ed25519>
FLUXER_FEDERATION_KEY_ID=<id corto>
FLUXER_FEDERATION_PEERS=<json allowlist>
FLUXER_FEDERATION_TEST_CHANNEL_ID=<canal local de prueba>
FLUXER_FEDERATION_MIRROR_GUILDS=false
FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS=<ids locales separados por coma>
FLUXER_FEDERATION_TIMEOUT_MS=10000
FLUXER_FEDERATION_RETENTION_MS=2592000000
FLUXER_FEDERATION_RETRY_BASE_MS=1000
FLUXER_FEDERATION_RETRY_MAX_MS=3600000
```

Cada entrada de `FLUXER_FEDERATION_PEERS` incluye `instance_id`, `base_url` y
`public_key` (Ed25519 en base64url).

`FLUXER_FEDERATION_RETENTION_MS` define cuánto tiempo se conserva un evento en el
outbox mientras el par no responde. El backoff sigue creciendo hasta
`FLUXER_FEDERATION_RETRY_MAX_MS`, pero no hay un número máximo de intentos: el
evento se elimina solo tras el ACK o al expirar la retención.

Nunca hardcodear claves. En desarrollo, claves de prueba fuera de git.

---

## 6. Protocolo de eventos v1

Envelope JSON:

```json
{
  "v": 1,
  "event_id": "01JAB...",
  "origin": "chat.example.org",
  "seq": 1234,
  "type": "message.create",
  "occurred_at": "2026-11-24T17:00:00.000Z",
  "payload": {},
  "payload_hash": "sha256:...",
  "prev_hash": "sha256:...",
  "signature": "ed25519:..."
}
```

Reglas:

- `event_id`: ULID, único por origen.
- `seq`: entero monotónico por origen; sirve de cursor y detección de huecos.
- Canonicalización: JSON canónico (RFC 8785 / JCS).
- Firma: Ed25519 sobre los bytes canónicos del envelope sin `signature`.
- `payload_hash`: SHA-256 del payload canónico.
- `prev_hash`: hash del evento anterior del mismo origen (cadena de auditoría).
- Cabeceras: `X-Fluxer-Key-Id` y `X-Fluxer-Signature`.
- Reloj: rechazar desviaciones mayores a la ventana configurada.
- Replay: unicidad `(origin, event_id)` + `seq` no retrocede por par.

### Carga útil `message.create`

```json
{
  "guild":   {"origin": "chat.example.org", "id": "123"},
  "channel": {"origin": "chat.example.org", "id": "456"},
  "message": {
    "origin": "chat.example.org",
    "id": "789",
    "author": {"origin": "chat.example.org", "id": "321", "handle": "ana@chat.example.org", "display_name": "Ana"},
    "content": "hola",
    "created_at": "2026-11-24T17:00:00.000Z",
    "reply_to": null
  }
}
```

### Carga útil `message.edit`

```json
{
  "guild":   {"origin": "chat.example.org", "id": "123"},
  "channel": {"origin": "chat.example.org", "id": "456"},
  "message": {
    "origin": "chat.example.org",
    "id": "789",
    "author": {"origin": "chat.example.org", "id": "321"},
    "content": "hola editado",
    "edited_at": "2026-11-24T17:05:00.000Z"
  }
}
```

### Carga útil `message.delete`

```json
{
  "guild":   {"origin": "chat.example.org", "id": "123"},
  "channel": {"origin": "chat.example.org", "id": "456"},
  "message": {
    "origin": "chat.example.org",
    "id": "789",
    "author": {"origin": "chat.example.org", "id": "321"},
    "deleted_at": "2026-11-24T17:06:00.000Z"
  }
}
```

El receptor resuelve guild, canal, mensaje y autor contra
`federation_remote_entities`. Una edición solo se aplica si el autor remoto
coincide con el autor local guardado; un borrado elimina la fila local y despacha
`MESSAGE_DELETE`. Los eventos usan IDs únicos por edición
(`<message_id>_edit_<timestamp>_<version>`) y por borrado (`<message_id>_delete`).
La deduplicación por `event_id` evita reaplicarlos; repetir una edición con el
mismo contenido es idempotente.

### Cargas útiles de guild y canal

```json
{"guild": {"origin": "chat.example.org", "id": "123", "name": "Equipo"}}
```

`guild.update` solo transporta el nombre del guild. `guild.delete` transporta
`{"guild": {"origin": "...", "id": "123"}}` y el receptor borra los canales,
mensajes y la fila local del espejo antes de despachar `GUILD_DELETE`.

```json
{
  "guild":   {"origin": "chat.example.org", "id": "123"},
  "channel": {"origin": "chat.example.org", "id": "456", "name": "general", "type": 0}
}
```

`channel.update` se emite solo para canales `GUILD_TEXT` y
`GUILD_ANNOUNCEMENT`; `channel.delete` incluye el tipo y elimina el canal espejo y
sus mensajes locales. Los eventos de guild/canal usan IDs deterministas con el
prefijo del recurso y el `seq` del outbox. Si el espejo no existe, la aplicación es
un no-op idempotente para no rechazar eventos legítimos de otros nodos.

### Estados

- Outbox: `pending` → `sending` → `acked` | `failed` (reintento) | `expired`.
- Inbox: `received` → `applied` | `rejected` (con motivo auditable).

Reintentos con backoff exponencial y jitter. El evento no se descarta por número
de intentos: permanece en el outbox hasta el ACK o hasta que expire la ventana de
retención configurada (`FLUXER_FEDERATION_RETENTION_MS`, 30 días por defecto).

---

## 7. Almacenamiento

Añadir tablas al esquema Cassandra/Scylla en `fluxer_api/src/api/Tables.ts` y
regenerar `tools/dev/cassandra_target_schema.json`:

```text
federation_peers(
  instance_id text PRIMARY KEY,
  public_key text,
  key_id text,
  status text,
  created_at timestamp,
  last_seen_at timestamp
)

federation_outbox(
  event_id text PRIMARY KEY,
  origin text,
  seq bigint,
  type text,
  payload text,
  created_at timestamp,
  next_attempt_at timestamp,
  attempts int,
  acked_at timestamp
)

federation_inbox(
  origin text,
  event_id text,
  received_at timestamp,
  applied_at timestamp,
  payload_hash text,
  status text,
  PRIMARY KEY ((origin), event_id)
)

federation_remote_entities(
  origin text,
  entity_type text,
  remote_id text,
  local_id text,
  first_seen_at timestamp,
  PRIMARY KEY ((origin, entity_type), remote_id)
)
```

Alternativa aceptable para el primer prototipo: guardar el inbox/outbox en
Postgres o KV si acelera la validación, pero el diseño final debe vivir junto al
resto de datos de mensajes.

---

## 8. Identificadores remotos

Los snowflakes actuales suponen un único espacio de IDs. Dos instancias pueden
generar el mismo número. Por eso:

- No insertar `remote_id` directamente como si fuera un ID local.
- Usar clave compuesta `(origin, entity_type, remote_id)`.
- Generar un ID local sustituto para referencias internas y para el gateway.
- Mantener el `origin` visible en la respuesta para pintar la procedencia.
- Al renderizar, mostrar `usuario@dominio` cuando el autor sea remoto.

Esto toca `@fluxer/schema` y los clientes: es un cambio transversal que conviene
hacer explícito desde el principio, aunque en el primer prototipo se pueda simular
con datos de prueba.

### Estado actual del mapeo

- `federation_remote_entities` guarda `(origin, entity_type, remote_id) -> local_id`
  para `guild`, `channel`, `user` y `message`.
- El autor remoto se materializa como usuario local con `user_id` sustituto y un
  `username` que conserva el dominio de origen (`usuario@dominio` saneado).
- El ID local del mensaje se deriva de forma determinista de `(origin, remote_id)` y
  del `created_at` remoto, así que reaplicar un evento no crea duplicados ni cambia
  el timestamp visible.
- Guild y canal remotos se mapean al guild/canal de aterrizaje configurado. Crear
  guilds/canales espejo reales requiere resolver audiencia, permisos y estado del
  gateway, y queda para la siguiente etapa.
- El mensaje federado se persiste en `messages` y se despacha con el serializador
  real; ya tiene historial, edición futura y borrado futuro.

---

## 9. Criterios de aceptación del MVP

La primera versión está lista cuando se demuestra, entre dos instancias A y B:

- [ ] Un mensaje creado en A llega a B y B lo persiste.
- [ ] B valida que el evento viene de un par reconocido y con firma correcta.
- [ ] B responde ACK y A marca el evento como entregado.
- [ ] Si B está apagada, el evento queda `pending` y se reintenta hasta el ACK o
  hasta agotar la ventana de retención.
- [ ] Reenviar el mismo evento no crea duplicados.
- [ ] Una firma inválida se rechaza y no se aplica.
- [ ] Un evento con `event_id` repetido pero contenido distinto se rechaza.
- [ ] Un evento fuera de la ventana de reloj se rechaza.
- [ ] Un borrado se propaga como tombstone.
- [ ] Un usuario desconectado de B recibe los eventos al reconectar (inbox persistente).
- [ ] El envío local en A sigue funcionando si la federación falla.

Matriz de pruebas mínima: entrega normal, receptor caído, duplicado, firma mala,
evento grande, reloj desviado, clave revocada, tombstone.

---

## 10. Plan por etapas

1. **Etapa 0 — este documento y el diagrama.** Hecha.
2. **Etapa 1 — criptografía y envelope.** Hecha en
   `fluxer_api/src/api/federation/FederationCrypto.ts` y
   `fluxer_api/src/api/federation/FederationEvent.ts`, con 22 pruebas en los
   archivos `*.test.ts` del mismo directorio. Incluye claves Ed25519, canonicalización
   JCS, envelope firmado, hash de payload, cadena `prev_hash`, ventana de reloj y
   cursor de secuencia.
3. **Etapa 2 — outbox de salida.** Hecha en
   `fluxer_api/src/api/federation/FederationConfig.ts`, `FederationOutboxRepository.ts`,
   `FederationTransport.ts`, `FederationOutboxService.ts`, `DeliverFederationOutbox.ts` y sus tests.
   Integra outbox durable en Cassandra (`federation_outbox`), enganche en `MessageSendService`,
   worker de drenado por cron (lane `batch`, cada 5s), transporte HTTP POST y reintentos con backoff.
   El outbox conserva cada evento hasta el ACK o hasta la retención configurable, de modo que un
   par caído puede recibir los eventos pendientes cuando vuelve.
4. **Etapa 3 — inbox de entrada.** Hecha en `FederationInboxRepository.ts`,
   `FederationIncomingService.ts`, `FederationInboxApplicationService.ts` y `FederationController.ts`.
   Incluye ruta `POST /federation/v1/events`, verificación Ed25519 con clave fijada por par,
   dedupe `(origin, event_id)`, persistencia durable antes del `202`, y despacho de
   `MESSAGE_CREATE` al canal de prueba configurado (`FLUXER_FEDERATION_TEST_CHANNEL_ID`).
5. **Etapa 3.1 — persistencia local y mapeo de entidades.** Hecha en
   `FederationApplyService.ts`, `FederationRemoteRepository.ts` y la tabla
   `federation_remote_entities`. El mensaje remoto se persiste de verdad en Cassandra,
   con un autor local sustituto (`federation_remote_entities` tipo `user`), un ID de
   mensaje local estable derivado del `(origin, remote_id)` y el `created_at` remoto, y
   despacho por el serializador real (`MessageGatewayDispatch`). Con los espejos
   desactivados, guild y canal remotos se mapean al guild/canal de aterrizaje (el
   canal de prueba configurado); la Etapa 3.2 añade la creación real de espejos.
6. **Etapa 3.2 — guilds y canales espejo.** Hecha en `FederationMirrorService.ts`.
   Con `FLUXER_FEDERATION_MIRROR_GUILDS=true` cada guild/canal remoto se materializa
   como `Guilds`/`Channels` locales con ID estable vía `federation_remote_entities`.
   El dueño es el usuario sustituto del autor remoto y se añaden como miembros los
   IDs de `FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS`. El payload incluye hasta 250
   roles del guild y hasta 100 overwrites de canal. Los roles se mapean con
   `federation_remote_entities` tipo `role`; el rol remoto `@everyone` se mapea al
   rol local del guild y conserva sus permisos remotos. Los overwrites de rol y el
   overwrite del autor remoto se aplican al canal local; los overwrites de otros
   usuarios se omiten porque no existen como usuarios locales. Si no llega ningún
   rol, se crea `@everyone` con `DEFAULT_PERMISSIONS | DEFAULT_THREAD_PERMISSIONS`.
   Las snapshots posteriores actualizan roles y overwrites solo si cambian y, en
   guilds existentes, se recarga el guild en el gateway (`reloadGuild`) para
   invalidar su caché de permisos. Se crea el marcador de guild, se arranca el
   guild y se unen los miembros al gateway. El
   nombre de guild/canal viaja en el payload; si falta, se usa un nombre de
   respaldo. En este modo `FLUXER_FEDERATION_TEST_CHANNEL_ID` se ignora.
7. **Etapa 3.3 — edición y borrado.** Hecha en `FederationOutboxService.ts`,
   `FederationApplyService.ts`, `FederationInboxApplicationService.ts`,
   `FederationMessageGatewayDispatcher.ts`, `MessageEditService.ts` y
   `MessageDeleteService.ts`. Incluye payloads de edición/borrado, resolución de
   entidades remotas, validación de autor, actualización/borrado local y despacho
   de `MESSAGE_UPDATE`/`MESSAGE_DELETE`. El outbox solo emite para guilds de
   `FLUXER_FEDERATION_GUILD_IDS` y omite mensajes de webhook.
8. **Etapa 4 — robustez.** Hecha la base: cursor de secuencia por origen en KV,
   dedupe y replay, límite de tamaño y longitud, métricas Prometheus de entrada,
   aplicación y outbox, y worker de reconciliación (`reconcileFederationInbox`,
   cada 30s) para eventos que quedaron en `received` tras una caída. La indexación
   de pendientes usa un barrido acotado por origen; una tabla índice dedicada queda
   como mejora si el volumen crece.
9. **Etapa 5 — hecha la base.** Actualizaciones de nombre de guild, actualización
   de nombre/tipo de canal y borrados de guild/canal espejo, con hooks en
   `GuildOperationsService`/`ChannelOperationsService`, aplicación idempotente y
   despacho de `GUILD_UPDATE`/`GUILD_DELETE`/`CHANNEL_UPDATE`/`CHANNEL_DELETE`.
   Quedan para etapas posteriores: asignación de roles remotos a miembros locales,
   overwrites de usuarios remotos distintos del autor, emojis/recursos por hash,
   descubrimiento, autoridad de cuentas y medios. La validación full-stack con dos
   stacks completos sigue pendiente y se registra en
   [`federation-full-stack-checklist.md`](./federation-full-stack-checklist.md).

No avanzar de etapa sin que la anterior tenga pruebas que fallen si se rompe.

---

## 11. Riesgos y decisiones abiertas

- **Outbox transaccional:** confirmar si el almacenamiento actual permite insertar
  mensaje y evento en una sola operación. Si no, definir reconciliación.
- **Guilds/canales espejo:** ya se crean con ID estable, miembros locales
  configurados, roles remotos y overwrites de rol (además del overwrite del autor).
  Los miembros locales aún no reciben los roles remotos del autor ni de otros
  miembros; solo heredan `@everyone`. Ya se sincronizan nombre de guild, nombre/tipo
  de canal y borrados; faltan overwrites de otros usuarios remotos. La visibilidad depende de
  `FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS`; sin esa lista el guild espejo solo
  tiene al autor remoto sustituto. Falta definir la política de pertenencia
  federada.
- **Renderizado en clientes:** añadir `origin` a las respuestas y mostrar
  procedencia; evaluar impacto en `@fluxer/schema` y apps.
- **Retención:** implementada como ventana configurable (`FLUXER_FEDERATION_RETENTION_MS`,
  30 días por defecto). Debe ser política explícita del operador; al expirar, el
  evento sale del outbox y no se reenvía automáticamente.
- **Confianza:** allowlist cerrada en v1; federación abierta requiere reputación,
  moderación y antiabuso.
- **Licencia y marca:** el proyecto es AGPL-3.0-or-later y el nombre/logotipos
  tienen política aparte. Revisar antes de distribuir una versión derivada.
- **Privacidad:** retener contenido remoto tiene implicaciones de borrado y
  cumplimiento; documentar la política.

---

## 12. Primeros comandos

```sh
git checkout -b feat/federation-mvp   # ya creada
pnpm install
pnpm dev:infra:start                   # Postgres, Valkey, NATS, etc.
pnpm dev:bootstrap                     # preparar datos/entorno local
pnpm dev                               # levantar la instancia
```

Antes de implementar, confirmar que una instancia local arranca y que se puede
enviar un mensaje. Después, crear la segunda instancia con otro puerto y otro
`FLUXER_FEDERATION_INSTANCE_ID`.

Para ejecutar solo las pruebas de federación (no requiere Postgres, Valkey, NATS
ni los módulos nativos `argon2`/`sharp`):

```sh
pnpm --filter fluxer_api exec vitest run --config vitest.federation.config.ts
```

### Probar el flujo entre dos instancias

`FederationTwoInstance.test.ts` levanta dos nodos reales en `127.0.0.1` con
puertos efímeros. Cada nodo tiene su propio par de claves, su configuración y su
servidor HTTP `POST /federation/v1/events`. El flujo que se ejercita es el real:

1. El nodo A encola `message.create` en su outbox.
2. `drainPeer` firma el evento y lo envía por HTTP con `HttpFederationTransport`.
3. El nodo B verifica la firma y el `origin` permitido, deduplica y persiste en inbox.
4. `FederationInboxApplicationService` aplica el evento y `FederationApplyService`
   crea el autor sustituto, mapea guild/canal, persiste el mensaje y lo despacha.

Las pruebas cubren entrega A→B y B→A, duplicados, payload manipulado después de
firmar, origen no autorizado, edición, borrado y actualización/borrado de guild y
canal espejo. Lo que se sustituye son los repositorios de
almacenamiento, el usuario, el canal y el dispatcher del gateway; la criptografía,
el envelope, el outbox, el transporte HTTP, la verificación, el inbox y la
orquestación de aplicación son los de producción.

Esto **no** sustituye una prueba con dos instancias completas (Postgres, Valkey,
NATS, gateway y frontend). Para ejecutarla en un host con Docker, con dos stacks
aislados y una red compartida, sigue
[`federation-two-instance-host.md`](./federation-two-instance-host.md).

---

## 13. Relay ciego y almacenamiento compartido

El relay es un almacén HTTP intermedio opcional para el MVP. Cada instancia sigue
enviando una copia directa a sus pares y, en paralelo, otra copia firmada al relay
(`POST /relay/v1/events`). El relay no es autoridad de cuentas ni de moderación.

- "Ciego" significa que no interpreta el payload ni aplica reglas de guild. **No
  es cifrado extremo a extremo**: el operador del relay puede leer el contenido.
- El relay verifica forma, firma Ed25519, `origin` permitido y conflicto por
  `(origin, seq)`, pero no modifica el sobre firmado.
- `relay_events` guarda eventos por `(origin, seq)`; `relay_instances` guarda el
  estado de sincronización de cada instancia; `relay_acks` guarda el último `seq`
  confirmado por `(origin, instance_id)`.
- Una instancia está `synced` si hizo pull/resync dentro de los últimos 3 días
  (`FLUXER_RELAY_SYNC_TIMEOUT_MS=259200000`). Pasado ese plazo queda `desynced`.
- Una instancia `desynced` no puede hacer pull ni ACK hasta resincronizarse. Puede
  publicar; sus eventos se aceptan hasta agotar
  `FLUXER_RELAY_PENDING_EVENT_QUOTA` (1000 eventos) o
  `FLUXER_RELAY_PENDING_BYTES_QUOTA` (16 MiB). El relay los hace disponibles de
  inmediato a las instancias `synced`, que los recogen en su pull periódico de 30 s.
- La limpieza borra un evento cuando todas las instancias `synced` distintas del
  `origin` lo confirmaron con ACK, o cuando se cumple
  `FLUXER_RELAY_RETENTION_MS` (30 días por defecto). Las `desynced` no bloquean la
  limpieza; deben recuperar el hueco desde otros pares.
- La limpieza por ACK es por instancia, no por usuario. Un relay ciego no puede
  saber qué usuarios tienen datos; la sincronización periódica es de la instancia.
- `POST /relay/v1/resync` recibe cursores por origen después de que la instancia
  haya recuperado el historial de otros pares, la marca `synced` y actualiza sus
  ACK. No hay todavía un endpoint de backfill entre pares en este MVP; una instancia
  que supera el timeout no se auto-resincroniza con cursores viejos.
- Los endpoints `/relay/v1/pull`, `/ack` y `/resync` exigen firma de solicitud por
  instancia (`x-fluxer-instance-id`, `x-fluxer-timestamp`, `x-fluxer-signature`).

Variables del cliente en cada instancia:

```
FLUXER_FEDERATION_RELAY_URL=https://relay.example.org
FLUXER_FEDERATION_RELAY_SYNC_TIMEOUT_MS=259200000
```

Variables del relay:

```
FLUXER_RELAY_ENABLED=true
FLUXER_RELAY_INSTANCES=[{"instance_id":"chat-a.example.org","public_key":"<base64url>"},...]
FLUXER_RELAY_SYNC_TIMEOUT_MS=259200000
FLUXER_RELAY_RETENTION_MS=2592000000
FLUXER_RELAY_PENDING_EVENT_QUOTA=1000
FLUXER_RELAY_PENDING_BYTES_QUOTA=16777216
FLUXER_RELAY_PULL_LIMIT=200
FLUXER_RELAY_REQUEST_SKEW_MS=300000
FLUXER_RELAY_MAX_EVENT_BYTES=1048576
FLUXER_RELAY_CLEANUP_BATCH_SIZE=500
```
