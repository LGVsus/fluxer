# Checklist de validación full-stack de federación

Este checklist cubre la prueba con dos stacks completos (`fluxer-fed-a` y
`fluxer-fed-b`). El procedimiento detallado está en
[`federation-two-instance-host.md`](./federation-two-instance-host.md).

## Estado

- [x] Suite de federación sin Docker (`125/125` tests, `13` archivos).
- [x] Job de federación en CI sobre `ubuntu-24.04`.
- [ ] Prueba full-stack con dos stacks, Postgres, gateway, workers y UI.
- [ ] Repetición de la prueba sobre el commit exacto que se va a publicar.

La suite sin Docker cubre criptografía, envelope, outbox, inbox, aplicación,
espejos, transporte HTTP entre dos nodos, configuración/autenticación del relay,
servicio del relay, sincronización con cursores y copia paralela al relay. No cubre
la integración real con Postgres, gateway, workers, controladores HTTP ni la UI.

## Antes de empezar

- [ ] El commit que se quiere validar está pusheado y es `HEAD`.
- [ ] Host Linux/macOS con Docker Engine/Desktop y Docker Compose v2.
- [ ] 16 GB de RAM mínimo; 32 GB recomendados.
- [ ] Al menos 40 GB libres para imágenes, `node_modules`, `target` y datos.
- [ ] `docker info` y `docker compose version` funcionan.
- [ ] Puertos locales de A y B no están ocupados.
- [ ] Las claves generadas no se van a commitear.

## Preparación

- [ ] Crear `FED_A`, `FED_B` y `FED_CFG`.
- [ ] Crear los dos worktrees desde `HEAD`.
- [ ] Ejecutar `tools/federation/render-two-instance-config.sh`.
- [ ] Copiar `a.local.env` y `b.local.env` a cada worktree como `.env.local`.
- [ ] Crear la red `fluxer-federation`.
- [ ] Arrancar los contenedores `workspace` de A y B.
- [ ] Ejecutar `pnpm dev:bootstrap` en A y B.
- [ ] Confirmar que A y B resuelven `fluxer-fed-a` y `fluxer-fed-b` por DNS.

## Datos iniciales

- [ ] Registrar una cuenta en A y otra en B.
- [ ] Verificar los correos en Mailpit si hace falta.
- [ ] Crear un guild y un canal de texto en A.
- [ ] Crear un guild y un canal de texto en B.
- [ ] Extraer los IDs reales desde Postgres.
- [ ] Rellenar `FLUXER_FEDERATION_GUILD_IDS` en ambas instancias con los IDs de A y B.
- [ ] Rellenar `FLUXER_FEDERATION_TEST_CHANNEL_ID` en cada instancia.
- [ ] Activar `FLUXER_FEDERATION_ENABLED=true` y reiniciar `pnpm dev` en A y B.

## Flujo básico

- [ ] A→B: `message.create` aparece en el canal de prueba de B.
- [ ] A→B: `message.edit` actualiza el contenido en B.
- [ ] A→B: `message.delete` elimina el mensaje en B.
- [ ] B→A: repetir create/edit/delete.
- [ ] La fila de inbox de B termina en `applied`.
- [ ] La fila de outbox de A se elimina tras el ACK.

## Modo espejo y Etapa 5

Activar `FLUXER_FEDERATION_MIRROR_GUILDS=true` y
`FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS` en la instancia receptora.

- [ ] B ve el guild y canal de A como espejo.
- [ ] B ve el mensaje inicial en el canal espejo.
- [ ] A→B: `message.edit` se refleja en el mensaje espejo.
- [ ] A→B: `message.delete` se refleja en el mensaje espejo.
- [ ] A→B: renombrar el guild en A actualiza el espejo en B y despacha `GUILD_UPDATE`.
- [ ] A→B: renombrar el canal en A actualiza el espejo en B y despacha `CHANNEL_UPDATE`.
- [ ] A→B: cambiar un canal de texto a anuncios actualiza el tipo en B.
- [ ] A→B: borrar el canal en A elimina el canal y sus mensajes en B.
- [ ] A→B: borrar el guild en A elimina canales, mensajes y guild espejo en B.
- [ ] B→A: repetir el lifecycle de guild/canal si A tiene el espejo de B.
- [ ] Los eventos de un guild no federado no se emiten ni se aplican.

## Relay ciego central (opcional)

Activar `FLUXER_RELAY_ENABLED=true` en un servicio con
`FLUXER_RELAY_INSTANCES` que incluya las claves públicas de A y B, y apuntar
`FLUXER_FEDERATION_RELAY_URL` de ambas instancias al relay. El relay no cifra el
contenido extremo a extremo.

- [ ] A y B publican también en `/relay/v1/events`; el outbox de cada mensaje incluye `fluxer-relay`.
- [ ] `syncFederationRelay` hace pull, aplica eventos y confirma ACK por página.
- [ ] `relay_events` no conserva eventos ya confirmados por todas las instancias sincronizadas.
- [ ] Una instancia sin pull dentro del timeout de 3 días queda `desynced` y no puede hacer pull/ACK.
- [ ] Con la instancia `desynced`, publicar respeta las cuotas de 1000 eventos / 16 MiB pendientes.
- [ ] Los eventos de la `desynced` llegan a las sincronizadas mediante su pull de 30 s.
- [ ] Tras recuperar historial de pares y ejecutar resync, la instancia vuelve a `synced`.
- [ ] El borrado por retención de 30 días funciona aunque no haya ACK de todas las instancias.
- [ ] Confirmar que un backfill entre pares no está automatizado en este MVP.

## Reintentos y fallos

- [ ] Detener B, enviar un mensaje desde A y comprobar que queda en outbox.
- [ ] Arrancar B de nuevo y confirmar que el worker drena el evento.
- [ ] Con `FLUXER_FEDERATION_RETENTION_MS` bajo, confirmar que un evento sin ACK
  expira y sale del outbox solo al cumplirse la ventana, no por número de intentos.
- [ ] Confirmar que el outbox no descarta un evento tras superar diez intentos.
- [ ] Un evento duplicado devuelve `202` sin aplicarse dos veces.
- [ ] Un payload manipulado se rechaza sin escribir en inbox.
- [ ] Un origen no permitido se rechaza con `403`.
- [ ] Un guild fuera de la allowlist se rechaza como `invalid_payload`.

## Diagnóstico

- [ ] Revisar `federation_inbox` y `federation_outbox` tras cada fallo.
- [ ] Confirmar que no quedan filas `received` antiguas.
- [ ] Revisar logs de API, worker y gateway de ambas instancias.
- [ ] Confirmar que `error_reason` es accionable si algo falla.

## Evidencia y cierre

- [ ] Guardar fecha, commit, IDs de guild/canal y resultado de cada caso.
- [ ] Adjuntar capturas o logs de la UI y de las tablas de federación.
- [ ] Ejecutar `pnpm --filter fluxer_api exec vitest run --config vitest.federation.config.ts`.
- [ ] Ejecutar `pnpm dev:down` o `"$FED_CFG/fed-a" down -v` y `"$FED_CFG/fed-b" down -v`.
- [ ] Borrar los worktrees y el directorio de configuración con claves.
- [ ] Registrar cualquier diferencia entre el runbook y el comportamiento observado.
