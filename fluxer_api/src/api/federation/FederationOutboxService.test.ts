// SPDX-License-Identifier: AGPL-3.0-or-later

import type {FederationOutboxRow} from '@app/api/database/types/FederationTypes';
import type {FederationConfig} from '@app/api/federation/FederationConfig';
import {generateFederationKeyPair} from '@app/api/federation/FederationCrypto';
import {
	type FederationEventType,
	type SignedFederationEvent,
	verifyFederationEvent,
} from '@app/api/federation/FederationEvent';
import type {
	FederationOutboxAttempt,
	IFederationOutboxRepository,
} from '@app/api/federation/FederationOutboxRepository';
import {
	type FederationOutboxGuildRole,
	type FederationOutboxKV,
	type FederationOutboxLogger,
	FederationOutboxService,
} from '@app/api/federation/FederationOutboxService';
import {FEDERATION_RELAY_TARGET_ID} from '@app/api/federation/relay/RelayTransport';
import type {FederationDeliveryResult, IFederationTransport} from '@app/api/federation/FederationTransport';
import type {Channel} from '@app/api/models/Channel';
import type {Message} from '@app/api/models/Message';
import type {User} from '@app/api/models/User';
import {ChannelTypes, MessageTypes, Permissions} from '@fluxer/constants/src/ChannelConstants';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {describe, expect, it} from 'vitest';

const NOW = new Date('2026-11-24T17:00:00.000Z');
const KEY_PAIR = generateFederationKeyPair();
const PEER_ID = 'chat-b.example.org';

class FakeKV implements FederationOutboxKV {
	seq = 0;
	private readonly locks = new Map<string, string>();

	async incr(): Promise<number> {
		this.seq += 1;
		return this.seq;
	}

	async acquireLock(key: string, token: string, _ttlSeconds: number): Promise<boolean> {
		if (this.locks.has(key)) return false;
		this.locks.set(key, token);
		return true;
	}

	async releaseLock(key: string, token: string): Promise<boolean> {
		if (this.locks.get(key) !== token) return false;
		this.locks.delete(key);
		return true;
	}
}

class FakeRepository implements IFederationOutboxRepository {
	readonly rows = new Map<string, FederationOutboxRow>();

	private key(targetInstanceId: string, eventId: string): string {
		return `${targetInstanceId}\u0000${eventId}`;
	}

	async insertIfAbsent(row: FederationOutboxRow): Promise<boolean> {
		const key = this.key(row.target_instance_id, row.event_id);
		if (this.rows.has(key)) return false;
		this.rows.set(key, {...row});
		return true;
	}

	async listPendingForPeer(targetInstanceId: string, limit: number): Promise<Array<FederationOutboxRow>> {
		return [...this.rows.values()]
			.filter((row) => row.target_instance_id === targetInstanceId)
			.slice(0, limit)
			.map((row) => ({...row}));
	}

	async markAttempt(attempt: FederationOutboxAttempt): Promise<void> {
		const key = this.key(attempt.targetInstanceId, attempt.eventId);
		const row = this.rows.get(key);
		if (!row) return;
		this.rows.set(key, {
			...row,
			attempts: attempt.attempts,
			next_attempt_at: attempt.nextAttemptAt,
			last_attempt_at: attempt.lastAttemptAt,
			last_error: attempt.lastError,
		});
	}

	async delete(targetInstanceId: string, eventId: string): Promise<void> {
		this.rows.delete(this.key(targetInstanceId, eventId));
	}
}

class FakeTransport implements IFederationTransport {
	readonly sent: Array<{peerId: string; event: SignedFederationEvent}> = [];
	statusFor: (event: SignedFederationEvent) => number = () => 202;
	error: unknown = null;

	async send(peer: {instanceId: string}, event: SignedFederationEvent): Promise<FederationDeliveryResult> {
		this.sent.push({peerId: peer.instanceId, event});
		if (this.error) throw this.error;
		return {status: this.statusFor(event)};
	}
}

class FakeLogger implements FederationOutboxLogger {
	readonly warnings: Array<{obj: unknown; message?: string}> = [];

	info(): void {}

	warn(obj: unknown, message?: string): void {
		this.warnings.push({obj, message});
	}
}

function buildConfig(overrides: Partial<FederationConfig> = {}): FederationConfig {
	return {
		enabled: true,
		instanceId: 'chat-a.example.org',
		keyId: 'key-1',
		privateKey: KEY_PAIR.privateKey,
		peers: [
			{
				instanceId: PEER_ID,
				baseUrl: 'https://chat-b.example.org',
				publicKey: KEY_PAIR.publicKey,
			},
		],
		guildIds: new Set(['100']),
		testChannelId: null,
		mirrorGuilds: false,
		mirrorLocalUserIds: [],
		timeoutMs: 1_000,
		retentionMs: 30 * 24 * 60 * 60 * 1000,
		retryBaseMs: 1_000,
		retryMaxMs: 10_000,
		...overrides,
	};
}

function buildMessage(overrides: Partial<Message> = {}): Message {
	return {
		id: 300n,
		content: 'hola',
		authorId: 1n,
		webhookId: null,
		type: MessageTypes.DEFAULT,
		attachments: [],
		stickers: [],
		embeds: [],
		reference: null,
		editedTimestamp: null,
		version: 1,
		...overrides,
	} as unknown as Message;
}

const CHANNEL = {id: 200n, guildId: 100n} as unknown as Channel;
const USER = {id: 1n, username: 'ana', globalName: 'Ana'} as unknown as User;
const GUILD = {id: '100'} as GuildResponse;

function createService(
	options: {
		config?: Partial<FederationConfig>;
		transport?: FakeTransport;
		relayTransport?: FakeTransport;
		repository?: FakeRepository;
		kv?: FakeKV;
		logger?: FakeLogger;
		now?: () => Date;
		random?: () => number;
		listGuildRoles?: (guildId: string) => Promise<Array<FederationOutboxGuildRole>>;
	} = {},
): {
	service: FederationOutboxService;
	config: FederationConfig;
	transport: FakeTransport;
	relayTransport: FakeTransport | undefined;
	repository: FakeRepository;
	kv: FakeKV;
	logger: FakeLogger;
} {
	const config = buildConfig(options.config);
	const transport = options.transport ?? new FakeTransport();
	const relayTransport = options.relayTransport;
	const repository = options.repository ?? new FakeRepository();
	const kv = options.kv ?? new FakeKV();
	const logger = options.logger ?? new FakeLogger();
	const service = new FederationOutboxService({
		config,
		repository,
		kv,
		transport,
		relayTransport,
		logger,
		now: options.now ?? (() => NOW),
		random: options.random ?? (() => 0.5),
		lockToken: () => 'lock-token',
		listGuildRoles: options.listGuildRoles,
	});
	return {service, config, transport, relayTransport, repository, kv, logger};
}

async function enqueue(service: FederationOutboxService, message = buildMessage()): Promise<void> {
	await service.enqueueMessageCreated({message, channel: CHANNEL, guild: GUILD, user: USER});
}

function storedRow(repository: FakeRepository, eventId = '300_create'): FederationOutboxRow {
	const row = [...repository.rows.values()].find((entry) => entry.event_id === eventId);
	if (!row) throw new Error('Expected an outbox row');
	return row;
}

describe('FederationOutboxService enqueue', () => {
	it('does nothing when federation is disabled', async () => {
		const {service, repository, kv} = createService({config: {enabled: false}});

		await enqueue(service);

		expect(repository.rows.size).toBe(0);
		expect(kv.seq).toBe(0);
	});

	it('does nothing for a guild outside the allowlist', async () => {
		const {service, repository} = createService({config: {guildIds: new Set(['999'])}});

		await enqueue(service);

		expect(repository.rows.size).toBe(0);
	});

	it('does nothing for empty content or media messages', async () => {
		const {service, repository} = createService();

		await enqueue(service, buildMessage({content: '   '}));
		await enqueue(service, buildMessage({content: 'x', attachments: [{}] as unknown as Message['attachments']}));

		expect(repository.rows.size).toBe(0);
	});

	it('stores one row per peer with a deterministic event id and payload', async () => {
		const {service, repository, kv} = createService({
			config: {
				peers: [
					{instanceId: PEER_ID, baseUrl: 'https://chat-b.example.org', publicKey: KEY_PAIR.publicKey},
					{
						instanceId: 'chat-c.example.org',
						baseUrl: 'https://chat-c.example.org',
						publicKey: KEY_PAIR.publicKey,
					},
				],
			},
		});

		await enqueue(service);

		expect(kv.seq).toBe(1);
		expect(repository.rows.size).toBe(2);
		const row = storedRow(repository);
		expect(row.seq).toBe(1n);
		expect(row.origin).toBe('chat-a.example.org');
		expect(row.type).toBe('message.create');
		expect(row.attempts).toBe(0);
		expect(JSON.parse(row.payload)).toEqual({
			guild: {origin: 'chat-a.example.org', id: '100'},
			channel: {origin: 'chat-a.example.org', id: '200'},
			message: {
				origin: 'chat-a.example.org',
				id: '300',
				author: {origin: 'chat-a.example.org', id: '1', handle: 'ana@chat-a.example.org', display_name: 'Ana'},
				content: 'hola',
				created_at: expect.any(String),
				reply_to: null,
			},
		});
	});

	it('stores an additional parallel copy for the relay', async () => {
		const relayTransport = new FakeTransport();
		const {service, repository} = createService({
			config: {relay: {baseUrl: 'https://relay.example.org', syncTimeoutMs: 60_000}},
			relayTransport,
		});

		await enqueue(service);

		expect(repository.rows.size).toBe(2);
		expect([...repository.rows.values()].map((row) => row.target_instance_id).sort()).toEqual(
			[FEDERATION_RELAY_TARGET_ID, PEER_ID].sort(),
		);
	});

	it('includes guild roles and channel permission overwrites when mirroring', async () => {
		const roles: Array<FederationOutboxGuildRole> = [
			{
				id: 100n,
				name: '@everyone',
				permissions: Permissions.VIEW_CHANNEL,
				position: 0,
				color: 0,
				isHoisted: false,
				isMentionable: false,
			},
			{
				id: 600n,
				name: 'Mods',
				permissions: Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES,
				position: 4,
				color: 0x123456,
				isHoisted: true,
				isMentionable: true,
			},
		];
		const channel = {
			id: 200n,
			guildId: 100n,
			name: 'general',
			type: 0,
			permissionOverwrites: new Map([
				[100n, {type: 0, allow: 0n, deny: Permissions.VIEW_CHANNEL}],
				[600n, {type: 0, allow: Permissions.VIEW_CHANNEL, deny: 0n}],
				[1n, {type: 1, allow: Permissions.VIEW_CHANNEL, deny: 0n}],
				[2n, {type: 1, allow: Permissions.VIEW_CHANNEL, deny: 0n}],
			]),
		} as unknown as Channel;
		const {service, repository} = createService({
			config: {mirrorGuilds: true},
			listGuildRoles: async () => roles,
		});

		await service.enqueueMessageCreated({
			message: buildMessage(),
			channel,
			guild: GUILD,
			user: USER,
		});

		const payload = JSON.parse(storedRow(repository).payload);
		expect(payload.guild.roles).toEqual([
			{
				id: '100',
				name: '@everyone',
				permissions: Permissions.VIEW_CHANNEL.toString(),
				position: 0,
				color: 0,
				hoist: false,
				mentionable: false,
			},
			{
				id: '600',
				name: 'Mods',
				permissions: (Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES).toString(),
				position: 4,
				color: 0x123456,
				hoist: true,
				mentionable: true,
			},
		]);
		expect(payload.channel.permission_overwrites).toEqual([
			{id: '100', type: 0, allow: '0', deny: Permissions.VIEW_CHANNEL.toString()},
			{id: '600', type: 0, allow: Permissions.VIEW_CHANNEL.toString(), deny: '0'},
			{id: '1', type: 1, allow: Permissions.VIEW_CHANNEL.toString(), deny: '0'},
		]);
	});

	it('stores guild update and delete events with deterministic ids', async () => {
		const {service, repository, kv} = createService();

		await service.enqueueGuildUpdated({guild: {id: '100', name: 'Equipo'}});
		await service.enqueueGuildDeleted({guildId: '100'});

		expect(kv.seq).toBe(2);
		const updateRow = storedRow(repository, '100_guild_update_1');
		expect(updateRow.type).toBe('guild.update');
		expect(JSON.parse(updateRow.payload)).toEqual({
			guild: {origin: 'chat-a.example.org', id: '100', name: 'Equipo'},
		});
		const deleteRow = storedRow(repository, '100_guild_delete_2');
		expect(deleteRow.type).toBe('guild.delete');
		expect(JSON.parse(deleteRow.payload)).toEqual({
			guild: {origin: 'chat-a.example.org', id: '100'},
		});
	});

	it('stores channel events only for mirrorable channel types', async () => {
		const {service, repository} = createService();
		const textChannel = {
			id: 200n,
			guildId: 100n,
			name: 'general',
			type: ChannelTypes.GUILD_TEXT,
		} as unknown as Channel;
		const voiceChannel = {...textChannel, id: 201n, type: ChannelTypes.GUILD_VOICE} as unknown as Channel;

		await service.enqueueChannelUpdated({channel: textChannel});
		await service.enqueueChannelUpdated({channel: voiceChannel});
		await service.enqueueChannelDeleted({channel: voiceChannel});

		expect(repository.rows.size).toBe(2);
		const updateRow = storedRow(repository, '200_channel_update_1');
		expect(updateRow.type).toBe('channel.update');
		expect(JSON.parse(updateRow.payload)).toEqual({
			guild: {origin: 'chat-a.example.org', id: '100'},
			channel: {origin: 'chat-a.example.org', id: '200', name: 'general', type: ChannelTypes.GUILD_TEXT},
		});
		const deleteRow = storedRow(repository, '201_channel_delete_2');
		expect(deleteRow.type).toBe('channel.delete');
		expect(JSON.parse(deleteRow.payload)).toEqual({
			guild: {origin: 'chat-a.example.org', id: '100'},
			channel: {origin: 'chat-a.example.org', id: '201', type: ChannelTypes.GUILD_VOICE},
		});
	});

	it('does not enqueue guild or channel events outside the allowlist', async () => {
		const {service, repository, kv} = createService({config: {guildIds: new Set(['999'])}});

		await service.enqueueGuildUpdated({guild: {id: '100', name: 'Equipo'}});
		await service.enqueueGuildDeleted({guildId: '100'});
		await service.enqueueChannelDeleted({
			channel: {id: 200n, guildId: 100n, name: 'general', type: ChannelTypes.GUILD_TEXT} as unknown as Channel,
		});

		expect(repository.rows.size).toBe(0);
		expect(kv.seq).toBe(0);
	});

	it('does not duplicate rows when the same message is enqueued twice', async () => {
		const {service, repository} = createService();

		await enqueue(service);
		await enqueue(service);

		expect(repository.rows.size).toBe(1);
	});

	it('stores edit events with a versioned event id', async () => {
		const {service, repository} = createService();
		const editedAt = new Date('2026-11-24T17:01:00.000Z');

		await service.enqueueMessageEdited({
			message: buildMessage({content: 'editado', editedTimestamp: editedAt, version: 2}),
			channel: CHANNEL,
		});

		const row = storedRow(repository, `300_edit_${editedAt.getTime()}_2`);
		expect(row.type).toBe('message.edit');
		expect(JSON.parse(row.payload)).toEqual({
			guild: {origin: 'chat-a.example.org', id: '100'},
			channel: {origin: 'chat-a.example.org', id: '200'},
			message: {
				origin: 'chat-a.example.org',
				id: '300',
				author: {origin: 'chat-a.example.org', id: '1'},
				content: 'editado',
				edited_at: editedAt.toISOString(),
			},
		});
	});

	it('stores delete events for federated guild messages', async () => {
		const {service, repository} = createService();

		await service.enqueueMessageDeleted({message: buildMessage(), channel: CHANNEL});

		const row = storedRow(repository, '300_delete');
		expect(row.type).toBe('message.delete');
		expect(JSON.parse(row.payload)).toEqual({
			guild: {origin: 'chat-a.example.org', id: '100'},
			channel: {origin: 'chat-a.example.org', id: '200'},
			message: {
				origin: 'chat-a.example.org',
				id: '300',
				author: {origin: 'chat-a.example.org', id: '1'},
				deleted_at: NOW.toISOString(),
			},
		});
	});

	it('skips edit and delete events outside the guild allowlist', async () => {
		const {service, repository} = createService({config: {guildIds: new Set(['999'])}});

		await service.enqueueMessageEdited({message: buildMessage(), channel: CHANNEL});
		await service.enqueueMessageDeleted({message: buildMessage(), channel: CHANNEL});

		expect(repository.rows.size).toBe(0);
	});
});

describe('FederationOutboxService drain', () => {
	it('signs a verifiable event and deletes the row after a 202', async () => {
		const {service, repository, transport} = createService();
		await enqueue(service);

		await service.drainPeer(PEER_ID);

		expect(transport.sent).toHaveLength(1);
		const event = transport.sent[0]!.event;
		expect(event.origin).toBe('chat-a.example.org');
		expect(event.seq).toBe(1);
		expect(event.occurred_at).toBe(NOW.toISOString());
		expect(verifyFederationEvent(event, {publicKey: KEY_PAIR.publicKey, now: NOW}).ok).toBe(true);
		expect(repository.rows.size).toBe(0);
	});

	it('delivers the relay copy in parallel without being blocked by a failing peer', async () => {
		const peerTransport = new FakeTransport();
		peerTransport.error = new Error('peer offline');
		const relayTransport = new FakeTransport();
		const {service, repository} = createService({
			config: {relay: {baseUrl: 'https://relay.example.org', syncTimeoutMs: 60_000}},
			transport: peerTransport,
			relayTransport,
		});
		await enqueue(service);

		await service.drainAllPeers();

		expect(relayTransport.sent).toHaveLength(1);
		expect(relayTransport.sent[0]!.peerId).toBe(FEDERATION_RELAY_TARGET_ID);
		expect([...repository.rows.values()].map((row) => row.target_instance_id)).toEqual([PEER_ID]);
	});

	it('keeps the row and schedules a retry after a 500', async () => {
		const {service, repository, transport} = createService();
		transport.statusFor = () => 500;
		await enqueue(service);

		await service.drainPeer(PEER_ID);

		const row = storedRow(repository);
		expect(row.attempts).toBe(1);
		expect(row.next_attempt_at.getTime()).toBeGreaterThan(NOW.getTime());
		expect(row.last_error).toContain('500');
	});

	it('keeps retrying inside the retention window without an attempt limit', async () => {
		let now = new Date(NOW);
		const {service, repository, transport} = createService({
			config: {retentionMs: 60_000, retryBaseMs: 100, retryMaxMs: 100},
			now: () => now,
		});
		transport.statusFor = () => 500;
		await enqueue(service);

		for (let attempt = 0; attempt < 20; attempt++) {
			await service.drainPeer(PEER_ID);
			now = new Date(storedRow(repository).next_attempt_at.getTime());
		}

		expect(repository.rows.size).toBe(1);
		expect(storedRow(repository).attempts).toBe(20);
	});

	it('drops the row after the retention window', async () => {
		let now = new Date(NOW);
		const {service, repository, transport, logger} = createService({
			config: {retentionMs: 60_000, retryBaseMs: 100, retryMaxMs: 100},
			now: () => now,
		});
		transport.statusFor = () => 500;
		await enqueue(service);
		await service.drainPeer(PEER_ID);
		now = new Date(storedRow(repository).created_at.getTime() + 60_000);

		await service.drainPeer(PEER_ID);

		expect(repository.rows.size).toBe(0);
		expect(
			logger.warnings.some((entry) => entry.message === 'Dropping federation event after retention window'),
		).toBe(true);
	});

	it('drops the row on a non-retryable 4xx', async () => {
		const {service, repository, transport} = createService();
		transport.statusFor = () => 422;
		await enqueue(service);

		await service.drainPeer(PEER_ID);

		expect(repository.rows.size).toBe(0);
	});

	it('does not send while another worker holds the peer lock', async () => {
		const {service, transport, kv} = createService();
		await enqueue(service);
		await kv.acquireLock(`federation:outbox:lock:${PEER_ID}`, 'other', 30);

		await service.drainPeer(PEER_ID);

		expect(transport.sent).toHaveLength(0);
	});

	it('sends rows in seq order', async () => {
		const {service, repository, transport} = createService();
		const payload = JSON.stringify({message: {id: '1'}});
		await repository.insertIfAbsent({
			target_instance_id: PEER_ID,
			event_id: '300_create',
			origin: 'chat-a.example.org',
			seq: 2n,
			type: 'message.create' as FederationEventType,
			payload,
			created_at: NOW,
			next_attempt_at: NOW,
			attempts: 0,
			last_error: null,
			last_attempt_at: null,
		});
		await repository.insertIfAbsent({
			target_instance_id: PEER_ID,
			event_id: '200_create',
			origin: 'chat-a.example.org',
			seq: 1n,
			type: 'message.create' as FederationEventType,
			payload,
			created_at: NOW,
			next_attempt_at: NOW,
			attempts: 0,
			last_error: null,
			last_attempt_at: null,
		});

		await service.drainPeer(PEER_ID);

		expect(transport.sent.map((entry) => entry.event.event_id)).toEqual(['200_create', '300_create']);
	});

	it('stops draining a peer after a retryable failure to preserve order', async () => {
		const {service, repository, transport} = createService();
		const payload = JSON.stringify({message: {id: '1'}});
		for (const [seq, eventId] of [
			[1n, '200_create'],
			[2n, '300_create'],
		] as const) {
			await repository.insertIfAbsent({
				target_instance_id: PEER_ID,
				event_id: eventId,
				origin: 'chat-a.example.org',
				seq,
				type: 'message.create' as FederationEventType,
				payload,
				created_at: NOW,
				next_attempt_at: NOW,
				attempts: 0,
				last_error: null,
				last_attempt_at: null,
			});
		}
		transport.statusFor = (event) => (event.seq === 1 ? 500 : 202);

		await service.drainPeer(PEER_ID);

		expect(transport.sent.map((entry) => entry.event.seq)).toEqual([1]);
		expect(repository.rows.size).toBe(2);
	});
});
