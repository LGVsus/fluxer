// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh

import dev.fluxer.mesh.json.JsonValue
import dev.fluxer.mesh.json.MeshJson
import dev.fluxer.mesh.json.JsonParseException
import java.security.PrivateKey
import java.security.PublicKey
import java.security.SecureRandom
import java.time.Instant

const val MESH_PROTOCOL_VERSION = 1
const val DEFAULT_MESH_CLOCK_SKEW_MS = 5 * 60 * 1000L

private val EVENT_ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,128}$")
private val SPACE_ID_PATTERN = Regex("^sp_[A-Za-z0-9_-]{16,128}$")
private val GROUP_KEY_ID_PATTERN = Regex("^gk_[A-Za-z0-9_-]{8,64}$")
private val HASH_PATTERN = Regex("^sha256:[0-9a-f]{64}$")
private val TIMESTAMP_PATTERN = Regex("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$")
private val SIGNATURE_PATTERN = Regex("^ed25519:[A-Za-z0-9_-]+={0,2}$")
private val BASE64URL_PATTERN = Regex("^[A-Za-z0-9_-]+={0,2}$")

private val MESH_CONTENT_TYPES = setOf(
	"message.create",
	"message.edit",
	"message.delete",
	"group.invite",
	"group.member.add",
	"group.member.remove",
	"group.key.envelope",
	"group.key.rotate",
	"group.meta.update",
)

data class MeshCipherField(
	val alg: String = MESH_AEAD_ALG,
	val keyId: String,
	val nonce: String,
	val ciphertext: String,
)

data class SignedMeshEvent(
	val v: Int = MESH_PROTOCOL_VERSION,
	val eventId: String,
	val origin: String,
	val seq: Long,
	val spaceId: String,
	val epoch: Long,
	val occurredAt: String,
	val prevHash: String?,
	val cipher: MeshCipherField,
	val signature: String,
)

class MeshEventException(val code: String, message: String) : Exception(message)

sealed interface MeshEventVerification {
	val ok: Boolean

	data class Verified(val event: SignedMeshEvent) : MeshEventVerification {
		override val ok: Boolean = true
	}

	data class Failed(
		val reason: String,
		val detail: String? = null,
		val driftMs: Long? = null,
		val lastSeq: Long? = null,
	) : MeshEventVerification {
		override val ok: Boolean = false
	}
}

private fun isPlainObject(value: JsonValue?): JsonValue.Obj? = value as? JsonValue.Obj

private fun isBase64UrlBytes(value: String, minBytes: Int, maxBytes: Int? = null): Boolean {
	if (!BASE64URL_PATTERN.matches(value)) return false
	val bytes = decodeBase64Url(value) ?: return false
	return bytes.size >= minBytes && (maxBytes == null || bytes.size <= maxBytes)
}

fun isValidMeshSpaceId(value: String): Boolean = SPACE_ID_PATTERN.matches(value)

fun isValidMeshContentType(value: String): Boolean = value in MESH_CONTENT_TYPES

fun createMeshSpaceId(): String = "sp_${encodeBase64Url(randomBytes(16))}"

fun createMeshEventId(): String = "01J${encodeBase64Url(randomBytes(12))}"

private fun randomBytes(size: Int): ByteArray = ByteArray(size).also { SecureRandom().nextBytes(it) }

private fun parseCipher(value: JsonValue?): MeshCipherField {
	val cipher = isPlainObject(value)
		?: throw MeshEventException("invalid_cipher", "cipher must be a JSON object")
	if ((cipher.values["alg"] as? JsonValue.Str)?.value != MESH_AEAD_ALG) {
		throw MeshEventException("invalid_cipher", "cipher.alg must be xchacha20poly1305")
	}
	val keyId = (cipher.values["key_id"] as? JsonValue.Str)?.value
	if (keyId == null || !GROUP_KEY_ID_PATTERN.matches(keyId)) {
		throw MeshEventException("invalid_cipher", "cipher.key_id is invalid")
	}
	val nonce = (cipher.values["nonce"] as? JsonValue.Str)?.value
	if (nonce == null || !isBase64UrlBytes(nonce, MESH_AEAD_NONCE_BYTES, MESH_AEAD_NONCE_BYTES)) {
		throw MeshEventException("invalid_cipher", "cipher.nonce must be 24 bytes base64url")
	}
	val ciphertext = (cipher.values["ciphertext"] as? JsonValue.Str)?.value
	if (ciphertext == null || !isBase64UrlBytes(ciphertext, MESH_AEAD_TAG_BYTES)) {
		throw MeshEventException("invalid_cipher", "cipher.ciphertext must contain an AEAD tag")
	}
	return MeshCipherField(alg = MESH_AEAD_ALG, keyId = keyId, nonce = nonce, ciphertext = ciphertext)
}

fun parseMeshEvent(value: JsonValue?): SignedMeshEvent {
	val event = isPlainObject(value)
		?: throw MeshEventException("invalid_shape", "Mesh event must be a JSON object")
	val version = (event.values["v"] as? JsonValue.Num)?.value
	if (version != MESH_PROTOCOL_VERSION.toLong()) {
		throw MeshEventException("unsupported_version", "Unsupported mesh protocol version: ${version ?: "invalid"}")
	}
	val eventId = (event.values["event_id"] as? JsonValue.Str)?.value
	if (eventId == null || !EVENT_ID_PATTERN.matches(eventId)) {
		throw MeshEventException("invalid_event_id", "event_id must be a ULID-like identifier")
	}
	val origin = (event.values["origin"] as? JsonValue.Str)?.value
	if (origin == null || !isValidMeshNodeId(origin)) {
		throw MeshEventException("invalid_origin", "origin must be a valid mesh node id")
	}
	val seq = (event.values["seq"] as? JsonValue.Num)?.value
	if (seq == null || seq < 1) {
		throw MeshEventException("invalid_seq", "seq must be a positive safe integer")
	}
	val spaceId = (event.values["space_id"] as? JsonValue.Str)?.value
	if (spaceId == null || !isValidMeshSpaceId(spaceId)) {
		throw MeshEventException("invalid_space_id", "space_id must be a valid mesh space id")
	}
	val epoch = (event.values["epoch"] as? JsonValue.Num)?.value
	if (epoch == null || epoch < 0) {
		throw MeshEventException("invalid_epoch", "epoch must be a non-negative safe integer")
	}
	val occurredAt = (event.values["occurred_at"] as? JsonValue.Str)?.value
	if (occurredAt == null || !isValidTimestamp(occurredAt)) {
		throw MeshEventException("invalid_timestamp", "occurred_at must be an ISO-8601 UTC timestamp")
	}
	val prevHashValue = event.values["prev_hash"]
	val prevHash = when (prevHashValue) {
		null, JsonValue.Null -> null
		is JsonValue.Str -> {
			if (!HASH_PATTERN.matches(prevHashValue.value)) {
				throw MeshEventException("invalid_prev_hash", "prev_hash must be null or a sha256 digest")
			}
			prevHashValue.value
		}
		else -> throw MeshEventException("invalid_prev_hash", "prev_hash must be null or a sha256 digest")
	}
	val cipher = parseCipher(event.values["cipher"])
	val signature = (event.values["signature"] as? JsonValue.Str)?.value
	if (signature == null || !SIGNATURE_PATTERN.matches(signature)) {
		throw MeshEventException("invalid_signature", "signature must be an Ed25519 signature")
	}
	return SignedMeshEvent(
		v = MESH_PROTOCOL_VERSION,
		eventId = eventId,
		origin = origin,
		seq = seq,
		spaceId = spaceId,
		epoch = epoch,
		occurredAt = occurredAt,
		prevHash = prevHash,
		cipher = cipher,
		signature = signature,
	)
}

private fun isValidTimestamp(value: String): Boolean {
	if (!TIMESTAMP_PATTERN.matches(value)) return false
	return try {
		Instant.parse(value)
		true
	} catch (_: Exception) {
		false
	}
}

fun meshEventToJson(event: SignedMeshEvent): JsonValue.Obj =
	MeshJson.obj(
		"v" to MeshJson.num(event.v.toLong()),
		"event_id" to MeshJson.str(event.eventId),
		"origin" to MeshJson.str(event.origin),
		"seq" to MeshJson.num(event.seq),
		"space_id" to MeshJson.str(event.spaceId),
		"epoch" to MeshJson.num(event.epoch),
		"occurred_at" to MeshJson.str(event.occurredAt),
		"prev_hash" to (event.prevHash?.let { MeshJson.str(it) } ?: JsonValue.Null),
		"cipher" to
			MeshJson.obj(
				"alg" to MeshJson.str(event.cipher.alg),
				"key_id" to MeshJson.str(event.cipher.keyId),
				"nonce" to MeshJson.str(event.cipher.nonce),
				"ciphertext" to MeshJson.str(event.cipher.ciphertext),
			),
		"signature" to MeshJson.str(event.signature),
	)

private fun unsignedMeshEventToJson(event: SignedMeshEvent): JsonValue.Obj =
	MeshJson.obj(
		"v" to MeshJson.num(event.v.toLong()),
		"event_id" to MeshJson.str(event.eventId),
		"origin" to MeshJson.str(event.origin),
		"seq" to MeshJson.num(event.seq),
		"space_id" to MeshJson.str(event.spaceId),
		"epoch" to MeshJson.num(event.epoch),
		"occurred_at" to MeshJson.str(event.occurredAt),
		"prev_hash" to (event.prevHash?.let { MeshJson.str(it) } ?: JsonValue.Null),
		"cipher" to
			MeshJson.obj(
				"alg" to MeshJson.str(event.cipher.alg),
				"key_id" to MeshJson.str(event.cipher.keyId),
				"nonce" to MeshJson.str(event.cipher.nonce),
				"ciphertext" to MeshJson.str(event.cipher.ciphertext),
			),
	)

fun meshEventSigningBytes(event: SignedMeshEvent): ByteArray =
	MeshJson.canonical(unsignedMeshEventToJson(event)).toByteArray(Charsets.UTF_8)

fun meshEventHash(event: SignedMeshEvent): String =
	sha256Tagged(MeshJson.canonical(meshEventToJson(event)))

fun nextMeshPrevHash(previous: SignedMeshEvent?): String? = previous?.let { meshEventHash(it) }

fun buildMeshEventAad(
	eventId: String,
	origin: String,
	seq: Long,
	spaceId: String,
	epoch: Long,
	keyId: String,
	alg: String = MESH_AEAD_ALG,
): String =
	MeshJson.canonical(
		MeshJson.obj(
			"v" to MeshJson.num(MESH_PROTOCOL_VERSION.toLong()),
			"event_id" to MeshJson.str(eventId),
			"origin" to MeshJson.str(origin),
			"seq" to MeshJson.num(seq),
			"space_id" to MeshJson.str(spaceId),
			"epoch" to MeshJson.num(epoch),
			"cipher" to MeshJson.obj("alg" to MeshJson.str(alg), "key_id" to MeshJson.str(keyId)),
		),
	)

private fun validateContent(value: JsonValue?): JsonValue.Obj {
	val content = isPlainObject(value)
		?: throw MeshEventException("invalid_content", "Mesh event content must be a JSON object")
	val type = (content.values["type"] as? JsonValue.Str)?.value
		?: throw MeshEventException("invalid_content", "Mesh event content type is missing")
	if (!isValidMeshContentType(type)) {
		throw MeshEventException("invalid_content", "Unsupported mesh event content type: $type")
	}
	return content
}

fun createMeshEvent(
	eventId: String,
	origin: String,
	seq: Long,
	spaceId: String,
	epoch: Long,
	occurredAt: String,
	content: JsonValue.Obj,
	groupKey: ByteArray,
	prevHash: String? = null,
	nonce: ByteArray? = null,
	sign: (ByteArray) -> String,
): SignedMeshEvent {
	val validatedContent = validateContent(content)
	val keyId = deriveMeshGroupKeyId(groupKey)
	val aad = buildMeshEventAad(
		eventId = eventId,
		origin = origin,
		seq = seq,
		spaceId = spaceId,
		epoch = epoch,
		keyId = keyId,
	)
	val encrypted = encryptMeshBytes(
		key = groupKey,
		plaintext = MeshJson.canonical(validatedContent).toByteArray(Charsets.UTF_8),
		aad = aad.toByteArray(Charsets.UTF_8),
		nonce = nonce,
	)
	val unsigned = SignedMeshEvent(
		v = MESH_PROTOCOL_VERSION,
		eventId = eventId,
		origin = origin,
		seq = seq,
		spaceId = spaceId,
		epoch = epoch,
		occurredAt = occurredAt,
		prevHash = prevHash,
		cipher = MeshCipherField(
			alg = MESH_AEAD_ALG,
			keyId = keyId,
			nonce = encrypted.nonce,
			ciphertext = encrypted.ciphertext,
		),
		signature = "ed25519:AA",
	)
	val unsignedJson = unsignedMeshEventToJson(unsigned)
	val parsedUnsigned = parseMeshEvent(
		JsonValue.Obj(unsignedJson.values + ("signature" to MeshJson.str("ed25519:AA"))),
	)
	val signature = sign(meshEventSigningBytes(parsedUnsigned))
	return parseMeshEvent(meshEventToJson(parsedUnsigned.copy(signature = signature)))
}

fun verifyMeshEvent(
	value: JsonValue?,
	publicKey: PublicKey,
	nowMs: Long = System.currentTimeMillis(),
	maxClockSkewMs: Long = DEFAULT_MESH_CLOCK_SKEW_MS,
	lastSeq: Long? = null,
): MeshEventVerification {
	val event = try {
		parseMeshEvent(value)
	} catch (error: Exception) {
		return MeshEventVerification.Failed(reason = "invalid_event", detail = error.message)
	}
	val expectedOrigin = try {
		deriveMeshNodeId(publicKey)
	} catch (error: Exception) {
		return MeshEventVerification.Failed(reason = "invalid_signature", detail = error.message)
	}
	if (event.origin != expectedOrigin) return MeshEventVerification.Failed(reason = "origin_mismatch")
	val occurredAtMs = try {
		Instant.parse(event.occurredAt).toEpochMilli()
	} catch (error: Exception) {
		return MeshEventVerification.Failed(reason = "invalid_event", detail = error.message)
	}
	val driftMs = kotlin.math.abs(nowMs - occurredAtMs)
	if (driftMs > maxClockSkewMs) {
		return MeshEventVerification.Failed(reason = "clock_skew", driftMs = driftMs)
	}
	if (lastSeq != null && event.seq <= lastSeq) {
		return MeshEventVerification.Failed(reason = "replayed_seq", lastSeq = lastSeq)
	}
	if (!verifyMeshBytes(meshEventSigningBytes(event), event.signature, publicKey)) {
		return MeshEventVerification.Failed(reason = "invalid_signature")
	}
	return MeshEventVerification.Verified(event)
}

fun decryptMeshEventContent(event: SignedMeshEvent, groupKey: ByteArray): JsonValue.Obj {
	val parsed = parseMeshEvent(meshEventToJson(event))
	val keyId = try {
		deriveMeshGroupKeyId(groupKey)
	} catch (error: MeshCryptoException) {
		throw MeshEventException("invalid_content", error.message ?: "Invalid group key")
	}
	if (parsed.cipher.keyId != keyId) {
		throw MeshEventException("key_id_mismatch", "Mesh event was encrypted with a different group key")
	}
	val aad = buildMeshEventAad(
		eventId = parsed.eventId,
		origin = parsed.origin,
		seq = parsed.seq,
		spaceId = parsed.spaceId,
		epoch = parsed.epoch,
		keyId = keyId,
		alg = parsed.cipher.alg,
	)
	val plaintext = try {
		decryptMeshBytes(groupKey, parsed.cipher.nonce, parsed.cipher.ciphertext, aad.toByteArray(Charsets.UTF_8))
	} catch (error: MeshCryptoException) {
		throw MeshEventException("decryption_failed", error.message ?: "Mesh event decryption failed")
	}
	val content = try {
		MeshJson.parse(plaintext.toString(Charsets.UTF_8))
	} catch (_: JsonParseException) {
		throw MeshEventException("invalid_content", "Decrypted mesh event content is not valid JSON")
	}
	return validateContent(content)
}

fun signMeshEvent(event: SignedMeshEvent, privateKey: PrivateKey): SignedMeshEvent {
	val parsed = parseMeshEvent(meshEventToJson(event))
	return parseMeshEvent(meshEventToJson(parsed.copy(signature = signMeshBytes(meshEventSigningBytes(parsed), privateKey))))
}
