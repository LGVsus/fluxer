// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomUUID} from 'node:crypto';
import type {FederationOutboxRow} from '@app/api/database/types/FederationTypes';
import type {FederationConfig} from '@app/api/federation/FederationConfig';
import {signFederationBytes} from '@app/api/federation/FederationCrypto';
import {
	createFederationEvent,
	type FederationEventType,
	type SignedFederationEvent,
} from '@app/api/federation/FederationEvent';
import {federationOutboxTotal} from '@app/api/federation/FederationMetrics';
import type {IFederationOutboxRepository} from '@app/api/federation/FederationOutboxRepository';
import {stripControlCharacters} from '@app/api/federation/FederationStrings';
import type {FederationDeliveryTarget, IFederationTransport} from '@app/api/federation/FederationTransport';
import {FEDERATION_RELAY_TARGET_ID} from '@app/api/federation/relay/RelayTransport';
import type {Channel} from '@app/api/models/Channel';
import type {Message} from '@app/api/models/Message';
import type {User} from '@app/api/models/User';
import {ChannelTypes, MessageTypes} from '@fluxer/constants/src/ChannelConstants';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {snowflakeToDate} from '@fluxer/snowflake/src/Snowflake';

const OUTBOX_BATCH_SIZE = 200;
const MAX_FEDERATION_ROLES = 250;
const MAX_FEDERATION_ROLE_NAME_LENGTH = 100;
const MAX_FEDERATION_OVERWRITES = 100;
const MAX_ROLE_POSITION = 9999;
const MAX_ROLE_COLOR = 0xffffff;
const MIRRORABLE_CHANNEL_TYPES: ReadonlySet<number> = new Set([
	ChannelTypes.GUILD_TEXT,
	ChannelTypes.GUILD_ANNOUNCEMENT,
]);
const OUTBOX_LOCK_TTL_SECONDS = 30;
const MIN_RETRY_DELAY_MS = 100;

export interface FederationOutboxKV {
	incr(key: string): Promise<number>;
	acquireLock(key: string, token: string, ttlSeconds: number): Promise<boolean>;
	releaseLock(key: string, token: string): Promise<boolean>;
}

export interface FederationOutboxLogger {
	info(obj: unknown, message?: string): void;
	warn(obj: unknown, message?: string): void;
}

export interface FederationOutboxServiceDeps {
	config: FederationConfig;
	repository: IFederationOutboxRepository;
	kv: FederationOutboxKV;
	transport: IFederationTransport;
	relayTransport?: IFederationTransport;
	logger: FederationOutboxLogger;
	now?: () => Date;
	random?: () => number;
	lockToken?: () => string;
	listGuildRoles?: (guildId: string) => Promise<Array<FederationOutboxGuildRole>>;
}

export interface FederationOutboxGuildRole {
	id: bigint;
	name: string;
	permissions: bigint;
	position: number;
	color: number;
	isHoisted: boolean;
	isMentionable: boolean;
}

export interface EnqueueFederationMessageParams {
	message: Message;
	channel: Channel;
	guild: GuildResponse | null;
	user: User;
}

interface EnqueueFederationMessageReferenceParams {
	message: Message;
	channel: Channel;
}

interface FederationMessageReference {
	origin: string;
	id: string;
}

interface FederationMessageAuthorReference extends FederationMessageReference {
	author: FederationMessageReference;
}

interface FederationMessageEditPayload {
	guild: FederationMessageReference;
	channel: FederationMessageReference;
	message: FederationMessageAuthorReference & {
		content: string;
		edited_at: string;
	};
}

interface FederationMessageDeletePayload {
	guild: FederationMessageReference;
	channel: FederationMessageReference;
	message: FederationMessageAuthorReference & {
		deleted_at: string;
	};
}

interface FederationGuildUpdatePayload {
	guild: {origin: string; id: string; name: string};
}

interface FederationGuildDeletePayload {
	guild: {origin: string; id: string};
}

interface FederationChannelUpdatePayload {
	guild: {origin: string; id: string};
	channel: {origin: string; id: string; name: string | null; type: number};
}

interface FederationChannelDeletePayload {
	guild: {origin: string; id: string};
	channel: {origin: string; id: string; type: number};
}

interface FederationMessagePayload {
	guild: {origin: string; id: string; name: string; roles?: Array<FederationRolePayload>};
	channel: {
		origin: string;
		id: string;
		name: string | null;
		type: number;
		permission_overwrites?: Array<FederationOverwritePayload>;
	};
	message: {
		origin: string;
		id: string;
		author: {origin: string; id: string; handle: string; display_name: string};
		content: string;
		created_at: string;
		reply_to: string | null;
	};
}

function isSuccessStatus(status: number): boolean {
	return status >= 200 && status < 300;
}

function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 425 || status === 429 || status >= 500;
}

function compareSeq(a: FederationOutboxRow, b: FederationOutboxRow): number {
	if (a.seq < b.seq) return -1;
	if (a.seq > b.seq) return 1;
	return a.event_id.localeCompare(b.event_id);
}

interface FederationRolePayload {
	id: string;
	name: string;
	permissions: string;
	position: number;
	color: number;
	hoist: boolean;
	mentionable: boolean;
}

interface FederationOverwritePayload {
	id: string;
	type: number;
	allow: string;
	deny: string;
}

function clampInteger(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeRoleName(raw: string, remoteId: string, isEveryone: boolean): string {
	if (isEveryone) return '@everyone';
	const candidate = stripControlCharacters(raw).trim();
	return (candidate.length > 0 ? candidate : `role-${remoteId}`).slice(0, MAX_FEDERATION_ROLE_NAME_LENGTH);
}

function serializeRoles(
	roles: ReadonlyArray<FederationOutboxGuildRole>,
	guildId: string,
): Array<FederationRolePayload> {
	const ordered = [...roles];
	const everyoneIndex = ordered.findIndex((role) => role.id.toString() === guildId);
	if (everyoneIndex > 0) {
		const [everyone] = ordered.splice(everyoneIndex, 1);
		if (everyone) ordered.unshift(everyone);
	}
	return ordered.slice(0, MAX_FEDERATION_ROLES).map((role) => {
		const remoteId = role.id.toString();
		const isEveryone = remoteId === guildId;
		return {
			id: remoteId,
			name: normalizeRoleName(role.name, remoteId, isEveryone),
			permissions: role.permissions.toString(),
			position: isEveryone ? 0 : clampInteger(role.position, 0, MAX_ROLE_POSITION),
			color: isEveryone ? 0 : clampInteger(role.color, 0, MAX_ROLE_COLOR),
			hoist: isEveryone ? false : role.isHoisted === true,
			mentionable: isEveryone ? false : role.isMentionable === true,
		};
	});
}

function serializePermissionOverwrites(
	channel: Channel,
	authorId: bigint,
	guildId: string,
	roleIds: ReadonlySet<bigint> | null,
): Array<FederationOverwritePayload> {
	const overwrites = channel.permissionOverwrites;
	if (!overwrites || overwrites.size === 0) return [];
	const serialized: Array<FederationOverwritePayload> = [];
	for (const [targetId, overwrite] of overwrites) {
		const target = targetId.toString();
		const isEveryone = target === guildId;
		const isRole = isEveryone || overwrite.type === 0;
		const isAuthor = !isRole && overwrite.type === 1 && targetId === authorId;
		if (!isRole && !isAuthor) continue;
		if (isRole && !isEveryone && roleIds !== null && !roleIds.has(targetId)) continue;
		serialized.push({
			id: target,
			type: isRole ? 0 : 1,
			allow: overwrite.allow.toString(),
			deny: overwrite.deny.toString(),
		});
		if (serialized.length >= MAX_FEDERATION_OVERWRITES) break;
	}
	return serialized;
}

export class FederationOutboxService {
	private readonly now: () => Date;
	private readonly random: () => number;
	private readonly lockToken: () => string;

	constructor(private readonly deps: FederationOutboxServiceDeps) {
		this.now = deps.now ?? (() => new Date());
		this.random = deps.random ?? Math.random;
		this.lockToken = deps.lockToken ?? randomUUID;
	}

	private async loadGuildRoles(guildId: string): Promise<Array<FederationOutboxGuildRole> | undefined> {
		if (!this.deps.listGuildRoles) return undefined;
		try {
			return await this.deps.listGuildRoles(guildId);
		} catch (error) {
			this.deps.logger.warn({guildId, error}, 'Failed to load guild roles for federation payload');
			return undefined;
		}
	}

	private targetIds(): Array<string> {
		const targets = this.deps.config.peers.map((peer) => peer.instanceId);
		if (this.deps.config.relay && this.deps.relayTransport) {
			targets.push(FEDERATION_RELAY_TARGET_ID);
		}
		return targets;
	}

	private resolveTarget(
		targetInstanceId: string,
	): {target: FederationDeliveryTarget; transport: IFederationTransport} | null {
		if (targetInstanceId === FEDERATION_RELAY_TARGET_ID) {
			const relay = this.deps.config.relay;
			if (!relay || !this.deps.relayTransport) return null;
			return {
				target: {instanceId: FEDERATION_RELAY_TARGET_ID, baseUrl: relay.baseUrl},
				transport: this.deps.relayTransport,
			};
		}
		const peer = this.deps.config.peers.find((entry) => entry.instanceId === targetInstanceId);
		if (!peer) return null;
		return {target: peer, transport: this.deps.transport};
	}

	async enqueueMessageCreated(params: EnqueueFederationMessageParams): Promise<void> {
		const {config} = this.deps;
		if (!config.enabled) return;
		const {message, channel, guild, user} = params;
		if (!guild || channel.guildId === null) return;
		if (!config.guildIds.has(guild.id)) return;
		if (message.type !== MessageTypes.DEFAULT && message.type !== MessageTypes.REPLY) return;
		if (message.webhookId !== null) return;
		const content = message.content;
		if (content === null || content.trim().length === 0) return;
		if (message.attachments.length > 0 || message.stickers.length > 0 || message.embeds.length > 0) return;
		try {
			const seq = await this.deps.kv.incr(this.seqKey());
			if (!Number.isSafeInteger(seq) || seq < 0) {
				throw new Error('Federation sequence exceeded the safe integer range');
			}
			const roles = await this.loadGuildRoles(guild.id);
			const roleIds = roles ? new Set(roles.map((role) => role.id)) : null;
			const permissionOverwrites =
				roles !== undefined ? serializePermissionOverwrites(channel, user.id, guild.id, roleIds) : undefined;
			const payload: FederationMessagePayload = {
				guild: {origin: config.instanceId, id: guild.id, name: guild.name},
				channel: {
					origin: config.instanceId,
					id: channel.id.toString(),
					name: channel.name,
					type: channel.type,
				},
				message: {
					origin: config.instanceId,
					id: message.id.toString(),
					author: {
						origin: config.instanceId,
						id: user.id.toString(),
						handle: `${user.username}@${config.instanceId}`,
						display_name: user.globalName ?? user.username,
					},
					content,
					created_at: snowflakeToDate(message.id).toISOString(),
					reply_to: message.reference?.messageId?.toString() ?? null,
				},
			};
			if (roles !== undefined) {
				payload.guild.roles = serializeRoles(roles, guild.id);
			}
			if (permissionOverwrites !== undefined) {
				payload.channel.permission_overwrites = permissionOverwrites;
			}
			const eventId = `${message.id.toString()}_create`;
			const createdAt = this.now();
			const serializedPayload = JSON.stringify(payload);
			const targetIds = this.targetIds();
			const results = await Promise.allSettled(
				targetIds.map((targetInstanceId) =>
					this.deps.repository.insertIfAbsent({
						target_instance_id: targetInstanceId,
						event_id: eventId,
						origin: config.instanceId,
						seq: BigInt(seq),
						type: 'message.create',
						payload: serializedPayload,
						created_at: createdAt,
						next_attempt_at: createdAt,
						attempts: 0,
						last_error: null,
						last_attempt_at: null,
					}),
				),
			);
			for (const [index, result] of results.entries()) {
				if (result.status === 'rejected') {
					this.deps.logger.warn(
						{peer: targetIds[index], eventId, error: result.reason},
						'Failed to enqueue federation outbox row',
					);
				}
			}
		} catch (error) {
			this.deps.logger.warn({messageId: message.id.toString(), error}, 'Failed to enqueue federation event');
		}
	}

	async enqueueMessageEdited(params: EnqueueFederationMessageReferenceParams): Promise<void> {
		const {config} = this.deps;
		if (!config.enabled) return;
		const {message, channel} = params;
		const guildId = channel.guildId?.toString();
		if (!guildId || !config.guildIds.has(guildId)) return;
		if (message.type !== MessageTypes.DEFAULT && message.type !== MessageTypes.REPLY) return;
		const content = message.content;
		const authorId = message.authorId?.toString();
		if (content === null || !authorId) return;
		const editedAt = message.editedTimestamp ?? this.now();
		const eventId = `${message.id.toString()}_edit_${editedAt.getTime()}_${message.version}`;
		const payload: FederationMessageEditPayload = {
			guild: {origin: config.instanceId, id: guildId},
			channel: {origin: config.instanceId, id: channel.id.toString()},
			message: {
				origin: config.instanceId,
				id: message.id.toString(),
				author: {origin: config.instanceId, id: authorId},
				content,
				edited_at: editedAt.toISOString(),
			},
		};
		await this.enqueueEvent({eventId, type: 'message.edit', payload, messageId: message.id.toString()});
	}

	async enqueueMessageDeleted(params: EnqueueFederationMessageReferenceParams): Promise<void> {
		const {config} = this.deps;
		if (!config.enabled) return;
		const {message, channel} = params;
		const guildId = channel.guildId?.toString();
		if (!guildId || !config.guildIds.has(guildId)) return;
		if (message.type !== MessageTypes.DEFAULT && message.type !== MessageTypes.REPLY) return;
		if (message.webhookId !== null) return;
		const authorId = message.authorId?.toString();
		if (!authorId) return;
		const eventId = `${message.id.toString()}_delete`;
		const payload: FederationMessageDeletePayload = {
			guild: {origin: config.instanceId, id: guildId},
			channel: {origin: config.instanceId, id: channel.id.toString()},
			message: {
				origin: config.instanceId,
				id: message.id.toString(),
				author: {origin: config.instanceId, id: authorId},
				deleted_at: this.now().toISOString(),
			},
		};
		await this.enqueueEvent({eventId, type: 'message.delete', payload, messageId: message.id.toString()});
	}

	async enqueueGuildUpdated(params: {guild: Pick<GuildResponse, 'id' | 'name'>}): Promise<void> {
		const {config} = this.deps;
		if (!config.enabled) return;
		const guildId = params.guild.id;
		if (!config.guildIds.has(guildId)) return;
		const payload: FederationGuildUpdatePayload = {
			guild: {origin: config.instanceId, id: guildId, name: params.guild.name},
		};
		await this.enqueueSimpleEvent({eventPrefix: `${guildId}_guild_update`, type: 'guild.update', payload});
	}

	async enqueueGuildDeleted(params: {guildId: string}): Promise<void> {
		const {config} = this.deps;
		if (!config.enabled) return;
		const guildId = params.guildId;
		if (!config.guildIds.has(guildId)) return;
		const payload: FederationGuildDeletePayload = {
			guild: {origin: config.instanceId, id: guildId},
		};
		await this.enqueueSimpleEvent({eventPrefix: `${guildId}_guild_delete`, type: 'guild.delete', payload});
	}

	async enqueueChannelUpdated(params: {channel: Channel}): Promise<void> {
		const {config} = this.deps;
		if (!config.enabled) return;
		const guildId = params.channel.guildId?.toString();
		if (!guildId || !config.guildIds.has(guildId)) return;
		if (!MIRRORABLE_CHANNEL_TYPES.has(params.channel.type)) return;
		const payload: FederationChannelUpdatePayload = {
			guild: {origin: config.instanceId, id: guildId},
			channel: {
				origin: config.instanceId,
				id: params.channel.id.toString(),
				name: params.channel.name,
				type: params.channel.type,
			},
		};
		await this.enqueueSimpleEvent({
			eventPrefix: `${params.channel.id.toString()}_channel_update`,
			type: 'channel.update',
			payload,
		});
	}

	async enqueueChannelDeleted(params: {channel: Channel}): Promise<void> {
		const {config} = this.deps;
		if (!config.enabled) return;
		const guildId = params.channel.guildId?.toString();
		if (!guildId || !config.guildIds.has(guildId)) return;
		const payload: FederationChannelDeletePayload = {
			guild: {origin: config.instanceId, id: guildId},
			channel: {origin: config.instanceId, id: params.channel.id.toString(), type: params.channel.type},
		};
		await this.enqueueSimpleEvent({
			eventPrefix: `${params.channel.id.toString()}_channel_delete`,
			type: 'channel.delete',
			payload,
		});
	}

	private async enqueueSimpleEvent(params: {
		eventPrefix: string;
		type: FederationEventType;
		payload:
			| FederationGuildUpdatePayload
			| FederationGuildDeletePayload
			| FederationChannelUpdatePayload
			| FederationChannelDeletePayload;
	}): Promise<void> {
		try {
			const seq = await this.deps.kv.incr(this.seqKey());
			if (!Number.isSafeInteger(seq) || seq < 0) {
				throw new Error('Federation sequence exceeded the safe integer range');
			}
			const eventId = `${params.eventPrefix}_${seq}`;
			await this.insertRows({eventId, seq, type: params.type, payload: params.payload});
		} catch (error) {
			this.deps.logger.warn({eventPrefix: params.eventPrefix, error}, 'Failed to enqueue federation event');
		}
	}

	private async insertRows(params: {
		eventId: string;
		seq: number;
		type: FederationEventType;
		payload:
			| FederationMessageEditPayload
			| FederationMessageDeletePayload
			| FederationGuildUpdatePayload
			| FederationGuildDeletePayload
			| FederationChannelUpdatePayload
			| FederationChannelDeletePayload;
	}): Promise<void> {
		const {config} = this.deps;
		const createdAt = this.now();
		const serializedPayload = JSON.stringify(params.payload);
		const targetIds = this.targetIds();
		const results = await Promise.allSettled(
			targetIds.map((targetInstanceId) =>
				this.deps.repository.insertIfAbsent({
					target_instance_id: targetInstanceId,
					event_id: params.eventId,
					origin: config.instanceId,
					seq: BigInt(params.seq),
					type: params.type,
					payload: serializedPayload,
					created_at: createdAt,
					next_attempt_at: createdAt,
					attempts: 0,
					last_error: null,
					last_attempt_at: null,
				}),
			),
		);
		for (const [index, result] of results.entries()) {
			if (result.status === 'rejected') {
				this.deps.logger.warn(
					{peer: targetIds[index], eventId: params.eventId, error: result.reason},
					'Failed to enqueue federation outbox row',
				);
			}
		}
	}

	private async enqueueEvent(params: {
		eventId: string;
		type: FederationEventType;
		payload: FederationMessageEditPayload | FederationMessageDeletePayload;
		messageId: string;
	}): Promise<void> {
		try {
			const seq = await this.deps.kv.incr(this.seqKey());
			if (!Number.isSafeInteger(seq) || seq < 0) {
				throw new Error('Federation sequence exceeded the safe integer range');
			}
			await this.insertRows({eventId: params.eventId, seq, type: params.type, payload: params.payload});
		} catch (error) {
			this.deps.logger.warn({messageId: params.messageId, error}, 'Failed to enqueue federation event');
		}
	}

	async drainAllPeers(): Promise<void> {
		if (!this.deps.config.enabled) return;
		const targetIds = this.targetIds();
		const results = await Promise.allSettled(targetIds.map((targetInstanceId) => this.drainPeer(targetInstanceId)));
		for (const [index, result] of results.entries()) {
			if (result.status === 'rejected') {
				this.deps.logger.warn(
					{peer: targetIds[index], error: result.reason},
					'Failed to drain federation outbox peer',
				);
			}
		}
	}

	async drainPeer(peerInstanceId: string): Promise<void> {
		const {config} = this.deps;
		if (!config.enabled || config.privateKey === null) return;
		const resolved = this.resolveTarget(peerInstanceId);
		if (!resolved) return;
		const lockKey = `federation:outbox:lock:${peerInstanceId}`;
		const token = this.lockToken();
		if (!(await this.deps.kv.acquireLock(lockKey, token, OUTBOX_LOCK_TTL_SECONDS))) {
			return;
		}
		try {
			await this.drainTargetLocked(resolved.target, resolved.transport);
		} finally {
			await this.deps.kv.releaseLock(lockKey, token).catch((error: unknown) => {
				this.deps.logger.warn({peer: peerInstanceId, error}, 'Failed to release federation outbox lock');
			});
		}
	}

	private async drainTargetLocked(target: FederationDeliveryTarget, transport: IFederationTransport): Promise<void> {
		const {config} = this.deps;
		const privateKey = config.privateKey;
		if (privateKey === null) return;
		const rows = await this.deps.repository.listPendingForPeer(target.instanceId, OUTBOX_BATCH_SIZE);
		rows.sort(compareSeq);
		for (const row of rows) {
			const now = this.now();
			if (this.isExpired(row, now)) {
				this.deps.logger.warn(
					{peer: target.instanceId, eventId: row.event_id, createdAt: row.created_at},
					'Dropping federation event after retention window',
				);
				await this.deps.repository.delete(target.instanceId, row.event_id);
				federationOutboxTotal.inc('result="expired"');
				continue;
			}
			if (row.next_attempt_at.getTime() > now.getTime()) {
				return;
			}
			let event: SignedFederationEvent;
			try {
				const seq = Number(row.seq);
				if (!Number.isSafeInteger(seq) || seq < 0) {
					throw new Error('Federation outbox seq is outside the safe integer range');
				}
				event = createFederationEvent({
					eventId: row.event_id,
					origin: row.origin,
					seq,
					type: row.type as FederationEventType,
					occurredAt: now,
					payload: JSON.parse(row.payload) as Record<string, unknown>,
					prevHash: null,
					sign: (bytes) => signFederationBytes(bytes, privateKey),
				});
			} catch (error) {
				this.deps.logger.warn(
					{peer: target.instanceId, eventId: row.event_id, error},
					'Dropping invalid federation outbox row',
				);
				await this.deps.repository.delete(target.instanceId, row.event_id);
				federationOutboxTotal.inc('result="invalid_dropped"');
				continue;
			}
			let status: number;
			try {
				status = (await transport.send(target, event)).status;
			} catch (error) {
				await this.recordRetry(target, row, error);
				return;
			}
			if (isSuccessStatus(status)) {
				await this.deps.repository.delete(target.instanceId, row.event_id);
				federationOutboxTotal.inc('result="delivered"');
				continue;
			}
			if (isRetryableStatus(status)) {
				await this.recordRetry(target, row, new Error(`Federation target returned ${status}`));
				return;
			}
			this.deps.logger.warn(
				{peer: target.instanceId, eventId: row.event_id, status},
				'Dropping federation event rejected by peer',
			);
			await this.deps.repository.delete(target.instanceId, row.event_id);
			federationOutboxTotal.inc('result="rejected_dropped"');
		}
	}

	private async recordRetry(target: FederationDeliveryTarget, row: FederationOutboxRow, error: unknown): Promise<void> {
		const attempts = row.attempts + 1;
		const now = this.now();
		const message = error instanceof Error ? error.message : String(error);
		if (this.isExpired(row, now)) {
			this.deps.logger.warn(
				{peer: target.instanceId, eventId: row.event_id, attempts, createdAt: row.created_at, error: message},
				'Dropping federation event after retention window',
			);
			await this.deps.repository.delete(target.instanceId, row.event_id);
			federationOutboxTotal.inc('result="expired"');
			return;
		}
		federationOutboxTotal.inc('result="retry"');
		const delayMs = this.retryDelayMs(attempts);
		await this.deps.repository.markAttempt({
			targetInstanceId: target.instanceId,
			eventId: row.event_id,
			attempts,
			nextAttemptAt: new Date(now.getTime() + delayMs),
			lastAttemptAt: now,
			lastError: message,
		});
	}

	private isExpired(row: FederationOutboxRow, now: Date): boolean {
		return now.getTime() >= row.created_at.getTime() + this.deps.config.retentionMs;
	}

	private retryDelayMs(attempts: number): number {
		const exponential = Math.min(
			this.deps.config.retryMaxMs,
			this.deps.config.retryBaseMs * 2 ** Math.max(0, attempts - 1),
		);
		const jitter = 0.8 + 0.4 * this.random();
		return Math.max(MIN_RETRY_DELAY_MS, Math.round(exponential * jitter));
	}

	private seqKey(): string {
		return `federation:seq:${this.deps.config.instanceId}`;
	}
}
