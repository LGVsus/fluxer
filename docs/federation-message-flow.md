# Recorrido de un mensaje federado

Diagrama del MVP descrito en `federation-mvp.md`. Rama: `feat/federation-mvp`.

---

## 1. Componentes

```mermaid
flowchart LR
  subgraph A["Instancia A (origen)"]
    U["Cliente de usuario A"]
    API_A["fluxer_api\nMessageController"]
    SEND["MessageSendService\n(commit + outbox)"]
    OB["Outbox\nfederation_outbox"]
    W["Outbox worker\n(firma + reintentos)"]
    GW_A["Gateway local"]
    PEER_A["federation_peers"]
  end

  subgraph B["Instancia B (destino)"]
    EP["POST /federation/v1/events\nFederationController"]
    CRY["Verificación Ed25519\n+ replay + reloj"]
    IN["Inbox\nfederation_inbox"]
    APPLY["FederationApplyService\n(author + membership)"]
    MAP["Remote entities\n(origin, remote_id) → local_id"]
    GW_B["Gateway local"]
    U_B["Clientes de B"]
  end

  U --> API_A --> SEND
  SEND --> GW_A
  SEND -->|"misma operación durable\n(o justo después)"| OB
  PEER_A --> W
  OB --> W
  W -->|"HTTPS firmado\nmessage.create"| EP
  EP --> CRY --> IN
  EP -->|"202 ACK\ntras escritura durable"| W
  IN --> APPLY --> MAP
  APPLY --> GW_B --> U_B
```

---

## 2. Secuencia: entrega normal

```mermaid
sequenceDiagram
  autonumber
  participant C as Cliente A
  participant A as fluxer_api A
  participant OA as Outbox A
  participant W as Worker A
  participant B as fluxer_api B
  participant IB as Inbox B
  participant G as Gateway B

  C->>A: POST /channels/:id/messages
  A->>A: validar permisos y contenido
  A->>A: crear mensaje (snowflake + persistencia)
  A->>OA: insertar message.create (pending)
  A->>C: 200 MessageResponse
  A-->>G: dispatch local (no espera a B)
  W->>B: POST /federation/v1/events (firmado, seq=N)
  B->>B: verificar firma, key_id, reloj, replay
  B->>IB: persistir (origin, event_id)
  B-->>W: 202 Accepted
  W->>OA: marcar acked
  B->>B: aplicar evento y mapear autor remoto
  B->>G: despachar a clientes de B
```

El envío local no espera a B. La federación es asíncrona y reintentable.

---

## 3. Secuencia: destino apagado

```mermaid
sequenceDiagram
  autonumber
  participant A as fluxer_api A
  participant OA as Outbox A
  participant B as Instancia B (caída)

  A->>OA: message.create (pending)
  OA->>B: POST /federation/v1/events
  B--xA: error de conexión / timeout
  OA->>OA: attempts++, backoff exponencial + jitter
  Note over OA: el evento NO se borra
  B->>B: (más tarde) arranca
  OA->>B: reintento del mismo event_id
  B->>B: dedupe por (origin, event_id)
  B-->>OA: 202 ACK
  OA->>OA: acked
```

La instancia origen conserva el evento hasta ACK o hasta que expire la ventana de
retención. No se descarta por alcanzar un número de intentos; el backoff tiene un
techo para no saturar al par cuando vuelve.

---

## 4. Secuencia: receptor con usuarios desconectados

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker A
  participant B as fluxer_api B
  participant IB as Inbox B
  participant U as Usuario de B (offline)

  W->>B: POST mensaje
  B->>IB: persistir evento
  B-->>W: 202 ACK
  Note over B,U: el usuario de B no está conectado
  Note over IB: el evento permanece en inbox
  U->>B: reconecta / sincroniza cursor
  B->>IB: leer eventos posteriores al cursor
  B->>U: entregar mensajes pendientes
```

El inbox no se vacía por no haber usuarios conectados. La retención es una
política explícita (30 días por defecto) y no "hasta que se entregue a los activos".
El emisor mantiene el evento en su outbox durante esa misma ventana, así que un
receptor apagado puede recibir el historial pendiente al volver.

---

## 5. Secuencia: borrado con tombstone

```mermaid
sequenceDiagram
  autonumber
  participant A as Instancia A (origen)
  participant B as Instancia B
  participant U as Usuario de B

  A->>B: message.delete (evento firmado)
  B->>B: verificar y persistir evento
  B->>B: resolver mapeo y validar autor
  B->>B: borrar la fila local del mensaje
  B-->>A: 202 ACK
  Note over B: las copias ya replicadas\nno se pueden recuperar
  B->>U: MESSAGE_DELETE
```

---

## 6. Estados

### Outbox

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> sending: worker toma el evento
  sending --> acked: 202 del destino
  sending --> pending: error/timeout (backoff)
  sending --> rejected: 4xx no recuperable
  pending --> expired: supera retención
  acked --> [*]
  rejected --> [*]
  expired --> [*]
```

### Inbox

```mermaid
stateDiagram-v2
  [*] --> received: firma válida + persistido
  received --> applied: autor/membresía válidos
  received --> rejected: autor/membresía inválidos
  applied --> [*]
  rejected --> [*]
```

---

## 7. Handshake entre instancias

```mermaid
sequenceDiagram
  autonumber
  participant A as Instancia A
  participant B as Instancia B

  A->>B: GET /federation/v1/identity
  B-->>A: {instance_id, key_id, public_key, protocol_version}
  A->>A: comparar con allowlist y clave fijada
  Note over A,B: si no coincide, no se envía nada
```

En el MVP el handshake es opcional: la allowlist y las claves fijadas bastan.
El endpoint de identidad sirve para rotación de claves y diagnóstico.

---

## 8. Implementación de la Etapa 3

- `POST /federation/v1/events` valida `x-fluxer-key-id` y `x-fluxer-origin`, verifica la firma con la clave fijada del par y persiste en `federation_inbox` con clave `(origin, event_id)`.
- El `202` se devuelve solo después de la escritura durable. Los duplicados devuelven `202` sin reaplicar.
- La aplicación es asíncrona tras el ACK: `FederationApplyService` resuelve el mapeo de entidades, materializa el autor remoto como usuario local, persiste el mensaje en `messages` y lo despacha por el serializador real del gateway.

---

## 8.1. Persistencia local y mapeo (Etapa 3.1)

- Tabla `federation_remote_entities` con clave `((origin, entity_type), remote_id)` y columnas `local_id`, `first_seen_at`.
- `FederationRemoteRepository.getOrCreateLocalId` resuelve o genera un ID local de forma race-safe (`insertIfNotExists` + relectura).
- `FederationApplyService`:
  - valida que guild/canal/mensaje/autor pertenezcan al `origin` del sobre,
  - mantiene la allowlist de guilds; el receptor también valida el guild remoto
    contra `FLUXER_FEDERATION_GUILD_IDS`, así que la lista debe incluir los IDs
    remotos esperados,
  - en modo ancla, mapea guild/canal remotos al guild/canal de aterrizaje,
  - crea un usuario local sustituto para el autor remoto,
  - deriva un ID de mensaje local determinista desde `(origin, remote_message_id)` y `created_at`,
  - inserta el `MessageRow` con `channelRepository.messages.upsertMessage(..., {isInsert: true})`,
  - despacha `MESSAGE_CREATE` con `dispatchMessageCreateBroadcast` usando el `Message` persistido,
  - en `message.edit` resuelve el mensaje local, valida que el autor remoto coincida y actualiza
    `content`/`edited_timestamp` antes de despachar `MESSAGE_UPDATE`,
  - en `message.delete` resuelve el mensaje local, valida el autor, borra la fila y despacha
    `MESSAGE_DELETE`.
- Reaplicar el mismo evento produce el mismo `message_id` local y no crea filas nuevas en el mapeo.
- Sin espejos, guild/canal remotos se mapean al canal de aterrizaje configurado.

## 8.2. Guilds y canales espejo

Con `FLUXER_FEDERATION_MIRROR_GUILDS=true`, `FederationApplyService` delega en
`FederationMirrorService` y `FLUXER_FEDERATION_TEST_CHANNEL_ID` deja de usarse:

- El guild remoto se crea en `Guilds` con un ID local estable guardado en
  `federation_remote_entities`; el dueño es el usuario sustituto del autor remoto.
- El canal remoto se crea en `Channels` dentro de ese guild, con ID estable y
  tipo `GUILD_TEXT`/`GUILD_ANNOUNCEMENT` (texto por defecto).
- Los nombres viajan en el payload (`guild.name`, `channel.name`); si faltan se
  usan `Remote <origin>` y `remote-<id>`.
- El payload incluye hasta 250 roles (`guild.roles`) y hasta 100 overwrites
  (`channel.permission_overwrites`). Los roles se mapean mediante
  `federation_remote_entities` tipo `role`; el `@everyone` remoto se mapea al rol
  local del guild y conserva sus permisos.
- Los overwrites de rol y el del autor remoto se aplican al canal local. Los
  overwrites de otros usuarios remotos se omiten porque no tienen usuario local.
  Las snapshots posteriores actualizan roles y overwrites solo si cambian; en
  guilds existentes se recarga el guild en el gateway para refrescar la caché de
  permisos.
- Si no llega la snapshot de roles, se crea `@everyone` con
  `DEFAULT_PERMISSIONS | DEFAULT_THREAD_PERMISSIONS`.
- Se crea el marcador de guild, se llama `startGuild` y se unen al gateway el dueño
  y los IDs de `FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS`.
- Si el gateway falla, el guild/canal queda creado y el error se registra; el
  mensaje no se pierde.
- Los miembros locales no reciben asignaciones de roles remotas; conservan
  `@everyone`. Pendiente: asignación de roles a miembros, overwrites de otros
  usuarios remotos y política de pertenencia federada.

## 8.2.1. Actualizaciones y borrados de espejos (Etapa 5)

- `guild.update` actualiza el nombre del guild espejo y recarga el guild en el
  gateway; después despacha `GUILD_UPDATE`.
- `channel.update` solo se emite para `GUILD_TEXT`/`GUILD_ANNOUNCEMENT`, actualiza
  nombre y tipo del canal local y despacha `CHANNEL_UPDATE`.
- `channel.delete` borra los mensajes y la fila del canal local y despacha
  `CHANNEL_DELETE`.
- `guild.delete` borra primero los canales/mensajes del espejo, después la fila del
  guild y despacha `GUILD_DELETE`; el gateway recibe `stopGuild`.
- Si el espejo o el mapeo no existen, el evento se acepta como no-op. Los borrados
  son idempotentes y no eliminan datos de guilds locales no federados.

---

## 8.3. Prueba de dos instancias por HTTP

`FederationTwoInstance.test.ts` ejecuta el flujo completo sin infraestructura:

```sh
pnpm --filter fluxer_api exec vitest run --config vitest.federation.config.ts
```

- Cada nodo corre en `127.0.0.1` con puerto efímero, clave Ed25519 propia y un servidor `POST /federation/v1/events`.
- Se usan el outbox, el transporte HTTP, la verificación de firma, el inbox y la orquestación de aplicación reales.
- Solo se sustituyen los repositorios de almacenamiento, el usuario, el canal y el dispatcher del gateway.
- Cubre A→B, B→A, duplicados, payload manipulado tras firmar, origen no permitido,
  creación de guild/canal espejo con miembros locales y actualización/borrado de
  guild y canal espejo.

Para la prueba con dos instancias completas en un host Docker, incluidos UI,
Postgres, Valkey, NATS y gateway, sigue
[`federation-two-instance-host.md`](./federation-two-instance-host.md).

---

## 9. Robustez de la Etapa 4

- Cursor `federation:inbox:last_seq:<origin>` en KV: un evento nuevo con `seq` menor o igual al último aceptado se rechaza como `replayed_seq`.
- Worker `reconcileFederationInbox` cada 30s reaplica eventos que quedaron en `received`.
- Métricas: `fluxer_api_federation_incoming_total`, `fluxer_api_federation_applied_total` y `fluxer_api_federation_outbox_total`.
- Límites: 1 MiB por petición y 4000 caracteres de contenido federado.

---

## 10. Relay ciego central

Cuando `FLUXER_FEDERATION_RELAY_URL` está configurado:

1. El outbox añade `fluxer-relay` como destino además de los pares directos.
2. `HttpRelayTransport` firma el evento y lo envía en paralelo a
   `POST /relay/v1/events`; un fallo del relay no bloquea la entrega a pares.
3. El relay valida firma y `origin`, deduplica por `(origin, seq)` y persiste el
   evento sin interpretar el payload. No hay cifrado extremo a extremo.
4. Cada instancia sincronizada ejecuta `syncFederationRelay` cada 30 s: hace pull
   paginado desde sus cursores, aplica los eventos con `FederationIncomingService`,
   acepta `replayed_seq` como ya procesado y confirma cada página con ACK.
5. Si el relay responde `409` (cursor obsoleto) y la instancia sigue dentro del
   timeout de sincronización, se reenvía `POST /relay/v1/resync` con los cursores
   locales y se continúa con el pull. Si el timeout de 3 días ya venció, el servicio
   registra que la instancia requiere recuperación por pares y no auto-resincroniza.
6. `cleanupFederationRelay` cada 5 min borra eventos confirmados por todas las
   instancias sincronizadas distintas del origen o vencidos por retención. Las
   instancias desincronizadas no cuentan para el ACK ni pueden hacer pull/ACK.
7. Los eventos publicados por una instancia desincronizada se aceptan bajo cuota
   (1000 eventos / 16 MiB pendientes) y quedan disponibles para el pull de las
   sincronizadas; el pull de 30 s sustituye a un push activo desde el relay.

Los cursores se guardan en KV como
`federation:relay:last_seq:${instanceId}:${origin}` y
`federation:relay:last_sync:${instanceId}`. El relay no implementa todavía backfill
automático entre pares: recuperar el historial de una instancia que superó el
timeout queda fuera de este MVP.
