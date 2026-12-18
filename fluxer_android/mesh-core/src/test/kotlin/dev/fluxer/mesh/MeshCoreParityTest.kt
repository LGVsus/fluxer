// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh

import dev.fluxer.mesh.json.JsonValue
import dev.fluxer.mesh.json.MeshJson
import java.nio.file.Files
import java.nio.file.Path
import java.time.Instant

private class Fixture(root: JsonValue.Obj) {
	val root: JsonValue.Obj = root

	fun obj(vararg path: String): JsonValue.Obj {
		var current: JsonValue = root
		for (segment in path) {
			current = (current as JsonValue.Obj).values[segment]
				?: throw AssertionError("Missing fixture field $segment")
		}
		return current as? JsonValue.Obj ?: throw AssertionError("Fixture field is not an object")
	}

	fun str(vararg path: String): String {
		var current: JsonValue = root
		for (segment in path) {
			current = (current as JsonValue.Obj).values[segment]
				?: throw AssertionError("Missing fixture field $segment")
		}
		return (current as? JsonValue.Str)?.value ?: throw AssertionError("Fixture field is not a string")
	}

	fun bytes(vararg path: String): ByteArray = decodeBase64Url(str(*path)) ?: throw AssertionError("Invalid base64url")
}

private fun check(condition: Boolean, message: String) {
	if (!condition) throw AssertionError(message)
}

private inline fun <reified T : Throwable> expectThrows(label: String, block: () -> Unit) {
	try {
		block()
	} catch (error: Throwable) {
		if (error is T) return
		throw AssertionError("$label: expected ${T::class.simpleName}, got ${error::class.simpleName}", error)
	}
	throw AssertionError("$label: expected ${T::class.simpleName}")
}

fun main() {
	val path = Path.of(System.getProperty("mesh.parity.fixture") ?: "mesh-core/src/test/resources/mesh-parity-vector.json")
	val fixture = Fixture(MeshJson.parse(Files.readString(path)) as JsonValue.Obj)
	val edPrivate = importMeshSigningPrivateKey(fixture.str("ed25519PrivateKey"))
	val edPublic = importMeshSigningPublicKey(fixture.str("ed25519PublicKey"))
	val identity = MeshSigningIdentity(
		nodeId = fixture.str("nodeId"),
		publicKey = edPublic,
		privateKey = edPrivate,
	)

	check(exportMeshSigningPublicKey(edPublic) == fixture.str("ed25519PublicKey"), "Ed25519 public export")
	check(exportMeshSigningPrivateKey(edPrivate) == fixture.str("ed25519PrivateKey"), "Ed25519 private export")
	check(deriveMeshNodeId(edPublic) == fixture.str("nodeId"), "Node id derivation")
	check(
		verifyMeshBytes(fixture.bytes("signatureFixture", "bytes"), fixture.str("signatureFixture", "signature"), edPublic),
		"Ed25519 signature verification",
	)
	check(
		signMeshBytes(fixture.bytes("signatureFixture", "bytes"), edPrivate) == fixture.str("signatureFixture", "signature"),
		"Ed25519 signature parity",
	)

	val hchacha = hchacha20(fixture.bytes("hchacha20Fixture", "key"), fixture.bytes("hchacha20Fixture", "nonce"))
	check(encodeBase64Url(hchacha) == fixture.str("hchacha20Fixture", "output"), "HChaCha20 parity")

	val aeadKey = fixture.bytes("aeadFixture", "key")
	val aeadNonce = fixture.bytes("aeadFixture", "nonce")
	val aeadAad = fixture.str("aeadFixture", "aad").toByteArray(Charsets.UTF_8)
	val aeadPlaintext = fixture.str("aeadFixture", "plaintext").toByteArray(Charsets.UTF_8)
	val encrypted = encryptMeshBytes(aeadKey, aeadPlaintext, aeadAad, aeadNonce)
	check(encrypted.nonce == fixture.str("aeadFixture", "nonceOut"), "AEAD nonce parity")
	check(encrypted.ciphertext == fixture.str("aeadFixture", "ciphertext"), "AEAD ciphertext parity")
	check(
		decryptMeshBytes(aeadKey, encrypted.nonce, encrypted.ciphertext, aeadAad).contentEquals(aeadPlaintext),
		"AEAD round trip",
	)
	val tampered = decodeBase64Url(encrypted.ciphertext)!!.also { it[it.lastIndex] = (it.last().toInt() xor 1).toByte() }
	expectThrows<MeshCryptoException>("AEAD tamper rejection") {
		decryptMeshBytes(aeadKey, encrypted.nonce, encodeBase64Url(tampered), aeadAad)
	}

	val groupKey = fixture.bytes("groupKeyFixture", "groupKey")
	check(deriveMeshGroupKeyId(groupKey) == fixture.str("groupKeyFixture", "keyId"), "Group key id parity")

	val recipientPrivate = importMeshEncryptionPrivateKey(fixture.str("wrapFixture", "recipientPrivateKey"))
	val recipientPublic = importMeshEncryptionPublicKey(fixture.str("wrapFixture", "recipientPublicKey"))
	check(exportMeshEncryptionPrivateKey(recipientPrivate) == fixture.str("wrapFixture", "recipientPrivateKey"), "X25519 private export")
	check(exportMeshEncryptionPublicKey(recipientPublic) == fixture.str("wrapFixture", "recipientPublicKey"), "X25519 public export")
	check(
		exportMeshEncryptionPublicKey(deriveMeshEncryptionPublicKey(recipientPrivate)) == fixture.str("wrapFixture", "recipientPublicKey"),
		"X25519 public derivation",
	)
	val envelope = MeshGroupKeyEnvelope(
		ephemeralPublicKey = fixture.str("wrapFixture", "envelope", "ephemeral_public_key"),
		nonce = fixture.str("wrapFixture", "envelope", "nonce"),
		ciphertext = fixture.str("wrapFixture", "envelope", "ciphertext"),
		alg = fixture.str("wrapFixture", "envelope", "alg"),
	)
	val unwrapped = unwrapMeshGroupKey(
		envelope,
		recipientPrivate,
		fixture.str("wrapFixture", "aad").toByteArray(Charsets.UTF_8),
	)
	check(unwrapped.contentEquals(groupKey), "Group key unwrap parity")
	val wrapped = wrapMeshGroupKey(
		groupKey,
		recipientPublic,
		fixture.str("wrapFixture", "aad").toByteArray(Charsets.UTF_8),
	)
	check(
		unwrapMeshGroupKey(wrapped, recipientPrivate, fixture.str("wrapFixture", "aad").toByteArray(Charsets.UTF_8))
			.contentEquals(groupKey),
		"Group key wrap round trip",
	)

	val eventJson = fixture.obj("eventFixture", "event")
	val content = fixture.obj("eventFixture", "content")
	val event = createMeshEvent(
		eventId = fixture.str("eventFixture", "eventId"),
		origin = identity.nodeId,
		seq = 1,
		spaceId = fixture.str("eventFixture", "spaceId"),
		epoch = 0,
		occurredAt = fixture.str("eventFixture", "occurredAt"),
		content = content,
		groupKey = groupKey,
		nonce = fixture.bytes("eventFixture", "nonce"),
		sign = { bytes -> signMeshBytes(bytes, edPrivate) },
	)
	check(MeshJson.canonical(meshEventToJson(event)) == fixture.str("eventFixture", "wireJson"), "Event wire parity")
	check(String(meshEventSigningBytes(event), Charsets.UTF_8) == fixture.str("eventFixture", "signingBytes"), "Event signing bytes parity")
	check(meshEventHash(event) == fixture.str("eventFixture", "hash"), "Event hash parity")
	check(event.signature == (eventJson.values["signature"] as JsonValue.Str).value, "Event signature parity")
	check(
		buildMeshEventAad(
			eventId = event.eventId,
			origin = event.origin,
			seq = event.seq,
			spaceId = event.spaceId,
			epoch = event.epoch,
			keyId = event.cipher.keyId,
		) == fixture.str("eventFixture", "aad"),
		"Event AAD parity",
	)

	val verified = verifyMeshEvent(
		eventJson,
		edPublic,
		nowMs = Instant.parse(fixture.str("eventFixture", "occurredAt")).toEpochMilli(),
	)
	check(verified is MeshEventVerification.Verified, "Event verification: ${(verified as? MeshEventVerification.Failed)?.reason}")
	val replay = verifyMeshEvent(
		eventJson,
		edPublic,
		nowMs = Instant.parse(fixture.str("eventFixture", "occurredAt")).toEpochMilli(),
		lastSeq = 1,
	)
	check((replay as? MeshEventVerification.Failed)?.reason == "replayed_seq", "Event replay rejection")
	val skewed = verifyMeshEvent(
		eventJson,
		edPublic,
		nowMs = Instant.parse(fixture.str("eventFixture", "occurredAt")).toEpochMilli() + DEFAULT_MESH_CLOCK_SKEW_MS + 1,
	)
	check((skewed as? MeshEventVerification.Failed)?.reason == "clock_skew", "Event clock skew rejection")
	val tamperedEvent = meshEventToJson(event.copy(signature = "ed25519:AA"))
	val badSignature = verifyMeshEvent(
		tamperedEvent,
		edPublic,
		nowMs = Instant.parse(fixture.str("eventFixture", "occurredAt")).toEpochMilli(),
	)
	check((badSignature as? MeshEventVerification.Failed)?.reason == "invalid_signature", "Event signature rejection")

	val decrypted = decryptMeshEventContent(event, groupKey)
	check(MeshJson.canonical(decrypted) == fixture.str("eventFixture", "contentCanonical"), "Event content decryption parity")
	expectThrows<MeshEventException>("seq zero rejection") {
		parseMeshEvent(meshEventToJson(event.copy(seq = 0)))
	}
	expectThrows<MeshEventException>("wrong key rejection") {
		decryptMeshEventContent(event, ByteArray(32) { 0x11 })
	}

	val relayBody = fixture.str("relayFixture", "body")
	val relayTimestamp = fixture.str("relayFixture", "timestamp")
	val relaySigning = buildRelayRequestSigningBytes(
		fixture.str("relayFixture", "method"),
		fixture.str("relayFixture", "path"),
		relayTimestamp,
		relayBody,
	)
	check(String(relaySigning, Charsets.UTF_8) == fixture.str("relayFixture", "signingBytes"), "Relay signing bytes parity")
	val headers = signRelayRequest(
		identity,
		fixture.str("relayFixture", "method"),
		fixture.str("relayFixture", "path"),
		relayBody,
		relayTimestamp.toLong(),
	)
	check(headers.nodeId == identity.nodeId, "Relay header node id")
	check(headers.timestamp == relayTimestamp, "Relay header timestamp")
	check(headers.signature == fixture.str("relayFixture", "signature"), "Relay signature parity")
	check(
		verifyRelayRequestSignature(
			fixture.str("relayFixture", "method"),
			fixture.str("relayFixture", "path"),
			relayTimestamp,
			relayBody,
			headers.signature,
			edPublic,
		),
		"Relay signature verification",
	)

	println("mesh-core parity: all checks passed")
}
