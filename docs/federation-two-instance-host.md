# Prueba de federación con dos instancias completas

Esta guía levanta dos instancias completas de Fluxer en el mismo host Docker:
dos stacks de desarrollo aislados, cada uno con su Postgres, Valkey, NATS,
Meilisearch, gateway, API, worker y frontend. Las instancias se comunican por una
red Docker compartida usando el endpoint real `POST /federation/v1/events`.

No sustituye a `FederationTwoInstance.test.ts`: esa prueba cubre criptografía,
firma, envelope, deduplicación y errores sin infraestructura. Esta guía valida el
flujo real con UI, base de datos, gateway y workers.

Usa [`federation-full-stack-checklist.md`](./federation-full-stack-checklist.md)
para registrar la ejecución y no dejar casos sin probar.

## Requisitos

- Linux o macOS con Docker Engine/Desktop y Docker Compose v2.
- `git`, `node` (o `openssl`) para generar las claves Ed25519.
- 16 GB de RAM mínimo; 32 GB recomendados para dos stacks completos.
- 40 GB libres. Cada worktree usa su propio volumen de `node_modules`, `target`
  de Rust y datos de infraestructura.
- El commit que quieres probar debe ser `HEAD`: los worktrees se crean desde
  `HEAD`, así que los cambios sin commit no se copian.

## 1. Crear los dos worktrees

Desde el repositorio principal:

```sh
export FED_A=/tmp/fluxer-fed-a
export FED_B=/tmp/fluxer-fed-b
export FED_CFG=/tmp/fluxer-federation-config

git worktree add --detach "$FED_A" HEAD
git worktree add --detach "$FED_B" HEAD
```

Si `/tmp` no es compartible con Docker Desktop, usa rutas bajo tu home, por
ejemplo `$HOME/fluxer-fed-a` y `$HOME/fluxer-fed-b`.

## 2. Generar claves y configuración

```sh
tools/federation/render-two-instance-config.sh "$FED_CFG" "$FED_A" "$FED_B"
```

El script genera:

- `a.env` y `b.env`: puertos únicos para cada stack.
- `a.local.env` y `b.local.env`: entorno de federación con claves Ed25519 y
  placeholders para guild/canal.
- `a.compose.yml` y `b.compose.yml`: override de Compose con nombre de
  contenedor y red compartida.
- `fed-a` y `fed-b`: wrappers de `docker compose` con el proyecto y archivos
  correctos.
- `README.txt`: resumen de los comandos.

Los archivos se crean con permisos privados porque contienen claves. No los
commitees.

Copia el entorno local a cada worktree:

```sh
cp "$FED_CFG/a.local.env" "$FED_A/.env.local"
cp "$FED_CFG/b.local.env" "$FED_B/.env.local"
```

Ambos arrancan con `FLUXER_FEDERATION_ENABLED=false`; primero hay que crear los
guilds y canales para conocer sus IDs. El entorno generado también fija
`FLUXER_API_HOST=0.0.0.0`: sin eso la API escucha solo en `127.0.0.1` dentro del
contenedor y el otro peer no puede alcanzarla.

## 3. Arrancar la infraestructura y los contenedores

Crea una sola red compartida:

```sh
docker network create fluxer-federation
```

Arranca A primero y espera a que termine el build. B reutiliza la misma imagen
`fluxer-fed-workspace:local`.

```sh
"$FED_CFG/fed-a" up -d workspace
"$FED_CFG/fed-b" up -d workspace
```

Instala dependencias y prepara esquema/almacenamiento dentro de cada instancia:

```sh
"$FED_CFG/fed-a" exec -u vscode workspace bash -lc 'pnpm dev:bootstrap'
"$FED_CFG/fed-b" exec -u vscode workspace bash -lc 'pnpm dev:bootstrap'
```

`pnpm dev:bootstrap` puede tardar: instala dependencias, descarga utilidades,
espera Postgres/Valkey/NATS/Meilisearch/LiveKit y prepara SeaweedFS.

## 4. Arrancar los dos stacks de desarrollo

Abre dos terminales. En cada una entra al contenedor y ejecuta `pnpm dev` en
primer plano:

Terminal A:

```sh
"$FED_CFG/fed-a" exec -u vscode workspace bash
pnpm dev
```

Terminal B:

```sh
"$FED_CFG/fed-b" exec -u vscode workspace bash
pnpm dev
```

URLs:

| Instancia | UI | API directa | Mailpit |
| --- | --- | --- | --- |
| A | `http://localhost:18088` | `http://localhost:18080` | `http://localhost:18088/devmail` |
| B | `http://localhost:28088` | `http://localhost:28080` | `http://localhost:28088/devmail` |

No uses `localhost:8080` como peer de federación: dentro de cada contenedor
`localhost` es esa misma instancia. Los peers usan los nombres de contenedor
`fluxer-fed-a` y `fluxer-fed-b` en la red `fluxer-federation`.

## 5. Crear cuentas, guilds y canales

Con la federación todavía desactivada:

1. Registra una cuenta en A y otra en B. Si piden verificación, revisa Mailpit.
2. Crea un guild y un canal de texto en A.
3. Crea un guild y un canal de texto en B.

Obtén los IDs reales desde Postgres:

```sh
"$FED_CFG/fed-a" exec -T postgres psql -U fluxer -d fluxer -c \
  'select user_id, username from users;'
"$FED_CFG/fed-a" exec -T postgres psql -U fluxer -d fluxer -c \
  'select guild_id, name from guilds;'
"$FED_CFG/fed-a" exec -T postgres psql -U fluxer -d fluxer -c \
  'select channel_id, guild_id, name from channels;'
```

Repite con `fed-b` para obtener los IDs de B. También puedes leer los IDs desde
la URL de la UI: `http://localhost:18088/channels/<guild>/<channel>`.

## 6. Activar federación

Edita `"$FED_A/.env.local"`:

- `FLUXER_FEDERATION_GUILD_IDS=<guild_id_de_A>,<guild_id_de_B>`
- `FLUXER_FEDERATION_TEST_CHANNEL_ID=<channel_id_de_A>`
- `FLUXER_FEDERATION_ENABLED=true`

Edita `"$FED_B/.env.local"`:

- `FLUXER_FEDERATION_GUILD_IDS=<guild_id_de_A>,<guild_id_de_B>`
- `FLUXER_FEDERATION_TEST_CHANNEL_ID=<channel_id_de_B>`
- `FLUXER_FEDERATION_ENABLED=true`

`FLUXER_FEDERATION_GUILD_IDS` se usa tanto para emitir como para aceptar eventos:
el receptor comprueba el guild remoto contra su propia allowlist. Por eso ambos
IDs deben estar en las dos instancias. `FLUXER_FEDERATION_TEST_CHANNEL_ID` es el
canal local donde aterrizan los eventos recibidos cuando los espejos están
desactivados.

Reinicia `pnpm dev` en ambas terminales con `Ctrl-C` y vuelve a ejecutarlo. Los
contenedores y los datos persisten.

### Modo espejo

Para ver el guild remoto completo en la otra instancia, en lugar del canal de
prueba:

- En B: `FLUXER_FEDERATION_MIRROR_GUILDS=true`
- En B: `FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS=<user_id_de_la_cuenta_B>`
- En A: los equivalentes con el guild y usuario de A si quieres B→A.

En modo espejo `FLUXER_FEDERATION_TEST_CHANNEL_ID` se ignora. El guild y canal
remotos se crean con IDs locales estables y el usuario configurado se une al
guild. Puede hacer falta refrescar la UI o reconectar el gateway.

### Relay ciego opcional

Para probar el almacenamiento intermedio, levanta un servicio con
`FLUXER_RELAY_ENABLED=true` y `FLUXER_RELAY_INSTANCES` con las claves públicas de
A y B, y añade en ambos `.env.local`:

- `FLUXER_FEDERATION_RELAY_URL=<base_url_del_relay>`
- `FLUXER_FEDERATION_RELAY_SYNC_TIMEOUT_MS=259200000`

Cada evento se sigue enviando en paralelo a los pares directos y al relay
(`POST /relay/v1/events`). El relay no interpreta el payload ni cifra el
contenido extremo a extremo. Las instancias sincronizadas hacen pull/ACK cada
30 s; una instancia desincronizada puede publicar bajo cuota, pero no hacer pull
ni ACK hasta resincronizarse. La limpieza por ACK solo cuenta instancias
sincronizadas distintas del origen, y también se aplica la retención de 30 días.
El backfill automático entre pares no está implementado en este MVP.

## 7. Casos que hay que probar

Con `FLUXER_FEDERATION_MIRROR_GUILDS=false` y `TEST_CHANNEL_ID` configurado:

1. Envía un mensaje en el guild federado de A. Debe aparecer en el canal de
   prueba de B en unos segundos.
2. Edita el mensaje en A. B debe mostrar el texto actualizado.
3. Borra el mensaje en A. B debe eliminarlo.
4. Repite B→A usando el guild y canal de B.

Con `FLUXER_FEDERATION_MIRROR_GUILDS=true`:

5. Comprueba que B ve el guild y canal de A como espejo, con el mensaje.
6. Comprueba edición y borrado sobre el mensaje espejo.
7. Repite con el guild de B espejado en A.

Reintento con el receptor caído:

```sh
"$FED_CFG/fed-b" stop workspace
```

Envía un mensaje desde A. El evento debe quedar pendiente en el outbox. Vuelve a
arrancar B y ejecuta `pnpm dev`; el worker debe entregarlo en el siguiente
drenado (cada 5 s). El outbox no descarta por número de intentos: conserva el
evento hasta el ACK o hasta `FLUXER_FEDERATION_RETENTION_MS` (30 días por defecto).
Para una prueba corta, puedes bajar la retención en ambos `.env.local` y
comprobar que la fila expira.

```sh
"$FED_CFG/fed-b" up -d workspace
"$FED_CFG/fed-b" exec -u vscode workspace bash
pnpm dev
```

Casos negativos (firma inválida, payload manipulado, origen no permitido,
duplicados y ventana de reloj) están cubiertos por:

```sh
pnpm --filter fluxer_api exec vitest run --config vitest.federation.config.ts
```

## 8. Diagnóstico

Inbox de B:

```sh
"$FED_CFG/fed-b" exec -T postgres psql -U fluxer -d fluxer -c \
  "select origin, event_id, type, seq, status, error_reason, received_at
   from federation_inbox order by received_at desc limit 10;"
```

Outbox de A. Las filas entregadas se borran; si queda una, revisa `attempts`,
`next_attempt_at` y `last_error`:

```sh
"$FED_CFG/fed-a" exec -T postgres psql -U fluxer -d fluxer -c \
  "select target_instance_id, event_id, type, attempts, next_attempt_at, last_error
   from federation_outbox order by created_at desc limit 10;"
```

Comprueba que los contenedores se ven por la red compartida:

```sh
"$FED_CFG/fed-a" exec -u vscode workspace getent hosts fluxer-fed-b
"$FED_CFG/fed-a" exec -u vscode workspace curl -sS -o /dev/null -w '%{http_code}\n' \
  -X POST http://fluxer-fed-b:8080/federation/v1/events
```

Un `400`, `401` o `413` demuestra que hay conectividad; lo importante es que no
haya error de DNS ni de conexión.

Si un evento recibido falla, `federation_inbox.error_reason` indica el motivo,
por ejemplo `unknown_guild`, `unknown_channel`, `unknown_message`,
`author_mismatch`, `guild_mismatch` u `origin_mismatch`.

## 9. Limpieza

```sh
"$FED_CFG/fed-a" down -v
"$FED_CFG/fed-b" down -v
docker network rm fluxer-federation
git worktree remove --force "$FED_A"
git worktree remove --force "$FED_B"
docker image rm fluxer-fed-workspace:local
```

`down -v` borra los volúmenes de datos, dependencias y targets de Rust de ambas
instancias.
