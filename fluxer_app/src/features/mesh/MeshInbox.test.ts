// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import {MeshInboxRelayClient} from '@app/features/mesh/MeshInboxRelayClient';
import {syncMeshInbox} from '@app/features/mesh/MeshInboxSync';
import {
	buildRelaySigningBytes,
	generateMeshWebIdentity,
	openMeshEnvelope,
	sealMeshEnvelope,
	verifyMeshBytes,
} from '@app/features/mesh/MeshWebCrypto';

const NOW = Date.now() + 24 * 60 * 60 * 1000;
const SPACE = 'sp_fixtureSpaceId1234567890';

test('seals and opens encrypted inbox envelopes only for target devices', async () => {
	const sender = await generateMeshWebIdentity();
	const deviceA = await generateMeshWebIdentity();
	const deviceB = await generateMeshWebIdentity();
	assert.match(sender.nodeId, /^node_[0-9a-f]{32}$/);
	assert.notEqual(deviceA.nodeId, deviceB.nodeId);

	const sealed = await sealMeshEnvelope({
		identity: sender,
		messageId: 'msg_web_01',
		spaceId: SPACE,
		targets: [
			{nodeId: deviceA.nodeId, encryptionPublicKey: deviceA.encryptionPublicKey},
			{nodeId: deviceB.nodeId, encryptionPublicKey: deviceB.encryptionPublicKey},
		],
		payload: {
			message_id: 'msg_web_01',
			space_id: SPACE,
			kind: 'message',
			body: {content: 'hola solo dispositivos destino', attachments: []},
		},
		createdAt: new Date(NOW),
		expiresAt: new Date(NOW + 60_000),
	});

	await assert.rejects(() => openMeshEnvelope(sealed.serialized, sender), /not addressed/);
	const opened = await openMeshEnvelope(sealed.serialized, deviceA, {now: new Date(NOW)});
	assert.equal(opened.envelope.sender_node_id, sender.nodeId);
	assert.equal(opened.envelope.keys.length, 2);
	assert.deepEqual(opened.payload, {
		message_id: 'msg_web_01',
		space_id: SPACE,
		kind: 'message',
		body: {content: 'hola solo dispositivos destino', attachments: []},
	});

	const tampered = JSON.parse(sealed.serialized) as {payload: {ciphertext: string}};
	tampered.payload.ciphertext =
		(tampered.payload.ciphertext.startsWith('A') ? 'B' : 'A') + tampered.payload.ciphertext.slice(1);
	await assert.rejects(() => openMeshEnvelope(JSON.stringify(tampered), deviceA, {now: new Date(NOW)}));

	const expiredAt = new Date(NOW + 60_001);
	await assert.rejects(() => openMeshEnvelope(sealed.serialized, deviceA, {now: expiredAt}), /expired/);
});

test('syncs the inbox and acknowledges only after local storage succeeds', async () => {
	const sender = await generateMeshWebIdentity();
	const receiver = await generateMeshWebIdentity();
	const relayKeyByNode = new Map([
		[sender.nodeId, sender.signingPublicKey],
		[receiver.nodeId, receiver.signingPublicKey],
	]);
	const entries: Array<Record<string, unknown>> = [];
	const acked: Array<string> = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
		assert.equal(url.origin, 'https://relay.example');
		const headers = new Headers(init?.headers);
		const nodeId = headers.get('x-fluxer-node-id') ?? '';
		const publicKey = relayKeyByNode.get(nodeId);
		if (!publicKey) throw new Error(`unknown node ${nodeId}`);
		const body = String(init?.body ?? '');
		const timestamp = headers.get('x-fluxer-timestamp') ?? '';
		const signature = headers.get('x-fluxer-signature') ?? '';
		const valid = await verifyMeshBytes(
			await buildRelaySigningBytes({method: 'POST', path: `${url.pathname.replace(/^\/api(?=\/relay\/)/, '')}${url.search}`, timestamp, body}),
			signature,
			publicKey,
		);
		assert.equal(valid, true);
		const payload = JSON.parse(body) as Record<string, unknown>;
		if (url.pathname === '/api/relay/v2/inbox/enqueue') {
			entries.push({
				message_id: payload.message_id,
				sender_node_id: nodeId,
				space_id: payload.space_id,
				envelope: payload.envelope,
				expires_at: new Date(NOW + 60_000).toISOString(),
				target_count: (payload.target_devices as Array<string>).length,
			});
			return new Response(JSON.stringify({ok: true, duplicate: false, target_count: 1, expires_at: ''}), {
				status: 202,
			});
		}
		if (url.pathname === '/api/relay/v2/inbox/pull') {
			return new Response(JSON.stringify({ok: true, entries, has_more: false}), {status: 200});
		}
		if (url.pathname === '/api/relay/v2/inbox/ack') {
			acked.push(String(payload.message_id));
			const index = entries.findIndex((entry) => entry.message_id === payload.message_id);
			if (index >= 0) entries.splice(index, 1);
			return new Response(JSON.stringify({ok: true, remaining: 0, deleted: true}), {status: 200});
		}
		return new Response(JSON.stringify({error: 'not_found'}), {status: 404});
	}) as typeof fetch;

	const senderRelay = new MeshInboxRelayClient({
		identity: sender,
		baseUrl: 'https://relay.example/api',
		fetchImpl,
		now: () => NOW,
	});
	const sealed = await sealMeshEnvelope({
		identity: sender,
		messageId: 'msg_web_02',
		spaceId: SPACE,
		targets: [{nodeId: receiver.nodeId, encryptionPublicKey: receiver.encryptionPublicKey}],
		payload: {
			message_id: 'msg_web_02',
			space_id: SPACE,
			kind: 'message',
			body: {content: 'entregado una sola vez'},
		},
		createdAt: new Date(NOW),
		expiresAt: new Date(NOW + 60_000),
	});
	await senderRelay.enqueue({
		messageId: 'msg_web_02',
		spaceId: SPACE,
		targetDevices: [receiver.nodeId],
		envelope: sealed.serialized,
	});
	const receiverRelay = new MeshInboxRelayClient({
		identity: receiver,
		baseUrl: 'https://relay.example/api',
		fetchImpl,
		now: () => NOW,
	});

	const failed = await syncMeshInbox({
		identity: receiver,
		relay: receiverRelay,
		onOpened: async () => {
			throw new Error('local storage full');
		},
	});
	assert.equal(failed.opened, 0);
	assert.equal(failed.rejected, 1);
	assert.equal(failed.acknowledged, 0);
	assert.deepEqual(acked, []);
	assert.equal(entries.length, 1);

	const stored: Array<string> = [];
	const synced = await syncMeshInbox({
		identity: receiver,
		relay: receiverRelay,
		onOpened: async (result) => {
			stored.push(String(result.payload.body.content));
		},
	});
	assert.equal(synced.opened, 1);
	assert.equal(synced.acknowledged, 1);
	assert.equal(synced.rejected, 0);
	assert.deepEqual(stored, ['entregado una sola vez']);
	assert.deepEqual(acked, ['msg_web_02']);
	assert.equal(entries.length, 0);
});
