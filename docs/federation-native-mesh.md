# Malla nativa, puente web y relay central

Estado: propuesta de diseño con MVP web Mesh validado (ver §12)  
Ámbito: nodos nativos (Android primero), relay central persistente y clientes web.

Este documento describe una etapa posterior al MVP de federación entre servidores
([`federation-mvp.md`](./federation-mvp.md)). El MVP actual sirve para validar
firma, outbox/inbox, entrega entre instancias y relay central, pero no cubre
nodos móviles, DMs, cifrado de extremo a extremo ni una malla entre apps.

## 1. Objetivo

Permitir que las apps nativas sean nodos de una malla para compartir datos de los
guilds y grupos de DMs a los que pertenecen, usando el relay central ciego como
almacén persistente cuando algún nodo está offline. La aplicación web sigue
siendo un cliente ligero: no es un nodo de malla ni ejecuta relay en segundo
plano.

La arquitectura objetivo es híbrida:

```text
                         ┌──────────────────────────┐
                         │ Relay central (Docker)   │
                         │ almacén persistente      │
                         │ eventos cifrados + TTL   │
                         └────────────▲─────────────┘
                                      │ HTTPS saliente
                 ┌────────────────────┴────────────────────┐
                 │                                         │
        ┌────────┴────────┐                       ┌────────┴────────┐
        │ Nodo Android A  │◄── malla opcional ───►│ Nodo Android B  │
        │ SQLite + claves │  LAN / WebRTC / relay │ SQLite + claves │
        └────────┬────────┘                       └─────────────────┘
                 │ puente local opcional
        ┌────────┴────────┐
        │ Web en navegador│
        │ sin claves      │
        └─────────────────┘
```

Un servidor Fluxer también puede actuar como nodo de malla y como puente
siempre disponible para la web. Ese rol no obliga a desplegar una segunda
instancia completa de Fluxer para el uso normal de la malla.

## 2. Decisiones de arquitectura

1. **El relay central es un buzón, no una autoridad.** Guarda sobres firmados y
   cifrados, asigna cursores y aplica retención/cuotas. No aplica eventos, no
   conoce claves de grupo y no puede leer guilds ni DMs.
2. **El nodo nativo es offline-first y exclusivamente saliente por defecto.**
   Publica y hace pull contra el relay por HTTPS. No necesita IP pública,
   dominio propio ni puerto entrante.
3. **La malla directa es una optimización, no un requisito de corrección.** Si
   dos nodos se encuentran en la misma LAN o pueden abrir un canal WebRTC,
   sincronizan directamente; si no, el relay central garantiza el depósito y la
   entrega diferida.
4. **La web habla con su nodo, no con la malla ni con el relay.** El nodo puede
   ser un servidor Fluxer (recomendado para disponibilidad) o un puente local
   expuesto por una app nativa mientras está abierta.
5. **Las claves de grupo viven en los nodos, nunca en la web ni en el relay.**
   El navegador recibe datos ya descifrados por su nodo o, como máximo, datos
   cifrados con una clave efímera de sesión del puente.
6. **El protocolo de malla es distinto del `/federation/v1` actual.** Se puede
   compartir criptografía y formato de eventos, pero no se fuerzan los clientes
   móviles a implementar la API completa de un servidor Fluxer.

## 3. Identidad y confianza

### 3.1 Identidad de dispositivo

Cada instalación nativa genera, como mínimo, dos pares de claves:

- `Ed25519`: firma de eventos y autenticación ante el relay.
- `X25519`: recepción de claves de grupo y sobres de invitación.

El `node_id` es un identificador estable derivado de la clave pública de firma,
por ejemplo `node_<primeros 32 hex de SHA-256(public_key)>`. No es un dominio ni
un nombre DNS. El relay y los pares asocian `node_id` con la clave pública.

La clave privada se guarda en el almacén seguro del sistema (Android Keystore o
equivalente) y nunca sale del dispositivo. Debe existir un mecanismo de
vinculación de dispositivo a la cuenta de usuario: un dispositivo nuevo se
autoriza mediante un código/QR de la app ya confiada o mediante una sesión
autenticada de la cuenta. Esta vinculación es la base para que otros miembros
confíen en la clave del dispositivo.

### 3.2 Identidad de usuario y de grupo

Un usuario puede tener varios dispositivos. Los eventos de control de un grupo
(membresía, roles, rotación de claves) se firman con la identidad de usuario o
con una clave de administración del grupo, y se asocian a los dispositivos
autorizados de ese usuario.

Cada guild o grupo de DMs es un **espacio** con un `space_id` opaco y aleatorio.
El tipo de espacio (`guild` o `dm_group`) y el nombre visible viajan dentro del
contenido cifrado, no en el sobre exterior.

### 3.3 Claves de grupo

- Cada espacio tiene una clave simétrica por época (`group_key_epoch`).
- Los mensajes se cifran con AEAD (objetivo: XChaCha20-Poly1305).
- La clave de cada miembro se entrega mediante un sobre cifrado a su clave
  X25519 (HPKE X25519/HKDF-SHA256 + AEAD).
- Al expulsar o salir un miembro se rota la clave y se crea una época nueva. El
  miembro eliminado conserva lo que ya descifró; no puede leer épocas futuras.
- Los mensajes incluyen `space_id`, `epoch` y `key_id` como datos autenticados.
  Un evento no se puede trasplantar a otro espacio, época o remitente.

Los detalles de invitación y recuperación de claves quedan como decisión abierta
(ver sección 10), pero el requisito es que el relay nunca reciba una clave de
grupo en claro.

## 4. Protocolo de eventos de malla (`/mesh/v1`)

### 4.1 Sobre exterior

El sobre que viaja y almacena el relay no contiene el texto del mensaje:

```json
{
  "v": 1,
  "event_id": "01J...",
  "origin": "node_3f9c...",
  "seq": 17,
  "space_id": "sp_8a2e...",
  "stream": "main",
  "epoch": 4,
  "occurred_at": "2026-12-18T12:00:00.000Z",
  "prev_hash": "sha256:...",
  "cipher": {
    "alg": "xchacha20poly1305",
    "key_id": "gk_...",
    "nonce": "base64url",
    "ciphertext": "base64url"
  },
  "signature": "ed25519:..."
}
```

- `origin` identifica al nodo firmante, no al usuario autor.
- `seq` es monotónico por nodo y empieza en `1` (el cursor inicial del relay es `0`); `event_id` es un ULID único.
- `prev_hash` encadena eventos del mismo nodo.
- `space_id` es opaco y permite enrutar sin revelar el nombre del guild/DM.
- `stream` es un metadato de enrutamiento firmado y de grano grueso: `main`
  para mensajes, ediciones, borrados y control de grupo; `attachment` para
  `attachment.chunk`. No revela el tipo exacto ni el contenido, pero sí permite
  al relay separar el tráfico de adjuntos sin descifrar `cipher`.
- La firma cubre el JSON canónico del sobre sin `signature`.
- El AAD del cifrado incluye como mínimo `event_id`, `origin`, `seq`,
  `space_id`, `epoch` y `key_id`.

### 4.2 Contenido interior

Tras descifrar, el payload contiene el tipo real y el cuerpo:

```json
{
  "type": "message.create",
  "author": {"user_id": "...", "device_id": "node_..."},
  "content": "hola",
  "created_at": "2026-12-18T12:00:00.000Z",
  "reply_to": null
}
```

Tipos mínimos para la primera etapa:

- `message.create`, `message.edit`, `message.delete`
- `group.invite`, `group.member.add`, `group.member.remove`
- `group.key.envelope`, `group.key.rotate`
- `group.meta.update`
- `attachment.chunk`, `user.traffic_visibility`

En la implementación actual los adjuntos viajan como metadatos en
`message.create` y como eventos `attachment.chunk` cifrados con la clave del
espacio. El cifrado por objeto y el almacenamiento fuera del log siguen siendo
una optimización pendiente para adjuntos grandes o de larga retención; también
faltan controles de guild/canal.

`user.traffic_visibility` permite que cada miembro pida ocultar sus indicadores
de tráfico en los demás nodos. El estado es global por usuario: gana el
`updated_at` más reciente entre espacios y, en empate, `visible=false`. Los
eventos de visibilidad no cuentan como tráfico de usuario; los indicadores
siguen derivándose de eventos del log y no representan bytes reales de red.

### 4.3 Orden y convergencia

No hay un orden total global. La convergencia se apoya en:

- deduplicación por `(origin, event_id)` y cursor `seq` por origen;
- `prev_hash` para detectar huecos o manipulación de la secuencia de un nodo;
- timestamps con ventana de reloj acotada para rechazar eventos viejos;
- edición y borrado como eventos inmutables con tombstones;
- resolución determinista de conflictos por `(occurred_at, event_id)`.

Un nodo puede estar días offline y recuperar eventos al volver; no se depende de
que el emisor esté conectado en ese momento.

### 4.4 Mini-sync incremental

El nodo puede ejecutar un `mini-sync` de recepción para ponerse al día sin
descargar ni proyectar adjuntos:

- usa un cursor local separado (`mini:<origin>`) y pide al relay únicamente
  `stream=main`, por lo que los sobres `attachment.chunk` no viajan en el pull;
- aplica eventos nuevos de mensajes, ediciones, borrados, invitaciones y
  controles de grupo; el cursor avanza sobre las filas escaneadas aunque el
  relay haya saltado eventos del otro stream;
- el relay devuelve `next_seq` como última secuencia escaneada; el cliente
  recrea la secuencia solo para `stream=main` y no exige contigüidad de `seq`
  en este modo;
- el `mini-sync` no confirma (ACK) el cursor del relay: así evita autorizar el
  borrado de chunks antes de una sincronización completa;
- el `mini-sync` no publica el outbox; el sellado/seeding de eventos locales
  sigue siendo responsabilidad de la sincronización normal;
- una sincronización completa posterior usa el cursor normal por origen, vuelve
  a leer el log completo (los eventos `main` ya aplicados resultan duplicados),
  descarga y aplica los chunks y recién entonces confirma el cursor del relay.

Limitaciones: los eventos `attachment.chunk` antiguos sin campo `stream` se
interpretan como `stream=main` por compatibilidad y el `mini-sync` podría
descargarlos; el cliente evitará aplicarlos, pero la transferencia ya ocurrió.
La separación por `stream` revela al relay si un sobre pertenece a mensajes o a
adjuntos, un compromiso de privacidad menor que el tipo de contenido exacto.

## 5. Relay central v2

El relay actual ya implementa autenticación por firma, depósito, pull, ACK y
resync para instancias configuradas por allowlist. Para nodos nativos hacen
falta estas extensiones:

### 5.1 Registro de participantes

La allowlist estática de `FLUXER_RELAY_INSTANCES` no escala a muchos
dispositivos. El relay v2 debe mantener un registro persistente de nodos:

- clave pública Ed25519, `node_id`, estado (`active`/`revoked`) y fecha de alta;
- autorización de alta mediante invitación de un servidor de confianza, sesión
  de cuenta o flujo de vinculación de dispositivo;
- rotación y revocación de claves;
- para pruebas iniciales puede seguir existiendo una allowlist estática.

El registro no debe aceptar altas anónimas sin límites: es la puerta de entrada
a cuotas de almacenamiento y tráfico.

### 5.2 Operaciones

- `POST /relay/v2/events`: recibe un sobre de malla firmado, verifica firma y
  `origin`, deduplica `(origin, seq)`, aplica cuota y lo persiste.
- `POST /relay/v2/pull`: devuelve eventos posteriores a los cursores por origen,
  opcionalmente filtrados por `space_id` o `stream` (`main`/`attachment`); no
  interpreta `ciphertext`. Con filtros, `next_seq` es la última fila escaneada
  para que un cursor por stream pueda avanzar sobre filas ajenas.
- `POST /relay/v2/ack`: actualiza el cursor confirmado por el dispositivo tras
  persistir y aplicar el evento; el ACK nunca es anterior a la escritura local.
- `POST /relay/v2/resync`: recupera el estado de sincronización tras una larga
  desconexión o cambio de dispositivo.
- `POST /relay/v2/signal/send` y `POST /relay/v2/signal/poll`: buzón efímero de
  señalización entre nodos activos para el plano de contenido P2P (WebRTC). Los
  payloads son cadenas opacas con TTL corto en memoria; nunca entran en el log
  firmado, nunca se persisten y nunca llevan bytes de archivo. `poll` admite
  long-poll acotado y devuelve los mensajes al destinatario autenticado.

El relay v2 almacena el sobre completo, pero el contenido útil es opaco. La
retención recomendada inicial es de 30 días con cuota por nodo y por espacio;
el ACK permite compactar cuando la política lo determine, pero la entrega no
depende de que todos los nodos estén online.

### 5.2.1 Implementación actual de Fase 2

La primera implementación de relay v2 vive en `fluxer_api/src/api/federation/relay/`:

- Configuración `FLUXER_RELAY_MESH_ENABLED=true` (independiente de
  `FLUXER_RELAY_ENABLED`). Acepta una allowlist inicial
  `FLUXER_RELAY_MESH_NODES` con `[{node_id, public_key}]` y un
  `FLUXER_RELAY_MESH_REGISTRATION_SECRET` temporal para dar de alta nodos
  nuevos. El secreto compartido es solo un puente de prototipo; la invitación
  por cuenta/servidor y la rotación siguen siendo decisiones abiertas.
- `POST /relay/v2/nodes` registra un nodo activo si `node_id` coincide con la
  clave Ed25519; `POST /relay/v2/nodes/revoke` lo revoca. Ambos usan la cabecera
  `x-fluxer-registration-secret` mientras no exista el flujo de invitación.
- `POST /relay/v2/events`, `/pull`, `/ack` y `/resync` se firman con la clave
  Ed25519 del nodo mediante `x-fluxer-node-id`, `x-fluxer-timestamp` y
  `x-fluxer-signature` sobre `METHOD\nPATH\nTIMESTAMP\nSHA256(body)`.
- El evento de `/relay/v2/events` es directamente el sobre `/mesh/v1` firmado.
  El relay valida la firma con la clave registrada del `origin`, pero no
   descifra ni inspecciona `cipher`; persiste el sobre canónico en
  `mesh_relay_events` junto con metadatos mínimos (`space_id`, `stream`,
  `epoch`, `occurred_at`, hash y `received_at`).
- `mesh_relay_nodes` mantiene el registro persistente y `mesh_relay_cursors`
  guarda los cursores por lector y origen. Pull admite `space_id` y `stream`
  opcionales y paginación; `ack` es monótono y `resync` permite reiniciar
  cursores. El filtro por `stream` existe para que el `mini-sync` no descargue
  chunks; el `full sync` no filtra y confirma el cursor global.
- Aplican cuotas por nodo (eventos y bytes), retención por defecto de 30 días y
  limpieza periódica desde `cleanupFederationRelay`. Las métricas usan
  `fluxer_api_mesh_relay_events_total` sin incluir contenido de payloads.
- La compactación por ACK de todos los nodos y la migración de registro a
  invitaciones firmadas quedan para fases posteriores; por ahora la retención
  es la política de borrado efectiva.
- La señalización del plano de contenido usa `MeshSignalMailbox` en memoria
  (TTL de 2 minutos, topes por nodo y por remitente, payload máximo de 16 KB)
  expuesto en `POST /relay/v2/signal/send` y `POST /relay/v2/signal/poll` con la
  misma firma Ed25519 que el resto de operaciones del relay. No se guarda en
  Cassandra ni consume la cuota del log; `cleanupFederationRelay` purga las
  señales vencidas.
- El presupuesto operativo del relay central es de aproximadamente 40 GB. Las
  cuotas por nodo/espacio, los límites de adjunto y la retención deben
  configurarse para que el agregado no supere ese espacio; un usuario activo
  puede reenviar eventos para renovar su permanencia, y los eventos sin ningún
  seeder vencen según la fecha de retención.

### 5.3 Despertar de nodos móviles

Android no mantiene una conexión permanente sin coste. El patrón previsto es:

- notificación push de datos (FCM/UnifiedPush) con solo `space_id`/`node_id` o
  una señal de “hay eventos”, nunca contenido;
- al despertar, WorkManager hace pull y persiste antes de notificar a la UI;
- para uso activo, el usuario puede activar un servicio en primer plano que
  mantiene la sincronización en tiempo real;
- el pull periódico es el respaldo si el push falla o está limitado.

El relay no necesita conocer el token de push para ser ciego; puede delegar el
aviso a un servicio de notificaciones que solo ve el identificador del nodo. En
el respaldo implementado (`MeshInboxPushService`), el relay barre los mensajes
pendientes y llama a `POST /mesh-push/inbox` del servidor central con un job
genérico (`user_ids` + título/cuerpo fijos + URL de navegación), autenticado con
un secreto compartido. El servidor central conserva los tokens y publica en su
propio `fluxer_push` (`push.job.message`); el contenido cifrado nunca sale del
cliente y el push solo despierta para hacer el pull normal.

## 6. Nodo nativo (Android)

El nodo nativo implementa:

- almacén local SQLite/Room con espacios, miembros, dispositivos, eventos,
  outbox, inbox y cursores;
- claves de dispositivo en Keystore; claves de grupo cifradas en reposo con una
  clave derivada del Keystore;
- cliente HTTPS saliente para relay v2 y, opcionalmente, sync directa;
- planificador de reintentos con backoff y jitter;
- verificación de firmas y membresía antes de aplicar/descifrar;
- API interna/servicio para la UI nativa y, si se habilita, puente web local.

### 6.1 Envío

1. La UI guarda el mensaje localmente y crea el evento con `seq` nuevo.
2. Se inserta en outbox en la misma operación lógica que el mensaje.
3. Se cifra con la clave de la época vigente.
4. El worker intenta publicarlo en el relay y, si hay pares directos
   disponibles, también se lo envía.
5. El evento solo se elimina del outbox tras el ACK del relay o de todos los
   destinatarios directos requeridos, o al expirar la retención.

### 6.2 Recepción

1. Llega un sobre desde relay o peer.
2. Se verifica firma, `node_id`, `seq`, `space_id`, membresía y época.
3. Se persiste el sobre en inbox antes de confirmar.
4. Se descifra y se aplica de forma idempotente.
5. Se actualiza el cursor y se envía ACK.
6. Se notifica a la UI o al puente local.

### 6.3 Malla directa

La malla directa puede usar WebRTC DataChannel o conexión LAN cuando dos nodos
están online. El descubrimiento y la señalización pueden usar el relay (sin
enviar contenido) o un código QR. Si el canal directo falla, el envío continúa
por el relay sin que el usuario lo note. Un nodo puede reenviar eventos de otros
nodos solo si está autorizado como relay de malla; el reenvío no le da acceso al
contenido porque solo manipula sobres cifrados.

Para guilds grandes no conviene que cada móvil haga pull de todos los orígenes:
un nodo siempre disponible (servidor Fluxer o nodo doméstico) puede agregar
eventos y servir un snapshot al dispositivo. La malla directa queda reservada
para grupos pequeños o comunicación oportunista.

## 7. Puente web

### 7.1 Modo servidor/BFF (recomendado)

La web se conecta por HTTPS y WebSocket al servidor Fluxer que la sirve. Ese
servidor es un nodo de malla con clave propia y actúa como puente para los
usuarios de la web:

- la web nunca ve claves de grupo ni credenciales del relay;
- el servidor hace pull contra el relay y aplica los eventos permitidos;
- el servidor despacha actualizaciones al gateway existente;
- si el usuario cierra la pestaña, el servidor conserva el estado y la web
  vuelve a sincronizar al abrirla.

Este modo implica que el servidor puede descifrar el contenido de los espacios
en los que participa, igual que ocurre con un cliente web alojado. Si se exige
E2EE estricta frente al operador del servidor, la web debe usar el modo puente
local o aceptar que su nodo de confianza es el servidor.

### 7.2 Modo puente local

Una app nativa puede exponer un servidor loopback (HTTP/WebSocket en
`127.0.0.1`) solo mientras está abierta:

- pairing por token de un solo uso/QR;
- allowlist de orígenes y comprobación de `Origin`;
- sin exponer claves privadas; la app descifra y entrega solo la vista de datos;
- la web muestra un aviso de “conectado a la app local” y, si se cierra la app,
  pierde la conexión y vuelve al modo servidor o invita a instalar la app.

Este modo es útil para escritorio/misma máquina; en navegadores móviles y
según las políticas de contenido mixto puede requerir HTTPS local o un WebView
de la app. No es el camino principal para una web pública.

### 7.3 Relación con el relay

En el diseño objetivo, la web nunca llama directamente a `/relay/v2/*`: el
relay solo habla con nodos autenticados y, si la web necesita datos que solo
están en el relay, su nodo (servidor o puente local) hace el pull y se los
entrega ya aplicados.

Como excepción implementada en el MVP web Mesh, la pestaña actúa como
dispositivo final: guarda su identidad de malla en IndexedDB y llama a
`/api/relay/v2/*` a través de la API principal, que reenvía al relay. El
navegador cifra el payload para los dispositivos destino y el relay solo
almacena sobres cifrados con TTL. Esta vía no necesita puente local y se valida
en dos cuentas web reales con el relay temporal.

## 8. Compatibilidad con el MVP actual

- `/federation/v1` sigue siendo el protocolo servidor-servidor para guilds de
  texto sin cifrado de extremo a extremo. No se debe mezclar con `/mesh/v1`.
- El relay actual puede conservar `/relay/v1` para la instancia de chat ya
  configurada y añadir `/relay/v2` para nodos nativos. Los endpoints pueden
  compartir la misma base de datos o tablas separadas.
- La criptografía común (Ed25519, JSON canónico, firmas) se reutiliza; el sobre
  de malla añade cifrado de payload y espacio.
- El chat Docker actual puede ser el primer nodo servidor/BFF y el relay central
  a la vez. Para la primera prueba de malla no hace falta otra instancia Fluxer:
  se usa un emulador Android contra el relay central.

## 9. Plan de implementación

### Fase 1 — Criptografía y evento de malla

- Implementar el sobre `/mesh/v1`, canonicalización, firma y cifrado AEAD.
- Definir vectores de prueba y pruebas unitarias de firma, AAD, reemplazo de
  ciphertext y deduplicación.
- Criterio: un evento viaja entre dos nodos de prueba sin que el relay pueda
  leer el contenido.

### Fase 2 — Relay v2

- Añadir registro de nodos, `/relay/v2/events`, `/pull`, `/ack` y `/resync`.
- Añadir cuotas, retención, revocación y métricas sin inspeccionar payloads.
- Criterio: dos nodos publican y reciben con uno offline; el relay persiste el
  sobre cifrado y responde a los cursores.

### Fase 3 — Nodo Android inicial

- Almacén local, claves, outbox/inbox, cliente relay v2 y cifrado por espacio.
- Crear un grupo de prueba (DM o guild) con clave de época y dos dispositivos.
- Integrar WorkManager/FCM y un servicio opcional en primer plano.
- Criterio: mensaje, edición y borrado entre dos dispositivos con el relay como
  intermediario; un dispositivo offline se pone al día al volver.

### Fase 4 — Web

- Mantener la web conectada al servidor/BFF y exponer el estado de malla a
  través del gateway existente.
- Añadir, si hace falta, el puente local y el aviso de instalación de la app
  nativa para persistencia/notificaciones.
- Criterio: la web muestra eventos de malla sin recibir claves ni hablar con el
  relay.

### Fase 5 — Malla directa y grupos grandes

- Añadir sync directa LAN/WebRTC y reenvío de sobres cifrados.
- Añadir agregación en nodos siempre disponibles para guilds grandes.
- Criterio: si se corta el relay, dos nodos en la misma LAN siguen
  sincronizando; al volver el relay se reconcilian los cursores.

## 10. Decisiones abiertas

1. **Vinculación de cuenta y recuperación:** cómo autoriza un dispositivo nuevo
   a la identidad de usuario y cómo se recuperan claves si se pierde el único
   teléfono.
2. **Registro en el relay:** invitación de servidor, sesión OAuth existente,
   prueba de posesión de cuenta u otro esquema.
3. **Privacidad de metadatos:** `space_id` fijo por espacio revela tráfico entre
   miembros; se puede rotar o derivar por época si se requiere más privacidad.
   `stream` revela de forma gruesa si el sobre es de mensajes o de adjuntos;
   migrar adjuntos a almacenamiento de objetos eliminaría esa señal del log.
4. **Escala de guilds:** límite de miembros por grupo antes de exigir un nodo
   agregador.
5. **Web y E2EE:** confirmar si la web acepta que su servidor descifre o si se
   exige siempre puente local.
6. **Adjuntos y medios:** la primera implementación usa chunks en el log con
   `stream=attachment`; el `mini-sync` los omite y el `full sync` los recupera.
   El presupuesto de ~40 GB del relay y la retención hacen recomendable migrar a
   cifrado por objeto con política propia.
7. **Push:** FCM frente a UnifiedPush y qué metadatos mínimos acepta el
   operador del relay.

## 11. Criterios de aceptación de la primera prueba real

- [ ] Dos nodos Android (o emuladores) se registran en el relay v2 con claves
      propias.
- [ ] Crean o reciben un grupo de DMs con una clave de época.
- [ ] Un mensaje enviado con el otro nodo offline queda en el relay cifrado y
      llega al reconectar.
- [ ] El relay no puede descifrar el contenido en reposo.
- [ ] Editar y borrar convergen sin duplicados ni resurrección.
- [ ] Un nodo ajeno al grupo no puede descifrar ni aplicar el evento.
- [ ] La web conectada al nodo servidor muestra los eventos sin recibir claves.
- [ ] La app puede permanecer en segundo plano y sincronizar al despertar; el
      servicio en primer plano es opcional.
- [ ] La caída del relay no pierde el mensaje en el outbox local.

## 12. MVP web Mesh implementado (27-12-2026)

La primera prueba E2E web entre dos cuentas y dos dispositivos reales quedó
validada sin nodos Android:

- Identidad Mesh por cuenta (`Ed25519` + `X25519`) en `fluxer-mesh-v1`,
  persistida en IndexedDB y namespaceada por `account_key`.
- Registro de dispositivo mediante `POST /relay/v2/devices` con prueba firmada
  y consulta de dispositivos destino con `POST /relay/v2/devices/query`.
- Sobre cifrado por payload y por dispositivo destino, enviado con
  `POST /relay/v2/inbox/enqueue`; el relay temporal lo entrega en
  `POST /relay/v2/inbox/pull` y el receptor confirma con
  `POST /relay/v2/inbox/ack`. El relay borra el mensaje al confirmar el último
  destino activo.
- Historial local en `fluxer-mesh-v1/messages`; se carga desde IndexedDB aun
  cuando el runtime Mesh todavía no terminó de activarse, para que el mensaje
  persista tras recargar la pestaña.
- Gate de preferencia en Ajustes avanzados (`meshEnabled`); no se envían ni
  reciben mensajes Mesh mientras el gate esté inactivo.
- Fallback de habilitación del relay: `FLUXER_RELAY_MESH_ENABLED` explícito
  manda; si no está definido, `FLUXER_SELF_HOSTED=true` habilita Mesh. El
  deshabilitado explícito sigue ganando.
- Ajuste de firma: el cliente firma el path público sin el prefijo de `baseUrl`
  (`/api`), porque Caddy elimina ese prefijo antes de llegar a la API.
- La API se reconstruyó desde fuente (`fluxer_api/scripts/build.mjs`) y se
  desplegó en `/opt/fluxer-relay/api-dist` (relay) y
  `/opt/fluxer-merged-api/dist` (API del contenedor principal), reemplazando el
  parche manual anterior. Ambos contenedores quedaron saludables tras el
  reinicio; `/version.json` responde 200 y los endpoints `/relay/v2/*` existen
  (401/400 sin autenticación, no 404).
- Service worker/PWA validado en el build no-dev `2026.1227.1`: registra
  `sw.js?v=2026.1227.1`, precachea 118 assets y el app shell, controla la
  pestaña tras recargar y sirve `/app` desde caché con red offline (HTTP 200,
  `fromServiceWorker=true`). El registro sigue desactivado en builds `dev`.
- Validación final sobre `2026.1227.1`: E2E emitido→`202`→recibido→ACK
  (`remaining:0`, `deleted:true`) con dos mensajes persistidos en IndexedDB en
  ambos perfiles, y el receptor muestra el último mensaje tras recargar
  (el historial local se hidrata en dos fases, ~9 s el primero y ~21 s el
  último con el service worker activo).

### Pendientes conocidos del MVP web

- Sync entre múltiples dispositivos del remitente y reconciliación de ACK
  multi-dispositivo propia del emisor.
- Edición, borrado, reacciones, pins, hilos y reenvíos siguen en la API central;
  el MVP Mesh solo entrega mensajes y referencias de respuesta básicas.
- Adjuntos y medios: el envío Mesh los rechaza explícitamente; falta el flujo
  P2P/cifrado por objeto.
- Verificación criptográfica de autor/`space_id` en el receptor: hoy se valida
  que el sobre esté dirigido al dispositivo y que el payload corresponda al
  `space_id` del canal, pero no hay una garantía fuerte de que un miembro
  malicioso del espacio no pueda atribuir autoría.
- Garantía por dispositivo destinatario cuando un usuario tiene varios
  dispositivos o estos rotan; hace falta política de revocación/limpieza de
  claves antiguas y de reintentos.
- Historial local: el MVP muestra los mensajes locales al recargar, pero aún no
  tiene jump/around completo a mensajes antiguos ni compactación/expiración
  local.
- PWA/service worker: falta ejercitar la actualización automática entre builds
  consecutivos (instalación de nueva versión, limpieza de cachés antiguas y
  aviso de recarga) y la recarga completa de la app autenticada en offline.
