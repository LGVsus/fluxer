// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh

import java.security.PublicKey

data class RelaySignedHeaders(
	val nodeId: String,
	val timestamp: String,
	val signature: String,
)

fun buildRelayRequestSigningBytes(method: String, path: String, timestamp: String, body: String): ByteArray {
	val bodyHash = sha256Hex(body)
	return "${method.uppercase()}\n$path\n$timestamp\n$bodyHash".toByteArray(Charsets.UTF_8)
}

fun signRelayRequest(
	identity: MeshSigningIdentity,
	method: String,
	path: String,
	body: String,
	timestampMs: Long = System.currentTimeMillis(),
): RelaySignedHeaders {
	val timestamp = timestampMs.toString()
	return RelaySignedHeaders(
		nodeId = identity.nodeId,
		timestamp = timestamp,
		signature = signMeshBytes(
			buildRelayRequestSigningBytes(method, path, timestamp, body),
			identity.privateKey,
		),
	)
}

fun verifyRelayRequestSignature(
	method: String,
	path: String,
	timestamp: String,
	body: String,
	signature: String,
	publicKey: PublicKey,
): Boolean = verifyMeshBytes(
	buildRelayRequestSigningBytes(method, path, timestamp, body),
	signature,
	publicKey,
)
