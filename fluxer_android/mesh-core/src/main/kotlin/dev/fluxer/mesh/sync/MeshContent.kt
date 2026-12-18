// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.sync

import dev.fluxer.mesh.MESH_AEAD_ALG
import dev.fluxer.mesh.MESH_AEAD_NONCE_BYTES
import dev.fluxer.mesh.MESH_AEAD_TAG_BYTES
import dev.fluxer.mesh.MeshGroupKeyEnvelope
import dev.fluxer.mesh.decodeBase64Url
import dev.fluxer.mesh.isValidMeshNodeId
import dev.fluxer.mesh.json.JsonValue
import dev.fluxer.mesh.json.MeshJson
import java.time.Instant

class MeshContentException(val code: String, message: String) : Exception(message)

data class MeshAuthor(
	val userId: String,
	val deviceId: String,
)

data class MeshGroupMember(
	val userId: String,
	val deviceId: String,
	val encryptionPublicKey: String,
)

data class MeshGroupMemberRef(
	val userId: String,
	val deviceId: String,
)

data class MeshRecipientKeyEnvelope(
	val recipientNodeId: String,
	val recipientPublicKey: String,
	val envelope: MeshGroupKeyEnvelope,
)

sealed interface MeshContentAction {
	data class MessageCreate(
		val author: MeshAuthor,
		val content: String,
		val createdAt: String,
		val replyTo: String?,
	) : MeshContentAction

	data class MessageEdit(
		val targetEventId: String,
		val author: MeshAuthor,
		val content: String,
		val editedAt: String,
	) : MeshContentAction

	data class MessageDelete(
		val targetEventId: String,
		val author: MeshAuthor,
		val deletedAt: String,
	) : MeshContentAction

	data class GroupMetaUpdate(
		val author: MeshAuthor,
		val adminUserId: String,
		val kind: String,
		val name: String,
		val updatedAt: String,
	) : MeshContentAction

	data class GroupMemberAdd(
		val author: MeshAuthor,
		val member: MeshGroupMember,
		val addedAt: String,
	) : MeshContentAction

	data class GroupInvite(
		val author: MeshAuthor,
		val member: MeshGroupMember,
		val invitedAt: String,
	) : MeshContentAction

	data class GroupMemberRemove(
		val author: MeshAuthor,
		val member: MeshGroupMemberRef,
		val removedAt: String,
	) : MeshContentAction

	data class GroupKeyRotate(
		val author: MeshAuthor,
		val newEpoch: Long,
		val newKeyId: String,
		val envelopes: List<MeshRecipientKeyEnvelope>,
		val rotatedAt: String,
	) : MeshContentAction

	data class GroupKeyEnvelopeAction(
		val author: MeshAuthor,
		val recipientNodeId: String,
		val recipientPublicKey: String,
		val epoch: Long,
		val keyId: String,
		val envelope: MeshGroupKeyEnvelope,
		val createdAt: String,
	) : MeshContentAction

	data class Other(val type: String) : MeshContentAction
}

private val EVENT_ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,128}$")
private val GROUP_KEY_ID_PATTERN = Regex("^gk_[A-Za-z0-9_-]{8,64}$")
private val TIMESTAMP_PATTERN = Regex("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$")
private val GROUP_KINDS = setOf("dm_group", "guild")

private fun parseAuthor(value: JsonValue?): MeshAuthor {
	val author = value as? JsonValue.Obj
		?: throw MeshContentException("invalid_author", "author must be an object")
	val userId = parseUserId(author.values["user_id"], "author.user_id")
	val deviceId = (author.values["device_id"] as? JsonValue.Str)?.value
	if (deviceId == null || !isValidMeshNodeId(deviceId)) {
		throw MeshContentException("invalid_author", "author.device_id is invalid")
	}
	return MeshAuthor(userId = userId, deviceId = deviceId)
}

private fun parseUserId(value: JsonValue?, field: String): String {
	val userId = (value as? JsonValue.Str)?.value
	if (userId == null || userId.isBlank() || userId.length > 128) {
		throw MeshContentException("invalid_user_id", "$field is invalid")
	}
	return userId
}

private fun parseTimestamp(value: JsonValue?, field: String): String {
	val text = (value as? JsonValue.Str)?.value
		?: throw MeshContentException("invalid_timestamp", "$field must be a string")
	if (!TIMESTAMP_PATTERN.matches(text)) {
		throw MeshContentException("invalid_timestamp", "$field must be an ISO-8601 UTC timestamp")
	}
	try {
		Instant.parse(text)
	} catch (_: Exception) {
		throw MeshContentException("invalid_timestamp", "$field must be an ISO-8601 UTC timestamp")
	}
	return text
}

private fun parseTarget(value: JsonValue?): String {
	val target = (value as? JsonValue.Str)?.value
		?: throw MeshContentException("invalid_target", "target_event_id must be a string")
	if (!EVENT_ID_PATTERN.matches(target)) {
		throw MeshContentException("invalid_target", "target_event_id is invalid")
	}
	return target
}

private fun parseMessageContent(value: JsonValue?): String =
	(value as? JsonValue.Str)?.value
		?: throw MeshContentException("invalid_content", "content must be a string")

private fun parseEncryptionPublicKey(value: JsonValue?, field: String): String {
	val text = (value as? JsonValue.Str)?.value
		?: throw MeshContentException("invalid_encryption_key", "$field must be a string")
	val decoded = decodeBase64Url(text)
	if (decoded == null || decoded.size != 32) {
		throw MeshContentException("invalid_encryption_key", "$field must be a 32-byte base64url X25519 key")
	}
	return text
}

private fun parseGroupMember(value: JsonValue?): MeshGroupMember {
	val member = value as? JsonValue.Obj
		?: throw MeshContentException("invalid_member", "member must be an object")
	return MeshGroupMember(
		userId = parseUserId(member.values["user_id"], "member.user_id"),
		deviceId = (member.values["device_id"] as? JsonValue.Str)?.value?.also {
			if (!isValidMeshNodeId(it)) {
				throw MeshContentException("invalid_member", "member.device_id is invalid")
			}
		} ?: throw MeshContentException("invalid_member", "member.device_id is missing"),
		encryptionPublicKey = parseEncryptionPublicKey(
			member.values["encryption_public_key"],
			"member.encryption_public_key",
		),
	)
}

private fun parseGroupMemberRef(value: JsonValue?): MeshGroupMemberRef {
	val member = value as? JsonValue.Obj
		?: throw MeshContentException("invalid_member", "member must be an object")
	val deviceId = (member.values["device_id"] as? JsonValue.Str)?.value
	if (deviceId == null || !isValidMeshNodeId(deviceId)) {
		throw MeshContentException("invalid_member", "member.device_id is invalid")
	}
	return MeshGroupMemberRef(
		userId = parseUserId(member.values["user_id"], "member.user_id"),
		deviceId = deviceId,
	)
}

private fun parseGroupKind(value: JsonValue?): String {
	val kind = (value as? JsonValue.Str)?.value
		?: throw MeshContentException("invalid_group_kind", "kind must be a string")
	if (kind !in GROUP_KINDS) {
		throw MeshContentException("invalid_group_kind", "kind must be dm_group or guild")
	}
	return kind
}

private fun parseGroupName(value: JsonValue?): String {
	val name = (value as? JsonValue.Str)?.value
		?: throw MeshContentException("invalid_group_name", "name must be a string")
	if (name.length > 128) {
		throw MeshContentException("invalid_group_name", "name is too long")
	}
	return name
}

private fun parseBase64UrlBytes(
	value: JsonValue?,
	field: String,
	minBytes: Int,
	exactBytes: Int? = null,
): String {
	val text = (value as? JsonValue.Str)?.value
		?: throw MeshContentException("invalid_cipher", "$field must be a string")
	val decoded = decodeBase64Url(text)
		?: throw MeshContentException("invalid_cipher", "$field must be base64url")
	if (decoded.size < minBytes || (exactBytes != null && decoded.size != exactBytes)) {
		throw MeshContentException("invalid_cipher", "$field has an invalid length")
	}
	return text
}

fun parseMeshGroupKeyEnvelope(value: JsonValue?): MeshGroupKeyEnvelope {
	val envelope = value as? JsonValue.Obj
		?: throw MeshContentException("invalid_envelope", "envelope must be an object")
	val alg = (envelope.values["alg"] as? JsonValue.Str)?.value
	if (alg != MESH_AEAD_ALG) {
		throw MeshContentException("invalid_envelope", "envelope.alg must be $MESH_AEAD_ALG")
	}
	return MeshGroupKeyEnvelope(
		alg = alg,
		ephemeralPublicKey = parseBase64UrlBytes(
			envelope.values["ephemeral_public_key"],
			"envelope.ephemeral_public_key",
			minBytes = 32,
			exactBytes = 32,
		),
		nonce = parseBase64UrlBytes(
			envelope.values["nonce"],
			"envelope.nonce",
			minBytes = MESH_AEAD_NONCE_BYTES,
			exactBytes = MESH_AEAD_NONCE_BYTES,
		),
		ciphertext = parseBase64UrlBytes(
			envelope.values["ciphertext"],
			"envelope.ciphertext",
			minBytes = MESH_AEAD_TAG_BYTES,
		),
	)
}

fun meshGroupKeyEnvelopeToJson(envelope: MeshGroupKeyEnvelope): JsonValue.Obj =
	MeshJson.obj(
		"alg" to MeshJson.str(envelope.alg),
		"ephemeral_public_key" to MeshJson.str(envelope.ephemeralPublicKey),
		"nonce" to MeshJson.str(envelope.nonce),
		"ciphertext" to MeshJson.str(envelope.ciphertext),
	)

private fun parseRecipientKeyEnvelope(value: JsonValue?): MeshRecipientKeyEnvelope {
	val item = value as? JsonValue.Obj
		?: throw MeshContentException("invalid_envelope", "recipient envelope must be an object")
	val recipientNodeId = (item.values["recipient_node_id"] as? JsonValue.Str)?.value
	if (recipientNodeId == null || !isValidMeshNodeId(recipientNodeId)) {
		throw MeshContentException("invalid_envelope", "recipient_node_id is invalid")
	}
	return MeshRecipientKeyEnvelope(
		recipientNodeId = recipientNodeId,
		recipientPublicKey = parseEncryptionPublicKey(
			item.values["recipient_public_key"],
			"recipient_public_key",
		),
		envelope = parseMeshGroupKeyEnvelope(item.values["envelope"]),
	)
}

fun meshContentAuthor(action: MeshContentAction): MeshAuthor? = when (action) {
	is MeshContentAction.MessageCreate -> action.author
	is MeshContentAction.MessageEdit -> action.author
	is MeshContentAction.MessageDelete -> action.author
	is MeshContentAction.GroupMetaUpdate -> action.author
	is MeshContentAction.GroupMemberAdd -> action.author
	is MeshContentAction.GroupInvite -> action.author
	is MeshContentAction.GroupMemberRemove -> action.author
	is MeshContentAction.GroupKeyRotate -> action.author
	is MeshContentAction.GroupKeyEnvelopeAction -> action.author
	is MeshContentAction.Other -> null
}

fun parseMeshContent(content: JsonValue.Obj): MeshContentAction {
	val type = (content.values["type"] as? JsonValue.Str)?.value
		?: throw MeshContentException("invalid_content", "content type is missing")
	return when (type) {
		"message.create" -> {
			val replyToValue = content.values["reply_to"]
			val replyTo = when (replyToValue) {
				null, JsonValue.Null -> null
				is JsonValue.Str -> {
					if (replyToValue.value.isEmpty() || !EVENT_ID_PATTERN.matches(replyToValue.value)) {
						throw MeshContentException("invalid_content", "reply_to must be null or a message event id")
					}
					replyToValue.value
				}
				else -> throw MeshContentException("invalid_content", "reply_to must be null or a string")
			}
			MeshContentAction.MessageCreate(
				author = parseAuthor(content.values["author"]),
				content = parseMessageContent(content.values["content"]),
				createdAt = parseTimestamp(content.values["created_at"], "created_at"),
				replyTo = replyTo,
			)
		}
		"message.edit" -> MeshContentAction.MessageEdit(
			targetEventId = parseTarget(content.values["target_event_id"]),
			author = parseAuthor(content.values["author"]),
			content = parseMessageContent(content.values["content"]),
			editedAt = parseTimestamp(content.values["edited_at"], "edited_at"),
		)
		"message.delete" -> MeshContentAction.MessageDelete(
			targetEventId = parseTarget(content.values["target_event_id"]),
			author = parseAuthor(content.values["author"]),
			deletedAt = parseTimestamp(content.values["deleted_at"], "deleted_at"),
		)
		"group.meta.update" -> MeshContentAction.GroupMetaUpdate(
			author = parseAuthor(content.values["author"]),
			adminUserId = parseUserId(content.values["admin_user_id"], "admin_user_id"),
			kind = parseGroupKind(content.values["kind"]),
			name = parseGroupName(content.values["name"]),
			updatedAt = parseTimestamp(content.values["updated_at"], "updated_at"),
		)
		"group.member.add" -> MeshContentAction.GroupMemberAdd(
			author = parseAuthor(content.values["author"]),
			member = parseGroupMember(content.values["member"]),
			addedAt = parseTimestamp(content.values["added_at"], "added_at"),
		)
		"group.invite" -> MeshContentAction.GroupInvite(
			author = parseAuthor(content.values["author"]),
			member = parseGroupMember(content.values["member"]),
			invitedAt = parseTimestamp(content.values["invited_at"], "invited_at"),
		)
		"group.member.remove" -> MeshContentAction.GroupMemberRemove(
			author = parseAuthor(content.values["author"]),
			member = parseGroupMemberRef(content.values["member"]),
			removedAt = parseTimestamp(content.values["removed_at"], "removed_at"),
		)
		"group.key.rotate" -> {
			val newEpoch = (content.values["new_epoch"] as? JsonValue.Num)?.value
			if (newEpoch == null || newEpoch < 1) {
				throw MeshContentException("invalid_epoch", "new_epoch must be a positive integer")
			}
			val newKeyId = (content.values["new_key_id"] as? JsonValue.Str)?.value
			if (newKeyId == null || !GROUP_KEY_ID_PATTERN.matches(newKeyId)) {
				throw MeshContentException("invalid_key_id", "new_key_id is invalid")
			}
			val envelopeValues = (content.values["envelopes"] as? JsonValue.Arr)?.values
				?: throw MeshContentException("invalid_envelope", "envelopes must be an array")
			val envelopes = envelopeValues.map { parseRecipientKeyEnvelope(it) }
			if (envelopes.isEmpty()) {
				throw MeshContentException("invalid_envelope", "envelopes must not be empty")
			}
			if (envelopes.map { it.recipientNodeId }.toSet().size != envelopes.size) {
				throw MeshContentException("invalid_envelope", "envelopes must target unique recipients")
			}
			MeshContentAction.GroupKeyRotate(
				author = parseAuthor(content.values["author"]),
				newEpoch = newEpoch,
				newKeyId = newKeyId,
				envelopes = envelopes,
				rotatedAt = parseTimestamp(content.values["rotated_at"], "rotated_at"),
			)
		}
		"group.key.envelope" -> {
			val recipientNodeId = (content.values["recipient_node_id"] as? JsonValue.Str)?.value
			if (recipientNodeId == null || !isValidMeshNodeId(recipientNodeId)) {
				throw MeshContentException("invalid_envelope", "recipient_node_id is invalid")
			}
			val epoch = (content.values["key_epoch"] as? JsonValue.Num)?.value
			if (epoch == null || epoch < 0) {
				throw MeshContentException("invalid_epoch", "key_epoch must be non-negative")
			}
			val keyId = (content.values["key_id"] as? JsonValue.Str)?.value
			if (keyId == null || !GROUP_KEY_ID_PATTERN.matches(keyId)) {
				throw MeshContentException("invalid_key_id", "key_id is invalid")
			}
			MeshContentAction.GroupKeyEnvelopeAction(
				author = parseAuthor(content.values["author"]),
				recipientNodeId = recipientNodeId,
				recipientPublicKey = parseEncryptionPublicKey(
					content.values["recipient_public_key"],
					"recipient_public_key",
				),
				epoch = epoch,
				keyId = keyId,
				envelope = parseMeshGroupKeyEnvelope(content.values["envelope"]),
				createdAt = parseTimestamp(content.values["created_at"], "created_at"),
			)
		}
		else -> MeshContentAction.Other(type)
	}
}

fun authorToJson(author: MeshAuthor): JsonValue.Obj =
	MeshJson.obj(
		"user_id" to MeshJson.str(author.userId),
		"device_id" to MeshJson.str(author.deviceId),
	)

fun groupMemberToJson(member: MeshGroupMember): JsonValue.Obj =
	MeshJson.obj(
		"user_id" to MeshJson.str(member.userId),
		"device_id" to MeshJson.str(member.deviceId),
		"encryption_public_key" to MeshJson.str(member.encryptionPublicKey),
	)

fun groupMemberRefToJson(member: MeshGroupMemberRef): JsonValue.Obj =
	MeshJson.obj(
		"user_id" to MeshJson.str(member.userId),
		"device_id" to MeshJson.str(member.deviceId),
	)

fun buildMessageCreateContent(
	author: MeshAuthor,
	content: String,
	createdAt: String,
	replyTo: String? = null,
): JsonValue.Obj =
	MeshJson.obj(
		"type" to MeshJson.str("message.create"),
		"author" to authorToJson(author),
		"content" to MeshJson.str(content),
		"created_at" to MeshJson.str(createdAt),
		"reply_to" to (replyTo?.let { MeshJson.str(it) } ?: JsonValue.Null),
	)

fun buildMessageEditContent(
	targetEventId: String,
	author: MeshAuthor,
	content: String,
	editedAt: String,
): JsonValue.Obj =
	MeshJson.obj(
		"type" to MeshJson.str("message.edit"),
		"target_event_id" to MeshJson.str(targetEventId),
		"author" to authorToJson(author),
		"content" to MeshJson.str(content),
		"edited_at" to MeshJson.str(editedAt),
	)

fun buildMessageDeleteContent(
	targetEventId: String,
	author: MeshAuthor,
	deletedAt: String,
): JsonValue.Obj =
	MeshJson.obj(
		"type" to MeshJson.str("message.delete"),
		"target_event_id" to MeshJson.str(targetEventId),
		"author" to authorToJson(author),
		"deleted_at" to MeshJson.str(deletedAt),
	)

fun buildGroupMetaUpdateContent(
	author: MeshAuthor,
	adminUserId: String,
	kind: String,
	name: String,
	updatedAt: String,
): JsonValue.Obj =
	MeshJson.obj(
		"type" to MeshJson.str("group.meta.update"),
		"author" to authorToJson(author),
		"admin_user_id" to MeshJson.str(adminUserId),
		"kind" to MeshJson.str(kind),
		"name" to MeshJson.str(name),
		"updated_at" to MeshJson.str(updatedAt),
	)

fun buildGroupMemberAddContent(
	author: MeshAuthor,
	member: MeshGroupMember,
	addedAt: String,
): JsonValue.Obj =
	MeshJson.obj(
		"type" to MeshJson.str("group.member.add"),
		"author" to authorToJson(author),
		"member" to groupMemberToJson(member),
		"added_at" to MeshJson.str(addedAt),
	)

fun buildGroupInviteContent(
	author: MeshAuthor,
	member: MeshGroupMember,
	invitedAt: String,
): JsonValue.Obj =
	MeshJson.obj(
		"type" to MeshJson.str("group.invite"),
		"author" to authorToJson(author),
		"member" to groupMemberToJson(member),
		"invited_at" to MeshJson.str(invitedAt),
	)

fun buildGroupMemberRemoveContent(
	author: MeshAuthor,
	member: MeshGroupMemberRef,
	removedAt: String,
): JsonValue.Obj =
	MeshJson.obj(
		"type" to MeshJson.str("group.member.remove"),
		"author" to authorToJson(author),
		"member" to groupMemberRefToJson(member),
		"removed_at" to MeshJson.str(removedAt),
	)

fun buildGroupKeyRotateContent(
	author: MeshAuthor,
	newEpoch: Long,
	newKeyId: String,
	envelopes: List<MeshRecipientKeyEnvelope>,
	rotatedAt: String,
): JsonValue.Obj =
	MeshJson.obj(
		"type" to MeshJson.str("group.key.rotate"),
		"author" to authorToJson(author),
		"new_epoch" to MeshJson.num(newEpoch),
		"new_key_id" to MeshJson.str(newKeyId),
		"envelopes" to JsonValue.Arr(
			envelopes.map { recipient ->
				MeshJson.obj(
					"recipient_node_id" to MeshJson.str(recipient.recipientNodeId),
					"recipient_public_key" to MeshJson.str(recipient.recipientPublicKey),
					"envelope" to meshGroupKeyEnvelopeToJson(recipient.envelope),
				)
			},
		),
		"rotated_at" to MeshJson.str(rotatedAt),
	)

fun buildGroupKeyEnvelopeContent(
	author: MeshAuthor,
	recipientNodeId: String,
	recipientPublicKey: String,
	epoch: Long,
	keyId: String,
	envelope: MeshGroupKeyEnvelope,
	createdAt: String,
): JsonValue.Obj =
	MeshJson.obj(
		"type" to MeshJson.str("group.key.envelope"),
		"author" to authorToJson(author),
		"recipient_node_id" to MeshJson.str(recipientNodeId),
		"recipient_public_key" to MeshJson.str(recipientPublicKey),
		"key_epoch" to MeshJson.num(epoch),
		"key_id" to MeshJson.str(keyId),
		"envelope" to meshGroupKeyEnvelopeToJson(envelope),
		"created_at" to MeshJson.str(createdAt),
	)
