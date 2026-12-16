// SPDX-License-Identifier: AGPL-3.0-or-later

import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {createServer as createTcpServer} from 'node:net';
import {
	type ChannelID,
	createChannelID,
	createGuildID,
	createMessageID,
	createUserID,
	type UserID,
} from '@app/api/BrandedTypes';
import type {ChannelRepository} from '@app/api/channel/ChannelRepository';
import type {ChannelRow} from '@app/api/database/types/ChannelTypes';
import type {
	FederationEntityType,
	FederationInboxRow,
	FederationOutboxRow,
} from '@app/api/database/types/FederationTypes';
import type {GuildMemberRow, GuildRow} from '@app/api/database/types/GuildTypes';
import type {MessageRow} from '@app/api/database/types/MessageTypes';
import type {UserRow} from '@app/api/database/types/UserTypes';
import {FederationApplyService, type FederationMessageDispatcher} from '@app/api/federation/FederationApplyService';
import type {FederationConfig, FederationPeerConfig} from '@app/api/federation/FederationConfig';
import {
	type FederationKeyPair,
	generateFederationKeyPair,
	signFederationBytes,
} from '@app/api/federation/FederationCrypto';
import {createFederationEvent, type FederationEventType} from '@app/api/federation/FederationEvent';
import {FederationInboxApplicationService} from '@app/api/federation/FederationInboxApplicationService';
import type {IFederationInboxRepository} from '@app/api/federation/FederationInboxRepository';
import {FederationIncomingService} from '@app/api/federation/FederationIncomingService';
import {FederationMirrorService} from '@app/api/federation/FederationMirrorService';
import type {
	FederationOutboxAttempt,
	IFederationOutboxRepository,
} from '@app/api/federation/FederationOutboxRepository';
import {type FederationOutboxKV, FederationOutboxService} from '@app/api/federation/FederationOutboxService';
import type {
	FederationRemoteResolution,
	IFederationRemoteRepository,
} from '@app/api/federation/FederationRemoteRepository';
import {HttpFederationTransport} from '@app/api/federation/FederationTransport';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {Channel} from '@app/api/models/Channel';
import type {Guild} from '@app/api/models/Guild';
import type {GuildMember} from '@app/api/models/GuildMember';
import {Message} from '@app/api/models/Message';
import type {User} from '@app/api/models/User';
import {server} from '@app/api/test/msw/server';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import {ChannelTypes, MessageTypes} from '@fluxer/constants/src/ChannelConstants';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {http, passthrough} from 'msw';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

const ANCHOR_CHANNEL_ID = createChannelID(200n);
const ANCHOR_GUILD_ID = createGuildID(100n);
const GUILD_ID = '100';
const CHANNEL_ID = '300';
const AUTHOR_ID = '500';
const MESSAGE_ID = createMessageID(900_000_000_000_000_000n);

const NOOP_LOGGER = {
	info() {},
	warn() {},
	debug() {},
};

const cleanupFns: Array<() => Promise<void>> = [];

beforeEach(() => {
	server.use(http.post(/^http:\/\/127\.0\.0\.1:\d+\/federation\/v1\/events$/, () => passthrough()));
});

afterEach(async () => {
	const fns = cleanupFns.splice(0);
	await Promise.all(fns.map((fn) => fn().catch(() => undefined)));
});

class FakeOutboxKV implements FederationOutboxKV {
	seq = 0;
	private readonly locks = new Map<string, string>();

	async incr(): Promise<number> {
		this.seq += 1;
		return this.seq;
	}

	async acquireLock(key: string, token: string): Promise<boolean> {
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

class FakeOutboxRepository implements IFederationOutboxRepository {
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

class FakeInboxRepository implements IFederationInboxRepository {
	readonly rows = new Map<string, FederationInboxRow>();
	applied = 0;
	rejected = 0;

	private key(origin: string, eventId: string): string {
		return `${origin}\u0000${eventId}`;
	}

	async insertIfAbsent(row: FederationInboxRow): Promise<boolean> {
		const key = this.key(row.origin, row.event_id);
		if (this.rows.has(key)) return false;
		this.rows.set(key, {...row});
		return true;
	}

	async get(origin: string, eventId: string): Promise<FederationInboxRow | null> {
		return this.rows.get(this.key(origin, eventId)) ?? null;
	}

	async listPendingForOrigin(origin: string, limit: number): Promise<Array<FederationInboxRow>> {
		return [...this.rows.values()].filter((row) => row.origin === origin).slice(0, limit);
	}

	async markApplied(origin: string, eventId: string, appliedAt: Date): Promise<void> {
		const row = this.rows.get(this.key(origin, eventId));
		if (row) {
			row.status = 'applied';
			row.applied_at = appliedAt;
		}
		this.applied += 1;
	}

	async markRejected(origin: string, eventId: string, reason: string): Promise<void> {
		const row = this.rows.get(this.key(origin, eventId));
		if (row) {
			row.status = 'rejected';
			row.error_reason = reason;
		}
		this.rejected += 1;
	}
}

class FakeRemoteRepository implements IFederationRemoteRepository {
	private readonly mappings = new Map<string, bigint>();

	private key(origin: string, entityType: FederationEntityType, remoteId: string): string {
		return `${origin}\u0000${entityType}\u0000${remoteId}`;
	}

	async getLocalId(origin: string, entityType: FederationEntityType, remoteId: string): Promise<bigint | null> {
		return this.mappings.get(this.key(origin, entityType, remoteId)) ?? null;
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
		this.mappings.set(key, localId);
		return {localId, created: true};
	}
}

class FakeUserRepository {
	readonly created: Array<UserRow> = [];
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
	readonly upserted: Array<MessageRow> = [];
	readonly deleted: Array<{channelId: ChannelID; messageId: bigint; authorId: UserID}> = [];
	readonly channels = new Map<string, Channel>();
	private readonly messagesById = new Map<string, Message>();

	readonly channelData = {
		findUnique: async (channelId: ChannelID): Promise<Channel | null> => {
			const stored = this.channels.get(channelId.toString());
			if (stored) return stored;
			return channelId === ANCHOR_CHANNEL_ID ? buildAnchorChannel() : null;
		},
		create: async (row: ChannelRow): Promise<Channel> => {
			const channel = {
				id: row.channel_id,
				guildId: row.guild_id,
				name: row.name,
				type: row.type,
				permissionOverwrites: new Map(),
				toRow: () => row,
			} as unknown as Channel;
			this.channels.set(channel.id.toString(), channel);
			return channel;
		},
		upsert: async (row: ChannelRow): Promise<Channel> => {
			const channel = {
				id: row.channel_id,
				guildId: row.guild_id,
				name: row.name,
				type: row.type,
				permissionOverwrites: new Map(),
				toRow: () => row,
			} as unknown as Channel;
			this.channels.set(channel.id.toString(), channel);
			return channel;
		},
		delete: async (channelId: ChannelID): Promise<void> => {
			this.channels.delete(channelId.toString());
		},
		listGuildChannels: async (guildId: bigint): Promise<Array<Channel>> => {
			return [...this.channels.values()].filter((channel) => channel.guildId?.toString() === guildId.toString());
		},
	};

	readonly threads = {
		ensureGuildMarker: async (): Promise<void> => {},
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
		deleteAllChannelMessages: async (channelId: ChannelID): Promise<void> => {
			for (const key of this.messagesById.keys()) {
				if (key.startsWith(`${channelId.toString()}\u0000`)) this.messagesById.delete(key);
			}
		},
	};
}

class FakeGuildRepository {
	readonly guilds = new Map<string, GuildRow>();
	readonly members = new Map<string, GuildMemberRow>();

	async findUnique(guildId: bigint): Promise<Guild | null> {
		const row = this.guilds.get(guildId.toString());
		return row
			? ({
					id: row.guild_id,
					name: row.name,
					ownerId: row.owner_id,
					toRow: () => row,
				} as unknown as Guild)
			: null;
	}

	async upsertMember(row: GuildMemberRow): Promise<GuildMember> {
		this.members.set(`${row.guild_id}\u0000${row.user_id}`, row);
		return row as unknown as GuildMember;
	}

	async listRoles(): Promise<Array<never>> {
		return [];
	}

	async upsertPartial(guildId: bigint, patch: Partial<GuildRow>, oldRow: GuildRow): Promise<Guild> {
		const row = {...oldRow, ...patch, guild_id: guildId} as GuildRow;
		this.guilds.set(guildId.toString(), row);
		return {
			id: row.guild_id,
			name: row.name,
			ownerId: row.owner_id,
			toRow: () => row,
		} as unknown as Guild;
	}

	async delete(guildId: bigint): Promise<void> {
		this.guilds.delete(guildId.toString());
	}
}

class FakeGatewayService {
	started: Array<string> = [];
	joined: Array<{userId: string; guildId: string}> = [];
	stopped: Array<string> = [];

	async startGuild(guildId: bigint): Promise<void> {
		this.started.push(guildId.toString());
	}

	async reloadGuild(): Promise<void> {}

	async joinGuild(params: {userId: bigint; guildId: bigint}): Promise<void> {
		this.joined.push({userId: params.userId.toString(), guildId: params.guildId.toString()});
	}

	async stopGuild(guildId: bigint): Promise<void> {
		this.stopped.push(guildId.toString());
	}
}

class FakeDispatcher implements FederationMessageDispatcher {
	readonly dispatched: Array<{channel: Channel; message: Message; origin: string}> = [];
	readonly updated: Array<{channel: Channel; message: Message; origin: string}> = [];
	readonly deleted: Array<{channel: Channel; message: Message; origin: string}> = [];
	readonly guildUpdates: Array<{guild: Guild; origin: string}> = [];
	readonly guildDeletes: Array<{guildId: string; origin: string}> = [];
	readonly channelUpdates: Array<{channel: Channel; origin: string}> = [];
	readonly channelDeletes: Array<{channel: Channel; origin: string}> = [];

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

interface ApplyState {
	service: FederationApplyService;
	remote: FakeRemoteRepository;
	users: FakeUserRepository;
	channel: FakeChannelRepository;
	guild: FakeGuildRepository;
	gateway: FakeGatewayService;
	dispatcher: FakeDispatcher;
}

interface TestNode {
	config: FederationConfig;
	keys: FederationKeyPair;
	port: number;
	inbox: FakeInboxRepository;
	apply: ApplyState;
	outbox: FederationOutboxService;
	outboxRepository: FakeOutboxRepository;
}

function buildAnchorChannel(): Channel {
	return {id: ANCHOR_CHANNEL_ID, guildId: ANCHOR_GUILD_ID, type: 0} as unknown as Channel;
}

interface MirrorOptions {
	guilds: boolean;
	users?: Array<ReturnType<typeof createUserID>>;
}

function buildConfig(
	instanceId: string,
	keys: FederationKeyPair,
	peer: FederationPeerConfig,
	testChannelId: string,
	mirror: MirrorOptions = {guilds: false},
): FederationConfig {
	return {
		enabled: true,
		instanceId,
		keyId: `${instanceId.split('.')[0]}-key-1`,
		privateKey: keys.privateKey,
		peers: [peer],
		guildIds: new Set([GUILD_ID]),
		testChannelId: mirror.guilds ? null : testChannelId,
		mirrorGuilds: mirror.guilds,
		mirrorLocalUserIds: mirror.users ?? [],
		timeoutMs: 2_000,
		retentionMs: 30 * 24 * 60 * 60 * 1000,
		retryBaseMs: 100,
		retryMaxMs: 1_000,
	};
}

function buildApplyService(config: FederationConfig): ApplyState {
	const remote = new FakeRemoteRepository();
	const users = new FakeUserRepository();
	const channel = new FakeChannelRepository();
	const guild = new FakeGuildRepository();
	const gateway = new FakeGatewayService();
	const dispatcher = new FakeDispatcher();
	let nextId = 90_000_000_000_000_000n;
	const generateId = async () => {
		nextId += 1n;
		return nextId;
	};
	const mirrorService = config.mirrorGuilds
		? new FederationMirrorService({
				config,
				remoteRepository: remote,
				guildRepository: guild as unknown as Pick<
					GuildRepository,
					'findUnique' | 'upsertMember' | 'listRoles' | 'upsertPartial' | 'delete'
				>,
				channelRepository: channel as unknown as Pick<ChannelRepository, 'channelData' | 'threads' | 'messages'>,
				gatewayService: gateway as unknown as Pick<
					IGatewayService,
					'startGuild' | 'joinGuild' | 'reloadGuild' | 'stopGuild'
				>,
				generateId,
				insertGuild: async (row) => {
					guild.guilds.set(row.guild_id.toString(), row);
				},
				insertRole: async () => {},
			})
		: {
				ensureMirror: async () => {
					throw new Error('Mirror service should not be called when mirrorGuilds is disabled');
				},
				updateGuild: async () => null,
				deleteGuild: async () => null,
				updateChannel: async () => null,
				deleteChannel: async () => null,
			};
	const service = new FederationApplyService({
		config,
		remoteRepository: remote,
		userRepository: users as unknown as Pick<UserRepository, 'create' | 'findUnique'>,
		channelRepository: channel as unknown as Pick<ChannelRepository, 'channelData' | 'messages'>,
		messageDispatcher: dispatcher,
		mirrorService,
		generateId,
	});
	return {service, remote, users, channel, guild, gateway, dispatcher};
}

async function getFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createTcpServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			if (address === null || typeof address === 'string') {
				server.close();
				reject(new Error('Failed to allocate a local port'));
				return;
			}
			const {port} = address;
			server.close(() => resolve(port));
		});
	});
}

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Array<Buffer> = [];
	for await (const chunk of request) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString('utf8');
}

function startReceiverServer(port: number, incoming: FederationIncomingService): Promise<Server> {
	const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
		if (request.method !== 'POST' || request.url !== '/federation/v1/events') {
			response.writeHead(404, {'content-type': 'application/json'});
			response.end(JSON.stringify({error: 'not_found'}));
			return;
		}
		let body: unknown;
		try {
			body = JSON.parse(await readBody(request));
		} catch {
			response.writeHead(400, {'content-type': 'application/json'});
			response.end(JSON.stringify({error: 'invalid_json'}));
			return;
		}
		const headers = {
			keyId: String(request.headers['x-fluxer-key-id'] ?? ''),
			origin: String(request.headers['x-fluxer-origin'] ?? ''),
		};
		const result = await incoming.receive(body, headers);
		let status = 422;
		if (result.ok) {
			status = 202;
		} else if (result.reason === 'unknown_origin') {
			status = 403;
		}
		response.writeHead(status, {'content-type': 'application/json'});
		response.end(JSON.stringify(result));
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, '127.0.0.1', () => resolve(server));
	});
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
		server.closeAllConnections?.();
	});
}

async function createNode(
	instanceId: string,
	keys: FederationKeyPair,
	peer: FederationPeerConfig,
	port: number,
	mirror: MirrorOptions,
): Promise<TestNode> {
	const config = buildConfig(instanceId, keys, peer, '200', mirror);
	const inbox = new FakeInboxRepository();
	const apply = buildApplyService(config);
	const application = new FederationInboxApplicationService(inbox, apply.service);
	const incoming = new FederationIncomingService(config, inbox, NOOP_LOGGER, (event) => application.apply(event));
	const server = await startReceiverServer(port, incoming);
	cleanupFns.push(() => closeServer(server));
	const outboxRepository = new FakeOutboxRepository();
	const outbox = new FederationOutboxService({
		config,
		repository: outboxRepository,
		kv: new FakeOutboxKV(),
		transport: new HttpFederationTransport({timeoutMs: 2_000, keyId: config.keyId}),
		logger: NOOP_LOGGER,
		now: () => new Date(),
		random: () => 0.5,
		lockToken: () => 'lock-token',
	});
	return {config, keys, port, inbox, apply, outbox, outboxRepository};
}

async function createTwoNodes(mirror: MirrorOptions = {guilds: false}): Promise<{nodeA: TestNode; nodeB: TestNode}> {
	const [portA, portB] = await Promise.all([getFreePort(), getFreePort()]);
	const keysA = generateFederationKeyPair();
	const keysB = generateFederationKeyPair();
	const nodeA = await createNode(
		`node-a.federation.test:${portA}`,
		keysA,
		{
			instanceId: `node-b.federation.test:${portB}`,
			baseUrl: `http://127.0.0.1:${portB}`,
			publicKey: keysB.publicKey,
		},
		portA,
		mirror,
	);
	const nodeB = await createNode(
		`node-b.federation.test:${portB}`,
		keysB,
		{
			instanceId: `node-a.federation.test:${portA}`,
			baseUrl: `http://127.0.0.1:${portA}`,
			publicKey: keysA.publicKey,
		},
		portB,
		mirror,
	);
	return {nodeA, nodeB};
}

function buildMessage(id: bigint, content: string, overrides: Partial<Message> = {}): Message {
	return {
		id,
		content,
		authorId: createUserID(BigInt(AUTHOR_ID)),
		webhookId: null,
		type: MessageTypes.DEFAULT,
		attachments: [],
		stickers: [],
		embeds: [],
		reference: null,
		editedTimestamp: null,
		pinnedTimestamp: null,
		version: 1,
		...overrides,
	} as unknown as Message;
}

const CHANNEL = {
	id: createChannelID(300n),
	guildId: createGuildID(100n),
	name: 'general',
	type: ChannelTypes.GUILD_TEXT,
} as unknown as Channel;
const USER = {id: createUserID(500n), username: 'ana', globalName: 'Ana'} as unknown as User;
const GUILD = {id: GUILD_ID, name: 'Guild A'} as unknown as GuildResponse;

async function enqueueMessage(node: TestNode, message: Message): Promise<void> {
	await node.outbox.enqueueMessageCreated({message, channel: CHANNEL, guild: GUILD, user: USER});
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error('Timed out waiting for the federated message to be applied');
}

async function postSignedEvent(
	port: number,
	event: ReturnType<typeof createFederationEvent>,
	origin: string,
	keyId: string,
): Promise<{status: number; body: unknown}> {
	const response = await fetch(`http://127.0.0.1:${port}/federation/v1/events`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			'x-fluxer-key-id': keyId,
			'x-fluxer-origin': origin,
		},
		body: JSON.stringify(event),
	});
	return {status: response.status, body: await response.json()};
}

function buildEventFromRow(row: FederationOutboxRow, origin: string, keys: FederationKeyPair, occurredAt: Date) {
	return createFederationEvent({
		eventId: row.event_id,
		origin,
		seq: Number(row.seq),
		type: row.type as FederationEventType,
		occurredAt,
		payload: JSON.parse(row.payload) as Record<string, unknown>,
		prevHash: null,
		sign: (bytes) => signFederationBytes(bytes, keys.privateKey),
	});
}

describe('Federation two-instance flow', () => {
	it('delivers a message from node A to node B over real HTTP', async () => {
		const {nodeA, nodeB} = await createTwoNodes();
		const message = buildMessage(MESSAGE_ID, 'hola desde A');

		await enqueueMessage(nodeA, message);
		expect(nodeA.outboxRepository.rows.size).toBe(1);

		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.channel.upserted.length === 1);

		const row = nodeB.apply.channel.upserted[0]!;
		expect(row.content).toBe('hola desde A');
		expect(row.channel_id).toBe(ANCHOR_CHANNEL_ID);
		expect(nodeB.inbox.rows.size).toBe(1);
		expect(nodeB.inbox.applied).toBe(1);
		expect(nodeB.inbox.rows.values().next().value?.status).toBe('applied');
		expect(nodeB.apply.users.created).toHaveLength(1);
		expect(nodeB.apply.users.created[0]!.username).toContain('node-a.federation.test');
		expect(nodeB.apply.dispatcher.dispatched).toHaveLength(1);
		expect(nodeB.apply.dispatcher.dispatched[0]!.origin).toBe(nodeA.config.instanceId);
		expect(nodeB.apply.dispatcher.dispatched[0]!.message.id).toBe(row.message_id);
		expect(nodeA.outboxRepository.rows.size).toBe(0);
	});

	it('delivers a message from node B back to node A', async () => {
		const {nodeA, nodeB} = await createTwoNodes();
		const message = buildMessage(MESSAGE_ID + 1n, 'hola desde B');

		await enqueueMessage(nodeB, message);
		await nodeB.outbox.drainPeer(nodeA.config.instanceId);
		await waitFor(() => nodeA.apply.channel.upserted.length === 1);

		const row = nodeA.apply.channel.upserted[0]!;
		expect(row.content).toBe('hola desde B');
		expect(nodeA.inbox.rows.size).toBe(1);
		expect(nodeA.apply.dispatcher.dispatched[0]!.origin).toBe(nodeB.config.instanceId);
	});

	it('accepts a duplicate event without applying it twice', async () => {
		const {nodeA, nodeB} = await createTwoNodes();
		await enqueueMessage(nodeA, buildMessage(MESSAGE_ID, 'duplicado'));
		const [outboxRow] = [...nodeA.outboxRepository.rows.values()];
		if (!outboxRow) throw new Error('Expected a pending outbox row');

		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.channel.upserted.length === 1);

		const event = buildEventFromRow(outboxRow, nodeA.config.instanceId, nodeA.keys, new Date());
		const duplicate = await postSignedEvent(nodeB.port, event, nodeA.config.instanceId, nodeA.config.keyId);

		expect(duplicate.status).toBe(202);
		expect(nodeB.inbox.rows.size).toBe(1);
		expect(nodeB.apply.channel.upserted).toHaveLength(1);
		expect(nodeB.inbox.applied).toBe(1);
	});

	it('rejects a payload tampered after signing', async () => {
		const {nodeA, nodeB} = await createTwoNodes();
		await enqueueMessage(nodeA, buildMessage(MESSAGE_ID, 'original'));
		const [outboxRow] = [...nodeA.outboxRepository.rows.values()];
		if (!outboxRow) throw new Error('Expected a pending outbox row');
		const event = buildEventFromRow(outboxRow, nodeA.config.instanceId, nodeA.keys, new Date());
		const tampered = {
			...event,
			payload: {
				...event.payload,
				message: {...(event.payload.message as Record<string, unknown>), content: 'falsificado'},
			},
		} as typeof event;

		const response = await postSignedEvent(nodeB.port, tampered, nodeA.config.instanceId, nodeA.config.keyId);

		expect(response.status).toBe(422);
		expect(nodeB.inbox.rows.size).toBe(0);
		expect(nodeB.apply.channel.upserted).toHaveLength(0);
	});

	it('rejects a peer that is not in the allowlist', async () => {
		const {nodeB} = await createTwoNodes();
		const rogueKeys = generateFederationKeyPair();
		const event = createFederationEvent({
			eventId: 'rogue-1',
			origin: 'rogue.federation.test:9999',
			seq: 1,
			type: 'message.create',
			occurredAt: new Date(),
			payload: {
				guild: {origin: 'rogue.federation.test:9999', id: GUILD_ID},
				channel: {origin: 'rogue.federation.test:9999', id: CHANNEL_ID},
				message: {
					origin: 'rogue.federation.test:9999',
					id: MESSAGE_ID.toString(),
					author: {origin: 'rogue.federation.test:9999', id: AUTHOR_ID, handle: 'evil@rogue', display_name: 'Evil'},
					content: 'no debería entrar',
					created_at: new Date().toISOString(),
				},
			},
			prevHash: null,
			sign: (bytes) => signFederationBytes(bytes, rogueKeys.privateKey),
		});

		const response = await postSignedEvent(nodeB.port, event, 'rogue.federation.test:9999', 'rogue-key-1');

		expect(response.status).toBe(403);
		expect(nodeB.inbox.rows.size).toBe(0);
	});

	it('delivers edits and deletes after the original message', async () => {
		const {nodeA, nodeB} = await createTwoNodes();
		const createdAt = new Date();
		await enqueueMessage(nodeA, buildMessage(MESSAGE_ID, 'original'));
		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.channel.upserted.length === 1);

		await nodeA.outbox.enqueueMessageEdited({
			message: buildMessage(MESSAGE_ID, 'editado', {
				editedTimestamp: new Date(createdAt.getTime() + 1_000),
				version: 2,
			}),
			channel: CHANNEL,
		});
		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.dispatcher.updated.length === 1);

		expect(nodeB.apply.channel.upserted[1]!.content).toBe('editado');
		expect(nodeB.apply.dispatcher.updated[0]!.message.content).toBe('editado');

		const localMessageId = nodeB.apply.channel.upserted[0]!.message_id;
		await nodeA.outbox.enqueueMessageDeleted({
			message: buildMessage(MESSAGE_ID, 'editado', {version: 2}),
			channel: CHANNEL,
		});
		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.dispatcher.deleted.length === 1);

		expect(nodeB.apply.channel.deleted).toHaveLength(1);
		expect(nodeB.apply.channel.deleted[0]!.messageId).toBe(localMessageId);
	});

	it('mirrors the remote guild and channel when mirrorGuilds is enabled', async () => {
		const localUserId = createUserID(777n);
		const {nodeA, nodeB} = await createTwoNodes({guilds: true, users: [localUserId]});

		await enqueueMessage(nodeA, buildMessage(MESSAGE_ID, 'hola espejo'));
		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.channel.upserted.length === 1);

		const guildRow = [...nodeB.apply.guild.guilds.values()][0];
		if (!guildRow) throw new Error('Expected a mirrored guild row');
		expect(guildRow.name).toBe('Guild A');
		expect(guildRow.owner_id).toBe(nodeB.apply.users.created[0]!.user_id);
		expect(guildRow.member_count).toBe(2);
		const memberIds = [...nodeB.apply.guild.members.values()].map((member) => member.user_id.toString());
		expect(memberIds).toContain(localUserId.toString());

		const channel = [...nodeB.apply.channel.channels.values()][0];
		if (!channel) throw new Error('Expected a mirrored channel');
		expect(channel.name).toBe('general');
		expect(channel.type).toBe(ChannelTypes.GUILD_TEXT);
		expect(channel.guildId).toBe(guildRow.guild_id);

		const messageRow = nodeB.apply.channel.upserted[0]!;
		expect(messageRow.channel_id).toBe(channel.id);
		expect(nodeB.apply.gateway.started).toEqual([guildRow.guild_id.toString()]);
		expect(nodeB.apply.gateway.joined).toHaveLength(2);
		expect(nodeB.apply.dispatcher.dispatched[0]!.channel).toBe(channel);
	});

	it('replicates guild and channel updates and deletions to a mirror', async () => {
		const localUserId = createUserID(777n);
		const {nodeA, nodeB} = await createTwoNodes({guilds: true, users: [localUserId]});

		await enqueueMessage(nodeA, buildMessage(MESSAGE_ID, 'hola espejo'));
		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.channel.upserted.length === 1);

		const guildRow = [...nodeB.apply.guild.guilds.values()][0];
		const channel = [...nodeB.apply.channel.channels.values()][0];
		if (!guildRow || !channel) throw new Error('Expected a mirrored guild and channel');

		await nodeA.outbox.enqueueGuildUpdated({guild: {id: GUILD_ID, name: 'Guild A renombrado'}});
		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.guild.guilds.get(guildRow.guild_id.toString())?.name === 'Guild A renombrado');

		expect(nodeB.apply.dispatcher.guildUpdates).toHaveLength(1);
		expect(nodeB.apply.dispatcher.guildUpdates[0]!.guild.id).toBe(guildRow.guild_id);

		await nodeA.outbox.enqueueChannelUpdated({
			channel: {...CHANNEL, name: 'anuncios', type: ChannelTypes.GUILD_ANNOUNCEMENT} as Channel,
		});
		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.dispatcher.channelUpdates.length === 1);

		const updatedChannel = nodeB.apply.channel.channels.get(channel.id.toString());
		expect(updatedChannel?.name).toBe('anuncios');
		expect(updatedChannel?.type).toBe(ChannelTypes.GUILD_ANNOUNCEMENT);

		await nodeA.outbox.enqueueChannelDeleted({
			channel: {...CHANNEL, type: ChannelTypes.GUILD_ANNOUNCEMENT} as Channel,
		});
		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.dispatcher.channelDeletes.length === 1);

		expect(nodeB.apply.channel.channels.has(channel.id.toString())).toBe(false);
		expect(nodeB.apply.dispatcher.channelDeletes[0]!.channel.id).toBe(channel.id);

		await nodeA.outbox.enqueueGuildDeleted({guildId: GUILD_ID});
		await nodeA.outbox.drainPeer(nodeB.config.instanceId);
		await waitFor(() => nodeB.apply.dispatcher.guildDeletes.length === 1);

		expect(nodeB.apply.guild.guilds.has(guildRow.guild_id.toString())).toBe(false);
		expect(nodeB.apply.dispatcher.guildDeletes[0]!.guildId).toBe(guildRow.guild_id.toString());
		expect(nodeB.apply.gateway.stopped).toContain(guildRow.guild_id.toString());
	});
});
