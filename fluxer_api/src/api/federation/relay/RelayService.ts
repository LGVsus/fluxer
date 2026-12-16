// SPDX-License-Identifier: AGPL-3.0-or-later

import type {RelayEventRow, RelayInstanceState} from '@app/api/database/types/RelayTypes';
import {type SignedFederationEvent, verifyFederationEvent} from '@app/api/federation/FederationEvent';
import type {RelayConfig} from '@app/api/federation/relay/RelayConfig';
import {relayEventsTotal} from '@app/api/federation/relay/RelayMetrics';
import type {IRelayRepository} from '@app/api/federation/relay/RelayRepository';

const INITIAL_SEQ = -1n;
const MAX_KEY_ID_LENGTH = 128;
const MAX_RELAY_SEQ = BigInt(Number.MAX_SAFE_INTEGER);

export interface RelayLogger {
	debug(obj: unknown, message?: string): void;
	warn(obj: unknown, message?: string): void;
}

export interface RelayServiceDeps {
	config: RelayConfig;
	repository: IRelayRepository;
	logger?: RelayLogger;
	now?: () => Date;
}

export interface RelayIncomingHeaders {
	keyId: string;
	origin: string;
}

export type RelayReceiveResult = {ok: true; duplicate: boolean} | {ok: false; reason: string; status: number};

export interface RelayPullRequest {
	origin: string;
	afterSeq: number;
	limit?: number;
}

export type RelayPullResult =
	| {ok: true; events: Array<SignedFederationEvent>; nextSeq: number; hasMore: boolean}
	| {ok: false; reason: string; status: number};

export type RelayAckResult = {ok: true; ackedSeq: number} | {ok: false; reason: string; status: number};

export type RelayResyncResult =
	| {ok: true; state: 'synced'; lastSyncAt: Date}
	| {ok: false; reason: string; status: number};

export interface RelayCleanupResult {
	deleted: number;
	acked: number;
	expired: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function failed(status: number, reason: string): {ok: false; reason: string; status: number} {
	return {ok: false, reason, status};
}

export class RelayService {
	private readonly logger: RelayLogger | undefined;
	private readonly now: () => Date;

	constructor(private readonly deps: RelayServiceDeps) {
		this.logger = deps.logger;
		this.now = deps.now ?? (() => new Date());
	}

	private get config(): RelayConfig {
		return this.deps.config;
	}

	private get repository(): IRelayRepository {
		return this.deps.repository;
	}

	async getInstanceState(instanceId: string, now: Date = this.now()): Promise<RelayInstanceState> {
		const row = await this.repository.getInstance(instanceId);
		if (!row) return 'desynced';
		if (row.state === 'desynced') return 'desynced';
		if (row.last_sync_at === null) {
			await this.repository.putInstanceState(instanceId, 'desynced', null, now);
			return 'desynced';
		}
		const ageMs = now.getTime() - row.last_sync_at.getTime();
		if (ageMs < 0) {
			return 'synced';
		}
		if (ageMs > this.config.syncTimeoutMs) {
			await this.repository.putInstanceState(instanceId, 'desynced', row.last_sync_at, now);
			return 'desynced';
		}
		return 'synced';
	}

	private async touchSynced(instanceId: string, now: Date): Promise<void> {
		await this.repository.putInstanceState(instanceId, 'synced', now, now);
	}

	async receive(event: unknown, headers: RelayIncomingHeaders, now: Date = this.now()): Promise<RelayReceiveResult> {
		if (!this.config.enabled) return failed(404, 'relay_disabled');
		const participant = this.config.participantById.get(headers.origin);
		if (!participant) {
			relayEventsTotal.inc('result="unknown_origin"');
			return failed(403, 'unknown_origin');
		}
		if (headers.keyId.length === 0 || headers.keyId.length > MAX_KEY_ID_LENGTH) {
			relayEventsTotal.inc('result="missing_key_id"');
			return failed(400, 'missing_key_id');
		}
		const verification = verifyFederationEvent(event, {
			publicKey: participant.publicKey,
			maxClockSkewMs: Number.MAX_SAFE_INTEGER,
		});
		if (!verification.ok) {
			relayEventsTotal.inc('result="invalid_event"');
			return failed(422, verification.reason);
		}
		const signedEvent = verification.event;
		if (signedEvent.origin !== participant.instanceId) {
			relayEventsTotal.inc('result="origin_mismatch"');
			return failed(422, 'origin_mismatch');
		}
		const payload = JSON.stringify(signedEvent.payload);
		const payloadBytes = Buffer.byteLength(payload, 'utf8');
		if (payloadBytes > this.config.maxEventBytes) {
			relayEventsTotal.inc('result="payload_too_large"');
			return failed(413, 'payload_too_large');
		}
		const seq = BigInt(signedEvent.seq);
		const existing = await this.repository.getEvent(signedEvent.origin, seq);
		if (existing) {
			if (existing.event_id === signedEvent.event_id && existing.payload_hash === signedEvent.payload_hash) {
				relayEventsTotal.inc('result="duplicate"');
				return {ok: true, duplicate: true};
			}
			relayEventsTotal.inc('result="conflict"');
			return failed(409, 'event_conflict');
		}
		const state = await this.getInstanceState(signedEvent.origin, now);
		if (state === 'desynced') {
			const pending = await this.repository.listEventsAfter(
				signedEvent.origin,
				INITIAL_SEQ,
				this.config.pendingEventQuota,
			);
			const pendingBytes = pending.reduce((sum, row) => sum + Buffer.byteLength(row.payload, 'utf8'), 0);
			if (
				pending.length >= this.config.pendingEventQuota ||
				pendingBytes + payloadBytes > this.config.pendingBytesQuota
			) {
				relayEventsTotal.inc('result="quota_exceeded"');
				return failed(429, 'origin_quota_exceeded');
			}
		}
		const row: RelayEventRow = {
			origin: signedEvent.origin,
			seq,
			event_id: signedEvent.event_id,
			type: signedEvent.type,
			payload,
			payload_hash: signedEvent.payload_hash,
			prev_hash: signedEvent.prev_hash,
			signature: signedEvent.signature,
			key_id: headers.keyId,
			occurred_at: signedEvent.occurred_at,
			received_at: now,
		};
		const inserted = await this.repository.insertEventIfAbsent(row);
		if (!inserted) {
			const raced = await this.repository.getEvent(signedEvent.origin, seq);
			if (raced?.event_id === signedEvent.event_id && raced.payload_hash === signedEvent.payload_hash) {
				relayEventsTotal.inc('result="duplicate"');
				return {ok: true, duplicate: true};
			}
			relayEventsTotal.inc('result="conflict"');
			return failed(409, 'event_conflict');
		}
		relayEventsTotal.inc('result="accepted"');
		this.logger?.debug(
			{origin: signedEvent.origin, seq: signedEvent.seq, eventId: signedEvent.event_id},
			'Relay stored federation event',
		);
		return {ok: true, duplicate: false};
	}

	async pull(instanceId: string, request: RelayPullRequest, now: Date = this.now()): Promise<RelayPullResult> {
		if (!this.config.enabled) return failed(404, 'relay_disabled');
		if (!this.config.participantById.has(instanceId)) return failed(403, 'unknown_instance');
		if (!this.config.participantById.has(request.origin)) return failed(400, 'unknown_origin');
		if (!isNonNegativeSafeInteger(request.afterSeq)) return failed(400, 'invalid_cursor');
		if ((await this.getInstanceState(instanceId, now)) !== 'synced') {
			return failed(409, 'instance_desynced');
		}
		const limit = Math.min(
			typeof request.limit === 'number' && Number.isSafeInteger(request.limit) && request.limit > 0
				? request.limit
				: this.config.pullLimit,
			this.config.pullLimit,
		);
		const rows = await this.repository.listEventsAfter(request.origin, BigInt(request.afterSeq), limit + 1);
		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const events: Array<SignedFederationEvent> = [];
		for (const row of page) {
			const seq = Number(row.seq);
			if (!Number.isSafeInteger(seq) || seq < 0) {
				throw new Error('Relay event seq is outside the safe integer range');
			}
			let payload: Record<string, unknown>;
			try {
				const parsed = JSON.parse(row.payload) as unknown;
				if (!isRecord(parsed)) throw new Error('payload must be an object');
				payload = parsed;
			} catch (error) {
				this.logger?.warn({err: error, origin: row.origin, seq}, 'Relay event payload is invalid JSON');
				throw error;
			}
			events.push({
				v: 1,
				event_id: row.event_id,
				origin: row.origin,
				seq,
				type: row.type as SignedFederationEvent['type'],
				occurred_at: row.occurred_at,
				payload: payload as SignedFederationEvent['payload'],
				payload_hash: row.payload_hash,
				prev_hash: row.prev_hash,
				signature: row.signature,
			});
		}
		await this.touchSynced(instanceId, now);
		return {
			ok: true,
			events,
			nextSeq: events.length > 0 ? events[events.length - 1]!.seq : request.afterSeq,
			hasMore,
		};
	}

	async ack(
		instanceId: string,
		request: {origin: string; seq: number},
		now: Date = this.now(),
	): Promise<RelayAckResult> {
		if (!this.config.enabled) return failed(404, 'relay_disabled');
		if (!this.config.participantById.has(instanceId)) return failed(403, 'unknown_instance');
		if (!this.config.participantById.has(request.origin)) return failed(400, 'unknown_origin');
		if (!isNonNegativeSafeInteger(request.seq)) return failed(400, 'invalid_cursor');
		if ((await this.getInstanceState(instanceId, now)) !== 'synced') {
			return failed(409, 'instance_desynced');
		}
		const seq = BigInt(request.seq);
		const existing = await this.repository.getAck(request.origin, instanceId);
		let ackedSeq = seq;
		if (existing) {
			if (existing.last_acked_seq > seq) ackedSeq = existing.last_acked_seq;
		}
		if (!existing || ackedSeq !== existing.last_acked_seq) {
			await this.repository.putAck(request.origin, instanceId, ackedSeq, now);
		}
		await this.touchSynced(instanceId, now);
		return {ok: true, ackedSeq: Number(ackedSeq)};
	}

	async resync(
		instanceId: string,
		request: {cursors: Record<string, number>},
		now: Date = this.now(),
	): Promise<RelayResyncResult> {
		if (!this.config.enabled) return failed(404, 'relay_disabled');
		if (!this.config.participantById.has(instanceId)) return failed(403, 'unknown_instance');
		if (!isRecord(request.cursors)) return failed(400, 'invalid_cursors');
		const entries: Array<{origin: string; seq: number}> = [];
		for (const [origin, seq] of Object.entries(request.cursors)) {
			if (!this.config.participantById.has(origin)) return failed(400, 'unknown_origin');
			if (!isNonNegativeSafeInteger(seq)) return failed(400, 'invalid_cursor');
			entries.push({origin, seq});
		}
		for (const entry of entries) {
			const seq = BigInt(entry.seq);
			if (seq > MAX_RELAY_SEQ) return failed(400, 'invalid_cursor');
			await this.repository.putAck(entry.origin, instanceId, seq, now);
		}
		await this.repository.putInstanceState(instanceId, 'synced', now, now);
		return {ok: true, state: 'synced', lastSyncAt: now};
	}

	async cleanup(now: Date = this.now()): Promise<RelayCleanupResult> {
		if (!this.config.enabled) return {deleted: 0, acked: 0, expired: 0};
		const retentionCutoffMs = now.getTime() - this.config.retentionMs;
		let deleted = 0;
		let acked = 0;
		let expired = 0;
		for (const originParticipant of this.config.participants) {
			const origin = originParticipant.instanceId;
			const ackRows = await this.repository.listAcks(origin);
			const ackByInstance = new Map(ackRows.map((row) => [row.instance_id, row.last_acked_seq]));
			const requiredAckInstances: Array<string> = [];
			for (const participant of this.config.participants) {
				if (participant.instanceId === origin) continue;
				if ((await this.getInstanceState(participant.instanceId, now)) === 'synced') {
					requiredAckInstances.push(participant.instanceId);
				}
			}
			let ackFloor: bigint | null = null;
			if (requiredAckInstances.length > 0) {
				ackFloor = requiredAckInstances
					.map((instanceId) => ackByInstance.get(instanceId) ?? INITIAL_SEQ)
					.reduce((min, seq) => {
						if (seq < min) return seq;
						return min;
					});
			}
			let cursor = INITIAL_SEQ;
			while (true) {
				const rows = await this.repository.listEventsAfter(origin, cursor, this.config.cleanupBatchSize);
				if (rows.length === 0) break;
				for (const row of rows) {
					const ackEligible = ackFloor !== null && row.seq <= ackFloor;
					const expiryEligible = row.received_at.getTime() <= retentionCutoffMs;
					if (!ackEligible && !expiryEligible) continue;
					await this.repository.deleteEvent(origin, row.seq);
					deleted++;
					if (expiryEligible) {
						expired++;
						relayEventsTotal.inc('result="expired"');
					} else {
						acked++;
						relayEventsTotal.inc('result="acked"');
					}
				}
				cursor = rows[rows.length - 1]!.seq;
				if (rows.length < this.config.cleanupBatchSize) break;
			}
		}
		return {deleted, acked, expired};
	}
}
