// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createChannelID, createGuildID, createUserID} from '@app/api/BrandedTypes';
import type {MeshDeviceRow} from '@app/api/database/types/MeshDeviceTypes';
import type {
	MeshInboxAckRow,
	MeshInboxMessageRow,
	MeshInboxTargetRow,
} from '@app/api/database/types/MeshInboxTypes';
import {generateMeshSigningIdentity} from '@app/api/federation/mesh/MeshCrypto';
import {createMeshSpaceId} from '@app/api/federation/mesh/MeshEvent';
import type {
	MeshMessageJobPublishResult,
	MeshMessageJobPublisher,
	MeshPushMessageJob,
} from '@app/api/federation/relay/MeshInboxPushPublisher';
import {
	type MeshInboxPushChannel,
	MeshInboxPushService,
	type MeshInboxPushServiceDeps,
} from '@app/api/federation/relay/MeshInboxPushService';
import type {IMeshInboxRepository} from '@app/api/federation/relay/MeshInboxRepository';
import {loadMeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import {describe, expect, it} from 'vitest';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const SENDER = generateMeshSigningIdentity().nodeId;
const SENDER_OTHER_DEVICE = generateMeshSigningIdentity().nodeId;
const RECIPIENT_A1 = generateMeshSigningIdentity().nodeId;
const RECIPIENT_A2 = generateMeshSigningIdentity().nodeId;
const RECIPIENT_B = generateMeshSigningIdentity().nodeId;
const RECIPIENT_INACTIVE = generateMeshSigningIdentity().nodeId;
const CHANNEL_ID = 5001n;
const SPACE_ID = `sp_channel_${CHANNEL_ID.toString().padStart(16, '0')}`;

function device(nodeId: string, userId: bigint, status: MeshDeviceRow['status'] = 'active'): MeshDeviceRow {
	return {
		node_id: nodeId,
		user_id: createUserID(userId),
		signing_public_key: 'signing',
		encryption_public_key: 'encryption',
		status,
		created_at: NOW,
		updated_at: NOW,
	};
}

function makeMessage(overrides: Partial<MeshInboxMessageRow> = {}): MeshInboxMessageRow {
	const targets = [RECIPIENT_A1];
	return {
		sender_node_id: SENDER,
		message_id: 'msg_push_01',
		space_id: SPACE_ID,
		target_devices: JSON.stringify(targets),
		target_count: targets.length,
		envelope: '{"ciphertext":"opaque"}',
		envelope_hash: 'sha256:opaque',
		created_at: new Date(NOW.getTime() - 60_000),
		expires_at: new Date(NOW.getTime() + 600_000),
		...overrides,
	};
}

class MemoryInboxRepository implements IMeshInboxRepository {
	readonly messages: Array<MeshInboxMessageRow> = [];
	readonly acks: Array<MeshInboxAckRow> = [];

	async insertMessageIfAbsent(): Promise<boolean> {
		throw new Error('not used');
	}

	async getMessage(): Promise<MeshInboxMessageRow | null> {
		throw new Error('not used');
	}

	async listMessages(senderNodeId: string, limit: number): Promise<Array<MeshInboxMessageRow>> {
		return this.messages
			.filter((row) => row.sender_node_id === senderNodeId)
			.sort((a, b) => a.message_id.localeCompare(b.message_id))
			.slice(0, limit)
			.map((row) => ({...row}));
	}

	async deleteMessage(): Promise<void> {
		throw new Error('not used');
	}

	async putTarget(_row: MeshInboxTargetRow): Promise<void> {
		throw new Error('not used');
	}

	async listTargets(): Promise<Array<MeshInboxTargetRow>> {
		throw new Error('not used');
	}

	async deleteTarget(): Promise<void> {
		throw new Error('not used');
	}

	async putAck(row: MeshInboxAckRow): Promise<void> {
		this.acks.push({...row});
	}

	async getAck(): Promise<MeshInboxAckRow | null> {
		throw new Error('not used');
	}

	async listAcks(messageId: string, limit: number): Promise<Array<MeshInboxAckRow>> {
		return this.acks
			.filter((row) => row.message_id === messageId)
			.sort((a, b) => a.target_node_id.localeCompare(b.target_node_id))
			.slice(0, limit)
			.map((row) => ({...row}));
	}

	async deleteAck(): Promise<void> {
		throw new Error('not used');
	}
}

class MemoryPushKv {
	readonly values = new Map<string, string>();
	readonly ttls = new Map<string, number>();
	readonly deletedKeys: Array<string> = [];

	async setnx(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
		if (this.values.has(key)) return false;
		this.values.set(key, value);
		if (ttlSeconds !== undefined) this.ttls.set(key, ttlSeconds);
		return true;
	}

	async setex(key: string, ttlSeconds: number, value: string): Promise<void> {
		this.values.set(key, value);
		this.ttls.set(key, ttlSeconds);
	}

	async del(key: string): Promise<number> {
		this.deletedKeys.push(key);
		this.ttls.delete(key);
		return this.values.delete(key) ? 1 : 0;
	}
}

class FakePublisher implements MeshMessageJobPublisher {
	readonly jobs: Array<MeshPushMessageJob> = [];
	readonly results: Array<MeshMessageJobPublishResult> = [];

	async publishMessage(job: MeshPushMessageJob): Promise<MeshMessageJobPublishResult> {
		this.jobs.push(job);
		return this.results.shift() ?? {ok: true};
	}
}

interface ServiceOptions {
	config?: ReturnType<typeof loadMeshRelayConfig>;
	repository?: MemoryInboxRepository;
	devices?: Array<MeshDeviceRow>;
	channels?: Array<MeshInboxPushChannel>;
	kv?: MemoryPushKv;
	publisher?: FakePublisher;
	knownSenders?: Array<string>;
}

function makeService(options: ServiceOptions = {}) {
	const repository = options.repository ?? new MemoryInboxRepository();
	const kv = options.kv ?? new MemoryPushKv();
	const publisher = options.publisher ?? new FakePublisher();
	const devices = new Map<string, MeshDeviceRow>(
		(options.devices ?? []).map((row): [string, MeshDeviceRow] => [row.node_id, row]),
	);
	const channels = new Map<string, MeshInboxPushChannel>(
		(
			options.channels ?? [{id: createChannelID(CHANNEL_ID), guildId: createGuildID(42n)}]
		).map((channel): [string, MeshInboxPushChannel] => [channel.id.toString(), channel]),
	);
	let knownSenders = options.knownSenders ?? [SENDER];
	const deps: MeshInboxPushServiceDeps = {
		config:
			options.config ??
			loadMeshRelayConfig({
				FLUXER_RELAY_MESH_ENABLED: 'true',
				FLUXER_RELAY_MESH_PUSH_DELAY_MS: '30000',
			}),
		repository,
		deviceRepository: {
			getDevice: async (nodeId) => devices.get(nodeId) ?? null,
		},
		channelRepository: {
			channelData: {
				findUnique: async (channelId: ChannelID) => channels.get(channelId.toString()) ?? null,
			},
		},
		kv,
		publisher,
		listKnownNodeIds: async () => knownSenders,
		iconUrl: 'https://cdn.example/icon.png',
		now: () => NOW,
	};
	const service = new MeshInboxPushService(deps);
	return {
		service,
		repository,
		kv,
		publisher,
		setKnownSenders: (senders: Array<string>) => {
			knownSenders = senders;
		},
	};
}

describe('MeshInboxPushService', () => {
	it('pushes one generic job per reachable user after the grace period', async () => {
		const repository = new MemoryInboxRepository();
		const targets = [SENDER, SENDER_OTHER_DEVICE, RECIPIENT_A1, RECIPIENT_A2, RECIPIENT_B, RECIPIENT_INACTIVE];
		repository.messages.push(
			makeMessage({target_devices: JSON.stringify(targets), target_count: targets.length}),
		);
		repository.acks.push({message_id: 'msg_push_01', target_node_id: RECIPIENT_B, acked_at: NOW});
		const {service, kv, publisher} = makeService({
			repository,
			devices: [
				device(SENDER, 1001n),
				device(SENDER_OTHER_DEVICE, 1001n),
				device(RECIPIENT_A1, 1002n),
				device(RECIPIENT_A2, 1002n),
				device(RECIPIENT_B, 1003n),
				device(RECIPIENT_INACTIVE, 1004n, 'revoked'),
			],
		});

		expect(await service.sweep(NOW)).toEqual({
			scanned: 1,
			notified: 1,
			recipients: 2,
			skipped: 0,
			failed: 0,
		});
		expect(publisher.jobs).toEqual([
			{
				v: 1,
				guild_id: '42',
				channel_id: '5001',
				message_id: 'msg_push_01',
				notification: {
					title: 'New mesh message',
					body: 'Open Fluxer to view this encrypted message.',
					icon: 'https://cdn.example/icon.png',
					tag: 'channel:5001:msg_push_01',
					notification_tag: 'channel:5001',
					url: '/channels/42/5001/msg_push_01',
				},
				user_ids: ['1001', '1002'],
			},
		]);
		const claimKey = `mesh_relay:inbox_push:${SENDER}:msg_push_01`;
		expect(kv.values.get(claimKey)).toBe('done');
		expect(kv.ttls.get(claimKey)).toBe(600);

		expect(await service.sweep(NOW)).toEqual({
			scanned: 1,
			notified: 0,
			recipients: 0,
			skipped: 1,
			failed: 0,
		});
		expect(publisher.jobs).toHaveLength(1);
	});

	it('waits for the grace period and ignores expired or non-channel messages', async () => {
		const repository = new MemoryInboxRepository();
		const generalSpace = createMeshSpaceId();
		repository.messages.push(
			makeMessage({message_id: 'msg_grace', created_at: new Date(NOW.getTime() - 10_000)}),
			makeMessage({
				message_id: 'msg_expired',
				created_at: new Date(NOW.getTime() - 60_000),
				expires_at: new Date(NOW.getTime() - 1_000),
			}),
			makeMessage({message_id: 'msg_general', space_id: generalSpace}),
			makeMessage({message_id: 'msg_unknown', space_id: 'sp_channel_0000000000009999'}),
		);
		const {service, kv, publisher} = makeService({
			repository,
			devices: [device(RECIPIENT_A1, 1002n)],
		});

		expect(await service.sweep(NOW)).toEqual({
			scanned: 4,
			notified: 0,
			recipients: 0,
			skipped: 4,
			failed: 0,
		});
		expect(publisher.jobs).toHaveLength(0);
		expect(kv.values.has(`mesh_relay:inbox_push:${SENDER}:msg_grace`)).toBe(false);
		expect(kv.values.has(`mesh_relay:inbox_push:${SENDER}:msg_expired`)).toBe(false);
		expect(kv.values.get(`mesh_relay:inbox_push:${SENDER}:msg_general`)).toBe('done');
		expect(kv.values.get(`mesh_relay:inbox_push:${SENDER}:msg_unknown`)).toBe('done');
	});

	it('retries retryable publish failures after releasing the claim', async () => {
		const repository = new MemoryInboxRepository();
		repository.messages.push(makeMessage());
		const {service, kv, publisher} = makeService({
			repository,
			devices: [device(RECIPIENT_A1, 1002n)],
		});
		publisher.results.push({ok: false, reason: 'in_flight', retryable: true});
		const claimKey = `mesh_relay:inbox_push:${SENDER}:msg_push_01`;

		expect(await service.sweep(NOW)).toEqual({
			scanned: 1,
			notified: 0,
			recipients: 0,
			skipped: 0,
			failed: 1,
		});
		expect(kv.values.has(claimKey)).toBe(false);
		expect(kv.deletedKeys).toEqual([claimKey]);

		expect(await service.sweep(NOW)).toEqual({
			scanned: 1,
			notified: 1,
			recipients: 1,
			skipped: 0,
			failed: 0,
		});
		expect(publisher.jobs).toHaveLength(2);
		expect(kv.values.get(claimKey)).toBe('done');
	});

	it('does not retry rejected jobs', async () => {
		const repository = new MemoryInboxRepository();
		repository.messages.push(makeMessage());
		const {service, kv, publisher} = makeService({
			repository,
			devices: [device(RECIPIENT_A1, 1002n)],
		});
		publisher.results.push({ok: false, reason: 'invalid_job', retryable: false});
		const claimKey = `mesh_relay:inbox_push:${SENDER}:msg_push_01`;

		expect(await service.sweep(NOW)).toMatchObject({notified: 0, failed: 1});
		expect(kv.values.get(claimKey)).toBe('rejected');
		expect(await service.sweep(NOW)).toMatchObject({scanned: 1, notified: 0, skipped: 1, failed: 0});
		expect(publisher.jobs).toHaveLength(1);
	});

	it('uses direct-message routing when the channel has no guild', async () => {
		const repository = new MemoryInboxRepository();
		repository.messages.push(makeMessage({message_id: 'msg_dm_01'}));
		const {service, publisher} = makeService({
			repository,
			devices: [device(RECIPIENT_A1, 1002n)],
			channels: [{id: createChannelID(CHANNEL_ID), guildId: null}],
		});

		expect(await service.sweep(NOW)).toMatchObject({notified: 1, recipients: 1});
		expect(publisher.jobs[0]).toMatchObject({
			guild_id: '0',
			channel_id: '5001',
			notification: {url: '/channels/@me/5001/msg_dm_01'},
		});
	});

	it('does nothing while push fallback is disabled', async () => {
		const repository = new MemoryInboxRepository();
		repository.messages.push(makeMessage());
		const {service, publisher} = makeService({
			repository,
			config: loadMeshRelayConfig({
				FLUXER_RELAY_MESH_ENABLED: 'true',
				FLUXER_RELAY_MESH_PUSH_ENABLED: 'false',
			}),
			devices: [device(RECIPIENT_A1, 1002n)],
		});

		expect(await service.sweep(NOW)).toEqual({
			scanned: 0,
			notified: 0,
			recipients: 0,
			skipped: 0,
			failed: 0,
		});
		expect(publisher.jobs).toHaveLength(0);
	});
});
