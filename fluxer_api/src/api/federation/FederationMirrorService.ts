// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	type ChannelID,
	createChannelID,
	createGuildID,
	createRoleID,
	type GuildID,
	guildIdToRoleId,
	type RoleID,
	type UserID,
} from '@app/api/BrandedTypes';
import type {ChannelRepository} from '@app/api/channel/ChannelRepository';
import {upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {ChannelRow, PermissionOverwrite} from '@app/api/database/types/ChannelTypes';
import type {GuildMemberRow, GuildRoleRow, GuildRow} from '@app/api/database/types/GuildTypes';
import type {FederationConfig} from '@app/api/federation/FederationConfig';
import type {IFederationRemoteRepository} from '@app/api/federation/FederationRemoteRepository';
import {stripControlCharacters} from '@app/api/federation/FederationStrings';
import type {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {Channel} from '@app/api/models/Channel';
import {GuildRoles, Guilds} from '@app/api/Tables';
import {ALL_PERMISSIONS, ChannelTypes, DEFAULT_PERMISSIONS} from '@fluxer/constants/src/ChannelConstants';
import {
	GuildFeatures,
	GuildSplashCardAlignment,
	type JoinSourceType,
	JoinSourceTypes,
} from '@fluxer/constants/src/GuildConstants';
import {DEFAULT_THREAD_PERMISSIONS, THREAD_PERMISSIONS} from '@fluxer/constants/src/ThreadPermissionUtils';

const MAX_GUILD_NAME_LENGTH = 100;
const MAX_CHANNEL_NAME_LENGTH = 100;
const MAX_ROLE_NAME_LENGTH = 100;
const MAX_ROLE_POSITION = 9999;
const MAX_ROLE_COLOR = 0xffffff;
const PERMISSION_MASK = ALL_PERMISSIONS | THREAD_PERMISSIONS;
const MIRRORABLE_CHANNEL_TYPES: ReadonlySet<number> = new Set([
	ChannelTypes.GUILD_TEXT,
	ChannelTypes.GUILD_ANNOUNCEMENT,
]);

export interface FederationMirrorLogger {
	warn(obj: unknown, message?: string): void;
}

const NOOP_LOGGER: FederationMirrorLogger = {warn() {}};

export interface FederationMirrorServiceDeps {
	config: FederationConfig;
	remoteRepository: IFederationRemoteRepository;
	guildRepository: Pick<GuildRepository, 'findUnique' | 'upsertMember' | 'listRoles'>;
	channelRepository: Pick<ChannelRepository, 'channelData' | 'threads'>;
	gatewayService: Pick<IGatewayService, 'startGuild' | 'joinGuild' | 'reloadGuild'>;
	generateId: () => Promise<bigint>;
	insertGuild?: (row: GuildRow) => Promise<void>;
	insertRole?: (row: GuildRoleRow) => Promise<void>;
	upsertChannel?: (row: ChannelRow, oldRow?: ChannelRow | null) => Promise<Channel>;
	logger?: FederationMirrorLogger;
}

export interface FederationRoleSnapshot {
	remoteId: string;
	name: string;
	permissions: bigint;
	position: number;
	color: number;
	hoist: boolean;
	mentionable: boolean;
}

export interface FederationOverwriteSnapshot {
	targetId: string;
	type: number;
	allow: bigint;
	deny: bigint;
}

export interface EnsureMirrorParams {
	origin: string;
	remoteGuildId: string;
	remoteChannelId: string;
	guildName: string | null;
	channelName: string | null;
	channelType: number | null;
	ownerId: UserID;
	remoteAuthorId?: string;
	roles?: ReadonlyArray<FederationRoleSnapshot>;
	permissionOverwrites?: ReadonlyArray<FederationOverwriteSnapshot>;
}

export interface FederationMirrorResult {
	guildId: GuildID;
	channel: Channel;
}

export interface IFederationMirrorService {
	ensureMirror(params: EnsureMirrorParams): Promise<FederationMirrorResult>;
}

function normalizeGuildName(raw: string | null, origin: string): string {
	const trimmed = raw?.trim() ?? '';
	const base = trimmed.length > 0 ? trimmed : `Remote ${origin}`;
	return base.slice(0, MAX_GUILD_NAME_LENGTH);
}

function normalizeChannelName(raw: string | null, remoteChannelId: string): string {
	const candidate = (raw ?? `remote-${remoteChannelId}`)
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9-_]+/g, '-')
		.replace(/^-+|-+$/g, '');
	return (candidate.length > 0 ? candidate : `remote-${remoteChannelId}`).slice(0, MAX_CHANNEL_NAME_LENGTH);
}

function normalizeChannelType(raw: number | null): number {
	return raw !== null && MIRRORABLE_CHANNEL_TYPES.has(raw) ? raw : ChannelTypes.GUILD_TEXT;
}

function uniqueUserIds(ownerId: UserID, extraIds: ReadonlyArray<UserID>): Array<UserID> {
	const seen = new Map<string, UserID>();
	seen.set(ownerId.toString(), ownerId);
	for (const userId of extraIds) {
		seen.set(userId.toString(), userId);
	}
	return [...seen.values()];
}

function buildGuildRow(guildId: GuildID, ownerId: UserID, name: string, memberCount: number): GuildRow {
	return {
		guild_id: guildId,
		owner_id: ownerId,
		name,
		vanity_url_code: null,
		icon_hash: null,
		banner_hash: null,
		banner_width: null,
		banner_height: null,
		splash_hash: null,
		splash_width: null,
		splash_height: null,
		splash_card_alignment: GuildSplashCardAlignment.CENTER,
		embed_splash_hash: null,
		embed_splash_width: null,
		embed_splash_height: null,
		features: new Set([GuildFeatures.VISITS_ENABLED]),
		badge_ids: null,
		verification_level: 0,
		mfa_level: 0,
		nsfw_level: 0,
		nsfw: false,
		content_warning_level: null,
		content_warning_text: null,
		explicit_content_filter: 0,
		default_message_notifications: 0,
		system_channel_id: null,
		system_channel_flags: 0,
		rules_channel_id: null,
		afk_channel_id: null,
		afk_timeout: 0,
		disabled_operations: 0,
		member_count: memberCount,
		audit_logs_indexed_at: null,
		members_indexed_at: null,
		message_history_cutoff: null,
		invites_paused_until: null,
		planned_join_waves_until: null,
		version: 1,
	};
}

function buildEveryoneRoleRow(guildId: GuildID): GuildRoleRow {
	return {
		guild_id: guildId,
		role_id: guildIdToRoleId(guildId),
		name: '@everyone',
		permissions: DEFAULT_PERMISSIONS | DEFAULT_THREAD_PERMISSIONS,
		position: 0,
		hoist_position: null,
		color: 0,
		icon_hash: null,
		unicode_emoji: null,
		hoist: false,
		mentionable: false,
		version: 1,
	};
}

function normalizeRemoteRoleName(raw: string, remoteId: string, isEveryone: boolean): string {
	if (isEveryone) return '@everyone';
	const candidate = stripControlCharacters(raw).trim();
	return (candidate.length > 0 ? candidate : `role-${remoteId}`).slice(0, MAX_ROLE_NAME_LENGTH);
}

function buildRemoteRoleRow(
	guildId: GuildID,
	roleId: RoleID,
	role: FederationRoleSnapshot,
	isEveryone: boolean,
	version: number,
): GuildRoleRow {
	return {
		guild_id: guildId,
		role_id: roleId,
		name: normalizeRemoteRoleName(role.name, role.remoteId, isEveryone),
		permissions: role.permissions & PERMISSION_MASK,
		position: isEveryone ? 0 : Math.min(MAX_ROLE_POSITION, Math.max(0, Math.trunc(role.position))),
		hoist_position: null,
		color: isEveryone ? 0 : Math.min(MAX_ROLE_COLOR, Math.max(0, Math.trunc(role.color))),
		icon_hash: null,
		unicode_emoji: null,
		hoist: isEveryone ? false : role.hoist === true,
		mentionable: isEveryone ? false : role.mentionable === true,
		version,
	};
}

function roleMatches(
	current: {
		name: string;
		permissions: bigint;
		position: number;
		color: number;
		isHoisted: boolean;
		isMentionable: boolean;
	},
	row: GuildRoleRow,
): boolean {
	return (
		current.name === row.name &&
		current.permissions === row.permissions &&
		current.position === row.position &&
		current.color === row.color &&
		current.isHoisted === row.hoist &&
		current.isMentionable === row.mentionable
	);
}

function buildPermissionOverwrites(
	params: EnsureMirrorParams,
	guildId: GuildID,
	roleMap: ReadonlyMap<string, RoleID>,
): Map<RoleID | UserID, PermissionOverwrite> {
	const overwrites = new Map<RoleID | UserID, PermissionOverwrite>();
	for (const overwrite of params.permissionOverwrites ?? []) {
		const allow = overwrite.allow & PERMISSION_MASK;
		const deny = overwrite.deny & PERMISSION_MASK;
		if (overwrite.targetId === params.remoteGuildId) {
			overwrites.set(guildIdToRoleId(guildId), {type: 0, allow_: allow, deny_: deny});
			continue;
		}
		if (overwrite.type === 0) {
			const localRoleId = roleMap.get(overwrite.targetId);
			if (localRoleId) {
				overwrites.set(localRoleId, {type: 0, allow_: allow, deny_: deny});
			}
			continue;
		}
		if (overwrite.type === 1 && params.remoteAuthorId === overwrite.targetId) {
			overwrites.set(params.ownerId, {type: 1, allow_: allow, deny_: deny});
		}
	}
	return overwrites;
}

function permissionOverwritesMatch(
	current: ReadonlyMap<RoleID | UserID, {type: number; allow: bigint; deny: bigint}>,
	desired: ReadonlyMap<RoleID | UserID, PermissionOverwrite>,
): boolean {
	if (current.size !== desired.size) return false;
	for (const [targetId, desiredOverwrite] of desired) {
		const currentOverwrite = current.get(targetId);
		if (
			!currentOverwrite ||
			currentOverwrite.type !== desiredOverwrite.type ||
			currentOverwrite.allow !== (desiredOverwrite.allow_ ?? 0n) ||
			currentOverwrite.deny !== (desiredOverwrite.deny_ ?? 0n)
		) {
			return false;
		}
	}
	return true;
}

function buildMemberRow(guildId: GuildID, userId: UserID, joinSourceType: JoinSourceType): GuildMemberRow {
	return {
		guild_id: guildId,
		user_id: userId,
		joined_at: new Date(),
		nick: null,
		avatar_hash: null,
		banner_hash: null,
		bio: null,
		pronouns: null,
		accent_color: null,
		join_source_type: joinSourceType,
		source_invite_code: null,
		inviter_id: null,
		deaf: false,
		mute: false,
		communication_disabled_until: null,
		role_ids: null,
		is_premium_sanitized: null,
		temporary: false,
		profile_flags: null,
		mention_flags: null,
		version: 1,
	};
}

function buildChannelRow(
	channelId: ChannelID,
	guildId: GuildID,
	type: number,
	name: string,
	permissionOverwrites: Map<RoleID | UserID, PermissionOverwrite> | null,
): ChannelRow {
	return {
		channel_id: channelId,
		guild_id: guildId,
		type,
		name,
		topic: null,
		icon_hash: null,
		url: null,
		parent_id: null,
		position: 0,
		owner_id: null,
		recipient_ids: null,
		nsfw: null,
		content_warning_level: null,
		content_warning_text: null,
		rate_limit_per_user: 0,
		bitrate: null,
		user_limit: null,
		voice_connection_limit: null,
		rtc_region: null,
		rtc_p2p: null,
		last_message_id: null,
		last_pin_timestamp: null,
		permission_overwrites: permissionOverwrites,
		nicks: null,
		soft_deleted: false,
		indexed_at: null,
		version: 1,
	};
}

export class FederationMirrorService implements IFederationMirrorService {
	private readonly logger: FederationMirrorLogger;
	private readonly insertGuild: (row: GuildRow) => Promise<void>;
	private readonly insertRole: (row: GuildRoleRow) => Promise<void>;
	private readonly upsertChannel: (row: ChannelRow, oldRow?: ChannelRow | null) => Promise<Channel>;

	constructor(private readonly deps: FederationMirrorServiceDeps) {
		this.logger = deps.logger ?? NOOP_LOGGER;
		this.insertGuild = deps.insertGuild ?? ((row) => upsertOne(Guilds.insert(row)));
		this.insertRole = deps.insertRole ?? ((row) => upsertOne(GuildRoles.insert(row)));
		this.upsertChannel =
			deps.upsertChannel ?? ((row, oldRow) => this.deps.channelRepository.channelData.upsert(row, oldRow ?? undefined));
	}

	async ensureMirror(params: EnsureMirrorParams): Promise<FederationMirrorResult> {
		const {guildId, roleMap, rolesChanged, created} = await this.ensureGuild(params);
		const channelId = await this.ensureChannelId(params.origin, params.remoteChannelId);
		const existingChannel = await this.deps.channelRepository.channelData.findUnique(channelId);
		if (existingChannel) {
			if (existingChannel.guildId !== guildId) {
				throw new Error(`Federated mirror channel ${channelId} belongs to a different guild`);
			}
			if (params.permissionOverwrites === undefined) {
				if (rolesChanged) await this.reloadGuild(guildId);
				return {guildId, channel: existingChannel};
			}
			const desired = buildPermissionOverwrites(params, guildId, roleMap);
			const current = existingChannel.permissionOverwrites ?? new Map();
			if (permissionOverwritesMatch(current, desired)) {
				if (rolesChanged) await this.reloadGuild(guildId);
				return {guildId, channel: existingChannel};
			}
			const oldRow = existingChannel.toRow();
			const channel = await this.upsertChannel(
				{...oldRow, permission_overwrites: desired.size > 0 ? desired : null},
				oldRow,
			);
			await this.reloadGuild(guildId);
			return {guildId, channel};
		}
		const permissionOverwrites =
			params.permissionOverwrites === undefined ? null : buildPermissionOverwrites(params, guildId, roleMap);
		const channel = await this.deps.channelRepository.channelData.create(
			buildChannelRow(
				channelId,
				guildId,
				normalizeChannelType(params.channelType),
				normalizeChannelName(params.channelName, params.remoteChannelId),
				permissionOverwrites && permissionOverwrites.size > 0 ? permissionOverwrites : null,
			),
		);
		if (!created || rolesChanged) await this.reloadGuild(guildId);
		return {guildId, channel};
	}

	private async ensureGuild(
		params: EnsureMirrorParams,
	): Promise<{guildId: GuildID; roleMap: Map<string, RoleID>; rolesChanged: boolean; created: boolean}> {
		const guildLocalId = await this.deps.remoteRepository.getOrCreateLocalId(
			params.origin,
			'guild',
			params.remoteGuildId,
			() => this.deps.generateId(),
		);
		const guildId = createGuildID(guildLocalId.localId);
		const existing = await this.deps.guildRepository.findUnique(guildId);
		if (existing) {
			const {roleMap, changed} = await this.ensureRoles(params, guildId);
			return {guildId, roleMap, rolesChanged: changed, created: false};
		}
		const members = uniqueUserIds(params.ownerId, this.deps.config.mirrorLocalUserIds);
		const guildRow = buildGuildRow(
			guildId,
			params.ownerId,
			normalizeGuildName(params.guildName, params.origin),
			members.length,
		);
		await this.insertGuild(guildRow);
		const {roleMap} = await this.ensureRoles(params, guildId);
		for (const [index, userId] of members.entries()) {
			await this.deps.guildRepository.upsertMember(
				buildMemberRow(guildId, userId, index === 0 ? JoinSourceTypes.CREATOR : JoinSourceTypes.ADMIN_FORCE_ADD),
			);
		}
		await this.deps.channelRepository.threads.ensureGuildMarker(guildId, {permsSeededAt: new Date()});
		await this.announceGuild(guildId, members);
		return {guildId, roleMap, rolesChanged: true, created: true};
	}

	private async ensureRoles(
		params: EnsureMirrorParams,
		guildId: GuildID,
	): Promise<{roleMap: Map<string, RoleID>; changed: boolean}> {
		const existingRoles = new Map<string, Awaited<ReturnType<GuildRepository['listRoles']>>[number]>();
		for (const role of await this.deps.guildRepository.listRoles(guildId)) {
			existingRoles.set(role.id.toString(), role);
		}
		const mappings = new Map<string, RoleID>();
		let changed = false;
		const everyoneRoleId = guildIdToRoleId(guildId);
		const hasRemoteEveryone = params.roles?.some((role) => role.remoteId === params.remoteGuildId) === true;
		for (const role of params.roles ?? []) {
			const isEveryone = role.remoteId === params.remoteGuildId;
			let localRoleId: RoleID;
			if (isEveryone) {
				localRoleId = everyoneRoleId;
			} else {
				const resolution = await this.deps.remoteRepository.getOrCreateLocalId(
					params.origin,
					'role',
					role.remoteId,
					() => this.deps.generateId(),
				);
				localRoleId = createRoleID(resolution.localId);
			}
			mappings.set(role.remoteId, localRoleId);
			const existing = existingRoles.get(localRoleId.toString());
			const row = buildRemoteRoleRow(guildId, localRoleId, role, isEveryone, existing ? existing.version + 1 : 1);
			if (!existing || !roleMatches(existing, row)) {
				await this.insertRole(row);
				changed = true;
			}
		}
		if (!existingRoles.has(everyoneRoleId.toString()) && !hasRemoteEveryone) {
			await this.insertRole(buildEveryoneRoleRow(guildId));
			changed = true;
		}
		return {roleMap: mappings, changed};
	}

	private async ensureChannelId(origin: string, remoteChannelId: string): Promise<ChannelID> {
		const channelLocalId = await this.deps.remoteRepository.getOrCreateLocalId(origin, 'channel', remoteChannelId, () =>
			this.deps.generateId(),
		);
		return createChannelID(channelLocalId.localId);
	}

	private async reloadGuild(guildId: GuildID): Promise<void> {
		try {
			await this.deps.gatewayService.reloadGuild(guildId);
		} catch (error) {
			this.logger.warn({err: error, guildId}, 'Failed to reload federated mirror guild in the gateway');
		}
	}

	private async announceGuild(guildId: GuildID, members: ReadonlyArray<UserID>): Promise<void> {
		try {
			await this.deps.gatewayService.startGuild(guildId);
			for (const userId of members) {
				await this.deps.gatewayService.joinGuild({userId, guildId});
			}
		} catch (error) {
			this.logger.warn({err: error, guildId}, 'Failed to announce federated mirror guild to the gateway');
		}
	}
}
