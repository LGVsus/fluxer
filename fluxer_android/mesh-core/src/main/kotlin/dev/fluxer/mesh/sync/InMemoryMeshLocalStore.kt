// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.sync

import dev.fluxer.mesh.MESH_GROUP_KEY_BYTES
import dev.fluxer.mesh.SignedMeshEvent
import dev.fluxer.mesh.deriveMeshNodeId
import dev.fluxer.mesh.isValidMeshSpaceId
import dev.fluxer.mesh.json.JsonValue
import dev.fluxer.mesh.json.MeshJson
import dev.fluxer.mesh.meshEventHash
import dev.fluxer.mesh.meshEventToJson
import java.security.PublicKey
import java.time.Instant

class InMemoryMeshLocalStore : MeshLocalStore {
	private data class CreateRecord(
		val event: SignedMeshEvent,
		val action: MeshContentAction.MessageCreate,
	)

	private data class EditRecord(
		val event: SignedMeshEvent,
		val action: MeshContentAction.MessageEdit,
	)

	private data class DeleteRecord(
		val event: SignedMeshEvent,
		val action: MeshContentAction.MessageDelete,
	)

	private data class GroupMetaRecord(
		val event: SignedMeshEvent,
		val action: MeshContentAction.GroupMetaUpdate,
	)

	private data class OutboxRecord(
		val event: SignedMeshEvent,
		val attempts: Int = 0,
		val nextAttemptAtMs: Long = 0L,
	)

	private data class MembershipRecord(
		val event: SignedMeshEvent,
		val authorUserId: String,
		val target: MeshGroupMemberRef,
		val encryptionPublicKey: String?,
		val active: Boolean,
	)

	private val spaceKeys = mutableMapOf<Pair<String, Long>, ByteArray>()
	private val knownNodes = mutableMapOf<String, PublicKey>()
	private val eventsById = linkedMapOf<String, SignedMeshEvent>()
	private val eventsByOriginSeq = mutableMapOf<Pair<String, Long>, SignedMeshEvent>()
	private val outbox = linkedMapOf<String, OutboxRecord>()
	private val inbox = linkedMapOf<String, MeshInboxEntry>()
	private val cursors = mutableMapOf<String, Long>()
	private val creates = mutableMapOf<String, CreateRecord>()
	private val edits = mutableMapOf<String, MutableMap<String, EditRecord>>()
	private val deletes = mutableMapOf<String, MutableMap<String, DeleteRecord>>()
	private val messages = mutableMapOf<String, MeshMessage>()
	private val groupMeta = mutableMapOf<String, MutableMap<String, GroupMetaRecord>>()
	private val groupMemberships = mutableMapOf<String, MutableMap<String, MembershipRecord>>()
	private val groups = mutableMapOf<String, MeshGroup>()

	override fun putSpaceKey(spaceId: String, epoch: Long, groupKey: ByteArray) {
		require(isValidMeshSpaceId(spaceId)) { "Invalid mesh space id" }
		require(epoch >= 0) { "Space epoch must be non-negative" }
		require(groupKey.size == MESH_GROUP_KEY_BYTES) { "Group key must be 32 bytes" }
		spaceKeys[spaceId to epoch] = groupKey.copyOf()
	}

	override fun getSpaceKey(spaceId: String, epoch: Long): ByteArray? =
		spaceKeys[spaceId to epoch]?.copyOf()

	override fun latestSpaceEpoch(spaceId: String): Long? =
		spaceKeys.keys.filter { it.first == spaceId }.maxOfOrNull { it.second }

	override fun putKnownNode(nodeId: String, publicKey: PublicKey) {
		require(deriveMeshNodeId(publicKey) == nodeId) { "Node id does not match public key" }
		knownNodes[nodeId] = publicKey
	}

	override fun getKnownNodePublicKey(nodeId: String): PublicKey? = knownNodes[nodeId]

	override fun listKnownNodeIds(): List<String> = knownNodes.keys.toList()

	override fun lastLocalEvent(origin: String): SignedMeshEvent? =
		eventsByOriginSeq.entries
			.filter { it.key.first == origin }
			.maxByOrNull { it.key.second }
			?.value

	override fun appendLocalEvent(event: SignedMeshEvent, content: JsonValue.Obj): MeshIngestResult {
		val lastSeq = eventsByOriginSeq.keys
			.filter { it.first == event.origin }
			.maxOfOrNull { it.second } ?: 0L
		if (event.seq != lastSeq + 1) {
			throw MeshStoreConflictException("Local event seq ${event.seq} does not follow $lastSeq")
		}
		val (result, inserted) = ingest(event, content)
		if (inserted) outbox[event.eventId] = OutboxRecord(event = event)
		return result
	}

	override fun listOutbox(limit: Int): List<MeshOutboxEntry> {
		require(limit > 0) { "Outbox limit must be positive" }
		return outbox.values.take(limit).map { record ->
			MeshOutboxEntry(
				event = record.event,
				envelopeJson = MeshJson.canonical(meshEventToJson(record.event)),
				attempts = record.attempts,
				nextAttemptAtMs = record.nextAttemptAtMs,
			)
		}
	}

	override fun outboxSize(): Int = outbox.size

	override fun recordOutboxFailure(eventId: String, attempts: Int, nextAttemptAtMs: Long) {
		require(attempts >= 1) { "Outbox attempts must be positive" }
		require(nextAttemptAtMs >= 0L) { "Outbox next attempt must be non-negative" }
		val existing = outbox[eventId]
			?: throw MeshStoreConflictException("Unknown outbox event $eventId")
		require(attempts >= existing.attempts) { "Outbox attempts cannot move backwards" }
		outbox[eventId] = existing.copy(attempts = attempts, nextAttemptAtMs = nextAttemptAtMs)
	}

	override fun resetOutboxRetry(eventId: String): Boolean {
		val existing = outbox[eventId] ?: return false
		outbox[eventId] = existing.copy(attempts = 0, nextAttemptAtMs = 0L)
		return true
	}

	override fun removeOutbox(eventId: String) {
		outbox.remove(eventId)
	}

	override fun putInboxEvent(event: SignedMeshEvent, envelopeJson: String) {
		require(envelopeJson.isNotBlank()) { "Inbox envelope must not be blank" }
		val existing = inbox[event.eventId]
		if (existing != null) {
			if (existing.event == event && existing.envelopeJson == envelopeJson) return
			throw MeshStoreConflictException("Inbox event ${event.eventId} conflicts with a stored envelope")
		}
		val existingSeq = inbox.values.firstOrNull {
			it.event.origin == event.origin && it.event.seq == event.seq
		}
		if (existingSeq != null) {
			throw MeshStoreConflictException(
				"Inbox seq ${event.origin}:${event.seq} conflicts with ${existingSeq.event.eventId}",
			)
		}
		inbox[event.eventId] = MeshInboxEntry(event = event, envelopeJson = envelopeJson)
	}

	override fun listInboxEvents(limit: Int): List<MeshInboxEntry> {
		require(limit > 0) { "Inbox limit must be positive" }
		return inbox.values
			.sortedWith(inboxOrder)
			.take(limit)
	}

	override fun removeInboxEvent(eventId: String) {
		inbox.remove(eventId)
	}

	override fun inboxSize(): Int = inbox.size

	override fun ingestRemoteEvent(event: SignedMeshEvent, content: JsonValue.Obj): MeshIngestResult =
		ingest(event, content).first

	private fun ingest(event: SignedMeshEvent, content: JsonValue.Obj): Pair<MeshIngestResult, Boolean> {
		val eventHash = meshEventHash(event)
		val existingById = eventsById[event.eventId]
		if (existingById != null) {
			if (
				existingById.origin == event.origin &&
				existingById.seq == event.seq &&
				meshEventHash(existingById) == eventHash
			) {
				return MeshIngestResult(MeshIngestStatus.DUPLICATE) to false
			}
			throw MeshStoreConflictException("Event id ${event.eventId} conflicts with a stored event")
		}
		val existingBySeq = eventsByOriginSeq[event.origin to event.seq]
		if (existingBySeq != null) {
			throw MeshStoreConflictException(
				"Event seq ${event.origin}:${event.seq} conflicts with ${existingBySeq.eventId}",
			)
		}
		eventsById[event.eventId] = event
		eventsByOriginSeq[event.origin to event.seq] = event
		return project(event, content) to true
	}

	private fun project(event: SignedMeshEvent, content: JsonValue.Obj): MeshIngestResult {
		val action = try {
			parseMeshContent(content)
		} catch (_: MeshContentException) {
			return MeshIngestResult(MeshIngestStatus.IGNORED)
		}
		val author = meshContentAuthor(action)
		if (author != null && author.deviceId != event.origin) {
			return MeshIngestResult(MeshIngestStatus.IGNORED)
		}
		if (!membershipAllows(event, action)) {
			return MeshIngestResult(MeshIngestStatus.IGNORED)
		}
		return when (action) {
			is MeshContentAction.MessageCreate -> {
				creates[event.eventId] = CreateRecord(event, action)
				recomputeMessage(event.eventId)
				MeshIngestResult(MeshIngestStatus.APPLIED, event.eventId)
			}
			is MeshContentAction.MessageEdit -> {
				edits.getOrPut(action.targetEventId) { linkedMapOf() }[event.eventId] = EditRecord(event, action)
				recomputeMessage(action.targetEventId)
				val target = creates[action.targetEventId]
				val status = when {
					target == null -> MeshIngestStatus.DEFERRED
					target.action.author.userId != action.author.userId -> MeshIngestStatus.IGNORED
					else -> MeshIngestStatus.APPLIED
				}
				MeshIngestResult(status, action.targetEventId)
			}
			is MeshContentAction.MessageDelete -> {
				deletes.getOrPut(action.targetEventId) { linkedMapOf() }[event.eventId] = DeleteRecord(event, action)
				recomputeMessage(action.targetEventId)
				val target = creates[action.targetEventId]
				val status = when {
					target == null -> MeshIngestStatus.DEFERRED
					target.action.author.userId != action.author.userId -> MeshIngestStatus.IGNORED
					else -> MeshIngestStatus.APPLIED
				}
				MeshIngestResult(status, action.targetEventId)
			}
			is MeshContentAction.GroupMetaUpdate -> {
				groupMeta.getOrPut(event.spaceId) { linkedMapOf() }[event.eventId] = GroupMetaRecord(event, action)
				recomputeGroup(event.spaceId)
				val group = groups[event.spaceId]
				val status = if (
					group != null &&
					group.adminUserId == action.adminUserId &&
					action.author.userId == group.adminUserId
				) {
					MeshIngestStatus.APPLIED
				} else {
					MeshIngestStatus.IGNORED
				}
				MeshIngestResult(status)
			}
			is MeshContentAction.GroupMemberAdd -> {
				recordMembership(
					event = event,
					authorUserId = action.author.userId,
					target = MeshGroupMemberRef(action.member.userId, action.member.deviceId),
					encryptionPublicKey = action.member.encryptionPublicKey,
					active = true,
				)
				groupActionResult(event.spaceId, action.author.userId)
			}
			is MeshContentAction.GroupInvite -> {
				recordMembership(
					event = event,
					authorUserId = action.author.userId,
					target = MeshGroupMemberRef(action.member.userId, action.member.deviceId),
					encryptionPublicKey = action.member.encryptionPublicKey,
					active = true,
				)
				groupActionResult(event.spaceId, action.author.userId)
			}
			is MeshContentAction.GroupMemberRemove -> {
				recordMembership(
					event = event,
					authorUserId = action.author.userId,
					target = action.member,
					encryptionPublicKey = null,
					active = false,
				)
				groupActionResult(event.spaceId, action.author.userId)
			}
			is MeshContentAction.GroupKeyRotate -> groupActionResult(event.spaceId, action.author.userId)
			is MeshContentAction.GroupKeyEnvelopeAction -> groupActionResult(event.spaceId, action.author.userId)
			is MeshContentAction.Other -> MeshIngestResult(MeshIngestStatus.APPLIED)
		}
	}

	private fun isActiveAdmin(group: MeshGroup, origin: String, authorUserId: String): Boolean =
		authorUserId == group.adminUserId &&
			group.members.firstOrNull { it.deviceId == origin }?.userId == group.adminUserId

	private fun genesisAuthorDevice(spaceId: String, adminUserId: String): String? =
		groupMeta[spaceId].orEmpty().values
			.sortedWith(groupMetaOrder)
			.firstOrNull { it.action.author.userId == adminUserId && it.action.adminUserId == adminUserId }
			?.action?.author?.deviceId

	private fun activeMemberAllows(spaceId: String, origin: String, authorUserId: String): Boolean {
		val group = groups[spaceId] ?: return true
		val member = group.members.firstOrNull { it.deviceId == origin } ?: return false
		return member.userId == authorUserId
	}

	private fun activeAdminAllows(spaceId: String, origin: String, authorUserId: String): Boolean {
		val group = groups[spaceId] ?: return false
		return isActiveAdmin(group, origin, authorUserId)
	}

	private fun membershipAllows(event: SignedMeshEvent, action: MeshContentAction): Boolean =
		when (action) {
			is MeshContentAction.MessageCreate ->
				activeMemberAllows(event.spaceId, event.origin, action.author.userId)
			is MeshContentAction.MessageEdit ->
				activeMemberAllows(event.spaceId, event.origin, action.author.userId)
			is MeshContentAction.MessageDelete ->
				activeMemberAllows(event.spaceId, event.origin, action.author.userId)
			is MeshContentAction.GroupMetaUpdate -> {
				val group = groups[event.spaceId]
				if (group == null) {
					action.author.userId == action.adminUserId
				} else {
					isActiveAdmin(group, event.origin, action.author.userId)
				}
			}
			is MeshContentAction.GroupMemberAdd -> {
				val group = groups[event.spaceId] ?: return false
				if (isActiveAdmin(group, event.origin, action.author.userId)) return true
				group.members.isEmpty() &&
					action.author.userId == group.adminUserId &&
					action.member.userId == group.adminUserId &&
					action.member.deviceId == event.origin &&
					event.origin == genesisAuthorDevice(event.spaceId, group.adminUserId)
			}
			is MeshContentAction.GroupInvite ->
				activeAdminAllows(event.spaceId, event.origin, action.author.userId)
			is MeshContentAction.GroupMemberRemove ->
				activeAdminAllows(event.spaceId, event.origin, action.author.userId)
			is MeshContentAction.GroupKeyRotate ->
				activeAdminAllows(event.spaceId, event.origin, action.author.userId)
			is MeshContentAction.GroupKeyEnvelopeAction ->
				activeAdminAllows(event.spaceId, event.origin, action.author.userId)
			is MeshContentAction.Other -> true
		}

	private fun recordMembership(
		event: SignedMeshEvent,
		authorUserId: String,
		target: MeshGroupMemberRef,
		encryptionPublicKey: String?,
		active: Boolean,
	) {
		groupMemberships.getOrPut(event.spaceId) { linkedMapOf() }[event.eventId] = MembershipRecord(
			event = event,
			authorUserId = authorUserId,
			target = target,
			encryptionPublicKey = encryptionPublicKey,
			active = active,
		)
	}

	private fun groupActionResult(spaceId: String, authorUserId: String): MeshIngestResult {
		recomputeGroup(spaceId)
		val group = groups[spaceId]
		val status = when {
			group == null -> MeshIngestStatus.DEFERRED
			group.adminUserId != authorUserId -> MeshIngestStatus.IGNORED
			else -> MeshIngestStatus.APPLIED
		}
		return MeshIngestResult(status)
	}

	private fun recomputeMessage(targetEventId: String) {
		val create = creates[targetEventId]
		if (create == null) {
			messages.remove(targetEventId)
			return
		}
		val authorUserId = create.action.author.userId
		val validDeletes = deletes[targetEventId].orEmpty().values.filter {
			it.action.author.userId == authorUserId
		}
		val chosenDelete = validDeletes.minWithOrNull(deleteOrder)
		val validEdits = edits[targetEventId].orEmpty().values.filter {
			it.action.author.userId == authorUserId
		}
		val latestEdit = validEdits.maxWithOrNull(editOrder)
		val deleted = chosenDelete != null
		messages[targetEventId] = MeshMessage(
			eventId = targetEventId,
			spaceId = create.event.spaceId,
			epoch = create.event.epoch,
			origin = create.event.origin,
			seq = create.event.seq,
			authorUserId = authorUserId,
			authorDeviceId = create.action.author.deviceId,
			content = if (deleted) "" else latestEdit?.action?.content ?: create.action.content,
			createdAt = create.action.createdAt,
			replyTo = create.action.replyTo,
			editedAt = latestEdit?.action?.editedAt,
			contentEventId = latestEdit?.event?.eventId ?: targetEventId,
			deletedAt = chosenDelete?.action?.deletedAt,
			deleteEventId = chosenDelete?.event?.eventId,
		)
	}

	private fun recomputeGroup(spaceId: String) {
		val orderedMeta = groupMeta[spaceId].orEmpty().values.sortedWith(groupMetaOrder)
		val genesis = orderedMeta.firstOrNull {
			it.action.author.userId == it.action.adminUserId
		}
		if (genesis == null) {
			groups.remove(spaceId)
			return
		}
		val adminUserId = genesis.action.adminUserId
		val validMeta = orderedMeta.filter {
			it.action.adminUserId == adminUserId && it.action.author.userId == adminUserId
		}
		val latestMeta = validMeta.last()
		val latestMembership = mutableMapOf<String, MembershipRecord>()
		for (record in groupMemberships[spaceId].orEmpty().values) {
			if (record.authorUserId != adminUserId) continue
			val previous = latestMembership[record.target.deviceId]
			if (previous == null || membershipOrder.compare(record, previous) > 0) {
				latestMembership[record.target.deviceId] = record
			}
		}
		val members = latestMembership.values
			.filter { it.active }
			.map { record ->
				MeshGroupMember(
					userId = record.target.userId,
					deviceId = record.target.deviceId,
					encryptionPublicKey = record.encryptionPublicKey
						?: throw MeshStoreConflictException("Active member is missing an encryption key"),
				)
			}
			.sortedWith(memberOrder)
		groups[spaceId] = MeshGroup(
			spaceId = spaceId,
			kind = latestMeta.action.kind,
			name = latestMeta.action.name,
			adminUserId = adminUserId,
			members = members,
		)
	}

	override fun getCursor(origin: String): Long = cursors[origin] ?: 0L

	override fun setCursor(origin: String, seq: Long) {
		require(seq >= 0) { "Cursor must be non-negative" }
		val current = getCursor(origin)
		if (seq < current) throw MeshStoreConflictException("Cursor for $origin cannot move backwards")
		if (seq != current) cursors[origin] = seq
	}

	override fun getMessage(eventId: String): MeshMessage? = messages[eventId]

	override fun listMessages(spaceId: String): List<MeshMessage> =
		messages.values
			.filter { it.spaceId == spaceId }
			.sortedWith(messageOrder)

	override fun getGroup(spaceId: String): MeshGroup? = groups[spaceId]

	override fun listGroups(): List<MeshGroup> =
		groups.values.sortedBy { it.spaceId }

	override fun listEvents(): List<SignedMeshEvent> = eventsById.values.toList()

	private fun instantMs(value: String): Long =
		try {
			Instant.parse(value).toEpochMilli()
		} catch (_: Exception) {
			Long.MIN_VALUE
		}

	private val editOrder: Comparator<EditRecord> =
		compareBy<EditRecord> { instantMs(it.event.occurredAt) }.thenBy { it.event.eventId }

	private val deleteOrder: Comparator<DeleteRecord> =
		compareBy<DeleteRecord> { instantMs(it.event.occurredAt) }.thenBy { it.event.eventId }

	private val messageOrder: Comparator<MeshMessage> =
		compareBy<MeshMessage> { instantMs(it.createdAt) }.thenBy { it.eventId }

	private val groupMetaOrder: Comparator<GroupMetaRecord> =
		compareBy<GroupMetaRecord> { instantMs(it.event.occurredAt) }.thenBy { it.event.eventId }

	private val membershipOrder: Comparator<MembershipRecord> =
		compareBy<MembershipRecord> { instantMs(it.event.occurredAt) }.thenBy { it.event.eventId }

	private val memberOrder: Comparator<MeshGroupMember> =
		compareBy<MeshGroupMember> { it.userId }.thenBy { it.deviceId }

	private val inboxOrder: Comparator<MeshInboxEntry> =
		compareBy<MeshInboxEntry> { it.event.spaceId }
			.thenBy { it.event.epoch }
			.thenBy { it.event.origin }
			.thenBy { it.event.seq }
}
