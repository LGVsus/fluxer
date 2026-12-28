// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createChannelID} from '@app/api/BrandedTypes';
import type {MeshDeviceRow} from '@app/api/database/types/MeshDeviceTypes';
import type {MeshInboxMessageRow} from '@app/api/database/types/MeshInboxTypes';
import type {IMeshDeviceRepository} from '@app/api/federation/relay/MeshDeviceRepository';
import type {
	MeshMessageJobPublisher,
	MeshPushMessageJob,
} from '@app/api/federation/relay/MeshInboxPushPublisher';
import type {IMeshInboxRepository} from '@app/api/federation/relay/MeshInboxRepository';
import {
	type MeshInboxLogger,
	parseMeshInboxTargetDevices,
} from '@app/api/federation/relay/MeshInboxService';
import type {MeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

const MESH_CHANNEL_SPACE_PREFIX = 'sp_channel_';
const MESH_CHANNEL_SPACE_PATTERN = /^\d{16,20}$/;
const MAX_UINT64 = 18446744073709551615n;
const PUSH_CLAIM_LEASE_SECONDS = 180;
const DEFAULT_PUSH_TITLE = 'New mesh message';
const DEFAULT_PUSH_BODY = 'Open Fluxer to view this encrypted message.';

export interface MeshInboxPushChannel {
	readonly id: ChannelID;
	readonly guildId: bigint | null;
}

export interface MeshInboxPushServiceDeps {
	config: MeshRelayConfig;
	repository: IMeshInboxRepository;
	deviceRepository: Pick<IMeshDeviceRepository, 'getDevice'>;
	channelRepository: {
		channelData: {
			findUnique(channelId: ChannelID): Promise<MeshInboxPushChannel | null>;
		};
	};
	kv: Pick<IKVProvider, 'setnx' | 'setex' | 'del'>;
	publisher: MeshMessageJobPublisher;
	listKnownNodeIds(): Promise<Array<string>>;
	iconUrl: string;
	title?: string;
	body?: string;
	logger?: MeshInboxLogger;
	now?: () => Date;
}

export interface MeshInboxPushSweepResult {
	scanned: number;
	notified: number;
	recipients: number;
	skipped: number;
	failed: number;
}

type ProcessOutcome =
	| {status: 'notified'; recipients: number}
	| {status: 'settled'}
	| {status: 'retry'; reason: string}
	| {status: 'rejected'; reason: string};

function emptySweepResult(): MeshInboxPushSweepResult {
	return {scanned: 0, notified: 0, recipients: 0, skipped: 0, failed: 0};
}

function parseChannelIdFromSpaceId(spaceId: string): ChannelID | null {
	if (!spaceId.startsWith(MESH_CHANNEL_SPACE_PREFIX)) return null;
	const raw = spaceId.substring(MESH_CHANNEL_SPACE_PREFIX.length);
	if (!MESH_CHANNEL_SPACE_PATTERN.test(raw)) return null;
	let value: bigint;
	try {
		value = BigInt(raw);
	} catch {
		return null;
	}
	if (value <= 0n || value > MAX_UINT64) return null;
	return createChannelID(value);
}

function pushClaimKey(message: MeshInboxMessageRow): string {
	return `mesh_relay:inbox_push:${message.sender_node_id}:${message.message_id}`;
}

export class MeshInboxPushService {
	private readonly now: () => Date;
	private readonly title: string;
	private readonly body: string;
	private readonly iconUrl: string;

	constructor(private readonly deps: MeshInboxPushServiceDeps) {
		this.now = deps.now ?? (() => new Date());
		this.title = deps.title ?? DEFAULT_PUSH_TITLE;
		this.body = deps.body ?? DEFAULT_PUSH_BODY;
		this.iconUrl = deps.iconUrl.trim();
		if (this.iconUrl.length === 0) {
			throw new Error('Mesh inbox push requires a non-empty icon URL');
		}
	}

	async sweep(now: Date = this.now()): Promise<MeshInboxPushSweepResult> {
		const result = emptySweepResult();
		if (!this.deps.config.enabled || !this.deps.config.pushEnabled) return result;

		const scanLimit = Math.max(this.deps.config.pendingEventQuota + this.deps.config.cleanupBatchSize, 1_000);
		const deviceCache = new Map<string, Promise<MeshDeviceRow | null>>();
		const loadDevice = (nodeId: string): Promise<MeshDeviceRow | null> => {
			let pending = deviceCache.get(nodeId);
			if (!pending) {
				pending = this.deps.deviceRepository.getDevice(nodeId);
				deviceCache.set(nodeId, pending);
			}
			return pending;
		};

		const senders = await this.deps.listKnownNodeIds();
		for (const sender of senders) {
			const rows = await this.deps.repository.listMessages(sender, scanLimit);
			for (const row of rows) {
				result.scanned++;
				if (row.created_at.getTime() + this.deps.config.pushDelayMs > now.getTime()) {
					result.skipped++;
					continue;
				}
				if (row.expires_at.getTime() <= now.getTime()) {
					result.skipped++;
					continue;
				}

				const remainingSeconds = Math.max(1, Math.ceil((row.expires_at.getTime() - now.getTime()) / 1000));
				const claimSeconds = Math.min(remainingSeconds, PUSH_CLAIM_LEASE_SECONDS);
				const claimKey = pushClaimKey(row);
				const claimed = await this.deps.kv.setnx(claimKey, 'claimed', claimSeconds);
				if (!claimed) {
					result.skipped++;
					continue;
				}

				try {
					const outcome = await this.processMessage(row, loadDevice);
					if (outcome.status === 'notified') {
						await this.deps.kv.setex(claimKey, remainingSeconds, 'done');
						result.notified++;
						result.recipients += outcome.recipients;
						this.deps.logger?.debug(
							{
								senderNodeId: row.sender_node_id,
								messageId: row.message_id,
								recipients: outcome.recipients,
							},
							'Queued mesh inbox fallback push',
						);
						continue;
					}
					if (outcome.status === 'settled') {
						await this.deps.kv.setex(claimKey, remainingSeconds, 'done');
						result.skipped++;
						continue;
					}
					if (outcome.status === 'rejected') {
						await this.deps.kv.setex(claimKey, remainingSeconds, 'rejected');
						result.failed++;
						this.deps.logger?.warn(
							{
								senderNodeId: row.sender_node_id,
								messageId: row.message_id,
								reason: outcome.reason,
							},
							'Mesh inbox fallback push was rejected',
						);
						continue;
					}
					await this.releaseClaim(claimKey);
					result.failed++;
					this.deps.logger?.debug(
						{
							senderNodeId: row.sender_node_id,
							messageId: row.message_id,
							reason: outcome.reason,
						},
						'Mesh inbox fallback push will be retried',
					);
				} catch (error) {
					await this.releaseClaim(claimKey);
					result.failed++;
					this.deps.logger?.warn(
						{
							err: error,
							senderNodeId: row.sender_node_id,
							messageId: row.message_id,
						},
						'Failed to process mesh inbox fallback push',
					);
				}
			}
		}
		if (result.failed > 0) {
			this.deps.logger?.warn(
				{failed: result.failed, scanned: result.scanned},
				'Mesh inbox fallback push sweep completed with failures',
			);
		}
		return result;
	}

	private async processMessage(
		row: MeshInboxMessageRow,
		loadDevice: (nodeId: string) => Promise<MeshDeviceRow | null>,
	): Promise<ProcessOutcome> {
		const channelId = parseChannelIdFromSpaceId(row.space_id);
		if (channelId === null) return {status: 'settled'};
		const channel = await this.deps.channelRepository.channelData.findUnique(channelId);
		if (!channel) return {status: 'settled'};

		const targets = parseMeshInboxTargetDevices(row);
		if (!targets) return {status: 'settled'};
		const ackRows = await this.deps.repository.listAcks(row.message_id, targets.length + 1);
		const ackedNodeIds = new Set(ackRows.map((ack) => ack.target_node_id));
		const devices = new Map<string, MeshDeviceRow | null>();
		await Promise.all(
			targets.map(async (nodeId) => {
				devices.set(nodeId, await loadDevice(nodeId));
			}),
		);

		const ackedUserIds = new Set<string>();
		for (const nodeId of ackedNodeIds) {
			const device = devices.get(nodeId) ?? (await loadDevice(nodeId));
			if (device) ackedUserIds.add(device.user_id.toString());
		}

		const recipients = new Set<string>();
		for (const nodeId of targets) {
			if (nodeId === row.sender_node_id || ackedNodeIds.has(nodeId)) continue;
			const device = devices.get(nodeId);
			if (!device || device.status !== 'active') continue;
			const userId = device.user_id.toString();
			if (ackedUserIds.has(userId)) continue;
			recipients.add(userId);
		}
		if (recipients.size === 0) return {status: 'settled'};

		const channelIdText = channel.id.toString();
		const guildId = channel.guildId === null ? '0' : channel.guildId.toString();
		const url =
			channel.guildId === null
				? `/channels/@me/${channelIdText}/${row.message_id}`
				: `/channels/${guildId}/${channelIdText}/${row.message_id}`;
		const job: MeshPushMessageJob = {
			v: 1,
			guild_id: guildId,
			channel_id: channelIdText,
			message_id: row.message_id,
			notification: {
				title: this.title,
				body: this.body,
				icon: this.iconUrl,
				tag: `channel:${channelIdText}:${row.message_id}`,
				notification_tag: `channel:${channelIdText}`,
				url,
			},
			user_ids: [...recipients].sort(),
		};
		const published = await this.deps.publisher.publishMessage(job);
		if (published.ok) return {status: 'notified', recipients: job.user_ids.length};
		return {
			status: published.retryable ? 'retry' : 'rejected',
			reason: published.reason,
		};
	}

	private async releaseClaim(claimKey: string): Promise<void> {
		try {
			await this.deps.kv.del(claimKey);
		} catch (error) {
			this.deps.logger?.warn({err: error, claimKey}, 'Failed to release mesh inbox push claim');
		}
	}
}
