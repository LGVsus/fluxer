// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh

import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.SecureRandom
import java.security.Signature
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

const val MESH_NODE_ID_PREFIX = "node_"
const val MESH_GROUP_KEY_ID_PREFIX = "gk_"
const val MESH_GROUP_KEY_BYTES = 32
const val MESH_AEAD_ALG = "xchacha20poly1305"
const val MESH_AEAD_NONCE_BYTES = 24
const val MESH_AEAD_TAG_BYTES = 16

private val BASE64URL_PATTERN = Regex("^[A-Za-z0-9_-]+={0,2}$")
private val NODE_ID_PATTERN = Regex("^node_[0-9a-f]{32}$")

private val ED25519_SPKI_PREFIX = hexToBytes("302a300506032b6570032100")
private val ED25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b657004220420")
private val ED25519_PKCS8_V2_PREFIX = hexToBytes("3051020101300506032b657004220420")
private val X25519_SPKI_PREFIX = hexToBytes("302a300506032b656e032100")
private val X25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b656e04220420")
private val X25519_PKCS8_V2_PREFIX = hexToBytes("3051020101300506032b656e04220420")
private val GROUP_KEY_WRAP_INFO = "fluxer-mesh-group-key-v1".toByteArray(Charsets.UTF_8)
private val X25519_BASEPOINT = ByteArray(32).also { it[0] = 9 }

class MeshCryptoException(val code: String, message: String) : Exception(message)

data class MeshSigningIdentity(
	val nodeId: String,
	val publicKey: PublicKey,
	val privateKey: PrivateKey,
)

data class MeshEncryptionIdentity(
	val publicKey: PublicKey,
	val privateKey: PrivateKey,
	val publicKeyBase64Url: String,
	val privateKeyBase64Url: String,
)

data class MeshAeadField(val nonce: String, val ciphertext: String)

data class MeshGroupKeyEnvelope(
	val ephemeralPublicKey: String,
	val nonce: String,
	val ciphertext: String,
	val alg: String = MESH_AEAD_ALG,
)

fun sha256Bytes(value: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(value)

fun sha256Hex(value: String): String = sha256Hex(value.toByteArray(Charsets.UTF_8))

fun sha256Hex(value: ByteArray): String = sha256Bytes(value).toHex()

fun sha256Tagged(value: String): String = "sha256:${sha256Hex(value)}"

fun ByteArray.toHex(): String {
	val alphabet = "0123456789abcdef"
	val output = CharArray(size * 2)
	for (index in indices) {
		val byte = this[index].toInt() and 0xff
		output[index * 2] = alphabet[byte ushr 4]
		output[index * 2 + 1] = alphabet[byte and 0x0f]
	}
	return String(output)
}

fun hexToBytes(value: String): ByteArray {
	require(value.length % 2 == 0) { "Hex string must have an even length" }
	return ByteArray(value.length / 2) { index ->
		value.substring(index * 2, index * 2 + 2).toInt(16).toByte()
	}
}

fun encodeBase64Url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

fun decodeBase64Url(value: String): ByteArray? {
	if (!BASE64URL_PATTERN.matches(value)) return null
	return try {
		Base64.getUrlDecoder().decode(value)
	} catch (_: IllegalArgumentException) {
		null
	}
}

private fun stripPrefix(encoded: ByteArray, prefix: ByteArray, label: String): ByteArray {
	if (encoded.size != prefix.size + 32 || prefix.indices.any { encoded[it] != prefix[it] }) {
		throw MeshCryptoException("invalid_key", "$label is not a raw key")
	}
	return encoded.copyOfRange(prefix.size, encoded.size)
}

private fun stripPrivateKeyPrefix(
	encoded: ByteArray,
	v1Prefix: ByteArray,
	v2Prefix: ByteArray,
	label: String,
): ByteArray {
	val prefix = when {
		encoded.size == v1Prefix.size + 32 && v1Prefix.indices.all { encoded[it] == v1Prefix[it] } -> v1Prefix
		encoded.size >= v2Prefix.size + 32 && v2Prefix.indices.all { encoded[it] == v2Prefix[it] } -> v2Prefix
		else -> throw MeshCryptoException("invalid_key", "$label is not a raw key")
	}
	return encoded.copyOfRange(prefix.size, prefix.size + 32)
}

fun deriveMeshNodeId(publicKey: PublicKey): String {
	val raw = decodeBase64Url(exportMeshSigningPublicKey(publicKey))
		?: throw MeshCryptoException("invalid_key", "Invalid Ed25519 public key")
	if (raw.size != 32) throw MeshCryptoException("invalid_key", "Invalid Ed25519 public key")
	return "$MESH_NODE_ID_PREFIX${sha256Hex(raw).take(32)}"
}

fun isValidMeshNodeId(value: String): Boolean = NODE_ID_PATTERN.matches(value)

fun generateMeshSigningIdentity(): MeshSigningIdentity {
	val pair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair()
	val publicKey = pair.public
	return MeshSigningIdentity(
		nodeId = deriveMeshNodeId(publicKey),
		publicKey = publicKey,
		privateKey = pair.private,
	)
}

fun exportMeshSigningPublicKey(publicKey: PublicKey): String =
	encodeBase64Url(stripPrefix(publicKey.encoded, ED25519_SPKI_PREFIX, "Ed25519 public key"))

fun exportMeshSigningPrivateKey(privateKey: PrivateKey): String =
	encodeBase64Url(
		stripPrivateKeyPrefix(
			privateKey.encoded,
			ED25519_PKCS8_PREFIX,
			ED25519_PKCS8_V2_PREFIX,
			"Ed25519 private key",
		),
	)

fun importMeshSigningPublicKey(value: String): PublicKey {
	val raw = decodeBase64Url(value.trim())
		?: throw MeshCryptoException("invalid_key", "Federation public key must be 32 bytes base64url")
	if (raw.size != 32) throw MeshCryptoException("invalid_key", "Federation public key must be 32 bytes base64url")
	return KeyFactory.getInstance("Ed25519").generatePublic(X509EncodedKeySpec(ED25519_SPKI_PREFIX + raw))
}

fun importMeshSigningPrivateKey(value: String): PrivateKey {
	val raw = decodeBase64Url(value.trim())
		?: throw MeshCryptoException("invalid_key", "Federation private key must be a 32-byte base64url seed")
	if (raw.size != 32) throw MeshCryptoException("invalid_key", "Federation private key must be a 32-byte base64url seed")
	return KeyFactory.getInstance("Ed25519").generatePrivate(PKCS8EncodedKeySpec(ED25519_PKCS8_PREFIX + raw))
}

fun signMeshBytes(bytes: ByteArray, privateKey: PrivateKey): String {
	val signer = Signature.getInstance("Ed25519")
	signer.initSign(privateKey)
	signer.update(bytes)
	return "ed25519:${encodeBase64Url(signer.sign())}"
}

fun verifyMeshBytes(bytes: ByteArray, signature: String, publicKey: PublicKey): Boolean {
	try {
		if (!signature.startsWith("ed25519:")) return false
		val raw = decodeBase64Url(signature.removePrefix("ed25519:")) ?: return false
		if (raw.size != 64) return false
		val verifier = Signature.getInstance("Ed25519")
		verifier.initVerify(publicKey)
		verifier.update(bytes)
		return verifier.verify(raw)
	} catch (_: Exception) {
		return false
	}
}

fun generateMeshEncryptionIdentity(): MeshEncryptionIdentity {
	val pair = KeyPairGenerator.getInstance("X25519").generateKeyPair()
	return MeshEncryptionIdentity(
		publicKey = pair.public,
		privateKey = pair.private,
		publicKeyBase64Url = exportMeshEncryptionPublicKey(pair.public),
		privateKeyBase64Url = exportMeshEncryptionPrivateKey(pair.private),
	)
}

fun exportMeshEncryptionPublicKey(publicKey: PublicKey): String =
	encodeBase64Url(stripPrefix(publicKey.encoded, X25519_SPKI_PREFIX, "X25519 public key"))

fun exportMeshEncryptionPrivateKey(privateKey: PrivateKey): String =
	encodeBase64Url(
		stripPrivateKeyPrefix(
			privateKey.encoded,
			X25519_PKCS8_PREFIX,
			X25519_PKCS8_V2_PREFIX,
			"X25519 private key",
		),
	)

fun importMeshEncryptionPublicKey(value: String): PublicKey {
	val raw = decodeBase64Url(value.trim())
		?: throw MeshCryptoException("invalid_base64url", "X25519 public key must be 32 bytes base64url")
	if (raw.size != 32) throw MeshCryptoException("invalid_base64url", "X25519 public key must be 32 bytes base64url")
	return KeyFactory.getInstance("X25519").generatePublic(X509EncodedKeySpec(X25519_SPKI_PREFIX + raw))
}

fun importMeshEncryptionPrivateKey(value: String): PrivateKey {
	val raw = decodeBase64Url(value.trim())
		?: throw MeshCryptoException("invalid_base64url", "X25519 private key must be 32 bytes base64url")
	if (raw.size != 32) throw MeshCryptoException("invalid_base64url", "X25519 private key must be 32 bytes base64url")
	return KeyFactory.getInstance("X25519").generatePrivate(PKCS8EncodedKeySpec(X25519_PKCS8_PREFIX + raw))
}

fun deriveMeshEncryptionPublicKey(privateKey: PrivateKey): PublicKey {
	val basepoint = importMeshEncryptionPublicKey(encodeBase64Url(X25519_BASEPOINT))
	val agreement = KeyAgreement.getInstance("XDH")
	agreement.init(privateKey)
	agreement.doPhase(basepoint, true)
	return importMeshEncryptionPublicKey(encodeBase64Url(agreement.generateSecret()))
}

private fun diffieHellman(privateKey: PrivateKey, publicKey: PublicKey): ByteArray {
	val agreement = KeyAgreement.getInstance("XDH")
	agreement.init(privateKey)
	agreement.doPhase(publicKey, true)
	return agreement.generateSecret()
}

private fun rotl32(value: Int, shift: Int): Int = (value shl shift) or (value ushr (32 - shift))

private fun readUInt32LE(bytes: ByteArray, offset: Int): Int =
	(bytes[offset].toInt() and 0xff) or
		((bytes[offset + 1].toInt() and 0xff) shl 8) or
		((bytes[offset + 2].toInt() and 0xff) shl 16) or
		((bytes[offset + 3].toInt() and 0xff) shl 24)

private fun writeUInt32LE(bytes: ByteArray, offset: Int, value: Int) {
	bytes[offset] = (value and 0xff).toByte()
	bytes[offset + 1] = ((value ushr 8) and 0xff).toByte()
	bytes[offset + 2] = ((value ushr 16) and 0xff).toByte()
	bytes[offset + 3] = ((value ushr 24) and 0xff).toByte()
}

private fun quarterRound(state: IntArray, a: Int, b: Int, c: Int, d: Int) {
	state[a] += state[b]
	state[d] = rotl32(state[d] xor state[a], 16)
	state[c] += state[d]
	state[b] = rotl32(state[b] xor state[c], 12)
	state[a] += state[b]
	state[d] = rotl32(state[d] xor state[a], 8)
	state[c] += state[d]
	state[b] = rotl32(state[b] xor state[c], 7)
}

fun hchacha20(key: ByteArray, nonce16: ByteArray): ByteArray {
	if (key.size != 32) throw MeshCryptoException("invalid_key", "HChaCha20 key must be 32 bytes")
	if (nonce16.size != 16) throw MeshCryptoException("invalid_nonce", "HChaCha20 nonce must be 16 bytes")
	val state = IntArray(16)
	state[0] = 0x61707865
	state[1] = 0x3320646e
	state[2] = 0x79622d32
	state[3] = 0x6b206574
	for (index in 0 until 8) state[4 + index] = readUInt32LE(key, index * 4)
	for (index in 0 until 4) state[12 + index] = readUInt32LE(nonce16, index * 4)
	repeat(10) {
		quarterRound(state, 0, 4, 8, 12)
		quarterRound(state, 1, 5, 9, 13)
		quarterRound(state, 2, 6, 10, 14)
		quarterRound(state, 3, 7, 11, 15)
		quarterRound(state, 0, 5, 10, 15)
		quarterRound(state, 1, 6, 11, 12)
		quarterRound(state, 2, 7, 8, 13)
		quarterRound(state, 3, 4, 9, 14)
	}
	val output = ByteArray(32)
	for (index in 0 until 4) writeUInt32LE(output, index * 4, state[index])
	for (index in 0 until 4) writeUInt32LE(output, (4 + index) * 4, state[12 + index])
	return output
}

private fun deriveXChaChaSubkey(key: ByteArray, nonce: ByteArray): Pair<ByteArray, ByteArray> {
	val subkey = hchacha20(key, nonce.copyOfRange(0, 16))
	val nonce12 = ByteArray(12)
	nonce.copyInto(nonce12, destinationOffset = 4, startIndex = 16, endIndex = 24)
	return subkey to nonce12
}

private fun normalizeNonce(nonce: String?): ByteArray {
	if (nonce == null) return ByteArray(MESH_AEAD_NONCE_BYTES).also { SecureRandom().nextBytes(it) }
	val decoded = decodeBase64Url(nonce) ?: throw MeshCryptoException("invalid_nonce", "Mesh AEAD nonce must be base64url")
	if (decoded.size != MESH_AEAD_NONCE_BYTES) {
		throw MeshCryptoException("invalid_nonce", "XChaCha20-Poly1305 nonce must be 24 bytes")
	}
	return decoded
}

fun encryptMeshBytes(
	key: ByteArray,
	plaintext: ByteArray,
	aad: ByteArray? = null,
	nonce: ByteArray? = null,
): MeshAeadField {
	if (key.size != MESH_GROUP_KEY_BYTES) throw MeshCryptoException("invalid_key", "Mesh AEAD key must be 32 bytes")
	val nonceBytes = nonce ?: ByteArray(MESH_AEAD_NONCE_BYTES).also { SecureRandom().nextBytes(it) }
	if (nonceBytes.size != MESH_AEAD_NONCE_BYTES) {
		throw MeshCryptoException("invalid_nonce", "XChaCha20-Poly1305 nonce must be 24 bytes")
	}
	val (subkey, nonce12) = deriveXChaChaSubkey(key, nonceBytes)
	val cipher = Cipher.getInstance("ChaCha20-Poly1305")
	cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(subkey, "ChaCha20"), IvParameterSpec(nonce12))
	if (aad != null) cipher.updateAAD(aad)
	val ciphertext = cipher.doFinal(plaintext)
	return MeshAeadField(encodeBase64Url(nonceBytes), encodeBase64Url(ciphertext))
}

fun decryptMeshBytes(key: ByteArray, nonce: String, ciphertext: String, aad: ByteArray? = null): ByteArray {
	if (key.size != MESH_GROUP_KEY_BYTES) throw MeshCryptoException("invalid_key", "Mesh AEAD key must be 32 bytes")
	val nonceBytes = normalizeNonce(nonce)
	val ciphertextBytes = decodeBase64Url(ciphertext)
		?: throw MeshCryptoException("invalid_ciphertext", "Mesh AEAD ciphertext must be base64url")
	if (ciphertextBytes.size < MESH_AEAD_TAG_BYTES) {
		throw MeshCryptoException("invalid_ciphertext", "Mesh AEAD ciphertext is too short")
	}
	val (subkey, nonce12) = deriveXChaChaSubkey(key, nonceBytes)
	try {
		val cipher = Cipher.getInstance("ChaCha20-Poly1305")
		cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(subkey, "ChaCha20"), IvParameterSpec(nonce12))
		if (aad != null) cipher.updateAAD(aad)
		return cipher.doFinal(ciphertextBytes)
	} catch (_: Exception) {
		throw MeshCryptoException("decryption_failed", "Mesh AEAD authentication failed")
	}
}

fun generateMeshGroupKey(): ByteArray = ByteArray(MESH_GROUP_KEY_BYTES).also { SecureRandom().nextBytes(it) }

fun deriveMeshGroupKeyId(groupKey: ByteArray): String {
	if (groupKey.size != MESH_GROUP_KEY_BYTES) throw MeshCryptoException("invalid_key", "Mesh group key must be 32 bytes")
	return "$MESH_GROUP_KEY_ID_PREFIX${sha256Hex(groupKey).take(32)}"
}

private fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
	val hmac = Mac.getInstance("HmacSHA256")
	val saltKey = if (salt.isEmpty()) ByteArray(32) else salt
	hmac.init(SecretKeySpec(saltKey, "HmacSHA256"))
	val prk = hmac.doFinal(ikm)
	val output = ByteArray(length)
	var previous = ByteArray(0)
	var offset = 0
	var counter = 1
	while (offset < length) {
		hmac.init(SecretKeySpec(prk, "HmacSHA256"))
		if (previous.isNotEmpty()) hmac.update(previous)
		hmac.update(info)
		hmac.update(counter.toByte())
		previous = hmac.doFinal()
		val copy = minOf(previous.size, length - offset)
		previous.copyInto(output, offset, 0, copy)
		offset += copy
		counter += 1
	}
	return output
}

private fun deriveGroupKeyWrapKey(sharedSecret: ByteArray, ephemeralPublicRaw: ByteArray, recipientPublicRaw: ByteArray): ByteArray =
	hkdfSha256(sharedSecret, ephemeralPublicRaw + recipientPublicRaw, GROUP_KEY_WRAP_INFO, MESH_GROUP_KEY_BYTES)

fun wrapMeshGroupKey(groupKey: ByteArray, recipientPublicKey: PublicKey, aad: ByteArray? = null): MeshGroupKeyEnvelope {
	if (groupKey.size != MESH_GROUP_KEY_BYTES) throw MeshCryptoException("invalid_key", "Mesh group key must be 32 bytes")
	val ephemeral = KeyPairGenerator.getInstance("X25519").generateKeyPair()
	val ephemeralPublicRaw = decodeBase64Url(exportMeshEncryptionPublicKey(ephemeral.public))!!
	val recipientPublicRaw = decodeBase64Url(exportMeshEncryptionPublicKey(recipientPublicKey))!!
	val shared = diffieHellman(ephemeral.private, recipientPublicKey)
	val wrapKey = deriveGroupKeyWrapKey(shared, ephemeralPublicRaw, recipientPublicRaw)
	val encrypted = encryptMeshBytes(wrapKey, groupKey, aad)
	wrapKey.fill(0)
	shared.fill(0)
	return MeshGroupKeyEnvelope(
		ephemeralPublicKey = encodeBase64Url(ephemeralPublicRaw),
		nonce = encrypted.nonce,
		ciphertext = encrypted.ciphertext,
	)
}

fun unwrapMeshGroupKey(envelope: MeshGroupKeyEnvelope, recipientPrivateKey: PrivateKey, aad: ByteArray? = null): ByteArray {
	if (envelope.alg != MESH_AEAD_ALG) {
		throw MeshCryptoException("invalid_ciphertext", "Unsupported group key envelope algorithm")
	}
	val ephemeralPublic = importMeshEncryptionPublicKey(envelope.ephemeralPublicKey)
	val ephemeralPublicRaw = decodeBase64Url(exportMeshEncryptionPublicKey(ephemeralPublic))!!
	val recipientPublicRaw = decodeBase64Url(exportMeshEncryptionPublicKey(deriveMeshEncryptionPublicKey(recipientPrivateKey)))!!
	val shared = diffieHellman(recipientPrivateKey, ephemeralPublic)
	val wrapKey = deriveGroupKeyWrapKey(shared, ephemeralPublicRaw, recipientPublicRaw)
	try {
		val groupKey = decryptMeshBytes(wrapKey, envelope.nonce, envelope.ciphertext, aad)
		if (groupKey.size != MESH_GROUP_KEY_BYTES) {
			throw MeshCryptoException("invalid_key", "Unwrapped group key must be 32 bytes")
		}
		return groupKey
	} finally {
		wrapKey.fill(0)
		shared.fill(0)
	}
}
