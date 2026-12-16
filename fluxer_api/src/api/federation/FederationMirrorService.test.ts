// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createUserID, type GuildID, guildIdToRoleId} from '@app/api/BrandedTypes';
import type {ChannelRepository} from '@app/api/channel/ChannelRepository';
import type {ChannelRow} from '@app/api/database/types/ChannelTypes';
import type {FederationEntityType} from '@app/api/database/types/FederationTypes';
import type {GuildMemberRow, GuildRoleRow, GuildRow} from '@app/api/database/types/GuildTypes';
import type {FederationConfig} from '@app/api/federation/FederationConfig';
import {generateFederationKeyPair} from '@app/api/federation/FederationCrypto';
import {FederationMirrorService, type FederationMirrorServiceDeps} from '@app/api/federation/FederationMirrorService';
import type {
	FederationRemoteResolution,
	IFederationRemoteRepository,
} from '@app/api/federation/FederationRemoteRepository';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import {Channel} from '@app/api/models/Channel';
import {Guild} from '@app/api/models/Guild';
import type {GuildMember} from '@app/api/models/GuildMember';
import {GuildRole} from '@app/api/models/GuildRole';
import {ChannelTypes, DEFAULT_PERMISSIONS, Permissions} from '@fluxer/constants/src/ChannelConstants';
import {JoinSourceTypes} from '@fluxer/constants/src/GuildConstants';
import {describe, expect, it} from 'vitest';

const OWNER_ID = createUserID(500n);
const EXTRA_USER_ID = createUserID(777n);
const keyPair = generateFederationKeyPair();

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
		if (existing !== undefined) return {localId: existing, created: false};
		const localId = await generate();
		this.mappings.set(key, localId);
		return {localId, created: true};
	}
}

class FakeGuildRepository {
	readonly guilds = new Map<string, GuildRow>();
	readonly members = new Map<string, GuildMemberRow>();
	readonly roles = new Map<string, GuildRoleRow>();

	async findUnique(guildId: GuildID): Promise<Guild | null> {
		const row = this.guilds.get(guildId.toString());
		return row ? new Guild(row) : null;
	}

	async upsertMember(row: GuildMemberRow): Promise<GuildMember> {
		this.members.set(`${row.guild_id}\u0000${row.user_id}`, row);
		return row as unknown as GuildMember;
	}

	async listRoles(guildId: GuildID): Promise<Array<GuildRole>> {
		return [...this.roles.values()].filter((role) => role.guild_id === guildId).map((role) => new GuildRole(role));
	}

	async upsertPartial(guildId: GuildID, patch: Partial<GuildRow>, oldRow: GuildRow): Promise<Guild> {
		const row = {...oldRow, ...patch, guild_id: guildId};
		this.guilds.set(guildId.toString(), row);
		return new Guild(row);
	}

	async delete(guildId: GuildID): Promise<void> {
		this.guilds.delete(guildId.toString());
	}
}

class FakeChannelRepository {
	readonly channels = new Map<string, Channel>();
	readonly deletedMessages: Array<string> = [];
	markers: Array<string> = [];

	readonly channelData = {
		findUnique: async (channelId: ChannelID): Promise<Channel | null> => {
			return this.channels.get(channelId.toString()) ?? null;
		},
		create: async (row: ChannelRow): Promise<Channel> => {
			const channel = new Channel(row);
			this.channels.set(channel.id.toString(), channel);
			return channel;
		},
		upsert: async (row: ChannelRow): Promise<Channel> => {
			const channel = new Channel(row);
			this.channels.set(channel.id.toString(), channel);
			return channel;
		},
		delete: async (channelId: ChannelID): Promise<void> => {
			this.channels.delete(channelId.toString());
		},
		listGuildChannels: async (guildId: GuildID): Promise<Array<Channel>> => {
			return [...this.channels.values()].filter((channel) => channel.guildId?.toString() === guildId.toString());
		},
	};

	readonly messages = {
		deleteAllChannelMessages: async (channelId: ChannelID): Promise<void> => {
			this.deletedMessages.push(channelId.toString());
		},
	};

	readonly threads = {
		ensureGuildMarker: async (guildId: GuildID): Promise<void> => {
			this.markers.push(guildId.toString());
		},
	};
}

class FakeGatewayService {
	started: Array<string> = [];
	reloaded: Array<string> = [];
	joined: Array<{userId: string; guildId: string}> = [];
	stopped: Array<string> = [];
	error: unknown = null;

	async startGuild(guildId: GuildID): Promise<void> {
		if (this.error) throw this.error;
		this.started.push(guildId.toString());
	}

	async reloadGuild(guildId: GuildID): Promise<void> {
		if (this.error) throw this.error;
		this.reloaded.push(guildId.toString());
	}

	async joinGuild(params: {userId: bigint; guildId: GuildID}): Promise<void> {
		if (this.error) throw this.error;
		this.joined.push({userId: params.userId.toString(), guildId: params.guildId.toString()});
	}

	async stopGuild(guildId: GuildID): Promise<void> {
		if (this.error) throw this.error;
		this.stopped.push(guildId.toString());
	}
}

function buildConfig(): FederationConfig {
	return {
		enabled: true,
		instanceId: 'chat-a.example.org',
		keyId: 'key-1',
		privateKey: keyPair.privateKey,
		peers: [{instanceId: 'chat-b.example.org', baseUrl: 'https://chat-b.example.org', publicKey: keyPair.publicKey}],
		guildIds: new Set(['100']),
		testChannelId: null,
		mirrorGuilds: true,
		mirrorLocalUserIds: [EXTRA_USER_ID],
		timeoutMs: 1_000,
		retentionMs: 30 * 24 * 60 * 60 * 1000,
		retryBaseMs: 1_000,
		retryMaxMs: 10_000,
	};
}

function buildService(overrides: Partial<FederationMirrorServiceDeps> = {}) {
	const remote = new FakeRemoteRepository();
	const guildRepository = new FakeGuildRepository();
	const channelRepository = new FakeChannelRepository();
	const gatewayService = new FakeGatewayService();
	let nextId = 1_000n;
	const insertGuild = async (row: GuildRow): Promise<void> => {
		guildRepository.guilds.set(row.guild_id.toString(), row);
	};
	const insertRole = async (row: GuildRoleRow): Promise<void> => {
		guildRepository.roles.set(row.role_id.toString(), row);
	};
	const service = new FederationMirrorService({
		config: buildConfig(),
		remoteRepository: remote,
		guildRepository: guildRepository as unknown as Pick<
			GuildRepository,
			'findUnique' | 'upsertMember' | 'listRoles' | 'upsertPartial' | 'delete'
		>,
		channelRepository: channelRepository as unknown as Pick<ChannelRepository, 'channelData' | 'threads' | 'messages'>,
		gatewayService: gatewayService as unknown as Pick<
			IGatewayService,
			'startGuild' | 'joinGuild' | 'reloadGuild' | 'stopGuild'
		>,
		generateId: async () => {
			nextId += 1n;
			return nextId;
		},
		insertGuild,
		insertRole,
		...overrides,
	});
	return {service, remote, guildRepository, channelRepository, gatewayService};
}

describe('FederationMirrorService', () => {
	it('creates a mirror guild and channel and adds configured local members', async () => {
		const {service, guildRepository, channelRepository, gatewayService} = buildService();

		const result = await service.ensureMirror({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			guildName: 'Equipo remoto',
			channelName: 'General Chat',
			channelType: ChannelTypes.GUILD_TEXT,
			ownerId: OWNER_ID,
		});

		const [guildRow] = [...guildRepository.guilds.values()];
		if (!guildRow) throw new Error('Expected a mirror guild row');
		expect(guildRow.name).toBe('Equipo remoto');
		expect(guildRow.owner_id).toBe(OWNER_ID);
		expect(guildRow.member_count).toBe(2);
		expect(guildRow.guild_id).toBe(result.guildId);
		expect(result.channel.guildId).toBe(result.guildId);
		expect(result.channel.name).toBe('general-chat');
		expect(result.channel.type).toBe(ChannelTypes.GUILD_TEXT);
		const members = [...guildRepository.members.values()].map((member) => ({
			userId: member.user_id.toString(),
			source: member.join_source_type,
		}));
		expect(members).toEqual([
			{userId: OWNER_ID.toString(), source: JoinSourceTypes.CREATOR},
			{userId: EXTRA_USER_ID.toString(), source: JoinSourceTypes.ADMIN_FORCE_ADD},
		]);
		const role = [...guildRepository.roles.values()][0];
		if (!role) throw new Error('Expected an @everyone role');
		expect(role.role_id.toString()).toBe(result.guildId.toString());
		expect(role.name).toBe('@everyone');
		expect((role.permissions & DEFAULT_PERMISSIONS) === DEFAULT_PERMISSIONS).toBe(true);
		expect(channelRepository.markers).toEqual([result.guildId.toString()]);
		expect(gatewayService.started).toEqual([result.guildId.toString()]);
		expect(gatewayService.joined).toHaveLength(2);
	});

	it('reuses the same mirror guild and channel on subsequent messages', async () => {
		const {service, guildRepository, channelRepository, gatewayService} = buildService();
		const params = {
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			guildName: 'Equipo remoto',
			channelName: 'General Chat',
			channelType: ChannelTypes.GUILD_TEXT,
			ownerId: OWNER_ID,
		};

		const first = await service.ensureMirror(params);
		const second = await service.ensureMirror(params);

		expect(second.guildId).toBe(first.guildId);
		expect(second.channel.id).toBe(first.channel.id);
		expect(guildRepository.guilds.size).toBe(1);
		expect(guildRepository.members.size).toBe(2);
		expect(guildRepository.roles.size).toBe(1);
		expect(channelRepository.channels.size).toBe(1);
		expect(gatewayService.started).toHaveLength(1);
	});

	it('falls back to safe names and a text channel for missing metadata', async () => {
		const {service, guildRepository} = buildService();

		const result = await service.ensureMirror({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			guildName: null,
			channelName: null,
			channelType: 999,
			ownerId: OWNER_ID,
		});

		const [guildRow] = [...guildRepository.guilds.values()];
		expect(guildRow?.name).toBe('Remote chat-b.example.org');
		expect(result.channel.name).toBe('remote-200');
		expect(result.channel.type).toBe(ChannelTypes.GUILD_TEXT);
	});

	it('keeps the mirror usable when the gateway is unavailable', async () => {
		const {service, channelRepository, gatewayService} = buildService();
		gatewayService.error = new Error('gateway offline');

		const result = await service.ensureMirror({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			guildName: 'Equipo remoto',
			channelName: 'General',
			channelType: ChannelTypes.GUILD_TEXT,
			ownerId: OWNER_ID,
		});

		expect(channelRepository.channels.size).toBe(1);
		expect(result.channel.name).toBe('general');
	});

	it('mirrors remote roles and channel permission overwrites', async () => {
		const {service, remote, guildRepository, channelRepository, gatewayService} = buildService();
		const result = await service.ensureMirror({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			guildName: 'Equipo remoto',
			channelName: 'General',
			channelType: ChannelTypes.GUILD_TEXT,
			ownerId: OWNER_ID,
			remoteAuthorId: '500',
			roles: [
				{
					remoteId: '100',
					name: '@everyone',
					permissions: DEFAULT_PERMISSIONS,
					position: 0,
					color: 0,
					hoist: false,
					mentionable: false,
				},
				{
					remoteId: '300',
					name: 'Mods',
					permissions: Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES,
					position: 5,
					color: 0x123456,
					hoist: true,
					mentionable: true,
				},
			],
			permissionOverwrites: [
				{targetId: '100', type: 0, allow: 0n, deny: Permissions.VIEW_CHANNEL},
				{targetId: '300', type: 0, allow: Permissions.VIEW_CHANNEL, deny: 0n},
				{targetId: '500', type: 1, allow: Permissions.VIEW_CHANNEL, deny: 0n},
			],
		});

		const modRole = [...guildRepository.roles.values()].find((role) => role.name === 'Mods');
		if (!modRole) throw new Error('Expected a mirrored Mods role');
		expect(modRole.position).toBe(5);
		expect(modRole.color).toBe(0x123456);
		expect(modRole.hoist).toBe(true);
		expect(modRole.mentionable).toBe(true);
		expect(await remote.getLocalId('chat-b.example.org', 'role', '300')).toBe(modRole.role_id);
		const everyone = guildRepository.roles.get(result.guildId.toString());
		expect(everyone?.permissions).toBe(DEFAULT_PERMISSIONS);
		expect(result.channel.permissionOverwrites.get(guildIdToRoleId(result.guildId))?.deny).toBe(
			Permissions.VIEW_CHANNEL,
		);
		expect(result.channel.permissionOverwrites.get(modRole.role_id)?.allow).toBe(Permissions.VIEW_CHANNEL);
		expect(result.channel.permissionOverwrites.get(OWNER_ID)?.type).toBe(1);

		const updated = await service.ensureMirror({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			guildName: 'Equipo remoto',
			channelName: 'General',
			channelType: ChannelTypes.GUILD_TEXT,
			ownerId: OWNER_ID,
			remoteAuthorId: '500',
			roles: [
				{
					remoteId: '100',
					name: '@everyone',
					permissions: DEFAULT_PERMISSIONS,
					position: 0,
					color: 0,
					hoist: false,
					mentionable: false,
				},
				{
					remoteId: '300',
					name: 'Mods',
					permissions: Permissions.VIEW_CHANNEL,
					position: 5,
					color: 0x123456,
					hoist: true,
					mentionable: true,
				},
			],
			permissionOverwrites: [{targetId: '100', type: 0, allow: 0n, deny: Permissions.SEND_MESSAGES}],
		});

		expect(updated.channel.permissionOverwrites.size).toBe(1);
		expect(updated.channel.permissionOverwrites.get(guildIdToRoleId(result.guildId))?.deny).toBe(
			Permissions.SEND_MESSAGES,
		);
		expect(channelRepository.channels.size).toBe(1);
		expect(guildRepository.roles.size).toBe(2);
		expect(guildRepository.roles.get(modRole.role_id.toString())?.permissions).toBe(Permissions.VIEW_CHANNEL);
		expect(gatewayService.reloaded).toContain(result.guildId.toString());
	});

	it('updates the mirror guild name and reloads the gateway', async () => {
		const {service, guildRepository, gatewayService} = buildService();
		const {guildId} = await service.ensureMirror({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			guildName: 'Equipo remoto',
			channelName: 'General',
			channelType: ChannelTypes.GUILD_TEXT,
			ownerId: OWNER_ID,
		});

		const updated = await service.updateGuild({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			guildName: 'Equipo renombrado',
		});

		expect(updated?.name).toBe('Equipo renombrado');
		expect(guildRepository.guilds.get(guildId.toString())?.name).toBe('Equipo renombrado');
		expect(gatewayService.reloaded).toContain(guildId.toString());
	});

	it('updates and deletes a mirrored channel', async () => {
		const {service, channelRepository, gatewayService} = buildService();
		const {channel} = await service.ensureMirror({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			guildName: 'Equipo remoto',
			channelName: 'General',
			channelType: ChannelTypes.GUILD_TEXT,
			ownerId: OWNER_ID,
		});

		const updated = await service.updateChannel({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			channelName: 'Anuncios',
			channelType: ChannelTypes.GUILD_ANNOUNCEMENT,
		});
		expect(updated?.name).toBe('anuncios');
		expect(updated?.type).toBe(ChannelTypes.GUILD_ANNOUNCEMENT);

		const deleted = await service.deleteChannel({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
		});
		expect(deleted?.id).toBe(channel.id);
		expect(channelRepository.channels.has(channel.id.toString())).toBe(false);
		expect(channelRepository.deletedMessages).toEqual([channel.id.toString()]);
		expect(gatewayService.reloaded).toContain(channel.guildId!.toString());
	});

	it('deletes the mirrored guild, its channels and stops the gateway guild', async () => {
		const {service, guildRepository, channelRepository, gatewayService} = buildService();
		const {guildId, channel} = await service.ensureMirror({
			origin: 'chat-b.example.org',
			remoteGuildId: '100',
			remoteChannelId: '200',
			guildName: 'Equipo remoto',
			channelName: 'General',
			channelType: ChannelTypes.GUILD_TEXT,
			ownerId: OWNER_ID,
		});

		const deleted = await service.deleteGuild({origin: 'chat-b.example.org', remoteGuildId: '100'});

		expect(deleted?.id).toBe(guildId);
		expect(guildRepository.guilds.has(guildId.toString())).toBe(false);
		expect(channelRepository.channels.has(channel.id.toString())).toBe(false);
		expect(channelRepository.deletedMessages).toEqual([channel.id.toString()]);
		expect(gatewayService.stopped).toEqual([guildId.toString()]);
	});

	it('returns null when updating or deleting unknown mirrors', async () => {
		const {service} = buildService();

		expect(
			await service.updateGuild({origin: 'chat-b.example.org', remoteGuildId: '100', guildName: 'Nuevo'}),
		).toBeNull();
		expect(await service.deleteGuild({origin: 'chat-b.example.org', remoteGuildId: '100'})).toBeNull();
		expect(
			await service.updateChannel({
				origin: 'chat-b.example.org',
				remoteGuildId: '100',
				remoteChannelId: '200',
				channelName: 'general',
				channelType: ChannelTypes.GUILD_TEXT,
			}),
		).toBeNull();
	});
});
