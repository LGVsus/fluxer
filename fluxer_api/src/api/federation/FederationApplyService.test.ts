// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createChannelID, createGuildID, type UserID} from '@app/api/BrandedTypes';
import type {ChannelRepository} from '@app/api/channel/ChannelRepository';
import type {FederationEntityType} from '@app/api/database/types/FederationTypes';
import type {MessageRow} from '@app/api/database/types/MessageTypes';
import type {UserRow} from '@app/api/database/types/UserTypes';
import {FederationApplyService, type FederationMessageDispatcher} from '@app/api/federation/FederationApplyService';
import type {FederationConfig} from '@app/api/federation/FederationConfig';
import {generateFederationKeyPair, signFederationBytes} from '@app/api/federation/FederationCrypto';
import {createFederationEvent} from '@app/api/federation/FederationEvent';
import type {
	EnsureMirrorParams,
	FederationMirrorResult,
	IFederationMirrorService,
} from '@app/api/federation/FederationMirrorService';
import type {
	FederationRemoteResolution,
	IFederationRemoteRepository,
} from '@app/api/federation/FederationRemoteRepository';
import type {Channel} from '@app/api/models/Channel';
import type {Guild} from '@app/api/models/Guild';
import {Message} from '@app/api/models/Message';
import type {User} from '@app/api/models/User';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import {DEFAULT_PERMISSIONS, Permissions} from '@fluxer/constants/src/ChannelConstants';
import {describe, expect, it} from 'vitest';

const PEER_ID = 'chat-b.example.org';
const keyPair = generateFederationKeyPair();
const ANCHOR_CHANNEL_ID = createChannelID(200n);
const ANCHOR_GUILD_ID = createGuildID(100n);

function buildConfig(overrides: Partial<FederationConfig> = {}): FederationConfig {
	return {
		enabled: true,
		instanceId: 'chat-a.example.org',
		keyId: 'key-1',
		privateKey: keyPair.privateKey,
		peers: [{instanceId: PEER_ID, baseUrl: 'https://chat-b.example.org', publicKey: keyPair.publicKey}],
		guildIds: new Set(['100']),
		testChannelId: '200',
		mirrorGuilds: false,
		mirrorLocalUserIds: [],
		timeoutMs: 1_000,
		retentionMs: 30 * 24 * 60 * 60 * 1000,
		retryBaseMs: 1_000,
		retryMaxMs: 10_000,
		...overrides,
	};
}

function buildEvent(
	overrides: {
		guildOrigin?: string;
		guildId?: string;
		guildName?: string;
		channelId?: string;
		channelName?: string;
		channelType?: number;
		roles?: unknown;
		permissionOverwrites?: unknown;
	} = {},
) {
	return createFederationEvent({
		eventId: 'event-1',
		origin: PEER_ID,
		seq: 1,
		type: 'message.create',
		occurredAt: new Date(),
		payload: {
			guild: {
				origin: overrides.guildOrigin ?? PEER_ID,
				id: overrides.guildId ?? '100',
				name: overrides.guildName ?? 'Guild',
				...(overrides.roles !== undefined ? {roles: overrides.roles} : {}),
			},
			channel: {
				origin: PEER_ID,
				id: overrides.channelId ?? '300',
				name: overrides.channelName ?? 'general',
				type: overrides.channelType ?? 0,
				...(overrides.permissionOverwrites !== undefined
					? {permission_overwrites: overrides.permissionOverwrites}
					: {}),
			},
			message: {
				origin: PEER_ID,
				id: '400',
				author: {origin: PEER_ID, id: '500', handle: `ana@${PEER_ID}`, display_name: 'Ana'},
				content: 'hola',
				created_at: '2026-12-14T00:00:00.000Z',
			},
		},
		sign: (bytes) => signFederationBytes(bytes, keyPair.privateKey),
	});
}

function buildMessageEditEvent(overrides: {content?: string; authorId?: string; origin?: string} = {}) {
	return createFederationEvent({
		eventId: 'event-edit-1',
		origin: PEER_ID,
		seq: 2,
		type: 'message.edit',
		occurredAt: new Date(),
		payload: {
			guild: {origin: overrides.origin ?? PEER_ID, id: '100'},
			channel: {origin: overrides.origin ?? PEER_ID, id: '300'},
			message: {
				origin: overrides.origin ?? PEER_ID,
				id: '400',
				author: {origin: PEER_ID, id: overrides.authorId ?? '500'},
				content: overrides.content ?? 'adios',
				edited_at: '2026-12-14T00:01:00.000Z',
			},
		},
		sign: (bytes) => signFederationBytes(bytes, keyPair.privateKey),
	});
}

function buildMessageDeleteEvent() {
	return createFederationEvent({
		eventId: 'event-delete-1',
		origin: PEER_ID,
		seq: 3,
		type: 'message.delete',
		occurredAt: new Date(),
		payload: {
			guild: {origin: PEER_ID, id: '100'},
			channel: {origin: PEER_ID, id: '300'},
			message: {
				origin: PEER_ID,
				id: '400',
				author: {origin: PEER_ID, id: '500'},
				deleted_at: '2026-12-14T00:02:00.000Z',
			},
		},
		sign: (bytes) => signFederationBytes(bytes, keyPair.privateKey),
	});
}

function buildEntityEvent(
	type: 'guild.update' | 'guild.delete' | 'channel.update' | 'channel.delete',
	payload: Record<string, unknown>,
) {
	return createFederationEvent({
		eventId: '01JENTITY0000000000000004',
		origin: PEER_ID,
		seq: 4,
		type,
		occurredAt: new Date(),
		payload,
		sign: (bytes) => signFederationBytes(bytes, keyPair.privateKey),
	});
}

class FakeRemoteRepository implements IFederationRemoteRepository {
	private readonly mappings = new Map<string, bigint>();
	generated = 0;

	private key(origin: string, entityType: FederationEntityType, remoteId: string): string {
		return `${origin}\u0000${entityType}\u0000${remoteId}`;
	}

	async getLocalId(origin: string, entityType: FederationEntityType, remoteId: string): Promise<bigint | null> {
		return this.mappings.get(this.key(origin, entityType, remoteId)) ?? null;
	}

	setLocalId(origin: string, entityType: FederationEntityType, remoteId: string, localId: bigint): void {
		this.mappings.set(this.key(origin, entityType, remoteId), localId);
	}

	async getOrCreateLocalId(
		origin: string,
		entityType: FederationEntityType,
		remoteId: string,
		generate: () => bigint | Promise<bigint>,
	): Promise<FederationRemoteResolution> {
		const key = this.key(origin, entityType, remoteId);
		const existing = this.mappings.get(key);
		if (existing !== undefined) {
			return {localId: existing, created: false};
		}
		const localId = await generate();
		this.generated += 1;
		this.mappings.set(key, localId);
		return {localId, created: true};
	}
}

class FakeUserRepository {
	created: Array<UserRow> = [];
	private readonly users = new Map<string, User>();

	async findUnique(userId: UserID): Promise<User | null> {
		return this.users.get(userId.toString()) ?? null;
	}

	async create(data: UserRow): Promise<User> {
		const user = {id: data.user_id, username: data.username} as unknown as User;
		this.created.push(data);
		this.users.set(data.user_id.toString(), user);
		return user;
	}
}

class FakeChannelRepository {
	channel: Channel | null;
	upserted: Array<MessageRow> = [];
	deleted: Array<{channelId: ChannelID; messageId: bigint; authorId: UserID}> = [];
	private readonly messagesById = new Map<string, Message>();

	constructor(channel: Channel | null) {
		this.channel = channel;
	}

	readonly channelData = {
		findUnique: async (_channelId: ChannelID): Promise<Channel | null> => this.channel,
	};

	private messageKey(channelId: ChannelID, messageId: bigint): string {
		return `${channelId.toString()}\u0000${messageId.toString()}`;
	}

	readonly messages = {
		getMessage: async (channelId: ChannelID, messageId: bigint): Promise<Message | null> => {
			return this.messagesById.get(this.messageKey(channelId, messageId)) ?? null;
		},
		upsertMessage: async (row: MessageRow): Promise<Message> => {
			this.upserted.push(row);
			const message = new Message(row);
			this.messagesById.set(this.messageKey(row.channel_id, row.message_id), message);
			return message;
		},
		deleteMessage: async (channelId: ChannelID, messageId: bigint, authorId: UserID): Promise<void> => {
			this.deleted.push({channelId, messageId, authorId});
			this.messagesById.delete(this.messageKey(channelId, messageId));
		},
	};
}

class FakeMirrorService implements IFederationMirrorService {
	readonly calls: Array<EnsureMirrorParams> = [];
	readonly updatedGuilds: Array<{origin: string; remoteGuildId: string; guildName: string | null}> = [];
	readonly deletedGuilds: Array<{origin: string; remoteGuildId: string}> = [];
	readonly updatedChannels: Array<{
		origin: string;
		remoteGuildId: string;
		remoteChannelId: string;
		channelName: string | null;
		channelType: number | null;
	}> = [];
	readonly deletedChannels: Array<{origin: string; remoteGuildId: string; remoteChannelId: string}> = [];
	guild: Guild | null = null;
	deletedGuild: Guild | null = null;
	readonly anchorChannel: Channel = {
		id: createChannelID(999n),
		guildId: createGuildID(888n),
		type: 0,
	} as unknown as Channel;
	channel: Channel | null = this.anchorChannel;

	async ensureMirror(params: EnsureMirrorParams): Promise<FederationMirrorResult> {
		this.calls.push(params);
		return {guildId: createGuildID(888n), channel: this.anchorChannel};
	}

	async updateGuild(params: {origin: string; remoteGuildId: string; guildName: string | null}): Promise<Guild | null> {
		this.updatedGuilds.push(params);
		return this.guild;
	}

	async deleteGuild(params: {origin: string; remoteGuildId: string}): Promise<Guild | null> {
		this.deletedGuilds.push(params);
		return this.deletedGuild;
	}

	async updateChannel(params: {
		origin: string;
		remoteGuildId: string;
		remoteChannelId: string;
		channelName: string | null;
		channelType: number | null;
	}): Promise<Channel | null> {
		this.updatedChannels.push(params);
		return this.channel;
	}

	async deleteChannel(params: {
		origin: string;
		remoteGuildId: string;
		remoteChannelId: string;
	}): Promise<Channel | null> {
		this.deletedChannels.push(params);
		return this.channel;
	}
}

class FakeDispatcher implements FederationMessageDispatcher {
	dispatched: Array<{channel: Channel; message: Message; origin: string}> = [];
	updated: Array<{channel: Channel; message: Message; origin: string}> = [];
	deleted: Array<{channel: Channel; message: Message; origin: string}> = [];
	guildUpdates: Array<{guild: Guild; origin: string}> = [];
	guildDeletes: Array<{guildId: string; origin: string}> = [];
	channelUpdates: Array<{channel: Channel; origin: string}> = [];
	channelDeletes: Array<{channel: Channel; origin: string}> = [];

	async dispatchMessageCreate(params: {channel: Channel; message: Message; origin: string}): Promise<void> {
		this.dispatched.push(params);
	}

	async dispatchMessageUpdate(params: {channel: Channel; message: Message; origin: string}): Promise<void> {
		this.updated.push(params);
	}

	async dispatchMessageDelete(params: {channel: Channel; message: Message; origin: string}): Promise<void> {
		this.deleted.push(params);
	}

	async dispatchGuildUpdate(params: {guild: Guild; origin: string}): Promise<void> {
		this.guildUpdates.push(params);
	}

	async dispatchGuildDelete(params: {guildId: string; origin: string}): Promise<void> {
		this.guildDeletes.push(params);
	}

	async dispatchChannelUpdate(params: {channel: Channel; origin: string}): Promise<void> {
		this.channelUpdates.push(params);
	}

	async dispatchChannelDelete(params: {channel: Channel; origin: string}): Promise<void> {
		this.channelDeletes.push(params);
	}
}

function buildAnchorChannel(): Channel {
	return {id: ANCHOR_CHANNEL_ID, guildId: ANCHOR_GUILD_ID, type: 0} as unknown as Channel;
}

function buildService(
	config: FederationConfig,
	options: {
		channel?: Channel | null;
		remoteRepository?: FakeRemoteRepository;
		userRepository?: FakeUserRepository;
		channelRepository?: FakeChannelRepository;
		dispatcher?: FakeDispatcher;
		mirrorService?: IFederationMirrorService;
	} = {},
) {
	const remoteRepository = options.remoteRepository ?? new FakeRemoteRepository();
	const userRepository = options.userRepository ?? new FakeUserRepository();
	const channelRepository =
		options.channelRepository ??
		new FakeChannelRepository('channel' in options ? options.channel! : buildAnchorChannel());
	const dispatcher = options.dispatcher ?? new FakeDispatcher();
	let nextId = 90_000_000_000_000_000n;
	const service = new FederationApplyService({
		config,
		remoteRepository,
		userRepository: userRepository as unknown as Pick<UserRepository, 'create' | 'findUnique'>,
		channelRepository: channelRepository as unknown as Pick<ChannelRepository, 'channelData' | 'messages'>,
		messageDispatcher: dispatcher,
		mirrorService:
			options.mirrorService ??
			({
				ensureMirror: async () => {
					throw new Error('Mirror service should not be called when mirrorGuilds is disabled');
				},
				updateGuild: async () => null,
				deleteGuild: async () => null,
				updateChannel: async () => null,
				deleteChannel: async () => null,
			} as IFederationMirrorService),
		generateId: async () => {
			nextId += 1n;
			return nextId;
		},
	});
	return {service, remoteRepository, userRepository, channelRepository, dispatcher};
}

describe('FederationApplyService', () => {
	it('persists the remote message and dispatches it', async () => {
		const {service, userRepository, channelRepository, dispatcher} = buildService(buildConfig());

		const result = await service.applyMessageCreate(buildEvent());

		expect(result).toEqual({ok: true});
		expect(userRepository.created).toHaveLength(1);
		expect(channelRepository.upserted).toHaveLength(1);
		const row = channelRepository.upserted[0]!;
		expect(row.channel_id).toBe(ANCHOR_CHANNEL_ID);
		expect(row.content).toBe('hola');
		expect(row.author_id).toBe(userRepository.created[0]!.user_id);
		expect(dispatcher.dispatched).toHaveLength(1);
		expect(dispatcher.dispatched[0]!.origin).toBe(PEER_ID);
		expect(dispatcher.dispatched[0]!.message.id).toBe(row.message_id);
	});

	it('delegates guild and channel resolution to the mirror service when enabled', async () => {
		const mirror = new FakeMirrorService();
		const config = buildConfig({mirrorGuilds: true, testChannelId: null});
		const {service, userRepository, channelRepository, dispatcher} = buildService(config, {mirrorService: mirror});
		const event = buildEvent({
			guildName: 'Equipo remoto',
			channelName: 'General Chat',
			channelType: 0,
			roles: [
				{
					id: '100',
					name: '@everyone',
					permissions: DEFAULT_PERMISSIONS.toString(),
					position: 0,
					color: 0,
					hoist: false,
					mentionable: false,
				},
				{
					id: '600',
					name: 'Mods',
					permissions: Permissions.VIEW_CHANNEL.toString(),
					position: 3,
					color: 0x123456,
					hoist: true,
					mentionable: true,
				},
			],
			permissionOverwrites: [
				{
					id: '100',
					type: 0,
					allow: '0',
					deny: Permissions.SEND_MESSAGES.toString(),
				},
				{
					id: '600',
					type: 0,
					allow: Permissions.VIEW_CHANNEL.toString(),
					deny: '0',
				},
			],
		});

		const result = await service.applyMessageCreate(event);

		expect(result).toEqual({ok: true});
		expect(mirror.calls).toHaveLength(1);
		const call = mirror.calls[0]!;
		expect(call.origin).toBe(PEER_ID);
		expect(call.remoteGuildId).toBe('100');
		expect(call.remoteChannelId).toBe('300');
		expect(call.guildName).toBe('Equipo remoto');
		expect(call.channelName).toBe('General Chat');
		expect(call.channelType).toBe(0);
		expect(call.ownerId).toBe(userRepository.created[0]!.user_id);
		expect(call.remoteAuthorId).toBe('500');
		expect(call.roles).toHaveLength(2);
		expect(call.roles?.[1]?.name).toBe('Mods');
		expect(call.roles?.[1]?.permissions).toBe(Permissions.VIEW_CHANNEL);
		expect(call.roles?.[1]?.hoist).toBe(true);
		expect(call.permissionOverwrites).toHaveLength(2);
		expect(call.permissionOverwrites?.[0]?.deny).toBe(Permissions.SEND_MESSAGES);
		expect(channelRepository.upserted[0]!.channel_id).toBe(mirror.channel!.id);
		expect(dispatcher.dispatched[0]!.channel).toBe(mirror.channel!);
	});

	it('keeps stable local ids when the same event is applied twice', async () => {
		const {service, channelRepository, remoteRepository} = buildService(buildConfig());

		await service.applyMessageCreate(buildEvent());
		const generatedAfterFirstApply = remoteRepository.generated;
		await service.applyMessageCreate(buildEvent());

		expect(channelRepository.upserted[0]!.message_id).toBe(channelRepository.upserted[1]!.message_id);
		expect(remoteRepository.generated).toBe(generatedAfterFirstApply);
	});

	it('rejects events whose guild origin does not match the envelope', async () => {
		const {service, channelRepository, dispatcher} = buildService(buildConfig());

		const result = await service.applyMessageCreate(buildEvent({guildOrigin: 'other.example.org'}));

		expect(result).toEqual({ok: false, reason: 'origin_mismatch'});
		expect(channelRepository.upserted).toHaveLength(0);
		expect(dispatcher.dispatched).toHaveLength(0);
	});

	it('rejects events for guilds outside the allowlist', async () => {
		const {service, channelRepository} = buildService(buildConfig());

		const result = await service.applyMessageCreate(buildEvent({guildId: '999'}));

		expect(result).toEqual({ok: false, reason: 'invalid_payload'});
		expect(channelRepository.upserted).toHaveLength(0);
	});

	it('marks the event as applied without persistence when no test channel is configured', async () => {
		const {service, channelRepository, dispatcher} = buildService(buildConfig({testChannelId: null}));

		const result = await service.applyMessageCreate(buildEvent());

		expect(result).toEqual({ok: true});
		expect(channelRepository.upserted).toHaveLength(0);
		expect(dispatcher.dispatched).toHaveLength(0);
	});

	it('applies edits to a previously federated message', async () => {
		const {service, channelRepository, dispatcher} = buildService(buildConfig());
		await service.applyMessageCreate(buildEvent());

		const result = await service.applyMessageEdit(buildMessageEditEvent());

		expect(result).toEqual({ok: true});
		expect(channelRepository.upserted).toHaveLength(2);
		const edited = channelRepository.upserted[1]!;
		expect(edited.content).toBe('adios');
		expect(edited.edited_timestamp?.toISOString()).toBe('2026-12-14T00:01:00.000Z');
		expect(dispatcher.updated).toHaveLength(1);
		expect(dispatcher.updated[0]!.message.content).toBe('adios');
	});

	it('rejects edits whose author does not match the stored message', async () => {
		const {service, remoteRepository, channelRepository} = buildService(buildConfig());
		await service.applyMessageCreate(buildEvent());
		remoteRepository.setLocalId(PEER_ID, 'user', '501', 777n);

		const result = await service.applyMessageEdit(buildMessageEditEvent({authorId: '501'}));

		expect(result).toEqual({ok: false, reason: 'author_mismatch'});
		expect(channelRepository.upserted).toHaveLength(1);
	});

	it('deletes a previously federated message', async () => {
		const {service, channelRepository, dispatcher} = buildService(buildConfig());
		await service.applyMessageCreate(buildEvent());
		const messageId = channelRepository.upserted[0]!.message_id;

		const result = await service.applyMessageDelete(buildMessageDeleteEvent());

		expect(result).toEqual({ok: true});
		expect(channelRepository.deleted).toHaveLength(1);
		expect(channelRepository.deleted[0]!.messageId).toBe(messageId);
		expect(dispatcher.deleted).toHaveLength(1);
		expect(dispatcher.deleted[0]!.message.id).toBe(messageId);
	});

	it('rejects edit events whose origin does not match the envelope', async () => {
		const {service, channelRepository} = buildService(buildConfig());
		await service.applyMessageCreate(buildEvent());

		const result = await service.applyMessageEdit(buildMessageEditEvent({origin: 'other.example.org'}));

		expect(result).toEqual({ok: false, reason: 'origin_mismatch'});
		expect(channelRepository.upserted).toHaveLength(1);
	});

	it('applies guild updates and dispatches GUILD_UPDATE for mirror guilds', async () => {
		const mirror = new FakeMirrorService();
		mirror.guild = {id: createGuildID(888n), name: 'Renombrado'} as unknown as Guild;
		const {service, dispatcher} = buildService(buildConfig({mirrorGuilds: true}), {mirrorService: mirror});

		const result = await service.applyGuildUpdate(
			buildEntityEvent('guild.update', {guild: {origin: PEER_ID, id: '100', name: 'Renombrado'}}),
		);

		expect(result).toEqual({ok: true});
		expect(mirror.updatedGuilds).toEqual([{origin: PEER_ID, remoteGuildId: '100', guildName: 'Renombrado'}]);
		expect(dispatcher.guildUpdates).toHaveLength(1);
		expect(dispatcher.guildUpdates[0]!.guild.id).toBe(createGuildID(888n));
	});

	it('dispatches CHANNEL_DELETE with the local channel id', async () => {
		const mirror = new FakeMirrorService();
		mirror.channel = {id: createChannelID(777n), guildId: createGuildID(888n), type: 0} as unknown as Channel;
		const {service, dispatcher} = buildService(buildConfig({mirrorGuilds: true}), {mirrorService: mirror});

		const result = await service.applyChannelDelete(
			buildEntityEvent('channel.delete', {
				guild: {origin: PEER_ID, id: '100'},
				channel: {origin: PEER_ID, id: '300', type: 0},
			}),
		);

		expect(result).toEqual({ok: true});
		expect(mirror.deletedChannels).toEqual([{origin: PEER_ID, remoteGuildId: '100', remoteChannelId: '300'}]);
		expect(dispatcher.channelDeletes).toHaveLength(1);
		expect(dispatcher.channelDeletes[0]!.channel.id).toBe(createChannelID(777n));
	});

	it('does not dispatch guild deletion when the guild is not mirrored', async () => {
		const {service, dispatcher} = buildService(buildConfig({mirrorGuilds: true}), {
			mirrorService: new FakeMirrorService(),
		});

		const result = await service.applyGuildDelete(
			buildEntityEvent('guild.delete', {guild: {origin: PEER_ID, id: '100'}}),
		);

		expect(result).toEqual({ok: true});
		expect(dispatcher.guildDeletes).toHaveLength(0);
	});

	it('rejects channel updates whose entity origin does not match the envelope', async () => {
		const {service} = buildService(buildConfig({mirrorGuilds: true}), {
			mirrorService: new FakeMirrorService(),
		});

		const result = await service.applyChannelUpdate(
			buildEntityEvent('channel.update', {
				guild: {origin: PEER_ID, id: '100'},
				channel: {origin: 'other.example.org', id: '300', name: 'general', type: 0},
			}),
		);

		expect(result).toEqual({ok: false, reason: 'origin_mismatch'});
	});
});
