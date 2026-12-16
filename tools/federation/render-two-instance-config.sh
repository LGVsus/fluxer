#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later

set -euo pipefail

out_dir="${1:-/tmp/fluxer-federation-config}"
dir_a="${2:-/tmp/fluxer-fed-a}"
dir_b="${3:-/tmp/fluxer-fed-b}"
instance_a="${FLUXER_FED_A_INSTANCE_ID:-a.fluxer.test}"
instance_b="${FLUXER_FED_B_INSTANCE_ID:-b.fluxer.test}"

umask 077
mkdir -p "$out_dir"
chmod 700 "$out_dir"

generate_keypair() {
	if command -v node >/dev/null 2>&1; then
		node -e '
const {generateKeyPairSync} = require("node:crypto");
const {privateKey, publicKey} = generateKeyPairSync("ed25519");
const seed = privateKey.export({format: "jwk"}).d;
const raw = publicKey.export({format: "jwk"}).x;
process.stdout.write(`${seed} ${raw}\n`);
'
		return
	fi
	if command -v openssl >/dev/null 2>&1; then
		local tmp seed raw
		tmp="$(mktemp -d)"
		if ! openssl genpkey -algorithm ED25519 -out "$tmp/key.pem" >/dev/null 2>&1; then
			rm -rf "$tmp"
			return 1
		fi
		seed="$(openssl pkey -in "$tmp/key.pem" -outform DER 2>/dev/null | tail -c 32 | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
		raw="$(openssl pkey -in "$tmp/key.pem" -pubout -outform DER 2>/dev/null | tail -c 32 | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
		rm -rf "$tmp"
		printf '%s %s\n' "$seed" "$raw"
		return
	fi
	echo "render-two-instance-config.sh requires node or openssl to generate Ed25519 keys" >&2
	return 1
}

read -r private_a public_a < <(generate_keypair)
read -r private_b public_b < <(generate_keypair)

if [ "${#private_a}" -ne 43 ] || [ "${#public_a}" -ne 43 ] || [ "${#private_b}" -ne 43 ] || [ "${#public_b}" -ne 43 ]; then
	echo "failed to generate valid 32-byte Ed25519 keypairs" >&2
	exit 1
fi
if [ "$private_a" = "$private_b" ] || [ "$public_a" = "$public_b" ]; then
	echo "generated duplicate Ed25519 keypairs" >&2
	exit 1
fi

write_compose_env() {
	local file="$1"
	shift
	local proxy="$1"
	local api="$2"
	local gateway="$3"
	local media="$4"
	local app_proxy="$5"
	local admin="$6"
	local rspack="$7"
	local postgres="$8"
	local valkey="$9"
	local nats="${10}"
	local nats_monitor="${11}"
	local meilisearch="${12}"
	local livekit="${13}"
	local livekit_tcp="${14}"
	local livekit_udp="${15}"
	local seaweedfs="${16}"
	cat >"$file" <<EOF
USER_UID=$(id -u)
USER_GID=$(id -g)
FLUXER_DEV_PROXY_PORT=$proxy
FLUXER_DEV_API_PORT=$api
FLUXER_DEV_GATEWAY_PORT=$gateway
FLUXER_DEV_MEDIA_PROXY_PORT=$media
FLUXER_DEV_APP_PROXY_PORT=$app_proxy
FLUXER_DEV_ADMIN_PORT=$admin
FLUXER_DEV_RSPACK_PORT=$rspack
FLUXER_DEV_POSTGRES_PORT=$postgres
FLUXER_DEV_VALKEY_PORT=$valkey
FLUXER_DEV_NATS_PORT=$nats
FLUXER_DEV_NATS_MONITOR_PORT=$nats_monitor
FLUXER_DEV_MEILISEARCH_PORT=$meilisearch
FLUXER_DEV_LIVEKIT_PORT=$livekit
FLUXER_DEV_LIVEKIT_TCP_PORT=$livekit_tcp
FLUXER_DEV_LIVEKIT_UDP_PORT=$livekit_udp
FLUXER_DEV_SEAWEEDFS_S3_PORT=$seaweedfs
EOF
}

write_local_env() {
	local file="$1"
	local instance="$2"
	local key_id="$3"
	local private_key="$4"
	local peer_instance="$5"
	local peer_base_url="$6"
	local peer_public_key="$7"
	local guild_placeholder="$8"
	local channel_placeholder="$9"
	cat >"$file" <<EOF
# Copia este archivo como .env.local en el worktree correspondiente.
# Primero arranca con ENABLED=false, crea el guild/canal en la UI y rellena los
# placeholders. Después cambia ENABLED=true y reinicia \`pnpm dev\`.
FLUXER_API_HOST=0.0.0.0
FLUXER_FEDERATION_ENABLED=false
FLUXER_FEDERATION_INSTANCE_ID=$instance
FLUXER_FEDERATION_KEY_ID=$key_id
FLUXER_FEDERATION_PRIVATE_KEY=$private_key
FLUXER_FEDERATION_PEERS=[{"instance_id":"$peer_instance","base_url":"$peer_base_url","public_key":"$peer_public_key"}]
FLUXER_FEDERATION_GUILD_IDS=$guild_placeholder
FLUXER_FEDERATION_TEST_CHANNEL_ID=$channel_placeholder
FLUXER_FEDERATION_MIRROR_GUILDS=false
FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS=
FLUXER_FEDERATION_TIMEOUT_MS=10000
FLUXER_FEDERATION_RETENTION_MS=2592000000
FLUXER_FEDERATION_RETRY_BASE_MS=1000
FLUXER_FEDERATION_RETRY_MAX_MS=3600000
FLUXER_FEDERATION_RELAY_URL=
FLUXER_FEDERATION_RELAY_SYNC_TIMEOUT_MS=259200000
EOF
}

write_compose_override() {
	local file="$1"
	local container_name="$2"
	cat >"$file" <<EOF
services:
  workspace:
    image: fluxer-fed-workspace:local
    container_name: $container_name
    build:
      args:
        USER_UID: "\${USER_UID:-1000}"
        USER_GID: "\${USER_GID:-1000}"
    networks:
      - default
      - federation
networks:
  federation:
    external: true
    name: fluxer-federation
EOF
}

write_wrapper() {
	local file="$1"
	local project="$2"
	local env_file="$3"
	local repo_dir="$4"
	local override_file="$5"
	cat >"$file" <<EOF
#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
set -euo pipefail
exec docker compose \\
	--project-name $project \\
	--env-file "$env_file" \\
	-f "$repo_dir/.devcontainer/docker-compose.yml" \\
	-f "$override_file" \\
	"\$@"
EOF
	chmod 700 "$file"
}

write_compose_env "$out_dir/a.env" 18088 18080 18771 18082 18773 13020 13000 15432 16379 14222 18222 17700 17880 17881 17882 13900
write_compose_env "$out_dir/b.env" 28088 28080 28771 28082 28773 23020 23000 25432 26379 24222 28222 27700 27880 27881 27882 23900

write_local_env "$out_dir/a.local.env" "$instance_a" "fed-a" "$private_a" \
	"$instance_b" "http://fluxer-fed-b:8080" "$public_b" \
	"REPLACE_WITH_A_GUILD_ID,REPLACE_WITH_B_GUILD_ID" "REPLACE_WITH_A_TEST_CHANNEL_ID"
write_local_env "$out_dir/b.local.env" "$instance_b" "fed-b" "$private_b" \
	"$instance_a" "http://fluxer-fed-a:8080" "$public_a" \
	"REPLACE_WITH_A_GUILD_ID,REPLACE_WITH_B_GUILD_ID" "REPLACE_WITH_B_TEST_CHANNEL_ID"

write_compose_override "$out_dir/a.compose.yml" "fluxer-fed-a"
write_compose_override "$out_dir/b.compose.yml" "fluxer-fed-b"

write_wrapper "$out_dir/fed-a" "fluxer-fed-a" "$out_dir/a.env" "$dir_a" "$out_dir/a.compose.yml"
write_wrapper "$out_dir/fed-b" "fluxer-fed-b" "$out_dir/b.env" "$dir_b" "$out_dir/b.compose.yml"

cat >"$out_dir/README.txt" <<EOF
Configuración generada para la prueba de federación entre dos instancias.

Worktrees:
  A: $dir_a
  B: $dir_b

Archivos:
  a.env / b.env                 Variables de puertos para Docker Compose.
  a.local.env / b.local.env     Copiar a <worktree>/.env.local.
  a.compose.yml / b.compose.yml Overrides de red y nombre de contenedor.
  fed-a / fed-b                 Wrappers de docker compose.

Pasos:
  1. Crear los worktrees desde el mismo commit:
       git worktree add --detach "$dir_a" HEAD
       git worktree add --detach "$dir_b" HEAD

  2. Copiar los entornos locales:
       cp "$out_dir/a.local.env" "$dir_a/.env.local"
       cp "$out_dir/b.local.env" "$dir_b/.env.local"

  3. Crear la red compartida:
       docker network create fluxer-federation

  4. Arrancar A, esperar a que termine y arrancar B:
       "$out_dir/fed-a" up -d workspace
       "$out_dir/fed-b" up -d workspace

  5. Instalar y preparar cada instancia:
       "$out_dir/fed-a" exec -u vscode workspace bash -lc 'pnpm dev:bootstrap'
       "$out_dir/fed-b" exec -u vscode workspace bash -lc 'pnpm dev:bootstrap'

  6. Abrir dos terminales y ejecutar en cada una:
       "$out_dir/fed-a" exec -u vscode workspace bash
       pnpm dev

       "$out_dir/fed-b" exec -u vscode workspace bash
       pnpm dev

  7. Crear cuenta, guild y canal en A y B con federación desactivada.
     Consultar IDs con:
       "$out_dir/fed-a" exec -T postgres psql -U fluxer -d fluxer -c 'select user_id, username from users;'
       "$out_dir/fed-a" exec -T postgres psql -U fluxer -d fluxer -c 'select guild_id, name from guilds;'
       "$out_dir/fed-a" exec -T postgres psql -U fluxer -d fluxer -c 'select channel_id, guild_id, name from channels;'
     (repetir con fed-b)

  8. Rellenar los dos guild IDs y TEST_CHANNEL_ID en ambos .env.local y cambiar
     FLUXER_FEDERATION_ENABLED=true. El receptor valida el guild remoto contra
     su propia allowlist, así que cada instancia necesita ambos IDs. Para modo
     espejo, poner
     FLUXER_FEDERATION_MIRROR_GUILDS=true y el user_id local en
     FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS.

  9. Reiniciar \`pnpm dev\` en ambas terminales (Ctrl-C y repetir).

  10. Probar A->B y B->A: crear, editar y borrar mensajes.

Limpieza:
  "$out_dir/fed-a" down -v
  "$out_dir/fed-b" down -v
  docker network rm fluxer-federation
  git worktree remove --force "$dir_a"
  git worktree remove --force "$dir_b"
  docker image rm fluxer-fed-workspace:local
EOF

printf 'Configuración escrita en %s\n' "$out_dir"
printf 'Instancia A: %s (%s)\n' "$instance_a" "$dir_a"
printf 'Instancia B: %s (%s)\n' "$instance_b" "$dir_b"
