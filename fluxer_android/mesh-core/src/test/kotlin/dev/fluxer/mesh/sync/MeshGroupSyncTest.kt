// SPDX-License-Identifier: AGPL-3.0-or-later

package dev.fluxer.mesh.sync

import dev.fluxer.mesh.MeshEncryptionIdentity
import dev.fluxer.mesh.MeshEventException
import dev.fluxer.mesh.MeshSigningIdentity
import dev.fluxer.mesh.createMeshEvent
import dev.fluxer.mesh.createMeshEventId
import dev.fluxer.mesh.createMeshSpaceId
import dev.fluxer.mesh.decodeBase64Url
import dev.fluxer.mesh.decryptMeshEventContent
import dev.fluxer.mesh.encodeBase64Url
import dev.fluxer.mesh.generateMeshEncryptionIdentity
import dev.fluxer.mesh.generateMeshGroupKey
import dev.fluxer.mesh.generateMeshSigningIdentity
import dev.fluxer.mesh.json.MeshJson
import dev.fluxer.mesh.relay.MeshRelayClient
import dev.fluxer.mesh.relay.MeshRelayResult
import dev.fluxer.mesh.signMeshBytes

private const val GROUP_USER_ID = "100000000000000001"
private const val GROUP_REGISTRATION_SECRET = "group-secret"
private const val GROUP_BASE_TIME_MS = 1797537600000L

private class GroupHarness(
	val engine: MeshSyncEngine,
	val store: InMemoryMeshLocalStore,
	val identity: MeshSigningIdentity,
	val encryptionIdentity: MeshEncryptionIdentity,
	val client: MeshRelayClient,
) {
	val nodeId: String get() = identity.nodeId
	val member: MeshGroupMember
		get() = MeshGroupMember(
			userId = GROUP_USER_ID,
			deviceId = identity.nodeId,
			encryptionPublicKey = encryptionIdentity.publicKeyBase64Url,
		)
}

private fun groupCheck(condition: Boolean, message: String) {
	if (!condition) throw AssertionError(message)
}

private fun <T> MeshRelayResult<T>.groupRequireOk(label: String): T =
	when (this) {
		is MeshRelayResult.Ok -> value
		is MeshRelayResult.Failed -> throw AssertionError("$label failed: ${error.message}")
	}

private fun expectMeshEventError(code: String, label: String, block: () -> Unit) {
	try {
		block()
	} catch (error: MeshEventException) {
		groupCheck(error.code == code, "$label: expected $code, got ${error.code}")
		return
	}
	throw AssertionError("$label: expected MeshEventException($code)")
}

fun main() {
	var now = GROUP_BASE_TIME_MS
	val clock: () -> Long = { now }
	val relay = InMemoryMeshRelay(clock, GROUP_REGISTRATION_SECRET)

	fun newNode(pageLimit: Int = 2): GroupHarness {
		val identity = generateMeshSigningIdentity()
		val encryptionIdentity = generateMeshEncryptionIdentity()
		val store = InMemoryMeshLocalStore()
		val client = MeshRelayClient(identity, relay, clock)
		val engine = MeshSyncEngine(
			identity = identity,
			userId = GROUP_USER_ID,
			store = store,
			relay = client,
			clock = clock,
			pageLimit = pageLimit,
			encryptionIdentity = encryptionIdentity,
		)
		return GroupHarness(engine, store, identity, encryptionIdentity, client)
	}

	val nodeA = newNode()
	val nodeB = newNode()
	val nodeC = newNode()
	nodeA.engine.register(GROUP_REGISTRATION_SECRET).groupRequireOk("register A")
	nodeB.engine.register(GROUP_REGISTRATION_SECRET).groupRequireOk("register B")
	nodeC.engine.register(GROUP_REGISTRATION_SECRET).groupRequireOk("register C")

	nodeA.engine.trustNode(nodeB.nodeId, nodeB.identity.publicKey)
	nodeA.engine.trustNode(nodeC.nodeId, nodeC.identity.publicKey)
	nodeB.engine.trustNode(nodeA.nodeId, nodeA.identity.publicKey)
	nodeB.engine.trustNode(nodeC.nodeId, nodeC.identity.publicKey)
	nodeC.engine.trustNode(nodeA.nodeId, nodeA.identity.publicKey)
	nodeC.engine.trustNode(nodeB.nodeId, nodeB.identity.publicKey)

	val spoofSpaceId = createMeshSpaceId()
	val spoofContent = buildMessageCreateContent(
		author = MeshAuthor(GROUP_USER_ID, nodeA.nodeId),
		content = "autor falso",
		createdAt = "2026-12-18T00:00:00.000Z",
	)
	val spoofEvent = createMeshEvent(
		eventId = createMeshEventId(),
		origin = nodeB.nodeId,
		seq = 1,
		spaceId = spoofSpaceId,
		epoch = 0,
		occurredAt = "2026-12-18T00:00:00.000Z",
		content = spoofContent,
		groupKey = generateMeshGroupKey(),
		prevHash = null,
		sign = { bytes -> signMeshBytes(bytes, nodeB.identity.privateKey) },
	)
	val spoofStore = InMemoryMeshLocalStore()
	val spoofIngest = spoofStore.ingestRemoteEvent(spoofEvent, spoofContent)
	groupCheck(spoofIngest.status == MeshIngestStatus.IGNORED, "Content author device must match event origin")
	groupCheck(spoofStore.listMessages(spoofSpaceId).isEmpty(), "Spoofed author content must not project")

	val groupA = nodeA.engine.createGroup(
		kind = "dm_group",
		name = "Equipo mesh",
		initialMembers = listOf(nodeB.member, nodeC.member),
	)
	val spaceId = groupA.spaceId
	groupCheck(groupA.adminUserId == GROUP_USER_ID, "Creator must be group admin")
	groupCheck(groupA.kind == "dm_group" && groupA.name == "Equipo mesh", "Group metadata")
	groupCheck(
		groupA.members.map { it.deviceId }.toSet() == setOf(nodeA.nodeId, nodeB.nodeId, nodeC.nodeId),
		"Group must contain the creator and both invited devices",
	)
	groupCheck(nodeA.store.outboxSize() == 4, "Group setup must enqueue meta, self and two invites")
	val publishSetup = nodeA.engine.publishPending()
	groupCheck(publishSetup.accepted == 4 && publishSetup.error == null, "Publish group setup")
	groupCheck(relay.storedEventCount(nodeA.nodeId) == 4, "Relay stores group setup events")

	val inviteB = nodeA.engine.createGroupInvite(
		spaceId = spaceId,
		recipientNodeId = nodeB.nodeId,
		recipientPublicKey = nodeB.encryptionIdentity.publicKey,
	)
	val inviteC = nodeA.engine.createGroupInvite(
		spaceId = spaceId,
		recipientNodeId = nodeC.nodeId,
		recipientPublicKey = nodeC.encryptionIdentity.publicKey,
	)
	val inviteBJson = MeshJson.canonical(inviteB.toJson())
	val inviteCJson = MeshJson.canonical(inviteC.toJson())

	expectMeshEventError("invalid_invite", "Invite for another node") {
		nodeC.engine.acceptGroupInvite(inviteBJson)
	}
	val tamperedCiphertext = decodeBase64Url(inviteB.envelope.ciphertext)!!.also {
		it[0] = (it[0].toInt() xor 1).toByte()
	}
	val tamperedInvite = inviteB.copy(
		envelope = inviteB.envelope.copy(ciphertext = encodeBase64Url(tamperedCiphertext)),
	).toJson()
	expectMeshEventError("invalid_invite", "Tampered invite envelope") {
		nodeB.engine.acceptGroupInvite(MeshJson.canonical(tamperedInvite))
	}

	nodeB.engine.acceptGroupInvite(inviteBJson)
	nodeC.engine.acceptGroupInvite(inviteCJson)
	groupCheck(nodeB.store.getSpaceKey(spaceId, 0) != null, "Node B must import epoch 0 key")
	groupCheck(nodeC.store.getSpaceKey(spaceId, 0) != null, "Node C must import epoch 0 key")
	groupCheck(
		nodeB.store.getSpaceKey(spaceId, 0)!!.contentEquals(nodeA.store.getSpaceKey(spaceId, 0)!!),
		"Node B must unwrap the same group key",
	)

	val pullBSetup = nodeB.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullBSetup.error == null && pullBSetup.applied == 4 && pullBSetup.cursor == 4L, "Node B group setup pull")
	val groupB = nodeB.engine.getGroup(spaceId)
	groupCheck(groupB == groupA, "Node B must project the same group membership")
	val pullCSetup = nodeC.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullCSetup.error == null && pullCSetup.applied == 4 && pullCSetup.cursor == 4L, "Node C group setup pull")
	groupCheck(nodeC.engine.getGroup(spaceId) == groupA, "Node C must project the same group membership")

	val messageEpoch0 = nodeA.engine.createMessage(spaceId, "hola grupo")
	nodeA.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Publish epoch 0 message")
	}
	val pullBMessage = nodeB.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullBMessage.error == null && pullBMessage.applied == 1 && pullBMessage.cursor == 5L, "Node B message pull")
	groupCheck(nodeB.engine.getMessage(messageEpoch0.eventId)?.content == "hola grupo", "Node B reads epoch 0 message")
	val pullCMessage = nodeC.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullCMessage.error == null && pullCMessage.applied == 1 && pullCMessage.cursor == 5L, "Node C message pull")
	groupCheck(nodeC.engine.getMessage(messageEpoch0.eventId)?.content == "hola grupo", "Node C reads epoch 0 message")

	now += 1000
	val rotate1 = nodeA.engine.rotateGroupKey(spaceId)
	groupCheck(nodeA.store.latestSpaceEpoch(spaceId) == 1L, "Node A switches to epoch 1")
	nodeA.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Publish epoch 1 rotation")
	}
	val pullBRotate1 = nodeB.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullBRotate1.error == null && pullBRotate1.applied == 1, "Node B rotation pull")
	groupCheck(nodeB.store.latestSpaceEpoch(spaceId) == 1L, "Node B unwraps epoch 1 key")
	groupCheck(
		nodeB.store.getSpaceKey(spaceId, 1)!!.contentEquals(nodeA.store.getSpaceKey(spaceId, 1)!!),
		"Node B epoch 1 key matches Node A",
	)
	val pullCRotate1 = nodeC.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullCRotate1.error == null && pullCRotate1.applied == 1, "Node C rotation pull")
	groupCheck(nodeC.store.latestSpaceEpoch(spaceId) == 1L, "Node C unwraps epoch 1 key")

	now += 1000
	val messageEpoch1 = nodeA.engine.createMessage(spaceId, "mensaje epoca 1")
	nodeA.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Publish epoch 1 message")
	}
	groupCheck(nodeB.engine.pullOrigin(nodeA.nodeId).error == null, "Node B epoch 1 pull")
	groupCheck(nodeB.engine.getMessage(messageEpoch1.eventId)?.content == "mensaje epoca 1", "Node B reads epoch 1 message")
	groupCheck(nodeC.engine.pullOrigin(nodeA.nodeId).error == null, "Node C epoch 1 pull")
	groupCheck(nodeC.engine.getMessage(messageEpoch1.eventId)?.content == "mensaje epoca 1", "Node C reads epoch 1 message")

	now += 1000
	nodeA.engine.removeGroupMember(spaceId, GROUP_USER_ID, nodeC.nodeId)
	groupCheck(
		nodeA.engine.getGroup(spaceId)?.members?.map { it.deviceId }?.toSet() == setOf(nodeA.nodeId, nodeB.nodeId),
		"Node A removes Node C from membership",
	)
	nodeA.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Publish member removal")
	}
	groupCheck(nodeB.engine.pullOrigin(nodeA.nodeId).error == null, "Node B removal pull")
	groupCheck(
		nodeB.engine.getGroup(spaceId)?.members?.map { it.deviceId }?.toSet() == setOf(nodeA.nodeId, nodeB.nodeId),
		"Node B projects Node C removal",
	)
	groupCheck(nodeC.engine.pullOrigin(nodeA.nodeId).error == null, "Node C removal pull")
	groupCheck(
		nodeC.engine.getGroup(spaceId)?.members?.map { it.deviceId }?.toSet() == setOf(nodeA.nodeId, nodeB.nodeId),
		"Node C projects its own removal",
	)
	expectMeshEventError("forbidden_member", "Removed Node C cannot create messages") {
		nodeC.engine.createMessage(spaceId, "fuera del grupo")
	}

	now += 1000
	val rotate2 = nodeA.engine.rotateGroupKey(spaceId)
	groupCheck(nodeA.store.latestSpaceEpoch(spaceId) == 2L, "Node A switches to epoch 2")
	val rotate2Content = parseMeshContent(
		decryptMeshEventContent(rotate2, nodeA.store.getSpaceKey(spaceId, 1)!!),
	) as MeshContentAction.GroupKeyRotate
	groupCheck(
		rotate2Content.envelopes.map { it.recipientNodeId }.toSet() == setOf(nodeA.nodeId, nodeB.nodeId),
		"Epoch 2 envelopes must exclude the removed node",
	)
	nodeA.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Publish epoch 2 rotation")
	}
	val pullBRotate2 = nodeB.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullBRotate2.error == null && pullBRotate2.applied == 1, "Node B epoch 2 rotation pull")
	groupCheck(nodeB.store.latestSpaceEpoch(spaceId) == 2L, "Node B unwraps epoch 2 key")
	groupCheck(
		nodeB.store.getSpaceKey(spaceId, 2)!!.contentEquals(nodeA.store.getSpaceKey(spaceId, 2)!!),
		"Node B epoch 2 key matches Node A",
	)

	val pullCRotate2 = nodeC.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullCRotate2.error == null && pullCRotate2.applied == 1, "Node C can process rotation event with old epoch")
	groupCheck(nodeC.store.getSpaceKey(spaceId, 2) == null, "Removed Node C must not receive epoch 2 key")

	now += 1000
	val secretEpoch2 = nodeA.engine.createMessage(spaceId, "secreto epoca 2")
	nodeA.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Publish epoch 2 message")
	}
	val pullBEpoch2 = nodeB.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullBEpoch2.error == null && pullBEpoch2.applied == 1, "Node B epoch 2 message pull")
	groupCheck(nodeB.engine.getMessage(secretEpoch2.eventId)?.content == "secreto epoca 2", "Node B reads epoch 2")
	val pullCEpoch2 = nodeC.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullCEpoch2.error == null, "Node C epoch 2 pull must not fail")
	groupCheck(pullCEpoch2.skippedUnknownSpace == 1, "Removed Node C must skip epoch 2 events")
	groupCheck(nodeC.engine.getMessage(secretEpoch2.eventId) == null, "Removed Node C must not read epoch 2")
	groupCheck(
		nodeC.engine.listMessages(spaceId).none { it.content == "secreto epoca 2" },
		"Removed Node C message projection must exclude epoch 2",
	)
	groupCheck(nodeC.store.inboxSize() == 1, "Node C must retain the undecryptable epoch 2 envelope")

	now += 1000
	val messageFromB = nodeB.engine.createMessage(spaceId, "desde B epoca 2")
	groupCheck(nodeB.store.outboxSize() == 1, "Node B message must be queued")
	nodeB.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Node B epoch 2 publish")
	}
	val pullAFromB = nodeA.engine.pullOrigin(nodeB.nodeId)
	groupCheck(pullAFromB.error == null && pullAFromB.applied == 1, "Node A pulls Node B epoch 2 message")
	groupCheck(nodeA.engine.getMessage(messageFromB.eventId)?.content == "desde B epoca 2", "Node A reads Node B message")
	groupCheck(nodeA.engine.getMessage(messageFromB.eventId)?.authorDeviceId == nodeB.nodeId, "Node A sees Node B device")

	now += 1000
	nodeA.engine.addGroupMember(spaceId, nodeC.member)
	nodeA.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Publish Node C re-add")
	}
	groupCheck(nodeC.engine.pullOrigin(nodeA.nodeId).error == null, "Node C pulls its re-add")
	groupCheck(nodeC.store.inboxSize() == 2, "Epoch 2 envelopes must wait for the key")
	val backfillInvite = nodeA.engine.createGroupInvite(
		spaceId = spaceId,
		recipientNodeId = nodeC.nodeId,
		recipientPublicKey = nodeC.encryptionIdentity.publicKey,
		epoch = 2,
	)
	nodeC.engine.acceptGroupInvite(MeshJson.canonical(backfillInvite.toJson()))
	groupCheck(nodeC.store.inboxSize() == 0, "Imported epoch 2 key must drain Node C inbox")
	groupCheck(
		nodeC.engine.getMessage(secretEpoch2.eventId)?.content == "secreto epoca 2",
		"Node C must decrypt the backfilled epoch 2 message",
	)
	groupCheck(
		nodeC.engine.getGroup(spaceId)?.members?.map { it.deviceId }?.toSet() ==
			setOf(nodeA.nodeId, nodeB.nodeId, nodeC.nodeId),
		"Node C must project its own re-addition after key backfill",
	)

	val nodeD = newNode()
	nodeD.engine.register(GROUP_REGISTRATION_SECRET).groupRequireOk("register D")
	now += 1000
	nodeA.engine.addGroupMember(spaceId, nodeD.member)
	nodeA.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Publish Node D member add")
	}
	val inviteD0 = nodeA.engine.createGroupInvite(
		spaceId = spaceId,
		recipientNodeId = nodeD.nodeId,
		recipientPublicKey = nodeD.encryptionIdentity.publicKey,
		epoch = 0,
	)
	val inviteD2 = nodeA.engine.createGroupInvite(
		spaceId = spaceId,
		recipientNodeId = nodeD.nodeId,
		recipientPublicKey = nodeD.encryptionIdentity.publicKey,
		epoch = 2,
	)
	nodeD.engine.acceptGroupInvite(MeshJson.canonical(inviteD0.toJson()))
	nodeD.engine.acceptGroupInvite(MeshJson.canonical(inviteD2.toJson()))
	val pullD = nodeD.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullD.error == null && pullD.cursor == 12L, "Node D initial group pull")
	groupCheck(pullD.skippedUnknownSpace == 3, "Node D must skip epoch 1 without its key")
	groupCheck(
		nodeD.engine.getGroup(spaceId)?.members?.map { it.deviceId }?.toSet() ==
			setOf(nodeA.nodeId, nodeB.nodeId, nodeC.nodeId, nodeD.nodeId),
		"Node D must join the projected group",
	)
	groupCheck(nodeD.store.getSpaceKey(spaceId, 1) == null, "Node D must still miss epoch 1")
	groupCheck(nodeD.store.inboxSize() == 3, "Node D must retain epoch 1 envelopes")

	now += 1000
	nodeA.engine.sendGroupKeyEnvelope(spaceId, nodeD.nodeId, epoch = 1)
	nodeA.engine.publishPending().also {
		groupCheck(it.accepted == 1 && it.error == null, "Publish epoch 1 key envelope")
	}
	val pullDEnvelope = nodeD.engine.pullOrigin(nodeA.nodeId)
	groupCheck(pullDEnvelope.error == null && pullDEnvelope.applied == 1, "Node D key envelope pull")
	groupCheck(nodeD.store.getSpaceKey(spaceId, 1) != null, "Node D imports epoch 1 from key envelope")
	groupCheck(nodeD.store.inboxSize() == 0, "Epoch 1 key must drain Node D inbox")
	groupCheck(
		nodeD.engine.getMessage(messageEpoch1.eventId)?.content == "mensaje epoca 1",
		"Node D must decrypt the backfilled epoch 1 message",
	)

	println("mesh group and key rotation: all checks passed")
}
