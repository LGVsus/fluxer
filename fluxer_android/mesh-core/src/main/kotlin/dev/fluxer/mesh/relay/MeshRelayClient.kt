// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.relay

import dev.fluxer.mesh.MeshSigningIdentity
import dev.fluxer.mesh.SignedMeshEvent
import dev.fluxer.mesh.exportMeshSigningPublicKey
import dev.fluxer.mesh.json.JsonParseException
import dev.fluxer.mesh.json.JsonValue
import dev.fluxer.mesh.json.MeshJson
import dev.fluxer.mesh.meshEventToJson
import dev.fluxer.mesh.parseMeshEvent
import dev.fluxer.mesh.signRelayRequest

sealed interface MeshRelayTransportResult {
	data class Response(val status: Int, val body: String) : MeshRelayTransportResult
	data class Failure(val message: String, val cause: Throwable? = null) : MeshRelayTransportResult
}

fun interface MeshRelayTransport {
	fun post(path: String, body: String, headers: Map<String, String>): MeshRelayTransportResult
}

sealed interface MeshRelayError {
	val message: String

	data class Rejected(val status: Int, val code: String) : MeshRelayError {
		override val message: String = "$code (HTTP $status)"
	}

	data class Unavailable(override val message: String) : MeshRelayError
}

sealed interface MeshRelayResult<out T> {
	data class Ok<T>(val value: T) : MeshRelayResult<T>
	data class Failed(val error: MeshRelayError) : MeshRelayResult<Nothing>
}

data class MeshPushResult(val duplicate: Boolean)

data class MeshPullPage(
	val events: List<SignedMeshEvent>,
	val nextSeq: Long,
	val hasMore: Boolean,
)

data class MeshAckResult(val ackedSeq: Long)

data class MeshResyncResult(val lastSyncAt: String?)

data class MeshRegistration(
	val nodeId: String,
	val status: String,
	val created: Boolean,
)

class MeshRelayClient(
	private val identity: MeshSigningIdentity,
	private val transport: MeshRelayTransport,
	private val clock: () -> Long = { System.currentTimeMillis() },
) {
	fun register(registrationSecret: String): MeshRelayResult<MeshRegistration> {
		val body = MeshJson.canonical(
			MeshJson.obj(
				"node_id" to MeshJson.str(identity.nodeId),
				"public_key" to MeshJson.str(exportMeshSigningPublicKey(identity.publicKey)),
			),
		)
		val response = send(
			path = "/relay/v2/nodes",
			body = body,
			headers = mapOf(
				"content-type" to "application/json",
				"x-fluxer-registration-secret" to registrationSecret,
			),
		)
		return execute(response) { payload ->
			MeshRegistration(
				nodeId = requiredString(payload, "node_id"),
				status = requiredString(payload, "status"),
				created = requiredBool(payload, "created"),
			)
		}
	}

	fun pushEvent(event: SignedMeshEvent): MeshRelayResult<MeshPushResult> {
		val body = MeshJson.canonical(meshEventToJson(event))
		val response = signedPost("/relay/v2/events", body)
		return execute(response) { payload ->
			if (!requiredBool(payload, "ok")) throw JsonParseException("Relay did not acknowledge event")
			MeshPushResult(duplicate = optionalBool(payload, "duplicate") ?: false)
		}
	}

	fun pullEvents(
		origin: String,
		afterSeq: Long,
		limit: Int? = null,
		spaceId: String? = null,
	): MeshRelayResult<MeshPullPage> {
		if (afterSeq < 0) throw IllegalArgumentException("afterSeq must be non-negative")
		if (limit != null && limit <= 0) throw IllegalArgumentException("limit must be positive")
		val fields = mutableListOf<Pair<String, JsonValue>>(
			"origin" to MeshJson.str(origin),
			"after_seq" to MeshJson.num(afterSeq),
		)
		if (limit != null) fields += "limit" to MeshJson.num(limit.toLong())
		if (spaceId != null) fields += "space_id" to MeshJson.str(spaceId)
		val body = MeshJson.canonical(MeshJson.obj(*fields.toTypedArray()))
		val response = signedPost("/relay/v2/pull", body)
		return execute(response) { payload ->
			if (!requiredBool(payload, "ok")) throw JsonParseException("Relay pull failed")
			val rawEvents = requiredArray(payload, "events")
			val events = rawEvents.values.map { parseMeshEvent(it) }
			MeshPullPage(
				events = events,
				nextSeq = requiredLong(payload, "next_seq"),
				hasMore = requiredBool(payload, "has_more"),
			)
		}
	}

	fun ack(origin: String, seq: Long): MeshRelayResult<MeshAckResult> {
		if (seq < 0) throw IllegalArgumentException("seq must be non-negative")
		val body = MeshJson.canonical(
			MeshJson.obj(
				"origin" to MeshJson.str(origin),
				"seq" to MeshJson.num(seq),
			),
		)
		val response = signedPost("/relay/v2/ack", body)
		return execute(response) { payload ->
			if (!requiredBool(payload, "ok")) throw JsonParseException("Relay ack failed")
			MeshAckResult(ackedSeq = requiredLong(payload, "acked_seq"))
		}
	}

	fun resync(cursors: Map<String, Long>): MeshRelayResult<MeshResyncResult> {
		val cursorObject = MeshJson.obj(
			*cursors.entries.map { (origin, seq) ->
				require(seq >= 0) { "Cursor must be non-negative" }
				origin to MeshJson.num(seq)
			}.toTypedArray(),
		)
		val body = MeshJson.canonical(MeshJson.obj("cursors" to cursorObject))
		val response = signedPost("/relay/v2/resync", body)
		return execute(response) { payload ->
			if (!requiredBool(payload, "ok")) throw JsonParseException("Relay resync failed")
			MeshResyncResult(lastSyncAt = optionalString(payload, "last_sync_at"))
		}
	}

	private fun signedPost(path: String, body: String): MeshRelayTransportResult {
		val signed = signRelayRequest(
			identity = identity,
			method = "POST",
			path = path,
			body = body,
			timestampMs = clock(),
		)
		return send(
			path = path,
			body = body,
			headers = mapOf(
				"content-type" to "application/json",
				"x-fluxer-node-id" to signed.nodeId,
				"x-fluxer-timestamp" to signed.timestamp,
				"x-fluxer-signature" to signed.signature,
			),
		)
	}

	private fun send(path: String, body: String, headers: Map<String, String>): MeshRelayTransportResult =
		try {
			transport.post(path, body, headers)
		} catch (error: Exception) {
			MeshRelayTransportResult.Failure(error.message ?: error.javaClass.simpleName, error)
		}

	private fun <T> execute(
		response: MeshRelayTransportResult,
		parse: (JsonValue.Obj) -> T,
	): MeshRelayResult<T> {
		when (response) {
			is MeshRelayTransportResult.Failure ->
				return MeshRelayResult.Failed(MeshRelayError.Unavailable(response.message))
			is MeshRelayTransportResult.Response -> {
				if (response.status !in 200..299) {
					return MeshRelayResult.Failed(relayError(response.status, response.body))
				}
				return try {
					val parsed = MeshJson.parse(response.body) as? JsonValue.Obj
						?: throw JsonParseException("Relay response must be a JSON object")
					MeshRelayResult.Ok(parse(parsed))
				} catch (error: Exception) {
					MeshRelayResult.Failed(
						MeshRelayError.Unavailable("invalid_relay_response: ${error.message ?: error.javaClass.simpleName}"),
					)
				}
			}
		}
	}

	private fun relayError(status: Int, body: String): MeshRelayError {
		val code = try {
			val parsed = MeshJson.parse(body) as? JsonValue.Obj
			(parsed?.values?.get("error") as? JsonValue.Str)?.value
		} catch (_: Exception) {
			null
		} ?: "http_$status"
		return if (status >= 500) {
			MeshRelayError.Unavailable("$code (HTTP $status)")
		} else {
			MeshRelayError.Rejected(status, code)
		}
	}
}

private fun requiredString(payload: JsonValue.Obj, key: String): String =
	(payload.values[key] as? JsonValue.Str)?.value
		?: throw JsonParseException("Relay response field $key must be a string")

private fun optionalString(payload: JsonValue.Obj, key: String): String? =
	when (val value = payload.values[key]) {
		null, JsonValue.Null -> null
		is JsonValue.Str -> value.value
		else -> throw JsonParseException("Relay response field $key must be a string")
	}

private fun requiredBool(payload: JsonValue.Obj, key: String): Boolean =
	(payload.values[key] as? JsonValue.Bool)?.value
		?: throw JsonParseException("Relay response field $key must be a boolean")

private fun optionalBool(payload: JsonValue.Obj, key: String): Boolean? =
	when (val value = payload.values[key]) {
		null -> null
		is JsonValue.Bool -> value.value
		else -> throw JsonParseException("Relay response field $key must be a boolean")
	}

private fun requiredLong(payload: JsonValue.Obj, key: String): Long =
	(payload.values[key] as? JsonValue.Num)?.value
		?: throw JsonParseException("Relay response field $key must be an integer")

private fun requiredArray(payload: JsonValue.Obj, key: String): JsonValue.Arr =
	payload.values[key] as? JsonValue.Arr
		?: throw JsonParseException("Relay response field $key must be an array")
