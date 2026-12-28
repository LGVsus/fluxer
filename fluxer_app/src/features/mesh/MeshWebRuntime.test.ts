// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import {
	buildMeshDeviceRegistrationSigningBytes,
	buildRelaySigningBytes,
	generateMeshWebIdentity,
	openMeshEnvelope,
	sealMeshEnvelope,
	verifyMeshBytes,
} from '@app/features/mesh/MeshWebCrypto';
import {MeshWebRuntime} from '@app/features/mesh/MeshWebRuntime';
import type {MeshLocalMessage} from '@app/features/mesh/MeshWebStore';

const NOW = Date.now() + 24 * 60 * 60 * 1000;
const SPACE = 'sp_runtimeFixtureSpace12345';
const CHANNEL_ID = '5001';
const USER_ID = '1001';
const RECIPIENT_USER_ID = '1002';
const AUTH_TOKEN = 'flx_test_token';
const API_BASE = 'https://api.example/api';

class MemoryIdentityStore {
	readonly loadedAccounts: Array<string> = [];

	constructor(private readonly identity: Awaited<ReturnType<typeof generateMeshWebIdentity>>) {}

	async loadOrCreate(accountKey: string) {
		this.loadedAccounts.push(accountKey);
		return this.identity;
	}
}

class MemoryMessageStore {
	readonly messages = new Map<string, MeshLocalMessage>();

	private key(accountKey: string, messageId: string): string {
		return `${accountKey}:${messageId}`;
	}

	async putMessage(accountKey: string, message: MeshLocalMessage): Promise<void> {
		this.messages.set(this.key(accountKey, message.message_id), {...message});
	}

	async listBySpace(accountKey: string, spaceId: string): Promise<Array<MeshLocalMessage>> {
		return [...this.messages.entries()]
			.filter(([key, message]) => key.startsWith(`${accountKey}:`) && message.space_id === spaceId)
			.map(([, message]) => ({...message}));
	}
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
	return JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
}

test('activates a web device, syncs the encrypted inbox, and sends envelopes to recipient devices', async () => {
	const receiver = await generateMeshWebIdentity();
	const sender = await generateMeshWebIdentity();
	const recipient = await generateMeshWebIdentity();
	const identityStore = new MemoryIdentityStore(receiver);
	const messageStore = new MemoryMessageStore();
	const entries: Array<Record<string, unknown>> = [];
	const acked: Array<string> = [];
	let registered = false;
	let registrationTimestamp = '';
	let enqueuedEnvelope = '';
	let enqueuedMessageId = '';

	const sealedInbound = await sealMeshEnvelope({
		identity: sender,
		messageId: 'msg_inbound_1',
		spaceId: SPACE,
		targets: [{nodeId: receiver.nodeId, encryptionPublicKey: receiver.encryptionPublicKey}],
		payload: {
			message_id: 'msg_inbound_1',
			space_id: SPACE,
			kind: 'message',
			body: {content: 'mensaje entrante cifrado'},
		},
		createdAt: new Date(NOW),
		expiresAt: new Date(NOW + 60_000),
	});
	entries.push({
		message_id: 'msg_inbound_1',
		sender_node_id: sender.nodeId,
		space_id: SPACE,
		envelope: sealedInbound.serialized,
		expires_at: new Date(NOW + 60_000).toISOString(),
		target_count: 1,
	});

	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
		assert.equal(url.origin, 'https://api.example');
		if (url.pathname === '/api/relay/v2/devices') {
			assert.equal(url.protocol, 'https:');
			assert.equal(new Headers(init?.headers).get('Authorization'), AUTH_TOKEN);
			const body = parseJsonBody(init);
			registrationTimestamp = String(body.timestamp);
			assert.equal(body.node_id, receiver.nodeId);
			assert.equal(body.signing_public_key, receiver.signingPublicKey);
			assert.equal(body.encryption_public_key, receiver.encryptionPublicKey);
			const valid = await verifyMeshBytes(
				buildMeshDeviceRegistrationSigningBytes({
					userId: USER_ID,
					timestamp: String(body.timestamp),
					nodeId: String(body.node_id),
					signingPublicKey: String(body.signing_public_key),
					encryptionPublicKey: String(body.encryption_public_key),
				}),
				String(body.proof),
				String(body.signing_public_key),
			);
			assert.equal(valid, true);
			registered = true;
			return new Response(
				JSON.stringify({
					ok: true,
					created: true,
					device: {
						user_id: USER_ID,
						node_id: receiver.nodeId,
						signing_public_key: receiver.signingPublicKey,
						encryption_public_key: receiver.encryptionPublicKey,
						created_at: new Date(NOW).toISOString(),
						updated_at: new Date(NOW).toISOString(),
					},
				}),
				{status: 201},
			);
		}
		if (url.pathname === '/api/relay/v2/inbox/pull' || url.pathname === '/api/relay/v2/inbox/ack') {
			const headers = new Headers(init?.headers);
			const timestamp = headers.get('x-fluxer-timestamp') ?? '';
			const signature = headers.get('x-fluxer-signature') ?? '';
			assert.equal(headers.get('x-fluxer-node-id'), receiver.nodeId);
			const valid = await verifyMeshBytes(
				await buildRelaySigningBytes({
					method: 'POST',
					path: `${url.pathname.replace(/^\/api(?=\/relay\/)/, '')}${url.search}`,
					timestamp,
					body: String(init?.body ?? ''),
				}),
				signature,
				receiver.signingPublicKey,
			);
			assert.equal(valid, true);
			if (url.pathname.endsWith('/pull')) {
				return new Response(JSON.stringify({ok: true, entries, has_more: false}), {status: 200});
			}
			const body = parseJsonBody(init);
			acked.push(String(body.message_id));
			const index = entries.findIndex((entry) => entry.message_id === body.message_id);
			if (index >= 0) entries.splice(index, 1);
			return new Response(JSON.stringify({ok: true, remaining: 0, deleted: true}), {status: 200});
		}
		if (url.pathname === '/api/relay/v2/devices/query') {
			assert.equal(new Headers(init?.headers).get('Authorization'), AUTH_TOKEN);
			const body = parseJsonBody(init);
			assert.equal(body.channel_id, CHANNEL_ID);
			assert.deepEqual(body.user_ids, [RECIPIENT_USER_ID]);
			return new Response(
				JSON.stringify({
					ok: true,
					users: [
						{
							user_id: RECIPIENT_USER_ID,
							devices: [
								{
									user_id: RECIPIENT_USER_ID,
									node_id: recipient.nodeId,
									signing_public_key: recipient.signingPublicKey,
									encryption_public_key: recipient.encryptionPublicKey,
									created_at: new Date(NOW).toISOString(),
									updated_at: new Date(NOW).toISOString(),
								},
							],
						},
					],
				}),
				{status: 200},
			);
		}
		if (url.pathname === '/api/relay/v2/inbox/enqueue') {
			const headers = new Headers(init?.headers);
			const valid = await verifyMeshBytes(
				await buildRelaySigningBytes({
					method: 'POST',
					path: url.pathname.replace(/^\/api(?=\/relay\/)/, ''),
					timestamp: headers.get('x-fluxer-timestamp') ?? '',
					body: String(init?.body ?? ''),
				}),
				headers.get('x-fluxer-signature') ?? '',
				receiver.signingPublicKey,
			);
			assert.equal(valid, true);
			const body = parseJsonBody(init);
			enqueuedEnvelope = String(body.envelope);
			enqueuedMessageId = String(body.message_id);
			return new Response(
				JSON.stringify({
					ok: true,
					duplicate: false,
					target_count: 1,
					expires_at: new Date(NOW + 60_000).toISOString(),
				}),
				{status: 202},
			);
		}
		return new Response(JSON.stringify({error: 'not_found'}), {status: 404});
	}) as typeof fetch;

	const runtime = new MeshWebRuntime({
		identityStore,
		messageStore,
		fetchImpl,
		now: () => NOW,
		autoSync: false,
		envelopeTtlMs: 60_000,
	});
	const pushedMessages: Array<MeshLocalMessage> = [];
	const unsubscribe = runtime.subscribeMessages((event) => pushedMessages.push(event.message));
	const snapshot = await runtime.activate({
		accountKey: 'account_1',
		userId: USER_ID,
		authToken: AUTH_TOKEN,
		apiBaseUrl: API_BASE,
	});
	assert.equal(registered, true);
	assert.equal(registrationTimestamp, String(NOW));
	assert.deepEqual(identityStore.loadedAccounts, ['account_1']);
	assert.equal(snapshot.status, 'ready');
	assert.equal(snapshot.nodeId, receiver.nodeId);
	assert.equal(snapshot.lastSync?.opened, 1);
	assert.equal(snapshot.lastSync?.acknowledged, 1);
	assert.deepEqual(acked, ['msg_inbound_1']);
	assert.equal(entries.length, 0);

	const storedInbound = await messageStore.listBySpace('account_1', SPACE);
	assert.equal(storedInbound.length, 1);
	assert.equal(storedInbound[0]?.message_id, 'msg_inbound_1');
	assert.deepEqual(storedInbound[0]?.body, {content: 'mensaje entrante cifrado'});
	assert.equal(pushedMessages.length, 1);

	const sent = await runtime.sendMessage({
		messageId: 'msg_outbound_1',
		spaceId: SPACE,
		channelId: CHANNEL_ID,
		recipientUserIds: [RECIPIENT_USER_ID, RECIPIENT_USER_ID],
		body: {content: 'respuesta cifrada'},
	});
	assert.deepEqual(sent, {
		messageId: 'msg_outbound_1',
		targetCount: 1,
		expiresAt: new Date(NOW + 60_000).toISOString(),
	});
	assert.equal(enqueuedMessageId, 'msg_outbound_1');
	const openedOutbound = await openMeshEnvelope(enqueuedEnvelope, recipient);
	assert.deepEqual(openedOutbound.payload, {
		message_id: 'msg_outbound_1',
		space_id: SPACE,
		kind: 'message',
		body: {content: 'respuesta cifrada'},
	});
	assert.equal(pushedMessages.length, 2);
	const localMessages = await runtime.listLocalMessages(SPACE);
	assert.equal(localMessages.length, 2);

	runtime.deactivate('account_1');
	unsubscribe();
	assert.equal(runtime.getSnapshot().status, 'idle');
	await assert.rejects(() => runtime.syncNow(), /not active/);
	await assert.rejects(() => runtime.sendMessage({spaceId: SPACE, channelId: CHANNEL_ID, recipientUserIds: [RECIPIENT_USER_ID], body: {}}), /not active/);
});

test('does not stay active when authenticated device registration fails', async () => {
	const identity = await generateMeshWebIdentity();
	const identityStore = new MemoryIdentityStore(identity);
	const messageStore = new MemoryMessageStore();
	const fetchImpl = (async () =>
		new Response(JSON.stringify({error: 'invalid_proof'}), {status: 401})) as typeof fetch;
	const runtime = new MeshWebRuntime({
		identityStore,
		messageStore,
		fetchImpl,
		now: () => NOW,
		autoSync: false,
	});
	await assert.rejects(
		() =>
			runtime.activate({
				accountKey: 'account_1',
				userId: USER_ID,
				authToken: AUTH_TOKEN,
				apiBaseUrl: API_BASE,
			}),
		/invalid_proof/,
	);
	assert.equal(runtime.getSnapshot().status, 'error');
	assert.equal(runtime.getSnapshot().accountKey, null);
	await assert.rejects(() => runtime.syncNow(), /not active/);
});

test('keeps the mesh runtime active when the first inbox sync fails and retries later', async () => {
	const identity = await generateMeshWebIdentity();
	const identityStore = new MemoryIdentityStore(identity);
	const messageStore = new MemoryMessageStore();
	let pulls = 0;
	const fetchImpl = (async (input: string | URL | Request) => {
		const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
		if (url.pathname === '/api/relay/v2/devices') {
			return new Response(
				JSON.stringify({
					ok: true,
					created: true,
					device: {
						user_id: USER_ID,
						node_id: identity.nodeId,
						signing_public_key: identity.signingPublicKey,
						encryption_public_key: identity.encryptionPublicKey,
						created_at: new Date(NOW).toISOString(),
						updated_at: new Date(NOW).toISOString(),
					},
				}),
				{status: 201},
			);
		}
		if (url.pathname === '/api/relay/v2/inbox/pull') {
			pulls++;
			if (pulls === 1) return new Response(JSON.stringify({error: 'temporary_failure'}), {status: 503});
			return new Response(JSON.stringify({ok: true, entries: [], has_more: false}), {status: 200});
		}
		return new Response(JSON.stringify({error: 'not_found'}), {status: 404});
	}) as typeof fetch;
	const runtime = new MeshWebRuntime({
		identityStore,
		messageStore,
		fetchImpl,
		now: () => NOW,
		autoSync: false,
	});
	const activated = await runtime.activate({
		accountKey: 'account_1',
		userId: USER_ID,
		authToken: AUTH_TOKEN,
		apiBaseUrl: API_BASE,
	});
	assert.equal(activated.status, 'error');
	assert.equal(activated.accountKey, 'account_1');
	assert.match(activated.lastError ?? '', /temporary_failure/);
	const synced = await runtime.syncNow();
	assert.equal(synced.opened, 0);
	assert.equal(runtime.getSnapshot().status, 'ready');
	assert.equal(pulls, 2);
	runtime.deactivate();
});

test('batches device queries when a message has more than 32 recipient users', async () => {
	const identity = await generateMeshWebIdentity();
	const recipients = await Promise.all(Array.from({length: 33}, () => generateMeshWebIdentity()));
	const recipientUserIds = recipients.map((_, index) => String(2001 + index));
	const recipientById = new Map(recipientUserIds.map((userId, index) => [userId, recipients[index]!]));
	const requestedBatches: Array<Array<string>> = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
		if (url.pathname === '/api/relay/v2/devices') {
			const body = parseJsonBody(init);
			return new Response(
				JSON.stringify({
					ok: true,
					created: true,
					device: {
						user_id: USER_ID,
						node_id: String(body.node_id),
						signing_public_key: identity.signingPublicKey,
						encryption_public_key: identity.encryptionPublicKey,
						created_at: new Date(NOW).toISOString(),
						updated_at: new Date(NOW).toISOString(),
					},
				}),
				{status: 201},
			);
		}
		if (url.pathname === '/api/relay/v2/inbox/pull') {
			return new Response(JSON.stringify({ok: true, entries: [], has_more: false}), {status: 200});
		}
		if (url.pathname === '/api/relay/v2/devices/query') {
			const body = parseJsonBody(init);
			assert.equal(body.channel_id, CHANNEL_ID);
			const userIds = body.user_ids as Array<string>;
			requestedBatches.push(userIds);
			return new Response(
				JSON.stringify({
					ok: true,
					users: userIds.map((userId) => {
						const recipient = recipientById.get(userId)!;
						return {
							user_id: userId,
							devices: [
								{
									user_id: userId,
									node_id: recipient.nodeId,
									signing_public_key: recipient.signingPublicKey,
									encryption_public_key: recipient.encryptionPublicKey,
									created_at: new Date(NOW).toISOString(),
									updated_at: new Date(NOW).toISOString(),
								},
							],
						};
					}),
				}),
				{status: 200},
			);
		}
		if (url.pathname === '/api/relay/v2/inbox/enqueue') {
			const body = parseJsonBody(init);
			assert.equal((body.target_devices as Array<string>).length, 33);
			return new Response(
				JSON.stringify({
					ok: true,
					duplicate: false,
					target_count: 33,
					expires_at: new Date(NOW + 60_000).toISOString(),
				}),
				{status: 202},
			);
		}
		return new Response(JSON.stringify({error: 'not_found'}), {status: 404});
	}) as typeof fetch;
	const runtime = new MeshWebRuntime({
		identityStore: new MemoryIdentityStore(identity),
		messageStore: new MemoryMessageStore(),
		fetchImpl,
		now: () => NOW,
		autoSync: false,
		envelopeTtlMs: 60_000,
	});
	await runtime.activate({
		accountKey: 'account_batch',
		userId: USER_ID,
		authToken: AUTH_TOKEN,
		apiBaseUrl: API_BASE,
	});
	const sent = await runtime.sendMessage({
		messageId: 'msg_batch_1',
		spaceId: SPACE,
		channelId: CHANNEL_ID,
		recipientUserIds,
		body: {content: 'mensaje para guild grande'},
	});
	assert.deepEqual(requestedBatches.map((batch) => batch.length), [32, 1]);
	assert.equal(sent.targetCount, 33);
	runtime.deactivate();
});
