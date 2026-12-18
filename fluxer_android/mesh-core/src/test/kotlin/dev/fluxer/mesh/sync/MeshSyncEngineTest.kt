// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.sync

import dev.fluxer.mesh.MeshEncryptionIdentity
import dev.fluxer.mesh.MeshSigningIdentity
import dev.fluxer.mesh.createMeshSpaceId
import dev.fluxer.mesh.generateMeshEncryptionIdentity
import dev.fluxer.mesh.generateMeshGroupKey
import dev.fluxer.mesh.generateMeshSigningIdentity
import dev.fluxer.mesh.relay.MeshRelayClient
import dev.fluxer.mesh.relay.MeshRelayError
import dev.fluxer.mesh.relay.MeshRelayResult

private const val USER_ID = "100000000000000001"
private const val REGISTRATION_SECRET = "test-secret"
private const val BASE_TIME_MS = 1797537600000L

private class Harness(
	val engine: MeshSyncEngine,
	val store: InMemoryMeshLocalStore,
	val identity: MeshSigningIdentity,
	val encryptionIdentity: MeshEncryptionIdentity,
	val client: MeshRelayClient,
) {
	val nodeId: String get() = identity.nodeId
}

private fun check(condition: Boolean, message: String) {
	if (!condition) throw AssertionError(message)
}

private fun <T> MeshRelayResult<T>.requireOk(label: String): T =
	when (this) {
		is MeshRelayResult.Ok -> value
		is MeshRelayResult.Failed -> throw AssertionError("$label failed: ${error.message}")
	}

fun main() {
	var now = BASE_TIME_MS
	val clock: () -> Long = { now }
	val relay = InMemoryMeshRelay(clock, REGISTRATION_SECRET)

	fun newNode(
		userId: String = USER_ID,
		pageLimit: Int = 2,
		retryPolicy: MeshRetryPolicy = MeshRetryPolicy(),
	): Harness {
		val identity = generateMeshSigningIdentity()
		val encryptionIdentity = generateMeshEncryptionIdentity()
		val store = InMemoryMeshLocalStore()
		val client = MeshRelayClient(identity, relay, clock)
		val engine = MeshSyncEngine(
			identity = identity,
			userId = userId,
			store = store,
			relay = client,
			clock = clock,
			pageLimit = pageLimit,
			encryptionIdentity = encryptionIdentity,
			retryPolicy = retryPolicy,
		)
		return Harness(engine, store, identity, encryptionIdentity, client)
	}

	val wrongSecret = newNode()
	val rejected = wrongSecret.engine.register("wrong-secret")
	check(
		rejected is MeshRelayResult.Failed &&
			(rejected.error as? MeshRelayError.Rejected)?.status == 401 &&
			rejected.error.code == "invalid_registration_secret",
		"Registration must reject a wrong secret",
	)

	val nodeA = newNode()
	val nodeB = newNode()
	val registrationA = nodeA.engine.register(REGISTRATION_SECRET).requireOk("register A")
	val registrationB = nodeB.engine.register(REGISTRATION_SECRET).requireOk("register B")
	check(registrationA.created && registrationA.nodeId == nodeA.nodeId, "Node A registration")
	check(registrationB.created && registrationB.nodeId == nodeB.nodeId, "Node B registration")
	val duplicateRegistration = nodeA.engine.register(REGISTRATION_SECRET).requireOk("re-register A")
	check(!duplicateRegistration.created, "Duplicate registration must be idempotent")

	nodeA.engine.trustNode(nodeB.nodeId, nodeB.identity.publicKey)
	nodeB.engine.trustNode(nodeA.nodeId, nodeA.identity.publicKey)

	val spaceId = createMeshSpaceId()
	val groupKey = generateMeshGroupKey()
	nodeA.engine.addSpaceKey(spaceId, 0, groupKey)
	nodeB.engine.addSpaceKey(spaceId, 0, groupKey)

	relay.online = false
	val created = nodeA.engine.createMessage(spaceId, "hola malla")
	val localMessage = nodeA.engine.listMessages(spaceId).single()
	check(localMessage.eventId == created.eventId, "Local create must be projected immediately")
	check(localMessage.content == "hola malla" && !localMessage.isDeleted, "Local message content")
	check(nodeA.store.outboxSize() == 1, "Offline create must remain in the outbox")
	val offlinePublish = nodeA.engine.publishPending()
	check(offlinePublish.accepted == 0 && offlinePublish.remaining == 1, "Offline publish counters")
	check(offlinePublish.error is MeshSyncError.Relay, "Offline publish must report a relay error")
	check(offlinePublish.nextRetryAtMs != null, "Offline publish must schedule a retry")
	check(!offlinePublish.exhausted, "First offline failure must not exhaust retries")
	check(nodeA.store.outboxSize() == 1, "Offline publish must not drop the outbox entry")
	val firstRetryAt = offlinePublish.nextRetryAtMs!!
	check(firstRetryAt > now, "Scheduled retry must be in the future")
	val firstQueued = nodeA.store.listOutbox(10).single()
	check(firstQueued.attempts == 1 && firstQueued.nextAttemptAtMs == firstRetryAt, "Persisted outbox retry metadata")
	val blockedPublish = nodeA.engine.publishPending()
	check(
		blockedPublish.accepted == 0 && blockedPublish.error == null &&
			blockedPublish.nextRetryAtMs == firstRetryAt,
		"Publish must respect the persisted next attempt time",
	)
	check(nodeA.store.listOutbox(10).single().attempts == 1, "Backoff wait must not increment attempts")

	now = firstRetryAt
	val secondOfflinePublish = nodeA.engine.publishPending()
	check(secondOfflinePublish.error is MeshSyncError.Relay, "Second offline failure reports relay error")
	val secondRetryAt = secondOfflinePublish.nextRetryAtMs
	check(secondRetryAt != null && secondRetryAt > firstRetryAt, "Backoff must grow after the second failure")
	val secondQueued = nodeA.store.listOutbox(10).single()
	check(
		secondQueued.attempts == 2 && secondQueued.nextAttemptAtMs == secondRetryAt,
		"Second failure must persist attempts and next attempt time",
	)

	relay.online = true
	now = secondRetryAt!!
	val published = nodeA.engine.publishPending()
	check(published.accepted == 1 && published.remaining == 0, "Online publish counters")
	check(published.error == null, "Online publish must succeed")
	check(nodeA.store.outboxSize() == 0, "Successful publish must remove the outbox entry")
	check(relay.storedEventCount(nodeA.nodeId) == 1, "Relay must store the published event")
	val duplicatePush = nodeA.client.pushEvent(created).requireOk("duplicate push")
	check(duplicatePush.duplicate, "Republishing an event must deduplicate on the relay")

	val firstPullB = nodeB.engine.pullOrigin(nodeA.nodeId)
	check(firstPullB.error == null, "Node B pull must succeed")
	check(firstPullB.applied == 1 && firstPullB.duplicates == 0 && firstPullB.cursor == 1L, "Node B first pull counters")
	check(relay.cursor(nodeB.nodeId, nodeA.nodeId) == 1L, "ACK must advance the relay cursor")
	val firstMessageB = nodeB.engine.listMessages(spaceId).single()
	check(firstMessageB.eventId == created.eventId, "Node B must receive the same message id")
	check(firstMessageB.content == "hola malla", "Node B must decrypt the message")
	check(firstMessageB.authorUserId == USER_ID && firstMessageB.authorDeviceId == nodeA.nodeId, "Node B author projection")

	val idlePull = nodeB.engine.pullOrigin(nodeA.nodeId)
	check(idlePull.error == null && idlePull.applied == 0 && idlePull.cursor == 1L, "Idle pull must not reapply")
	check(nodeB.engine.listMessages(spaceId).size == 1, "Idle pull must not duplicate messages")

	now += 1000
	val editFromB = nodeB.engine.editMessage(created.eventId, "edit local B")
	val editedLocalB = nodeB.engine.listMessages(spaceId).single()
	check(editedLocalB.content == "edit local B" && editedLocalB.editedAt != null, "Local edit projection")
	val publishEdit = nodeB.engine.publishPending()
	check(publishEdit.accepted == 1 && publishEdit.error == null, "Node B edit publish")
	check(nodeA.engine.getMessage(created.eventId)?.content == "hola malla", "Node A must still see pre-edit state")

	now += 1000
	val deletedEvent = nodeA.engine.deleteMessage(created.eventId)
	check(deletedEvent != null, "Delete must create an event")
	val deletedLocalA = nodeA.engine.getMessage(created.eventId)!!
	check(deletedLocalA.isDeleted && deletedLocalA.content.isEmpty(), "Local delete projection")
	check(nodeA.engine.deleteMessage(created.eventId) == null, "Repeated local delete must be idempotent")
	val publishDelete = nodeA.engine.publishPending()
	check(publishDelete.accepted == 1 && publishDelete.error == null, "Node A delete publish")

	val pullsBFromA = nodeA.engine.pullOrigin(nodeB.nodeId)
	check(pullsBFromA.error == null && pullsBFromA.applied == 1 && pullsBFromA.cursor == 1L, "Node A pulls Node B edit")
	check(nodeA.engine.getMessage(created.eventId)!!.isDeleted, "Delete must not be undone by a late edit")
	check(nodeA.engine.listMessages(spaceId).size == 1, "Late edit must not create a duplicate")

	val pullsAFromB = nodeB.engine.pullOrigin(nodeA.nodeId)
	check(pullsAFromB.error == null && pullsAFromB.applied == 1 && pullsAFromB.cursor == 2L, "Node B pulls Node A delete")
	val convergedA = nodeA.engine.getMessage(created.eventId)!!
	val convergedB = nodeB.engine.getMessage(created.eventId)!!
	check(convergedA.isDeleted && convergedB.isDeleted, "Delete must converge on both nodes")
	check(convergedA.content.isEmpty() && convergedB.content.isEmpty(), "Deleted content must be scrubbed")
	check(convergedA.deletedAt == convergedB.deletedAt, "Delete timestamp must converge")
	check(convergedA == convergedB, "Both nodes must project an identical tombstone")
	check(nodeA.store.listEvents().size == 3 && nodeB.store.listEvents().size == 3, "Event logs must converge")
	check(nodeA.engine.listMessages(spaceId).size == 1 && nodeB.engine.listMessages(spaceId).size == 1, "No duplicate messages")

	now += 1000
	val offlineCreated = nodeA.engine.createMessage(spaceId, "mensaje offline")
	val publishOfflineMessage = nodeA.engine.publishPending()
	check(publishOfflineMessage.accepted == 1 && publishOfflineMessage.error == null, "Offline message publish")
	val catchUpB = nodeB.engine.pullOrigin(nodeA.nodeId)
	check(catchUpB.error == null && catchUpB.applied == 1 && catchUpB.cursor == 3L, "Node B catch-up pull")
	check(nodeB.engine.getMessage(offlineCreated.eventId)?.content == "mensaje offline", "Catch-up message content")
	check(nodeB.engine.listMessages(spaceId).size == 2, "Catch-up message count")

	now += 1000
	nodeA.engine.createMessage(spaceId, "tercero")
	now += 1000
	nodeA.engine.createMessage(spaceId, "cuarto")
	now += 1000
	nodeA.engine.createMessage(spaceId, "quinto")
	val publishBatch = nodeA.engine.publishPending()
	check(publishBatch.accepted == 3 && publishBatch.error == null, "Batch publish must preserve order")
	val paginatedPull = nodeB.engine.pullOrigin(nodeA.nodeId)
	check(paginatedPull.error == null, "Paginated pull must succeed: ${paginatedPull.error}")
	check(
		paginatedPull.applied == 3 && paginatedPull.cursor == 6L,
		"Paginated pull must traverse every page: applied=${paginatedPull.applied} cursor=${paginatedPull.cursor}",
	)
	check(nodeB.engine.listMessages(spaceId).size == 5, "Paginated pull message count")
	check(relay.cursor(nodeB.nodeId, nodeA.nodeId) == 6L, "Paginated pull ACK cursor")

	val resync = nodeA.engine.resync().requireOk("resync")
	check(resync.lastSyncAt != null, "Resync must return last_sync_at")

	val foreign = newNode()
	foreign.engine.register(REGISTRATION_SECRET).requireOk("register foreign")
	foreign.engine.trustNode(nodeA.nodeId, nodeA.identity.publicKey)
	val foreignPull = foreign.engine.pullOrigin(nodeA.nodeId)
	check(foreignPull.error == null, "Foreign pull must not fail on unknown spaces")
	check(foreignPull.skippedUnknownSpace == 6 && foreignPull.applied == 0, "Foreign node must skip unknown spaces")
	check(foreignPull.cursor == 6L, "Foreign node cursor must advance over skipped events")
	check(foreign.engine.listMessages(spaceId).isEmpty(), "Foreign node must not apply unreadable events")
	check(foreign.store.listEvents().isEmpty(), "Foreign node must not store unreadable events")
	check(foreign.store.inboxSize() == 6, "Foreign node must persist skipped envelopes in the inbox")
	val pendingRetry = foreign.engine.retryInbox()
	check(
		pendingRetry.applied == 0 && pendingRetry.missingKey == 6 && pendingRetry.remaining == 6,
		"Inbox retry must keep events whose space key is still missing",
	)
	foreign.engine.addSpaceKey(spaceId, 0, groupKey)
	check(foreign.store.inboxSize() == 0, "New space key must drain decrypted inbox events")
	check(foreign.store.listEvents().size == 6, "Backfilled events must enter the event log")
	check(foreign.engine.listMessages(spaceId).size == 5, "Backfilled events must rebuild message projections")
	check(foreign.engine.getMessage(offlineCreated.eventId)?.content == "mensaje offline", "Backfilled message content")

	relay.online = false
	val offlinePull = nodeB.engine.pullOrigin(nodeA.nodeId)
	check(offlinePull.error is MeshSyncError.Relay, "Offline pull must report a relay error")
	check(offlinePull.cursor == 6L, "Offline pull must keep the local cursor")
	relay.online = true

	val exhaustedNode = newNode(
		retryPolicy = MeshRetryPolicy(
			baseDelayMs = 1_000L,
			maxDelayMs = 1_000L,
			maxAttempts = 1,
			jitterRatio = 0.0,
		),
	)
	exhaustedNode.engine.register(REGISTRATION_SECRET).requireOk("register exhausted node")
	exhaustedNode.engine.addSpaceKey(spaceId, 0, groupKey)
	relay.online = false
	val exhaustedEvent = exhaustedNode.engine.createMessage(spaceId, "agotar reintentos")
	val firstExhaustAttempt = exhaustedNode.engine.publishPending()
	check(
		firstExhaustAttempt.error is MeshSyncError.Relay && !firstExhaustAttempt.exhausted,
		"First failure must schedule the allowed retry",
	)
	check(firstExhaustAttempt.nextRetryAtMs == now + 1_000L, "Fixed retry policy must schedule exact delay")
	now = firstExhaustAttempt.nextRetryAtMs!!
	val exhaustedPublish = exhaustedNode.engine.publishPending()
	check(exhaustedPublish.exhausted, "Publish must report exhausted retry policy")
	check(
		(exhaustedPublish.error as? MeshSyncError.Protocol)?.code == "outbox_exhausted",
		"Exhausted outbox must report outbox_exhausted",
	)
	check(exhaustedPublish.nextRetryAtMs == null, "Exhausted outbox must not schedule another retry")
	val exhaustedEntry = exhaustedNode.store.listOutbox(10).single()
	check(
		exhaustedEntry.attempts == 2 && exhaustedEntry.nextAttemptAtMs == Long.MAX_VALUE,
		"Exhausted retry metadata must persist",
	)
	val stillExhausted = exhaustedNode.engine.publishPending()
	check(stillExhausted.exhausted && stillExhausted.error is MeshSyncError.Protocol, "Exhausted entry remains paused")
	check(exhaustedNode.engine.requeueOutbox(exhaustedEvent.eventId), "Requeue must reset an exhausted entry")
	check(!exhaustedNode.engine.requeueOutbox("missing-event"), "Requeue must reject unknown events")
	val requeued = exhaustedNode.store.listOutbox(10).single()
	check(requeued.attempts == 0 && requeued.nextAttemptAtMs == 0L, "Requeue must reset attempts and backoff")
	relay.online = true
	val publishedAfterRequeue = exhaustedNode.engine.publishPending()
	check(
		publishedAfterRequeue.accepted == 1 && publishedAfterRequeue.remaining == 0 &&
			publishedAfterRequeue.error == null,
		"Requeued entry must publish successfully",
	)

	println("mesh sync: all checks passed")
}
