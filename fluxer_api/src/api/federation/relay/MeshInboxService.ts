// SPDX-License-Identifier: AGPL-3.0-or-later

import {canonicalizeJson} from '@app/api/federation/FederationEvent';
import {sha256Tagged} from '@app/api/federation/FederationCrypto';
import {isValidMeshNodeId} from '@app/api/federation/mesh/MeshCrypto';
import {isValidMeshSpaceId} from '@app/api/federation/mesh/MeshEvent';
import type {MeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import type {IMeshInboxRepository} from '@app/api/federation/relay/MeshInboxRepository';
import type {
	MeshInboxMessageRow,
	MeshInboxTargetRow,
} from '@app/api/database/types/MeshInboxTypes';

export const MESH_INBOX_MAX_TARGETS = 256;
export const MESH_INBOX_DEFAULT_PULL_LIMIT = 100;
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface MeshInboxLogger {
	debug(obj: unknown, message?: string): void;
	warn(obj: unknown, message?: string): void;
}

export interface MeshInboxServiceDeps {
	config: MeshRelayConfig;
	repository: IMeshInboxRepository;
	isActiveNode(nodeId: string): Promise<boolean>;
	listKnownNodeIds(): Promise<Array<string>>;
	logger?: MeshInboxLogger;
	now?: () => Date;
}

export interface MeshInboxEntry {
	message_id: string;
	sender_node_id: string;
	space_id: string;
	envelope: string;
	expires_at: string;
	target_count: number;
}

export type MeshInboxFailure = {ok: false; reason: string; status: number};

export type MeshInboxEnqueueResult =
	| {ok: true; duplicate: boolean; targetCount: number; expiresAt: Date}
	| MeshInboxFailure;

export type MeshInboxPullResult =
	| {ok: true; entries: Array<MeshInboxEntry>; hasMore: boolean}
	| MeshInboxFailure;

export type MeshInboxAckResult =
	| {ok: true; remaining: number; deleted: boolean}
	| MeshInboxFailure;

export interface MeshInboxCleanupResult {
	expired: number;
}

function failed(status: number, reason: string): MeshInboxFailure {
	return {ok: false, reason, status};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseMeshInboxTargetDevices(row: MeshInboxMessageRow): Array<string> | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.target_devices) as unknown;
	} catch {
		return null;
	}
	if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MESH_INBOX_MAX_TARGETS) return null;
	const targets: Array<string> = [];
	for (const target of parsed) {
		if (typeof target !== 'string' || !isValidMeshNodeId(target)) return null;
		if (!targets.includes(target)) targets.push(target);
	}
	return targets.length === parsed.length ? targets : null;
}

function parseEnqueueInput(
	value: unknown,
): {ok: true; messageId: string; spaceId: string; targetDevices: Array<string>; envelope: string} | MeshInboxFailure {
	if (!isRecord(value)) return failed(400, 'invalid_request');
	if (typeof value.message_id !== 'string' || !MESSAGE_ID_PATTERN.test(value.message_id)) {
		return failed(400, 'invalid_message_id');
	}
	if (typeof value.space_id !== 'string' || !isValidMeshSpaceId(value.space_id)) {
		return failed(400, 'invalid_space_id');
	}
	if (typeof value.envelope !== 'string' || value.envelope.length === 0) {
		return failed(400, 'invalid_envelope');
	}
	if (!Array.isArray(value.target_devices)) return failed(400, 'invalid_target_devices');
	const targets: Array<string> = [];
	for (const target of value.target_devices) {
		if (typeof target !== 'string' || !isValidMeshNodeId(target)) return failed(400, 'invalid_target_devices');
		if (targets.includes(target)) return failed(400, 'duplicate_target_device');
		targets.push(target);
	}
	if (targets.length === 0) return failed(400, 'missing_target_devices');
	if (targets.length > MESH_INBOX_MAX_TARGETS) return failed(400, 'too_many_target_devices');
	targets.sort();
	return {
		ok: true,
		messageId: value.message_id,
		spaceId: value.space_id,
		targetDevices: targets,
		envelope: value.envelope,
	};
}

export class MeshInboxService {
	private readonly now: () => Date;

	constructor(private readonly deps: MeshInboxServiceDeps) {
		this.now = deps.now ?? (() => new Date());
	}

	private get config(): MeshRelayConfig {
		return this.deps.config;
	}

	private get repository(): IMeshInboxRepository {
		return this.deps.repository;
	}

	async enqueue(senderNodeId: string, input: unknown, now: Date = this.now()): Promise<MeshInboxEnqueueResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!(await this.deps.isActiveNode(senderNodeId))) return failed(403, 'node_revoked');
		const parsed = parseEnqueueInput(input);
		if (!parsed.ok) return parsed;
		const envelopeBytes = Buffer.byteLength(parsed.envelope, 'utf8');
		if (envelopeBytes > this.config.maxEventBytes) return failed(413, 'payload_too_large');
		for (const target of parsed.targetDevices) {
			if (!(await this.deps.isActiveNode(target))) return failed(422, 'unknown_target_device');
		}
		const targetDevicesJson = canonicalizeJson(parsed.targetDevices);
		const envelopeHash = sha256Tagged(parsed.envelope);
		const existing = await this.repository.getMessage(senderNodeId, parsed.messageId);
		if (existing) {
			if (existing.expires_at.getTime() > now.getTime()) {
				if (
					existing.envelope_hash === envelopeHash &&
					existing.space_id === parsed.spaceId &&
					existing.target_devices === targetDevicesJson
				) {
					return {
						ok: true,
						duplicate: true,
						targetCount: existing.target_count,
						expiresAt: existing.expires_at,
					};
				}
				return failed(409, 'message_conflict');
			}
			await this.deleteMessageCascade(existing);
		}

		const senderMessages = await this.repository.listMessages(
			senderNodeId,
			this.config.pendingEventQuota + this.config.cleanupBatchSize + 1,
		);
		let activeCount = 0;
		let activeBytes = 0;
		for (const row of senderMessages) {
			if (row.expires_at.getTime() <= now.getTime()) {
				await this.deleteMessageCascade(row);
				continue;
			}
			activeCount++;
			activeBytes += Buffer.byteLength(row.envelope, 'utf8');
		}
		if (activeCount >= this.config.pendingEventQuota) return failed(429, 'sender_quota_exceeded');
		if (activeBytes + envelopeBytes > this.config.pendingBytesQuota) {
			return failed(429, 'sender_bytes_quota_exceeded');
		}

		for (const target of parsed.targetDevices) {
			const targets = await this.repository.listTargets(target, this.config.pendingEventQuota + 1);
			let activeTargets = 0;
			for (const targetRow of targets) {
				if (targetRow.expires_at.getTime() <= now.getTime()) {
					await this.repository.deleteTarget(target, targetRow.message_id);
					continue;
				}
				activeTargets++;
			}
			if (activeTargets >= this.config.pendingEventQuota) return failed(429, 'recipient_quota_exceeded');
		}

		const expiresAt = new Date(now.getTime() + this.config.retentionMs);
		const row: MeshInboxMessageRow = {
			sender_node_id: senderNodeId,
			message_id: parsed.messageId,
			space_id: parsed.spaceId,
			target_devices: targetDevicesJson,
			target_count: parsed.targetDevices.length,
			envelope: parsed.envelope,
			envelope_hash: envelopeHash,
			created_at: now,
			expires_at: expiresAt,
		};
		const inserted = await this.repository.insertMessageIfAbsent(row);
		if (!inserted) {
			const raced = await this.repository.getMessage(senderNodeId, parsed.messageId);
			if (raced) {
				if (raced.expires_at.getTime() > now.getTime()) {
					if (raced.envelope_hash === envelopeHash && raced.target_devices === targetDevicesJson) {
						return {ok: true, duplicate: true, targetCount: raced.target_count, expiresAt: raced.expires_at};
					}
					return failed(409, 'message_conflict');
				}
				await this.deleteMessageCascade(raced);
			}
			return failed(409, 'message_conflict');
		}
		for (const target of parsed.targetDevices) {
			const targetRow: MeshInboxTargetRow = {
				target_node_id: target,
				message_id: parsed.messageId,
				sender_node_id: senderNodeId,
				space_id: parsed.spaceId,
				expires_at: expiresAt,
			};
			await this.repository.putTarget(targetRow);
		}
		this.deps.logger?.debug(
			{senderNodeId, messageId: parsed.messageId, targetCount: parsed.targetDevices.length},
			'Mesh inbox queued encrypted envelope',
		);
		return {ok: true, duplicate: false, targetCount: parsed.targetDevices.length, expiresAt};
	}

	async pull(nodeId: string, input: unknown, now: Date = this.now()): Promise<MeshInboxPullResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!(await this.deps.isActiveNode(nodeId))) return failed(403, 'node_revoked');
		let limit = MESH_INBOX_DEFAULT_PULL_LIMIT;
		if (isRecord(input) && input.limit !== undefined) {
			if (
				typeof input.limit !== 'number' ||
				!Number.isSafeInteger(input.limit) ||
				input.limit <= 0
			) {
				return failed(400, 'invalid_limit');
			}
			limit = Math.min(input.limit, this.config.pullLimit);
		}
		const targetRows = await this.repository.listTargets(nodeId, limit + 1);
		const entries: Array<MeshInboxEntry> = [];
		for (const targetRow of targetRows) {
			if (targetRow.expires_at.getTime() <= now.getTime()) {
				const expiredMessage = await this.repository.getMessage(targetRow.sender_node_id, targetRow.message_id);
				if (expiredMessage) {
					await this.deleteMessageCascade(expiredMessage);
				} else {
					await this.repository.deleteTarget(nodeId, targetRow.message_id);
				}
				continue;
			}
			const message = await this.repository.getMessage(targetRow.sender_node_id, targetRow.message_id);
			if (!message) {
				await this.repository.deleteTarget(nodeId, targetRow.message_id);
				continue;
			}
			if (message.expires_at.getTime() <= now.getTime()) {
				await this.deleteMessageCascade(message);
				continue;
			}
			const targets = parseMeshInboxTargetDevices(message);
			if (!targets || !targets.includes(nodeId)) {
				await this.deleteMessageCascade(message);
				continue;
			}
			if (await this.repository.getAck(message.message_id, nodeId)) {
				await this.repository.deleteTarget(nodeId, message.message_id);
				continue;
			}
			entries.push({
				message_id: message.message_id,
				sender_node_id: message.sender_node_id,
				space_id: message.space_id,
				envelope: message.envelope,
				expires_at: message.expires_at.toISOString(),
				target_count: message.target_count,
			});
		}
		const hasMore = entries.length > limit;
		return {ok: true, entries: hasMore ? entries.slice(0, limit) : entries, hasMore};
	}

	async ack(nodeId: string, input: unknown, now: Date = this.now()): Promise<MeshInboxAckResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!(await this.deps.isActiveNode(nodeId))) return failed(403, 'node_revoked');
		if (!isRecord(input)) return failed(400, 'invalid_request');
		if (typeof input.sender_node_id !== 'string' || !isValidMeshNodeId(input.sender_node_id)) {
			return failed(400, 'invalid_sender_node_id');
		}
		if (typeof input.message_id !== 'string' || !MESSAGE_ID_PATTERN.test(input.message_id)) {
			return failed(400, 'invalid_message_id');
		}
		const message = await this.repository.getMessage(input.sender_node_id, input.message_id);
		if (!message) return {ok: true, remaining: 0, deleted: true};
		const targets = parseMeshInboxTargetDevices(message);
		if (!targets) {
			await this.deleteMessageCascade(message);
			return {ok: true, remaining: 0, deleted: true};
		}
		if (!targets.includes(nodeId)) return failed(403, 'not_inbox_target');
		if (message.expires_at.getTime() <= now.getTime()) {
			await this.deleteMessageCascade(message);
			return {ok: true, remaining: 0, deleted: true};
		}
		await this.repository.putAck({message_id: message.message_id, target_node_id: nodeId, acked_at: now});
		await this.repository.deleteTarget(nodeId, message.message_id);
		const ackRows = await this.repository.listAcks(message.message_id, targets.length + 1);
		const acked = new Set(ackRows.map((ack) => ack.target_node_id));
		acked.add(nodeId);
		let remaining = 0;
		for (const target of targets) {
			if (acked.has(target)) continue;
			if (!(await this.deps.isActiveNode(target))) {
				await this.repository.deleteTarget(target, message.message_id);
				continue;
			}
			remaining++;
		}
		if (remaining === 0) {
			await this.deleteMessageCascade(message);
			return {ok: true, remaining: 0, deleted: true};
		}
		return {ok: true, remaining, deleted: false};
	}

	async cleanup(now: Date = this.now()): Promise<MeshInboxCleanupResult> {
		if (!this.config.enabled) return {expired: 0};
		let expired = 0;
		const senders = await this.deps.listKnownNodeIds();
		const scanLimit = Math.max(this.config.pendingEventQuota + this.config.cleanupBatchSize, 1_000);
		for (const sender of senders) {
			const rows = await this.repository.listMessages(sender, scanLimit);
			for (const row of rows) {
				if (row.expires_at.getTime() > now.getTime()) continue;
				await this.deleteMessageCascade(row);
				expired++;
			}
		}
		return {expired};
	}

	private async deleteMessageCascade(message: MeshInboxMessageRow): Promise<void> {
		const targets = parseMeshInboxTargetDevices(message) ?? [];
		for (const target of targets) {
			await this.repository.deleteTarget(target, message.message_id);
			await this.repository.deleteAck(message.message_id, target);
		}
		await this.repository.deleteMessage(message.sender_node_id, message.message_id);
	}
}
