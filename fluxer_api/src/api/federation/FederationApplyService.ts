// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	type ChannelID,
	createChannelID,
	createMessageID,
	createUserID,
	type MessageID,
	type UserID,
} from '@app/api/BrandedTypes';
import type {ChannelRepository} from '@app/api/channel/ChannelRepository';
import type {MessageRow} from '@app/api/database/types/MessageTypes';
import {EMPTY_USER_ROW, type UserRow} from '@app/api/database/types/UserTypes';
import type {FederationConfig} from '@app/api/federation/FederationConfig';
import {sha256Hex} from '@app/api/federation/FederationCrypto';
import type {SignedFederationEvent} from '@app/api/federation/FederationEvent';
import type {
	FederationOverwriteSnapshot,
	FederationRoleSnapshot,
	IFederationMirrorService,
} from '@app/api/federation/FederationMirrorService';
import type {IFederationRemoteRepository} from '@app/api/federation/FederationRemoteRepository';
import {stripControlCharacters} from '@app/api/federation/FederationStrings';
import type {Channel} from '@app/api/models/Channel';
import type {Guild} from '@app/api/models/Guild';
import type {Message} from '@app/api/models/Message';
import type {UserRepository} from '@app/api/user/repositories/UserRepository';
import {ALL_PERMISSIONS, MessageTypes} from '@fluxer/constants/src/ChannelConstants';
import {MAX_MESSAGE_LENGTH_PREMIUM} from '@fluxer/constants/src/LimitConstants';
import {THREAD_PERMISSIONS} from '@fluxer/constants/src/ThreadPermissionUtils';
import {createSnowflake} from '@fluxer/snowflake/src/Snowflake';
import * as BucketUtils from '@fluxer/snowflake/src/SnowflakeBuckets';

const REMOTE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_REMOTE_USERNAME_LENGTH = 32;
const MAX_FEDERATION_ROLES = 250;
const MAX_FEDERATION_OVERWRITES = 100;
const MAX_ROLE_NAME_LENGTH = 100;
const MAX_ROLE_POSITION = 9999;
const MAX_ROLE_COLOR = 0xffffff;
const PERMISSION_MASK = ALL_PERMISSIONS | THREAD_PERMISSIONS;

export interface FederationApplyLogger {
	warn(obj: unknown, message?: string): void;
}

const NOOP_LOGGER: FederationApplyLogger = {warn() {}};

export interface FederationMessageDispatcher {
	dispatchMessageCreate(params: {channel: Channel; message: Message; origin: string}): Promise<void>;
	dispatchMessageUpdate(params: {channel: Channel; message: Message; origin: string}): Promise<void>;
	dispatchMessageDelete(params: {channel: Channel; message: Message; origin: string}): Promise<void>;
	dispatchGuildUpdate(params: {guild: Guild; origin: string}): Promise<void>;
	dispatchGuildDelete(params: {guildId: string; origin: string}): Promise<void>;
	dispatchChannelUpdate(params: {channel: Channel; origin: string}): Promise<void>;
	dispatchChannelDelete(params: {channel: Channel; origin: string}): Promise<void>;
}

export interface FederationApplyServiceDeps {
	config: FederationConfig;
	remoteRepository: IFederationRemoteRepository;
	userRepository: Pick<UserRepository, 'create' | 'findUnique'>;
	channelRepository: Pick<ChannelRepository, 'channelData' | 'messages'>;
	messageDispatcher: FederationMessageDispatcher;
	mirrorService: IFederationMirrorService;
	generateId: () => Promise<bigint>;
	logger?: FederationApplyLogger;
}

export type FederationApplyResult = {ok: true} | {ok: false; reason: string};

export interface IFederationApplyService {
	applyMessageCreate(event: SignedFederationEvent): Promise<FederationApplyResult>;
	applyMessageEdit(event: SignedFederationEvent): Promise<FederationApplyResult>;
	applyMessageDelete(event: SignedFederationEvent): Promise<FederationApplyResult>;
	applyGuildUpdate(event: SignedFederationEvent): Promise<FederationApplyResult>;
	applyGuildDelete(event: SignedFederationEvent): Promise<FederationApplyResult>;
	applyChannelUpdate(event: SignedFederationEvent): Promise<FederationApplyResult>;
	applyChannelDelete(event: SignedFederationEvent): Promise<FederationApplyResult>;
}

interface MessageCreatePayload {
	guild?: {origin?: unknown; id?: unknown; name?: unknown; roles?: unknown};
	channel?: {
		origin?: unknown;
		id?: unknown;
		name?: unknown;
		type?: unknown;
		permission_overwrites?: unknown;
	};
	message?: {
		origin?: unknown;
		id?: unknown;
		author?: {origin?: unknown; id?: unknown; handle?: unknown; display_name?: unknown};
		content?: unknown;
		created_at?: unknown;
	};
}

interface NormalizedMessageCreate {
	remoteGuildId: string;
	remoteChannelId: string;
	remoteMessageId: string;
	remoteAuthorId: string;
	authorHandle: string;
	authorDisplayName: string | null;
	guildName: string | null;
	channelName: string | null;
	channelType: number | null;
	roles: Array<FederationRoleSnapshot> | undefined;
	permissionOverwrites: Array<FederationOverwriteSnapshot> | undefined;
	content: string;
	createdAt: Date;
}

type NormalizedResult = {ok: true; value: NormalizedMessageCreate} | {ok: false; reason: string};

interface MessageReferencePayload {
	guild?: {origin?: unknown; id?: unknown};
	channel?: {origin?: unknown; id?: unknown};
	message?: {
		origin?: unknown;
		id?: unknown;
		author?: {origin?: unknown; id?: unknown};
		content?: unknown;
		edited_at?: unknown;
		deleted_at?: unknown;
	};
}

interface NormalizedMessageReference {
	remoteGuildId: string;
	remoteChannelId: string;
	remoteMessageId: string;
	remoteAuthorId: string;
}

type NormalizedReferenceResult = {ok: true; value: NormalizedMessageReference} | {ok: false; reason: string};

interface GuildEntityPayload {
	guild?: {origin?: unknown; id?: unknown; name?: unknown};
}

interface ChannelEntityPayload {
	guild?: {origin?: unknown; id?: unknown};
	channel?: {origin?: unknown; id?: unknown; name?: unknown; type?: unknown};
}

interface NormalizedGuildEntity {
	remoteGuildId: string;
	guildName: string | null;
}

interface NormalizedChannelEntity {
	remoteGuildId: string;
	remoteChannelId: string;
	channelName: string | null;
	channelType: number;
}

type NormalizedGuildResult = {ok: true; value: NormalizedGuildEntity} | {ok: false; reason: string};
type NormalizedChannelResult = {ok: true; value: NormalizedChannelEntity} | {ok: false; reason: string};

interface ResolvedLocalMessage {
	ok: true;
	channel: Channel;
	message: Message;
	authorId: UserID;
}

type ResolvedLocalMessageResult = ResolvedLocalMessage | {ok: false; reason: string};

function readIdentifier(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!REMOTE_IDENTIFIER_PATTERN.test(trimmed)) return null;
	return trimmed;
}

function readOrigin(value: unknown, fallback: string): string | null {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== 'string' || value !== fallback) return null;
	return value;
}

function readOptionalString(value: unknown, maxLength: number): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed.length === 0 ? null : trimmed.slice(0, maxLength);
}

function readChannelType(value: unknown): number | null {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
	return value;
}

function readDate(value: unknown, fallback: Date): Date {
	if (typeof value !== 'string') return fallback;
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readInteger(value: unknown, min: number, max: number): number | null {
	if (typeof value !== 'number' || !Number.isInteger(value)) return null;
	return Math.min(max, Math.max(min, value));
}

function readPermissionBits(value: unknown): bigint | null {
	if (typeof value !== 'string' || !/^[0-9]{1,40}$/.test(value)) return null;
	try {
		return BigInt(value) & PERMISSION_MASK;
	} catch {
		return null;
	}
}

function normalizeRoleName(value: unknown, remoteId: string, isEveryone: boolean): string {
	if (isEveryone) return '@everyone';
	const candidate = stripControlCharacters(readOptionalString(value, MAX_ROLE_NAME_LENGTH) ?? '').trim();
	return (candidate && candidate.length > 0 ? candidate : `role-${remoteId}`).slice(0, MAX_ROLE_NAME_LENGTH);
}

function normalizeRoles(value: unknown, remoteGuildId: string): Array<FederationRoleSnapshot> | undefined {
	if (!Array.isArray(value)) return undefined;
	const roles = new Map<string, FederationRoleSnapshot>();
	for (const entry of value.slice(0, MAX_FEDERATION_ROLES)) {
		if (!isPlainRecord(entry)) continue;
		const remoteId = readIdentifier(entry.id);
		if (remoteId === null) continue;
		const permissions = readPermissionBits(entry.permissions);
		if (permissions === null) continue;
		const isEveryone = remoteId === remoteGuildId;
		roles.set(remoteId, {
			remoteId,
			name: normalizeRoleName(entry.name, remoteId, isEveryone),
			permissions,
			position: isEveryone ? 0 : (readInteger(entry.position, 0, MAX_ROLE_POSITION) ?? 0),
			color: isEveryone ? 0 : (readInteger(entry.color, 0, MAX_ROLE_COLOR) ?? 0),
			hoist: isEveryone ? false : entry.hoist === true,
			mentionable: isEveryone ? false : entry.mentionable === true,
		});
	}
	return [...roles.values()];
}

function normalizeOverwrites(value: unknown, remoteGuildId: string): Array<FederationOverwriteSnapshot> | undefined {
	if (!Array.isArray(value)) return undefined;
	const overwrites = new Map<string, FederationOverwriteSnapshot>();
	for (const entry of value.slice(0, MAX_FEDERATION_OVERWRITES)) {
		if (!isPlainRecord(entry)) continue;
		const targetId = readIdentifier(entry.id);
		if (targetId === null) continue;
		const rawType = entry.type === 0 || entry.type === 1 ? entry.type : null;
		if (rawType === null) continue;
		const type = targetId === remoteGuildId ? 0 : rawType;
		const allow = readPermissionBits(entry.allow);
		const deny = readPermissionBits(entry.deny);
		if (allow === null || deny === null) continue;
		overwrites.set(targetId, {targetId, type, allow, deny});
	}
	return [...overwrites.values()];
}

function buildRemoteUsername(handle: string, origin: string, remoteId: string): string {
	const localPart = handle.includes('@') ? handle.slice(0, handle.indexOf('@')) : handle;
	const base = `${localPart}.${origin}`
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '.')
		.replace(/^[._-]+|[._-]+$/g, '');
	const suffix = sha256Hex(`${origin}\u0000${remoteId}`).slice(0, 8);
	if (base.length === 0) return `remote.${suffix}`;
	if (base.length <= MAX_REMOTE_USERNAME_LENGTH) return base;
	return `${base.slice(0, MAX_REMOTE_USERNAME_LENGTH - suffix.length - 1)}.${suffix}`;
}

function deriveMessageId(origin: string, remoteMessageId: string, createdAt: Date): bigint | null {
	const digest = sha256Hex(`message\u0000${origin}\u0000${remoteMessageId}`);
	const workerId = Number.parseInt(digest.slice(0, 4), 16) % 1024;
	const sequence = Number.parseInt(digest.slice(4, 8), 16) % 4096;
	try {
		return createSnowflake({timestamp: createdAt.getTime(), workerId, sequence});
	} catch {
		return null;
	}
}

function normalizeMessageCreate(event: SignedFederationEvent, config: FederationConfig): NormalizedResult {
	const payload = event.payload as unknown as MessageCreatePayload;
	const remoteGuildId = readIdentifier(payload.guild?.id);
	if (remoteGuildId === null || !config.guildIds.has(remoteGuildId)) {
		return {ok: false, reason: 'invalid_payload'};
	}
	const remoteChannelId = readIdentifier(payload.channel?.id);
	if (remoteChannelId === null) {
		return {ok: false, reason: 'invalid_payload'};
	}
	const remoteMessageId = readIdentifier(payload.message?.id);
	if (remoteMessageId === null) {
		return {ok: false, reason: 'invalid_payload'};
	}
	if (
		readOrigin(payload.guild?.origin, event.origin) === null ||
		readOrigin(payload.channel?.origin, event.origin) === null ||
		readOrigin(payload.message?.origin, event.origin) === null ||
		readOrigin(payload.message?.author?.origin, event.origin) === null
	) {
		return {ok: false, reason: 'origin_mismatch'};
	}
	const content = typeof payload.message?.content === 'string' ? payload.message.content.trim() : '';
	if (content.length === 0 || content.length > MAX_MESSAGE_LENGTH_PREMIUM) {
		return {ok: false, reason: 'invalid_payload'};
	}
	const authorHandle =
		typeof payload.message?.author?.handle === 'string' && payload.message.author.handle.trim().length > 0
			? payload.message.author.handle.trim()
			: `federation_${event.origin}`;
	const remoteAuthorId = readIdentifier(payload.message?.author?.id) ?? authorHandle;
	const authorDisplayName =
		typeof payload.message?.author?.display_name === 'string' && payload.message.author.display_name.trim().length > 0
			? payload.message.author.display_name.trim()
			: null;
	return {
		ok: true,
		value: {
			remoteGuildId,
			remoteChannelId,
			remoteMessageId,
			remoteAuthorId,
			authorHandle,
			authorDisplayName,
			guildName: readOptionalString(payload.guild?.name, 100),
			channelName: readOptionalString(payload.channel?.name, 100),
			channelType: readChannelType(payload.channel?.type),
			roles: normalizeRoles(payload.guild?.roles, remoteGuildId),
			permissionOverwrites: normalizeOverwrites(payload.channel?.permission_overwrites, remoteGuildId),
			content,
			createdAt: readDate(payload.message?.created_at, new Date(event.occurred_at)),
		},
	};
}

function normalizeMessageReference(event: SignedFederationEvent, config: FederationConfig): NormalizedReferenceResult {
	const payload = event.payload as unknown as MessageReferencePayload;
	const remoteGuildId = readIdentifier(payload.guild?.id);
	if (remoteGuildId === null || !config.guildIds.has(remoteGuildId)) {
		return {ok: false, reason: 'invalid_payload'};
	}
	const remoteChannelId = readIdentifier(payload.channel?.id);
	const remoteMessageId = readIdentifier(payload.message?.id);
	const remoteAuthorId = readIdentifier(payload.message?.author?.id);
	if (remoteChannelId === null || remoteMessageId === null || remoteAuthorId === null) {
		return {ok: false, reason: 'invalid_payload'};
	}
	if (
		readOrigin(payload.guild?.origin, event.origin) === null ||
		readOrigin(payload.channel?.origin, event.origin) === null ||
		readOrigin(payload.message?.origin, event.origin) === null ||
		readOrigin(payload.message?.author?.origin, event.origin) === null
	) {
		return {ok: false, reason: 'origin_mismatch'};
	}
	return {ok: true, value: {remoteGuildId, remoteChannelId, remoteMessageId, remoteAuthorId}};
}

function normalizeGuildEntity(
	event: SignedFederationEvent,
	config: FederationConfig,
	options: {requireName: boolean},
): NormalizedGuildResult {
	const payload = event.payload as unknown as GuildEntityPayload;
	const remoteGuildId = readIdentifier(payload.guild?.id);
	if (remoteGuildId === null || !config.guildIds.has(remoteGuildId)) {
		return {ok: false, reason: 'invalid_payload'};
	}
	if (readOrigin(payload.guild?.origin, event.origin) === null) {
		return {ok: false, reason: 'origin_mismatch'};
	}
	const guildName = readOptionalString(payload.guild?.name, 100);
	if (options.requireName && guildName === null) {
		return {ok: false, reason: 'invalid_payload'};
	}
	return {ok: true, value: {remoteGuildId, guildName}};
}

function normalizeChannelEntity(event: SignedFederationEvent, config: FederationConfig): NormalizedChannelResult {
	const payload = event.payload as unknown as ChannelEntityPayload;
	const remoteGuildId = readIdentifier(payload.guild?.id);
	if (remoteGuildId === null || !config.guildIds.has(remoteGuildId)) {
		return {ok: false, reason: 'invalid_payload'};
	}
	const remoteChannelId = readIdentifier(payload.channel?.id);
	const channelType = readChannelType(payload.channel?.type);
	if (remoteChannelId === null || channelType === null) {
		return {ok: false, reason: 'invalid_payload'};
	}
	if (
		readOrigin(payload.guild?.origin, event.origin) === null ||
		readOrigin(payload.channel?.origin, event.origin) === null
	) {
		return {ok: false, reason: 'origin_mismatch'};
	}
	return {
		ok: true,
		value: {
			remoteGuildId,
			remoteChannelId,
			channelName: readOptionalString(payload.channel?.name, 100),
			channelType,
		},
	};
}

export class FederationApplyService implements IFederationApplyService {
	private readonly logger: FederationApplyLogger;

	constructor(private readonly deps: FederationApplyServiceDeps) {
		this.logger = deps.logger ?? NOOP_LOGGER;
	}

	async applyMessageCreate(event: SignedFederationEvent): Promise<FederationApplyResult> {
		if (!this.deps.config.enabled) {
			return {ok: false, reason: 'federation_disabled'};
		}
		const normalized = normalizeMessageCreate(event, this.deps.config);
		if (!normalized.ok) {
			return normalized;
		}
		const value = normalized.value;
		const authorId = await this.ensureRemoteUser(
			event.origin,
			value.remoteAuthorId,
			value.authorHandle,
			value.authorDisplayName,
		);
		let channel: Channel;
		if (this.deps.config.mirrorGuilds) {
			const mirror = await this.deps.mirrorService.ensureMirror({
				origin: event.origin,
				remoteGuildId: value.remoteGuildId,
				remoteChannelId: value.remoteChannelId,
				guildName: value.guildName,
				channelName: value.channelName,
				channelType: value.channelType,
				ownerId: authorId,
				remoteAuthorId: value.remoteAuthorId,
				roles: value.roles,
				permissionOverwrites: value.permissionOverwrites,
			});
			channel = mirror.channel;
		} else {
			const anchorChannel = await this.resolveAnchorChannel();
			if (anchorChannel === null) {
				return this.deps.config.testChannelId === null ? {ok: true} : {ok: false, reason: 'test_channel_unavailable'};
			}
			const anchorGuildId = anchorChannel.guildId;
			if (anchorGuildId === null) {
				return {ok: false, reason: 'test_channel_not_guild'};
			}
			await this.deps.remoteRepository.getOrCreateLocalId(
				event.origin,
				'guild',
				value.remoteGuildId,
				() => anchorGuildId,
			);
			const channelResolution = await this.deps.remoteRepository.getOrCreateLocalId(
				event.origin,
				'channel',
				value.remoteChannelId,
				() => anchorChannel.id,
			);
			const resolvedChannel = await this.deps.channelRepository.channelData.findUnique(
				createChannelID(channelResolution.localId),
			);
			if (!resolvedChannel || resolvedChannel.guildId === null) {
				return {ok: false, reason: 'local_channel_unavailable'};
			}
			channel = resolvedChannel;
		}
		const messageResolution = await this.deps.remoteRepository.getOrCreateLocalId(
			event.origin,
			'message',
			value.remoteMessageId,
			async () =>
				deriveMessageId(event.origin, value.remoteMessageId, value.createdAt) ?? (await this.deps.generateId()),
		);
		const messageId = createMessageID(messageResolution.localId);
		const row = this.buildMessageRow(channel.id, messageId, authorId, value.content);
		const message = await this.deps.channelRepository.messages.upsertMessage(row, null, {isInsert: true});
		await this.deps.messageDispatcher.dispatchMessageCreate({channel, message, origin: event.origin});
		return {ok: true};
	}

	async applyMessageEdit(event: SignedFederationEvent): Promise<FederationApplyResult> {
		if (!this.deps.config.enabled) {
			return {ok: false, reason: 'federation_disabled'};
		}
		const normalized = normalizeMessageReference(event, this.deps.config);
		if (!normalized.ok) {
			return normalized;
		}
		const payload = event.payload as unknown as MessageReferencePayload;
		const content = payload.message?.content;
		if (typeof content !== 'string' || content.length > MAX_MESSAGE_LENGTH_PREMIUM) {
			return {ok: false, reason: 'invalid_payload'};
		}
		const local = await this.resolveLocalMessage(event.origin, normalized.value);
		if (!local.ok) {
			return local;
		}
		const editedAt = readDate(payload.message?.edited_at, new Date(event.occurred_at));
		const row = local.message.toRow();
		row.content = content;
		row.edited_timestamp = editedAt;
		const message = await this.deps.channelRepository.messages.upsertMessage(row, local.message.toRow());
		await this.deps.messageDispatcher.dispatchMessageUpdate({
			channel: local.channel,
			message,
			origin: event.origin,
		});
		return {ok: true};
	}

	async applyMessageDelete(event: SignedFederationEvent): Promise<FederationApplyResult> {
		if (!this.deps.config.enabled) {
			return {ok: false, reason: 'federation_disabled'};
		}
		const normalized = normalizeMessageReference(event, this.deps.config);
		if (!normalized.ok) {
			return normalized;
		}
		const local = await this.resolveLocalMessage(event.origin, normalized.value);
		if (!local.ok) {
			return local;
		}
		await this.deps.channelRepository.messages.deleteMessage(
			local.channel.id,
			local.message.id,
			local.authorId,
			local.message.pinnedTimestamp ?? undefined,
		);
		await this.deps.messageDispatcher.dispatchMessageDelete({
			channel: local.channel,
			message: local.message,
			origin: event.origin,
		});
		return {ok: true};
	}

	async applyGuildUpdate(event: SignedFederationEvent): Promise<FederationApplyResult> {
		if (!this.deps.config.enabled) {
			return {ok: false, reason: 'federation_disabled'};
		}
		const normalized = normalizeGuildEntity(event, this.deps.config, {requireName: true});
		if (!normalized.ok) {
			return normalized;
		}
		if (!this.deps.config.mirrorGuilds) {
			return {ok: true};
		}
		const guild = await this.deps.mirrorService.updateGuild({
			origin: event.origin,
			remoteGuildId: normalized.value.remoteGuildId,
			guildName: normalized.value.guildName,
		});
		if (guild) {
			await this.deps.messageDispatcher.dispatchGuildUpdate({guild, origin: event.origin});
		}
		return {ok: true};
	}

	async applyGuildDelete(event: SignedFederationEvent): Promise<FederationApplyResult> {
		if (!this.deps.config.enabled) {
			return {ok: false, reason: 'federation_disabled'};
		}
		const normalized = normalizeGuildEntity(event, this.deps.config, {requireName: false});
		if (!normalized.ok) {
			return normalized;
		}
		if (!this.deps.config.mirrorGuilds) {
			return {ok: true};
		}
		const deleted = await this.deps.mirrorService.deleteGuild({
			origin: event.origin,
			remoteGuildId: normalized.value.remoteGuildId,
		});
		if (deleted) {
			await this.deps.messageDispatcher.dispatchGuildDelete({
				guildId: deleted.id.toString(),
				origin: event.origin,
			});
		}
		return {ok: true};
	}

	async applyChannelUpdate(event: SignedFederationEvent): Promise<FederationApplyResult> {
		if (!this.deps.config.enabled) {
			return {ok: false, reason: 'federation_disabled'};
		}
		const normalized = normalizeChannelEntity(event, this.deps.config);
		if (!normalized.ok) {
			return normalized;
		}
		if (!this.deps.config.mirrorGuilds) {
			return {ok: true};
		}
		const channel = await this.deps.mirrorService.updateChannel({
			origin: event.origin,
			remoteGuildId: normalized.value.remoteGuildId,
			remoteChannelId: normalized.value.remoteChannelId,
			channelName: normalized.value.channelName,
			channelType: normalized.value.channelType,
		});
		if (channel) {
			await this.deps.messageDispatcher.dispatchChannelUpdate({channel, origin: event.origin});
		}
		return {ok: true};
	}

	async applyChannelDelete(event: SignedFederationEvent): Promise<FederationApplyResult> {
		if (!this.deps.config.enabled) {
			return {ok: false, reason: 'federation_disabled'};
		}
		const normalized = normalizeChannelEntity(event, this.deps.config);
		if (!normalized.ok) {
			return normalized;
		}
		if (!this.deps.config.mirrorGuilds) {
			return {ok: true};
		}
		const channel = await this.deps.mirrorService.deleteChannel({
			origin: event.origin,
			remoteGuildId: normalized.value.remoteGuildId,
			remoteChannelId: normalized.value.remoteChannelId,
		});
		if (channel) {
			await this.deps.messageDispatcher.dispatchChannelDelete({channel, origin: event.origin});
		}
		return {ok: true};
	}

	private async resolveLocalMessage(
		origin: string,
		reference: NormalizedMessageReference,
	): Promise<ResolvedLocalMessageResult> {
		const guildLocalId = await this.deps.remoteRepository.getLocalId(origin, 'guild', reference.remoteGuildId);
		if (guildLocalId === null) {
			return {ok: false, reason: 'unknown_guild'};
		}
		const channelLocalId = await this.deps.remoteRepository.getLocalId(origin, 'channel', reference.remoteChannelId);
		if (channelLocalId === null) {
			return {ok: false, reason: 'unknown_channel'};
		}
		const channel = await this.deps.channelRepository.channelData.findUnique(createChannelID(channelLocalId));
		if (!channel || channel.guildId === null) {
			return {ok: false, reason: 'unknown_channel'};
		}
		if (channel.guildId.toString() !== guildLocalId.toString()) {
			return {ok: false, reason: 'guild_mismatch'};
		}
		const messageLocalId = await this.deps.remoteRepository.getLocalId(origin, 'message', reference.remoteMessageId);
		if (messageLocalId === null) {
			return {ok: false, reason: 'unknown_message'};
		}
		const message = await this.deps.channelRepository.messages.getMessage(channel.id, createMessageID(messageLocalId));
		if (!message) {
			return {ok: false, reason: 'unknown_message'};
		}
		const authorLocalId = await this.deps.remoteRepository.getLocalId(origin, 'user', reference.remoteAuthorId);
		if (authorLocalId === null) {
			return {ok: false, reason: 'unknown_author'};
		}
		if (message.authorId === null || message.authorId.toString() !== authorLocalId.toString()) {
			return {ok: false, reason: 'author_mismatch'};
		}
		return {ok: true, channel, message, authorId: createUserID(authorLocalId)};
	}

	private async resolveAnchorChannel(): Promise<Channel | null> {
		const raw = this.deps.config.testChannelId;
		if (raw === null) return null;
		return this.deps.channelRepository.channelData.findUnique(createChannelID(BigInt(raw)));
	}

	private async ensureRemoteUser(
		origin: string,
		remoteAuthorId: string,
		handle: string,
		displayName: string | null,
	): Promise<UserID> {
		const resolution = await this.deps.remoteRepository.getOrCreateLocalId(origin, 'user', remoteAuthorId, () =>
			this.deps.generateId(),
		);
		const userId = createUserID(resolution.localId);
		const existing = await this.deps.userRepository.findUnique(userId);
		if (existing) {
			return userId;
		}
		const row: UserRow = {
			...EMPTY_USER_ROW,
			user_id: userId,
			username: buildRemoteUsername(handle, origin, remoteAuthorId),
			discriminator: 0,
			global_name: displayName,
			bot: false,
			system: false,
			flags: 0n,
			version: 1,
		};
		try {
			await this.deps.userRepository.create(row);
		} catch (error) {
			this.logger.warn({err: error, origin, remoteAuthorId}, 'Failed to create federated remote user');
			throw error;
		}
		return userId;
	}

	private buildMessageRow(channelId: ChannelID, messageId: MessageID, authorId: UserID, content: string): MessageRow {
		return {
			channel_id: channelId,
			bucket: BucketUtils.makeBucket(messageId),
			message_id: messageId,
			author_id: authorId,
			type: MessageTypes.DEFAULT,
			webhook_id: null,
			webhook_name: null,
			webhook_avatar_hash: null,
			content,
			edited_timestamp: null,
			pinned_timestamp: null,
			flags: 0,
			mention_everyone: false,
			mention_users: null,
			mention_roles: null,
			mention_channels: null,
			attachments: null,
			embeds: null,
			poll: null,
			sticker_items: null,
			message_reference: null,
			message_snapshots: null,
			call: null,
			has_reaction: false,
			version: 1,
		};
	}
}
