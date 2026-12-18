// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.sync

import dev.fluxer.mesh.SignedMeshEvent
import dev.fluxer.mesh.deriveMeshNodeId
import dev.fluxer.mesh.exportMeshSigningPublicKey
import dev.fluxer.mesh.importMeshSigningPublicKey
import dev.fluxer.mesh.json.JsonParseException
import dev.fluxer.mesh.json.JsonValue
import dev.fluxer.mesh.json.MeshJson
import dev.fluxer.mesh.meshEventHash
import dev.fluxer.mesh.meshEventToJson
import dev.fluxer.mesh.parseMeshEvent
import dev.fluxer.mesh.relay.MeshRelayTransport
import dev.fluxer.mesh.relay.MeshRelayTransportResult
import dev.fluxer.mesh.verifyMeshEvent
import dev.fluxer.mesh.verifyMeshBytes
import dev.fluxer.mesh.buildRelayRequestSigningBytes
import java.security.PublicKey
import java.time.Instant

class InMemoryMeshRelay(
	private val clock: () -> Long,
	private val registrationSecret: String = "test-secret",
) : MeshRelayTransport {
	private data class NodeRecord(
		val publicKey: PublicKey,
		val publicKeyBase64Url: String,
		val status: String,
	)

	private data class StoredEvent(
		val event: SignedMeshEvent,
		val hash: String,
	)

	var online: Boolean = true
	private val nodes = mutableMapOf<String, NodeRecord>()
	private val events = mutableMapOf<String, MutableMap<Long, StoredEvent>>()
	private val cursors = mutableMapOf<Pair<String, String>, Long>()

	fun cursor(readerId: String, origin: String): Long = cursors[readerId to origin] ?: 0L

	fun storedEventCount(origin: String): Int = events[origin]?.size ?: 0

	override fun post(
		path: String,
		body: String,
		headers: Map<String, String>,
	): MeshRelayTransportResult {
		if (!online) return MeshRelayTransportResult.Failure("relay offline")
		val normalized = headers.entries.associate { it.key.lowercase() to it.value }
		return when (path) {
			"/relay/v2/nodes" -> register(body, normalized)
			"/relay/v2/events" -> events(body, normalized)
			"/relay/v2/pull" -> pull(body, normalized)
			"/relay/v2/ack" -> ack(body, normalized)
			"/relay/v2/resync" -> resync(body, normalized)
			else -> error(404, "not_found")
		}
	}

	private fun register(body: String, headers: Map<String, String>): MeshRelayTransportResult {
		if (headers["x-fluxer-registration-secret"] != registrationSecret) {
			return error(401, "invalid_registration_secret")
		}
		val payload = parseObject(body) ?: return error(400, "invalid_request")
		val nodeId = (payload.values["node_id"] as? JsonValue.Str)?.value
			?: return error(400, "invalid_node_id")
		val publicKeyEncoded = (payload.values["public_key"] as? JsonValue.Str)?.value
			?: return error(400, "invalid_public_key")
		val publicKey = try {
			importMeshSigningPublicKey(publicKeyEncoded)
		} catch (_: Exception) {
			return error(400, "invalid_public_key")
		}
		if (deriveMeshNodeId(publicKey) != nodeId) return error(400, "invalid_node_id")
		val existing = nodes[nodeId]
		if (existing != null) {
			if (existing.status == "revoked") return error(409, "node_revoked")
			if (existing.publicKeyBase64Url != exportMeshSigningPublicKey(publicKey)) {
				return error(409, "node_exists")
			}
			return json(
				200,
				MeshJson.obj(
					"ok" to MeshJson.bool(true),
					"node_id" to MeshJson.str(nodeId),
					"status" to MeshJson.str(existing.status),
					"created" to MeshJson.bool(false),
				),
			)
		}
		nodes[nodeId] = NodeRecord(publicKey, exportMeshSigningPublicKey(publicKey), "active")
		return json(
			201,
			MeshJson.obj(
				"ok" to MeshJson.bool(true),
				"node_id" to MeshJson.str(nodeId),
				"status" to MeshJson.str("active"),
				"created" to MeshJson.bool(true),
			),
		)
	}

	private fun events(body: String, headers: Map<String, String>): MeshRelayTransportResult {
		val nodeId = when (val auth = authenticate("/relay/v2/events", body, headers)) {
			is AuthOutcome.Ok -> auth.nodeId
			is AuthOutcome.Failure -> return auth.response
		}
		val payload = parseValue(body) ?: return error(400, "invalid_json")
		val event = try {
			parseMeshEvent(payload)
		} catch (_: Exception) {
			return error(400, "invalid_event")
		}
		val node = nodes.getValue(nodeId)
		val verification = verifyMeshEvent(
			value = payload,
			publicKey = node.publicKey,
			nowMs = clock(),
			maxClockSkewMs = Long.MAX_VALUE,
		)
		if (verification !is dev.fluxer.mesh.MeshEventVerification.Verified) {
			val failure = verification as dev.fluxer.mesh.MeshEventVerification.Failed
			return error(422, failure.reason)
		}
		if (event.origin != nodeId) return error(422, "origin_mismatch")
		val hash = meshEventHash(event)
		val originEvents = events.getOrPut(nodeId) { mutableMapOf() }
		val existing = originEvents[event.seq]
		if (existing != null) {
			if (existing.event.eventId == event.eventId && existing.hash == hash) {
				return json(
					202,
					MeshJson.obj(
						"ok" to MeshJson.bool(true),
						"duplicate" to MeshJson.bool(true),
					),
				)
			}
			return error(409, "event_conflict")
		}
		originEvents[event.seq] = StoredEvent(event, hash)
		return json(
			202,
			MeshJson.obj(
				"ok" to MeshJson.bool(true),
				"duplicate" to MeshJson.bool(false),
			),
		)
	}

	private fun pull(body: String, headers: Map<String, String>): MeshRelayTransportResult {
		when (val auth = authenticate("/relay/v2/pull", body, headers)) {
			is AuthOutcome.Ok -> Unit
			is AuthOutcome.Failure -> return auth.response
		}
		val payload = parseObject(body) ?: return error(400, "invalid_request")
		val origin = (payload.values["origin"] as? JsonValue.Str)?.value
			?: return error(400, "invalid_request")
		if (!nodes.containsKey(origin)) return error(400, "unknown_origin")
		val afterSeq = (payload.values["after_seq"] as? JsonValue.Num)?.value ?: 0L
		if (afterSeq < 0) return error(400, "invalid_cursor")
		val requestedLimit = (payload.values["limit"] as? JsonValue.Num)?.value
		val limit = (requestedLimit ?: 500L).coerceIn(1L, 500L).toInt()
		val spaceId = (payload.values["space_id"] as? JsonValue.Str)?.value
		val candidates = events[origin].orEmpty().entries
			.filter { it.key > afterSeq }
			.sortedBy { it.key }
			.map { it.value.event }
			.filter { spaceId == null || it.spaceId == spaceId }
		val page = candidates.take(limit)
		val hasMore = candidates.size > limit
		val nextSeq = page.lastOrNull()?.seq ?: afterSeq
		return json(
			200,
			MeshJson.obj(
				"ok" to MeshJson.bool(true),
				"events" to JsonValue.Arr(page.map { meshEventToJson(it) }),
				"next_seq" to MeshJson.num(nextSeq),
				"has_more" to MeshJson.bool(hasMore),
			),
		)
	}

	private fun ack(body: String, headers: Map<String, String>): MeshRelayTransportResult {
		val nodeId = when (val auth = authenticate("/relay/v2/ack", body, headers)) {
			is AuthOutcome.Ok -> auth.nodeId
			is AuthOutcome.Failure -> return auth.response
		}
		val payload = parseObject(body) ?: return error(400, "invalid_request")
		val origin = (payload.values["origin"] as? JsonValue.Str)?.value
			?: return error(400, "invalid_request")
		if (!nodes.containsKey(origin)) return error(400, "unknown_origin")
		val seq = (payload.values["seq"] as? JsonValue.Num)?.value
			?: return error(400, "invalid_request")
		if (seq < 0) return error(400, "invalid_cursor")
		val key = nodeId to origin
		val current = cursors[key] ?: 0L
		val acked = maxOf(current, seq)
		cursors[key] = acked
		return json(
			200,
			MeshJson.obj(
				"ok" to MeshJson.bool(true),
				"acked_seq" to MeshJson.num(acked),
			),
		)
	}

	private fun resync(body: String, headers: Map<String, String>): MeshRelayTransportResult {
		val nodeId = when (val auth = authenticate("/relay/v2/resync", body, headers)) {
			is AuthOutcome.Ok -> auth.nodeId
			is AuthOutcome.Failure -> return auth.response
		}
		val payload = parseObject(body) ?: return error(400, "invalid_request")
		val cursorObject = payload.values["cursors"] as? JsonValue.Obj
			?: return error(400, "invalid_cursors")
		for ((origin, seqValue) in cursorObject.values) {
			if (!nodes.containsKey(origin)) return error(400, "unknown_origin")
			val seq = (seqValue as? JsonValue.Num)?.value ?: return error(400, "invalid_cursor")
			if (seq < 0) return error(400, "invalid_cursor")
			cursors[nodeId to origin] = seq
		}
		return json(
			200,
			MeshJson.obj(
				"ok" to MeshJson.bool(true),
				"state" to MeshJson.str("synced"),
				"last_sync_at" to MeshJson.str(Instant.ofEpochMilli(clock()).toString()),
			),
		)
	}

	private sealed interface AuthOutcome {
		data class Ok(val nodeId: String) : AuthOutcome
		data class Failure(val response: MeshRelayTransportResult.Response) : AuthOutcome
	}

	private fun authenticate(
		path: String,
		body: String,
		headers: Map<String, String>,
	): AuthOutcome {
		val nodeId = headers["x-fluxer-node-id"].orEmpty()
		val timestamp = headers["x-fluxer-timestamp"].orEmpty()
		val signature = headers["x-fluxer-signature"].orEmpty()
		if (nodeId.isEmpty() || timestamp.isEmpty() || signature.isEmpty()) {
			return AuthOutcome.Failure(error(400, "missing_mesh_headers"))
		}
		val node = nodes[nodeId]
		if (node == null) return AuthOutcome.Failure(error(403, "unknown_node"))
		if (node.status != "active") return AuthOutcome.Failure(error(403, "node_revoked"))
		val timestampMs = timestamp.toLongOrNull()
		if (timestampMs == null || kotlin.math.abs(clock() - timestampMs) > 5 * 60 * 1000L) {
			return AuthOutcome.Failure(error(401, "stale_request"))
		}
		val signingBytes = buildRelayRequestSigningBytes("POST", path, timestamp, body)
		if (!verifyMeshBytes(signingBytes, signature, node.publicKey)) {
			return AuthOutcome.Failure(error(401, "invalid_signature"))
		}
		return AuthOutcome.Ok(nodeId)
	}

	private fun parseValue(body: String): JsonValue? =
		try {
			MeshJson.parse(body)
		} catch (_: JsonParseException) {
			null
		}

	private fun parseObject(body: String): JsonValue.Obj? = parseValue(body) as? JsonValue.Obj

	private fun error(status: Int, code: String): MeshRelayTransportResult.Response =
		json(status, MeshJson.obj("error" to MeshJson.str(code)))

	private fun json(status: Int, payload: JsonValue.Obj): MeshRelayTransportResult.Response =
		MeshRelayTransportResult.Response(status, MeshJson.canonical(payload))
}
