// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.sync

import dev.fluxer.mesh.MeshCryptoException
import dev.fluxer.mesh.MeshEncryptionIdentity
import dev.fluxer.mesh.MeshEventException
import dev.fluxer.mesh.MeshEventVerification
import dev.fluxer.mesh.MeshSigningIdentity
import dev.fluxer.mesh.SignedMeshEvent
import dev.fluxer.mesh.createMeshEvent
import dev.fluxer.mesh.createMeshEventId
import dev.fluxer.mesh.createMeshSpaceId
import dev.fluxer.mesh.decryptMeshEventContent
import dev.fluxer.mesh.deriveMeshGroupKeyId
import dev.fluxer.mesh.deriveMeshNodeId
import dev.fluxer.mesh.exportMeshSigningPublicKey
import dev.fluxer.mesh.generateMeshGroupKey
import dev.fluxer.mesh.importMeshEncryptionPublicKey
import dev.fluxer.mesh.importMeshSigningPublicKey
import dev.fluxer.mesh.isValidMeshNodeId
import dev.fluxer.mesh.json.JsonValue
import dev.fluxer.mesh.json.MeshJson
import dev.fluxer.mesh.meshEventToJson
import dev.fluxer.mesh.nextMeshPrevHash
import dev.fluxer.mesh.relay.MeshPullPage
import dev.fluxer.mesh.relay.MeshRegistration
import dev.fluxer.mesh.relay.MeshRelayClient
import dev.fluxer.mesh.relay.MeshRelayError
import dev.fluxer.mesh.relay.MeshRelayResult
import dev.fluxer.mesh.relay.MeshResyncResult
import dev.fluxer.mesh.signMeshBytes
import dev.fluxer.mesh.unwrapMeshGroupKey
import dev.fluxer.mesh.verifyMeshEvent
import dev.fluxer.mesh.wrapMeshGroupKey
import java.security.PublicKey
import java.time.Instant
import java.time.format.DateTimeFormatterBuilder

sealed interface MeshSyncError {
	data class Relay(val error: MeshRelayError) : MeshSyncError
	data class Protocol(val code: String, val detail: String? = null) : MeshSyncError
}

data class MeshPublishSummary(
	val accepted: Int,
	val duplicates: Int,
	val remaining: Int,
	val error: MeshSyncError? = null,
	val nextRetryAtMs: Long? = null,
	val exhausted: Boolean = false,
)

data class MeshPullSummary(
	val origin: String,
	val applied: Int,
	val duplicates: Int,
	val deferred: Int,
	val ignored: Int,
	val skippedUnknownSpace: Int,
	val cursor: Long,
	val error: MeshSyncError? = null,
)

data class MeshSyncSummary(
	val publish: MeshPublishSummary,
	val pulls: List<MeshPullSummary>,
) {
	val ok: Boolean get() = publish.error == null && pulls.all { it.error == null }
}

data class MeshInboxRetrySummary(
	val attempts: Int,
	val applied: Int,
	val duplicates: Int,
	val deferred: Int,
	val ignored: Int,
	val missingKey: Int,
	val failed: Int,
	val remaining: Int,
)

private val MESH_TIMESTAMP_FORMATTER = DateTimeFormatterBuilder().appendInstant(3).toFormatter()
private val GROUP_KINDS = setOf("dm_group", "guild")

class MeshSyncEngine(
	private val identity: MeshSigningIdentity,
	private val userId: String,
	private val store: MeshLocalStore,
	private val relay: MeshRelayClient,
	private val clock: () -> Long = { System.currentTimeMillis() },
	private val pageLimit: Int = 100,
	private val maxPullPages: Int = 10_000,
	private val encryptionIdentity: MeshEncryptionIdentity? = null,
	private val retryPolicy: MeshRetryPolicy = MeshRetryPolicy(),
	private val retryJitter: (eventId: String, attempt: Int) -> Double = ::meshRetryJitterFraction,
) {
	init {
		require(userId.isNotBlank()) { "Mesh user id must not be blank" }
		require(pageLimit > 0) { "Mesh pull page limit must be positive" }
		require(maxPullPages > 0) { "Mesh pull page count must be positive" }
	}

	fun addSpaceKey(spaceId: String, epoch: Long, groupKey: ByteArray) {
		store.putSpaceKey(spaceId, epoch, groupKey)
		retryInbox()
	}

	fun trustNode(nodeId: String, publicKey: PublicKey) {
		store.putKnownNode(nodeId, publicKey)
	}

	fun register(registrationSecret: String): MeshRelayResult<MeshRegistration> =
		relay.register(registrationSecret)

	fun resync(): MeshRelayResult<MeshResyncResult> =
		relay.resync(store.listKnownNodeIds().associateWith { store.getCursor(it) })

	fun getGroup(spaceId: String): MeshGroup? = store.getGroup(spaceId)

	fun listGroups(): List<MeshGroup> = store.listGroups()

	fun createGroup(
		kind: String,
		name: String,
		initialMembers: List<MeshGroupMember> = emptyList(),
	): MeshGroup {
		if (kind !in GROUP_KINDS) throw MeshEventException("invalid_group_kind", "Unsupported group kind")
		if (name.length > 128) throw MeshEventException("invalid_group_name", "Group name is too long")
		val encryption = requireEncryptionIdentity()
		val spaceId = createMeshSpaceId()
		val groupKey = generateMeshGroupKey()
		store.putSpaceKey(spaceId, 0, groupKey)
		val now = timestamp(clock())
		val author = MeshAuthor(userId, identity.nodeId)
		val metaContent = buildGroupMetaUpdateContent(
			author = author,
			adminUserId = userId,
			kind = kind,
			name = name,
			updatedAt = now,
		)
		validateOutgoingContent(metaContent)
		appendLocalEvent(spaceId, 0L, now, metaContent)

		val selfMember = MeshGroupMember(
			userId = userId,
			deviceId = identity.nodeId,
			encryptionPublicKey = encryption.publicKeyBase64Url,
		)
		val selfContent = buildGroupMemberAddContent(author, selfMember, now)
		validateOutgoingContent(selfContent)
		appendLocalEvent(spaceId, 0L, now, selfContent)

		val seenDevices = mutableSetOf(identity.nodeId)
		for (member in initialMembers) {
			if (!seenDevices.add(member.deviceId)) continue
			val inviteContent = buildGroupInviteContent(author, member, now)
			validateOutgoingContent(inviteContent)
			appendLocalEvent(spaceId, 0L, now, inviteContent)
		}
		return store.getGroup(spaceId)
			?: throw MeshEventException("group_not_created", "Group could not be projected")
	}

	fun createGroupInvite(
		spaceId: String,
		recipientNodeId: String,
		recipientPublicKey: PublicKey,
		epoch: Long? = null,
	): MeshGroupInvite {
		requireGroupAdmin(spaceId)
		if (!isValidMeshNodeId(recipientNodeId)) {
			throw MeshEventException("invalid_recipient", "Recipient node id is invalid")
		}
		val selectedEpoch = epoch
			?: store.latestSpaceEpoch(spaceId)
			?: throw MeshEventException("unknown_space_key", "Space has no group key")
		val groupKey = store.getSpaceKey(spaceId, selectedEpoch)
			?: throw MeshEventException("unknown_space_key", "No key for epoch $selectedEpoch")
		val keyId = deriveMeshGroupKeyId(groupKey)
		val envelope = try {
			wrapMeshGroupKey(
				groupKey = groupKey,
				recipientPublicKey = recipientPublicKey,
				aad = meshGroupKeyWrapAad(spaceId, selectedEpoch, recipientNodeId),
			)
		} catch (error: MeshCryptoException) {
			throw MeshEventException("invalid_invite", error.message ?: "Could not wrap group key")
		}
		return MeshGroupInvite(
			spaceId = spaceId,
			epoch = selectedEpoch,
			keyId = keyId,
			senderNodeId = identity.nodeId,
			senderSigningPublicKey = exportMeshSigningPublicKey(identity.publicKey),
			recipientNodeId = recipientNodeId,
			envelope = envelope,
		)
	}

	fun acceptGroupInvite(inviteJson: String): MeshGroupInvite {
		val invite = parseMeshGroupInvite(inviteJson)
		if (invite.recipientNodeId != identity.nodeId) {
			throw MeshEventException("invalid_invite", "Invite targets another node")
		}
		val senderPublicKey = try {
			importMeshSigningPublicKey(invite.senderSigningPublicKey)
		} catch (error: Exception) {
			throw MeshEventException("invalid_invite", error.message ?: "Invalid sender signing key")
		}
		if (deriveMeshNodeId(senderPublicKey) != invite.senderNodeId) {
			throw MeshEventException("invalid_invite", "Invite sender node id does not match its key")
		}
		val encryption = requireEncryptionIdentity()
		val groupKey = try {
			unwrapMeshGroupKey(
				envelope = invite.envelope,
				recipientPrivateKey = encryption.privateKey,
				aad = meshGroupKeyWrapAad(invite.spaceId, invite.epoch, identity.nodeId),
			)
		} catch (error: MeshCryptoException) {
			throw MeshEventException("invalid_invite", error.message ?: "Could not unwrap group key")
		}
		if (deriveMeshGroupKeyId(groupKey) != invite.keyId) {
			throw MeshEventException("invalid_invite", "Invite key id does not match the wrapped key")
		}
		store.putSpaceKey(invite.spaceId, invite.epoch, groupKey)
		store.putKnownNode(invite.senderNodeId, senderPublicKey)
		retryInbox()
		return invite
	}

	fun inviteGroupMember(spaceId: String, member: MeshGroupMember): SignedMeshEvent {
		requireGroupAdmin(spaceId)
		val now = timestamp(clock())
		val content = buildGroupInviteContent(
			author = MeshAuthor(userId, identity.nodeId),
			member = member,
			invitedAt = now,
		)
		validateOutgoingContent(content)
		return appendLocalEvent(spaceId, null, now, content)
	}

	fun addGroupMember(spaceId: String, member: MeshGroupMember): SignedMeshEvent {
		requireGroupAdmin(spaceId)
		val now = timestamp(clock())
		val content = buildGroupMemberAddContent(
			author = MeshAuthor(userId, identity.nodeId),
			member = member,
			addedAt = now,
		)
		validateOutgoingContent(content)
		return appendLocalEvent(spaceId, null, now, content)
	}

	fun removeGroupMember(
		spaceId: String,
		memberUserId: String,
		deviceId: String,
	): SignedMeshEvent {
		requireGroupAdmin(spaceId)
		if (!isValidMeshNodeId(deviceId)) {
			throw MeshEventException("invalid_member", "Member device id is invalid")
		}
		val now = timestamp(clock())
		val content = buildGroupMemberRemoveContent(
			author = MeshAuthor(userId, identity.nodeId),
			member = MeshGroupMemberRef(memberUserId, deviceId),
			removedAt = now,
		)
		validateOutgoingContent(content)
		return appendLocalEvent(spaceId, null, now, content)
	}

	fun rotateGroupKey(spaceId: String): SignedMeshEvent {
		requireEncryptionIdentity()
		val group = requireGroupAdmin(spaceId)
		val currentEpoch = store.latestSpaceEpoch(spaceId)
			?: throw MeshEventException("unknown_space_key", "Space has no group key")
		val newEpoch = currentEpoch + 1
		val newKey = generateMeshGroupKey()
		val newKeyId = deriveMeshGroupKeyId(newKey)
		if (group.members.isEmpty()) {
			throw MeshEventException("no_group_members", "Cannot rotate a group without members")
		}
		val recipients = group.members.sortedWith(compareBy({ it.userId }, { it.deviceId }))
		val envelopes = recipients.map { member ->
			val recipientPublicKey = try {
				importMeshEncryptionPublicKey(member.encryptionPublicKey)
			} catch (error: MeshCryptoException) {
				throw MeshEventException("invalid_member", error.message ?: "Invalid member encryption key")
			}
			val envelope = try {
				wrapMeshGroupKey(
					groupKey = newKey,
					recipientPublicKey = recipientPublicKey,
					aad = meshGroupKeyWrapAad(spaceId, newEpoch, member.deviceId),
				)
			} catch (error: MeshCryptoException) {
				throw MeshEventException("invalid_envelope", error.message ?: "Could not wrap rotated key")
			}
			MeshRecipientKeyEnvelope(
				recipientNodeId = member.deviceId,
				recipientPublicKey = member.encryptionPublicKey,
				envelope = envelope,
			)
		}
		val now = timestamp(clock())
		val content = buildGroupKeyRotateContent(
			author = MeshAuthor(userId, identity.nodeId),
			newEpoch = newEpoch,
			newKeyId = newKeyId,
			envelopes = envelopes,
			rotatedAt = now,
		)
		validateOutgoingContent(content)
		val event = appendLocalEvent(spaceId, currentEpoch, now, content)
		store.putSpaceKey(spaceId, newEpoch, newKey)
		return event
	}

	fun sendGroupKeyEnvelope(
		spaceId: String,
		recipientNodeId: String,
		epoch: Long? = null,
	): SignedMeshEvent {
		requireEncryptionIdentity()
		val group = requireGroupAdmin(spaceId)
		val recipient = group.members.firstOrNull { it.deviceId == recipientNodeId }
			?: throw MeshEventException("unknown_member", "Recipient is not an active group member")
		val selectedEpoch = epoch
			?: store.latestSpaceEpoch(spaceId)
			?: throw MeshEventException("unknown_space_key", "Space has no group key")
		val groupKey = store.getSpaceKey(spaceId, selectedEpoch)
			?: throw MeshEventException("unknown_space_key", "No key for epoch $selectedEpoch")
		val recipientPublicKey = try {
			importMeshEncryptionPublicKey(recipient.encryptionPublicKey)
		} catch (error: MeshCryptoException) {
			throw MeshEventException("invalid_member", error.message ?: "Invalid recipient encryption key")
		}
		val envelope = try {
			wrapMeshGroupKey(
				groupKey = groupKey,
				recipientPublicKey = recipientPublicKey,
				aad = meshGroupKeyWrapAad(spaceId, selectedEpoch, recipientNodeId),
			)
		} catch (error: MeshCryptoException) {
			throw MeshEventException("invalid_envelope", error.message ?: "Could not wrap group key")
		}
		val now = timestamp(clock())
		val content = buildGroupKeyEnvelopeContent(
			author = MeshAuthor(userId, identity.nodeId),
			recipientNodeId = recipientNodeId,
			recipientPublicKey = recipient.encryptionPublicKey,
			epoch = selectedEpoch,
			keyId = deriveMeshGroupKeyId(groupKey),
			envelope = envelope,
			createdAt = now,
		)
		validateOutgoingContent(content)
		return appendLocalEvent(spaceId, null, now, content)
	}

	fun createMessage(
		spaceId: String,
		content: String,
		epoch: Long? = null,
		replyTo: String? = null,
	): SignedMeshEvent {
		requireActiveLocalMember(spaceId)
		val now = timestamp(clock())
		val contentJson = buildMessageCreateContent(
			author = MeshAuthor(userId, identity.nodeId),
			content = content,
			createdAt = now,
			replyTo = replyTo,
		)
		validateOutgoingContent(contentJson)
		return appendLocalEvent(spaceId, epoch, now, contentJson)
	}

	fun editMessage(messageEventId: String, content: String): SignedMeshEvent {
		val message = store.getMessage(messageEventId)
			?: throw MeshEventException("unknown_message", "Message $messageEventId is not known")
		if (message.isDeleted) {
			throw MeshEventException("message_deleted", "Message $messageEventId is deleted")
		}
		if (message.authorUserId != userId) {
			throw MeshEventException("forbidden_author", "Only the message author can edit it")
		}
		requireActiveLocalMember(message.spaceId)
		val now = timestamp(clock())
		val contentJson = buildMessageEditContent(
			targetEventId = messageEventId,
			author = MeshAuthor(userId, identity.nodeId),
			content = content,
			editedAt = now,
		)
		validateOutgoingContent(contentJson)
		return appendLocalEvent(message.spaceId, null, now, contentJson)
	}

	fun deleteMessage(messageEventId: String): SignedMeshEvent? {
		val message = store.getMessage(messageEventId)
			?: throw MeshEventException("unknown_message", "Message $messageEventId is not known")
		if (message.isDeleted) return null
		if (message.authorUserId != userId) {
			throw MeshEventException("forbidden_author", "Only the message author can delete it")
		}
		requireActiveLocalMember(message.spaceId)
		val now = timestamp(clock())
		val contentJson = buildMessageDeleteContent(
			targetEventId = messageEventId,
			author = MeshAuthor(userId, identity.nodeId),
			deletedAt = now,
		)
		validateOutgoingContent(contentJson)
		return appendLocalEvent(message.spaceId, null, now, contentJson)
	}

	fun getMessage(eventId: String): MeshMessage? = store.getMessage(eventId)

	fun listMessages(spaceId: String): List<MeshMessage> = store.listMessages(spaceId)

	fun publishPending(limit: Int = 100): MeshPublishSummary {
		require(limit > 0) { "Publish limit must be positive" }
		var accepted = 0
		var duplicates = 0
		val entries = store.listOutbox(limit)
		for (entry in entries) {
			val nowMs = clock()
			if (entry.nextAttemptAtMs > nowMs) {
				if (entry.nextAttemptAtMs == Long.MAX_VALUE) {
					return MeshPublishSummary(
						accepted = accepted,
						duplicates = duplicates,
						remaining = store.outboxSize(),
						error = MeshSyncError.Protocol("outbox_exhausted", entry.event.eventId),
						exhausted = true,
					)
				}
				return MeshPublishSummary(
					accepted = accepted,
					duplicates = duplicates,
					remaining = store.outboxSize(),
					nextRetryAtMs = entry.nextAttemptAtMs,
				)
			}
			when (val result = relay.pushEvent(entry.event)) {
				is MeshRelayResult.Ok -> {
					store.removeOutbox(entry.event.eventId)
					if (result.value.duplicate) duplicates += 1 else accepted += 1
				}
				is MeshRelayResult.Failed -> {
					val failedAttempt = entry.attempts + 1
					if (!retryPolicy.shouldRetry(failedAttempt)) {
						store.recordOutboxFailure(entry.event.eventId, failedAttempt, Long.MAX_VALUE)
						return MeshPublishSummary(
							accepted = accepted,
							duplicates = duplicates,
							remaining = store.outboxSize(),
							error = MeshSyncError.Protocol("outbox_exhausted", entry.event.eventId),
							exhausted = true,
						)
					}
					val delayMs = retryPolicy.delayMs(
						attempt = failedAttempt,
						jitterFraction = retryJitter(entry.event.eventId, failedAttempt),
					)
					val nextAttemptAtMs = saturatedAdd(clock(), delayMs)
					store.recordOutboxFailure(entry.event.eventId, failedAttempt, nextAttemptAtMs)
					return MeshPublishSummary(
						accepted = accepted,
						duplicates = duplicates,
						remaining = store.outboxSize(),
						error = MeshSyncError.Relay(result.error),
						nextRetryAtMs = nextAttemptAtMs,
					)
				}
			}
		}
		return MeshPublishSummary(
			accepted = accepted,
			duplicates = duplicates,
			remaining = store.outboxSize(),
		)
	}

	fun requeueOutbox(eventId: String): Boolean = store.resetOutboxRetry(eventId)

	fun pullOrigin(origin: String): MeshPullSummary {
		var applied = 0
		var duplicates = 0
		var deferred = 0
		var ignored = 0
		var skippedUnknownSpace = 0
		var pages = 0

		fun fail(error: MeshSyncError): MeshPullSummary = MeshPullSummary(
			origin = origin,
			applied = applied,
			duplicates = duplicates,
			deferred = deferred,
			ignored = ignored,
			skippedUnknownSpace = skippedUnknownSpace,
			cursor = store.getCursor(origin),
			error = error,
		)

		while (true) {
			if (pages >= maxPullPages) {
				return fail(MeshSyncError.Protocol("too_many_pull_pages"))
			}
			pages += 1
			val cursorBeforePage = store.getCursor(origin)
			val pullResult = relay.pullEvents(
				origin = origin,
				afterSeq = cursorBeforePage,
				limit = pageLimit,
			)
			val page: MeshPullPage = when (pullResult) {
				is MeshRelayResult.Ok -> pullResult.value
				is MeshRelayResult.Failed -> return fail(MeshSyncError.Relay(pullResult.error))
			}
			if (page.events.isEmpty()) {
				if (page.hasMore) return fail(MeshSyncError.Protocol("empty_pull_page"))
				break
			}

			for (event in page.events) {
				if (event.origin != origin) {
					return fail(MeshSyncError.Protocol("origin_mismatch", event.origin))
				}
				val cursor = store.getCursor(origin)
				if (event.seq <= cursor) {
					duplicates += 1
					continue
				}
				if (event.seq != cursor + 1) {
					return fail(
						MeshSyncError.Protocol("seq_gap", "expected ${cursor + 1}, got ${event.seq}"),
					)
				}
				val publicKey = if (origin == identity.nodeId) {
					identity.publicKey
				} else {
					store.getKnownNodePublicKey(origin)
				}
				if (publicKey == null) {
					return fail(MeshSyncError.Protocol("unknown_origin", origin))
				}
				val verification = verifyMeshEvent(
					value = meshEventToJson(event),
					publicKey = publicKey,
					nowMs = clock(),
					maxClockSkewMs = Long.MAX_VALUE,
					lastSeq = cursor,
				)
				if (verification !is MeshEventVerification.Verified) {
					val failed = verification as MeshEventVerification.Failed
					return fail(
						MeshSyncError.Protocol(
							"invalid_event",
							"${failed.reason}${failed.detail?.let { ": $it" }.orEmpty()}",
						),
					)
				}
				val envelopeJson = MeshJson.canonical(meshEventToJson(event))
				try {
					store.putInboxEvent(event, envelopeJson)
				} catch (error: MeshStoreConflictException) {
					return fail(MeshSyncError.Protocol("inbox_conflict", error.message))
				}

				val groupKey = store.getSpaceKey(event.spaceId, event.epoch)
				if (groupKey == null) {
					store.setCursor(origin, event.seq)
					skippedUnknownSpace += 1
					continue
				}
				val content = try {
					decryptMeshEventContent(event, groupKey)
				} catch (error: MeshEventException) {
					return fail(
						MeshSyncError.Protocol("decrypt_failed", "${error.code}: ${error.message}"),
					)
				}
				val ingest = try {
					store.ingestRemoteEvent(event, content)
				} catch (error: MeshStoreConflictException) {
					return fail(MeshSyncError.Protocol("event_conflict", error.message))
				}
				val groupKeyError = extractInboundGroupKey(event, content, ingest.status)
				if (groupKeyError != null) return fail(groupKeyError)
				when (ingest.status) {
					MeshIngestStatus.APPLIED -> applied += 1
					MeshIngestStatus.DUPLICATE -> duplicates += 1
					MeshIngestStatus.DEFERRED -> deferred += 1
					MeshIngestStatus.IGNORED -> ignored += 1
				}
				store.removeInboxEvent(event.eventId)
				store.setCursor(origin, event.seq)
			}

			if (!page.hasMore) break
			if (store.getCursor(origin) == cursorBeforePage) {
				return fail(MeshSyncError.Protocol("pull_no_progress"))
			}
		}

		val cursor = store.getCursor(origin)
		if (cursor > 0) {
			when (val ack = relay.ack(origin, cursor)) {
				is MeshRelayResult.Ok -> Unit
				is MeshRelayResult.Failed -> return fail(MeshSyncError.Relay(ack.error))
			}
		}
		if (store.inboxSize() > 0) retryInbox()
		return MeshPullSummary(
			origin = origin,
			applied = applied,
			duplicates = duplicates,
			deferred = deferred,
			ignored = ignored,
			skippedUnknownSpace = skippedUnknownSpace,
			cursor = cursor,
		)
	}

	fun retryInbox(limit: Int = 100): MeshInboxRetrySummary {
		require(limit > 0) { "Inbox retry limit must be positive" }
		var attempts = 0
		var applied = 0
		var duplicates = 0
		var deferred = 0
		var ignored = 0
		var missingKey = 0
		var failed = 0
		var passes = 0
		var progress = true
		while (progress && passes < 64) {
			val entries = store.listInboxEvents(limit)
			if (entries.isEmpty()) break
			passes += 1
			progress = false
			for (entry in entries) {
				attempts += 1
				val event = entry.event
				val groupKey = store.getSpaceKey(event.spaceId, event.epoch)
				if (groupKey == null) {
					missingKey += 1
					continue
				}
				val content = try {
					decryptMeshEventContent(event, groupKey)
				} catch (_: MeshEventException) {
					failed += 1
					continue
				}
				val ingest = try {
					store.ingestRemoteEvent(event, content)
				} catch (_: MeshStoreConflictException) {
					failed += 1
					continue
				}
				if (extractInboundGroupKey(event, content, ingest.status) != null) {
					failed += 1
					continue
				}
				store.removeInboxEvent(event.eventId)
				progress = true
				when (ingest.status) {
					MeshIngestStatus.APPLIED -> applied += 1
					MeshIngestStatus.DUPLICATE -> duplicates += 1
					MeshIngestStatus.DEFERRED -> deferred += 1
					MeshIngestStatus.IGNORED -> ignored += 1
				}
			}
		}
		return MeshInboxRetrySummary(
			attempts = attempts,
			applied = applied,
			duplicates = duplicates,
			deferred = deferred,
			ignored = ignored,
			missingKey = missingKey,
			failed = failed,
			remaining = store.inboxSize(),
		)
	}

	fun sync(origins: List<String>? = null): MeshSyncSummary {
		val publish = publishPending()
		val targets = (origins ?: store.listKnownNodeIds())
			.filter { it != identity.nodeId }
			.distinct()
		val pulls = targets.map { pullOrigin(it) }
		return MeshSyncSummary(publish = publish, pulls = pulls)
	}

	private fun extractInboundGroupKey(
		event: SignedMeshEvent,
		content: JsonValue.Obj,
		ingestStatus: MeshIngestStatus,
	): MeshSyncError? {
		val action = try {
			parseMeshContent(content)
		} catch (_: MeshContentException) {
			return null
		}
		if (
			action !is MeshContentAction.GroupKeyRotate &&
			action !is MeshContentAction.GroupKeyEnvelopeAction
		) {
			return null
		}
		if (ingestStatus == MeshIngestStatus.DEFERRED) {
			return MeshSyncError.Protocol("group_not_ready", "Group metadata is not available")
		}
		if (ingestStatus == MeshIngestStatus.IGNORED) return null
		val group = store.getGroup(event.spaceId)
			?: return MeshSyncError.Protocol("group_not_ready", "Group metadata is not available")
		val encryption = encryptionIdentity
			?: return MeshSyncError.Protocol("missing_encryption_identity", "No X25519 identity configured")
		return when (action) {
			is MeshContentAction.GroupKeyRotate -> {
				if (group.adminUserId != action.author.userId) return null
				val recipient = action.envelopes.firstOrNull { it.recipientNodeId == identity.nodeId }
					?: return null
				val groupKey = try {
					unwrapMeshGroupKey(
						envelope = recipient.envelope,
						recipientPrivateKey = encryption.privateKey,
						aad = meshGroupKeyWrapAad(event.spaceId, action.newEpoch, identity.nodeId),
					)
				} catch (error: MeshCryptoException) {
					return MeshSyncError.Protocol(
						"key_unwrap_failed",
						error.message ?: "Could not unwrap rotated group key",
					)
				}
				if (deriveMeshGroupKeyId(groupKey) != action.newKeyId) {
					return MeshSyncError.Protocol("key_id_mismatch", "Rotated key id does not match")
				}
				store.putSpaceKey(event.spaceId, action.newEpoch, groupKey)
				null
			}
			is MeshContentAction.GroupKeyEnvelopeAction -> {
				if (group.adminUserId != action.author.userId) return null
				if (action.recipientNodeId != identity.nodeId) return null
				val groupKey = try {
					unwrapMeshGroupKey(
						envelope = action.envelope,
						recipientPrivateKey = encryption.privateKey,
						aad = meshGroupKeyWrapAad(event.spaceId, action.epoch, identity.nodeId),
					)
				} catch (error: MeshCryptoException) {
					return MeshSyncError.Protocol(
						"key_unwrap_failed",
						error.message ?: "Could not unwrap group key",
					)
				}
				if (deriveMeshGroupKeyId(groupKey) != action.keyId) {
					return MeshSyncError.Protocol("key_id_mismatch", "Envelope key id does not match")
				}
				store.putSpaceKey(event.spaceId, action.epoch, groupKey)
				null
			}
		}
	}

	private fun appendLocalEvent(
		spaceId: String,
		epoch: Long?,
		occurredAt: String,
		content: JsonValue.Obj,
	): SignedMeshEvent {
		val selectedEpoch = epoch
			?: store.latestSpaceEpoch(spaceId)
			?: throw MeshEventException("unknown_space", "No group key for mesh space $spaceId")
		val groupKey = store.getSpaceKey(spaceId, selectedEpoch)
			?: throw MeshEventException("unknown_space_key", "No group key for epoch $selectedEpoch")
		val previous = store.lastLocalEvent(identity.nodeId)
		val seq = (previous?.seq ?: 0L) + 1
		val event = createMeshEvent(
			eventId = createMeshEventId(),
			origin = identity.nodeId,
			seq = seq,
			spaceId = spaceId,
			epoch = selectedEpoch,
			occurredAt = occurredAt,
			content = content,
			groupKey = groupKey,
			prevHash = nextMeshPrevHash(previous),
			sign = { bytes -> signMeshBytes(bytes, identity.privateKey) },
		)
		val result = store.appendLocalEvent(event, content)
		if (result.status == MeshIngestStatus.IGNORED) {
			throw MeshEventException("invalid_content", "Local mesh content could not be applied")
		}
		return event
	}

	private fun validateOutgoingContent(content: JsonValue.Obj) {
		try {
			parseMeshContent(content)
		} catch (error: MeshContentException) {
			throw MeshEventException(error.code, error.message ?: "Invalid mesh content")
		}
	}

	private fun requireEncryptionIdentity(): MeshEncryptionIdentity =
		encryptionIdentity
			?: throw MeshEventException(
				"missing_encryption_identity",
				"No X25519 identity is configured for this node",
			)

	private fun requireGroupAdmin(spaceId: String): MeshGroup {
		val group = store.getGroup(spaceId)
			?: throw MeshEventException("unknown_group", "Group $spaceId is not known")
		if (group.adminUserId != userId) {
			throw MeshEventException("forbidden_admin", "Only the group admin can manage this group")
		}
		if (group.members.none { it.deviceId == identity.nodeId && it.userId == userId }) {
			throw MeshEventException("forbidden_admin_device", "Admin device is not an active group member")
		}
		return group
	}

	private fun requireActiveLocalMember(spaceId: String) {
		val group = store.getGroup(spaceId) ?: return
		if (group.members.none { it.deviceId == identity.nodeId && it.userId == userId }) {
			throw MeshEventException("forbidden_member", "Device is not an active member of the group")
		}
	}
}

private fun timestamp(ms: Long): String = MESH_TIMESTAMP_FORMATTER.format(Instant.ofEpochMilli(ms))

private fun saturatedAdd(value: Long, delta: Long): Long =
	if (delta > 0L && value > Long.MAX_VALUE - delta) Long.MAX_VALUE else value + delta

internal fun meshRetryJitterFraction(eventId: String, attempt: Int): Double {
	var hash = 1_125_899_906_842_597L
	for (character in eventId) {
		hash = 31L * hash + character.code
	}
	hash = 31L * hash + attempt
	val mixed = (hash xor (hash ushr 33)) and Long.MAX_VALUE
	return (mixed % 10_001L).toDouble() / 10_000.0
}
