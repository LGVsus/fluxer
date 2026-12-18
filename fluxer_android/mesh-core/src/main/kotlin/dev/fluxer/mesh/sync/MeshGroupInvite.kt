// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.sync

import dev.fluxer.mesh.MESH_PROTOCOL_VERSION
import dev.fluxer.mesh.MeshEventException
import dev.fluxer.mesh.MeshGroupKeyEnvelope
import dev.fluxer.mesh.deriveMeshGroupKeyId
import dev.fluxer.mesh.importMeshSigningPublicKey
import dev.fluxer.mesh.isValidMeshNodeId
import dev.fluxer.mesh.isValidMeshSpaceId
import dev.fluxer.mesh.json.JsonParseException
import dev.fluxer.mesh.json.JsonValue
import dev.fluxer.mesh.json.MeshJson

private const val INVITE_VERSION = 1
private val GROUP_KEY_ID_PATTERN = Regex("^gk_[A-Za-z0-9_-]{8,64}$")

data class MeshGroupInvite(
	val spaceId: String,
	val epoch: Long,
	val keyId: String,
	val senderNodeId: String,
	val senderSigningPublicKey: String,
	val recipientNodeId: String,
	val envelope: MeshGroupKeyEnvelope,
) {
	fun toJson(): JsonValue.Obj =
		MeshJson.obj(
			"v" to MeshJson.num(INVITE_VERSION.toLong()),
			"space_id" to MeshJson.str(spaceId),
			"epoch" to MeshJson.num(epoch),
			"key_id" to MeshJson.str(keyId),
			"sender_node_id" to MeshJson.str(senderNodeId),
			"sender_signing_public_key" to MeshJson.str(senderSigningPublicKey),
			"recipient_node_id" to MeshJson.str(recipientNodeId),
			"envelope" to meshGroupKeyEnvelopeToJson(envelope),
		)
}

fun meshGroupKeyWrapAad(spaceId: String, epoch: Long, recipientNodeId: String): ByteArray =
	"fluxer-mesh-group-key-wrap-v1\n$spaceId\n$epoch\n$recipientNodeId".toByteArray(Charsets.UTF_8)

fun parseMeshGroupInvite(text: String): MeshGroupInvite {
	val value = try {
		MeshJson.parse(text)
	} catch (error: JsonParseException) {
		throw MeshEventException("invalid_invite", "Invite is not valid JSON: ${error.message}")
	}
	return parseMeshGroupInvite(value)
}

fun parseMeshGroupInvite(value: JsonValue?): MeshGroupInvite {
	val invite = value as? JsonValue.Obj
		?: throw MeshEventException("invalid_invite", "Invite must be a JSON object")
	val version = (invite.values["v"] as? JsonValue.Num)?.value
	if (version != INVITE_VERSION.toLong()) {
		throw MeshEventException("invalid_invite", "Unsupported invite version")
	}
	val spaceId = (invite.values["space_id"] as? JsonValue.Str)?.value
	if (spaceId == null || !isValidMeshSpaceId(spaceId)) {
		throw MeshEventException("invalid_invite", "Invite space_id is invalid")
	}
	val epoch = (invite.values["epoch"] as? JsonValue.Num)?.value
	if (epoch == null || epoch < 0) {
		throw MeshEventException("invalid_invite", "Invite epoch is invalid")
	}
	val keyId = (invite.values["key_id"] as? JsonValue.Str)?.value
	if (keyId == null || !GROUP_KEY_ID_PATTERN.matches(keyId)) {
		throw MeshEventException("invalid_invite", "Invite key_id is invalid")
	}
	val senderNodeId = (invite.values["sender_node_id"] as? JsonValue.Str)?.value
	if (senderNodeId == null || !isValidMeshNodeId(senderNodeId)) {
		throw MeshEventException("invalid_invite", "Invite sender_node_id is invalid")
	}
	val senderSigningPublicKey = (invite.values["sender_signing_public_key"] as? JsonValue.Str)?.value
	if (senderSigningPublicKey == null) {
		throw MeshEventException("invalid_invite", "Invite sender_signing_public_key is missing")
	}
	try {
		importMeshSigningPublicKey(senderSigningPublicKey)
	} catch (_: Exception) {
		throw MeshEventException("invalid_invite", "Invite sender_signing_public_key is invalid")
	}
	val recipientNodeId = (invite.values["recipient_node_id"] as? JsonValue.Str)?.value
	if (recipientNodeId == null || !isValidMeshNodeId(recipientNodeId)) {
		throw MeshEventException("invalid_invite", "Invite recipient_node_id is invalid")
	}
	val envelope = try {
		parseMeshGroupKeyEnvelope(invite.values["envelope"])
	} catch (error: MeshContentException) {
		throw MeshEventException("invalid_invite", error.message ?: "Invite envelope is invalid")
	}
	return MeshGroupInvite(
		spaceId = spaceId,
		epoch = epoch,
		keyId = keyId,
		senderNodeId = senderNodeId,
		senderSigningPublicKey = senderSigningPublicKey,
		recipientNodeId = recipientNodeId,
		envelope = envelope,
	)
}

private fun checkInviteKeyId(groupKey: ByteArray, expectedKeyId: String) {
	val derived = deriveMeshGroupKeyId(groupKey)
	if (derived != expectedKeyId) {
		throw MeshEventException("invalid_invite", "Invite key id does not match the wrapped key")
	}
}

fun validateMeshGroupInviteKey(groupKey: ByteArray, invite: MeshGroupInvite) {
	checkInviteKeyId(groupKey, invite.keyId)
}
