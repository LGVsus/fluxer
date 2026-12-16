// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
	RelayAckRow,
	RelayEventRow,
	RelayInstanceRow,
	RelayInstanceState,
} from '@app/api/database/types/RelayTypes';
import {
	exportFederationPublicKey,
	type FederationKeyPair,
	generateFederationKeyPair,
	signFederationBytes,
} from '@app/api/federation/FederationCrypto';
import {createFederationEvent, type SignedFederationEvent} from '@app/api/federation/FederationEvent';
import {loadRelayConfig} from '@app/api/federation/relay/RelayConfig';
import type {IRelayRepository} from '@app/api/federation/relay/RelayRepository';
import {RelayService} from '@app/api/federation/relay/RelayService';
import {describe, expect, it} from 'vitest';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const ORIGIN_A = 'chat-a.example.org';
const ORIGIN_B = 'chat-b.example.org';
const ORIGIN_C = 'chat-c.example.org';
const KEY_A = generateFederationKeyPair();
const KEY_B = generateFederationKeyPair();
const KEY_C = generateFederationKeyPair();
const ORIGINS: Record<string, {key: FederationKeyPair; keyId: string}> = {
	[ORIGIN_A]: {key: KEY_A, keyId: 'key-a'},
	[ORIGIN_B]: {key: KEY_B, keyId: 'key-b'},
	[ORIGIN_C]: {key: KEY_C, keyId: 'key-c'},
};
const INSTANCES = JSON.stringify(
	[ORIGIN_A, ORIGIN_B, ORIGIN_C].map((origin) => ({
		instance_id: origin,
		public_key: exportFederationPublicKey(ORIGINS[origin]!.key.publicKey).base64Url,
	})),
);

function makeConfig(overrides: Record<string, string> = {}) {
	return loadRelayConfig({
		FLUXER_RELAY_ENABLED: 'true',
		FLUXER_RELAY_INSTANCES: INSTANCES,
		...overrides,
	});
}

function buildEvent(
	origin: string,
	seq: number,
	options: {eventId?: string; occurredAt?: Date; content?: string} = {},
): SignedFederationEvent {
	return createFederationEvent({
		eventId: options.eventId ?? `RELAY_${origin.split('.')[0]}_${seq}`,
		origin,
		seq,
		type: 'message.create',
		occurredAt: options.occurredAt ?? NOW,
		payload: {
			message: {
				origin,
				id: String(1000 + seq),
				content: options.content ?? `message ${seq}`,
			},
		},
		sign: (bytes) => signFederationBytes(bytes, ORIGINS[origin]!.key.privateKey),
	});
}

class MemoryRelayRepository implements IRelayRepository {
	private readonly events = new Map<string, Map<bigint, RelayEventRow>>();
	private readonly instances = new Map<string, RelayInstanceRow>();
	private readonly acks = new Map<string, Map<string, RelayAckRow>>();

	async getEvent(origin: string, seq: bigint): Promise<RelayEventRow | null> {
		return this.events.get(origin)?.get(seq) ?? null;
	}

	async insertEventIfAbsent(row: RelayEventRow): Promise<boolean> {
		let partition = this.events.get(row.origin);
		if (!partition) {
			partition = new Map();
			this.events.set(row.origin, partition);
		}
		if (partition.has(row.seq)) return false;
		partition.set(row.seq, {...row});
		return true;
	}

	async listEventsAfter(origin: string, afterSeq: bigint, limit: number): Promise<Array<RelayEventRow>> {
		const partition = this.events.get(origin);
		if (!partition) return [];
		return [...partition.values()]
			.filter((row) => row.seq > afterSeq)
			.sort((a, b) => {
				if (a.seq < b.seq) return -1;
				if (a.seq > b.seq) return 1;
				return 0;
			})
			.slice(0, limit)
			.map((row) => ({...row}));
	}

	async deleteEvent(origin: string, seq: bigint): Promise<void> {
		this.events.get(origin)?.delete(seq);
	}

	async getInstance(instanceId: string): Promise<RelayInstanceRow | null> {
		const row = this.instances.get(instanceId);
		return row ? {...row} : null;
	}

	async putInstanceState(
		instanceId: string,
		state: RelayInstanceState,
		lastSyncAt: Date | null,
		updatedAt: Date,
	): Promise<void> {
		this.instances.set(instanceId, {
			instance_id: instanceId,
			state,
			last_sync_at: lastSyncAt,
			updated_at: updatedAt,
		});
	}

	async getAck(origin: string, instanceId: string): Promise<RelayAckRow | null> {
		const row = this.acks.get(origin)?.get(instanceId);
		return row ? {...row} : null;
	}

	async listAcks(origin: string): Promise<Array<RelayAckRow>> {
		return [...(this.acks.get(origin)?.values() ?? [])].map((row) => ({...row}));
	}

	async putAck(origin: string, instanceId: string, lastAckedSeq: bigint, updatedAt: Date): Promise<void> {
		let partition = this.acks.get(origin);
		if (!partition) {
			partition = new Map();
			this.acks.set(origin, partition);
		}
		partition.set(instanceId, {
			origin,
			instance_id: instanceId,
			last_acked_seq: lastAckedSeq,
			updated_at: updatedAt,
		});
	}

	remainingSeqs(origin: string): Array<number> {
		const partition = this.events.get(origin);
		if (!partition) return [];
		return [...partition.keys()].sort((a, b) => Number(a - b)).map((seq) => Number(seq));
	}
}

function headersFor(origin: string) {
	return {origin, keyId: ORIGINS[origin]!.keyId};
}

describe('RelayService', () => {
	it('verifies and stores signed events idempotently, including old queued events', async () => {
		const repository = new MemoryRelayRepository();
		const service = new RelayService({config: makeConfig(), repository});
		const event = buildEvent(ORIGIN_A, 1);

		const first = await service.receive(event, headersFor(ORIGIN_A), NOW);
		expect(first).toEqual({ok: true, duplicate: false});

		const duplicate = await service.receive(event, headersFor(ORIGIN_A), NOW);
		expect(duplicate).toEqual({ok: true, duplicate: true});

		const conflict = await service.receive(
			buildEvent(ORIGIN_A, 1, {eventId: 'RELAY_CONFLICT', content: 'changed'}),
			headersFor(ORIGIN_A),
			NOW,
		);
		expect(conflict).toEqual({ok: false, reason: 'event_conflict', status: 409});

		const oldQueuedEvent = buildEvent(ORIGIN_A, 2, {
			occurredAt: new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000),
		});
		const oldResult = await service.receive(oldQueuedEvent, headersFor(ORIGIN_A), NOW);
		expect(oldResult).toEqual({ok: true, duplicate: false});
		expect(repository.remainingSeqs(ORIGIN_A)).toEqual([1, 2]);
	});

	it('rejects events from unknown origins and invalid signatures', async () => {
		const repository = new MemoryRelayRepository();
		const service = new RelayService({config: makeConfig(), repository});
		const event = buildEvent(ORIGIN_A, 1);

		const unknown = await service.receive(event, {origin: 'chat-z.example.org', keyId: 'key-z'}, NOW);
		expect(unknown).toEqual({ok: false, reason: 'unknown_origin', status: 403});

		const tampered = {...event, payload: {...event.payload, message: {origin: ORIGIN_A, id: '1', content: 'x'}}};
		const invalid = await service.receive(tampered, headersFor(ORIGIN_A), NOW);
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) expect(invalid.status).toBe(422);
	});

	it('requires resync before pull and expires synced instances after three days', async () => {
		const repository = new MemoryRelayRepository();
		const service = new RelayService({config: makeConfig(), repository});
		const event = buildEvent(ORIGIN_A, 1);
		await service.receive(event, headersFor(ORIGIN_A), NOW);

		const beforeResync = await service.pull(ORIGIN_B, {origin: ORIGIN_A, afterSeq: 0}, NOW);
		expect(beforeResync).toEqual({ok: false, reason: 'instance_desynced', status: 409});

		await service.resync(ORIGIN_B, {cursors: {}}, NOW);
		const pulled = await service.pull(ORIGIN_B, {origin: ORIGIN_A, afterSeq: 0}, NOW);
		expect(pulled.ok).toBe(true);
		if (pulled.ok) {
			expect(pulled.events).toHaveLength(1);
			expect(pulled.events[0]).toEqual(event);
			expect(pulled.nextSeq).toBe(1);
			expect(pulled.hasMore).toBe(false);
		}

		const afterTimeout = new Date(NOW.getTime() + 3 * 24 * 60 * 60 * 1000 + 1);
		const expired = await service.pull(ORIGIN_B, {origin: ORIGIN_A, afterSeq: 1}, afterTimeout);
		expect(expired).toEqual({ok: false, reason: 'instance_desynced', status: 409});
	});

	it('accepts desynced publications up to quota and delivers them to synced instances', async () => {
		const repository = new MemoryRelayRepository();
		const service = new RelayService({
			config: makeConfig({FLUXER_RELAY_PENDING_EVENT_QUOTA: '2'}),
			repository,
		});

		expect(await service.receive(buildEvent(ORIGIN_A, 1), headersFor(ORIGIN_A), NOW)).toEqual({
			ok: true,
			duplicate: false,
		});
		expect(await service.receive(buildEvent(ORIGIN_A, 2), headersFor(ORIGIN_A), NOW)).toEqual({
			ok: true,
			duplicate: false,
		});
		expect(await service.receive(buildEvent(ORIGIN_A, 3), headersFor(ORIGIN_A), NOW)).toEqual({
			ok: false,
			reason: 'origin_quota_exceeded',
			status: 429,
		});

		await service.resync(ORIGIN_B, {cursors: {}}, NOW);
		const pulled = await service.pull(ORIGIN_B, {origin: ORIGIN_A, afterSeq: 0}, NOW);
		expect(pulled.ok).toBe(true);
		if (pulled.ok) expect(pulled.events.map((event) => event.seq)).toEqual([1, 2]);

		await service.resync(ORIGIN_A, {cursors: {}}, NOW);
		expect(await service.receive(buildEvent(ORIGIN_A, 3), headersFor(ORIGIN_A), NOW)).toEqual({
			ok: true,
			duplicate: false,
		});
	});

	it('deletes events only when all synced peers have acknowledged or retention elapsed', async () => {
		const repository = new MemoryRelayRepository();
		const service = new RelayService({config: makeConfig(), repository});
		await service.receive(buildEvent(ORIGIN_A, 1), headersFor(ORIGIN_A), NOW);
		await service.receive(buildEvent(ORIGIN_A, 2), headersFor(ORIGIN_A), NOW);

		await service.resync(ORIGIN_B, {cursors: {}}, NOW);
		await service.resync(ORIGIN_C, {cursors: {}}, NOW);

		expect(await service.cleanup(NOW)).toEqual({deleted: 0, acked: 0, expired: 0});
		expect(repository.remainingSeqs(ORIGIN_A)).toEqual([1, 2]);

		expect(await service.ack(ORIGIN_B, {origin: ORIGIN_A, seq: 2}, NOW)).toEqual({ok: true, ackedSeq: 2});
		expect(await service.ack(ORIGIN_C, {origin: ORIGIN_A, seq: 1}, NOW)).toEqual({ok: true, ackedSeq: 1});
		expect(await service.cleanup(NOW)).toEqual({deleted: 1, acked: 1, expired: 0});
		expect(repository.remainingSeqs(ORIGIN_A)).toEqual([2]);

		expect(await service.ack(ORIGIN_C, {origin: ORIGIN_A, seq: 2}, NOW)).toEqual({ok: true, ackedSeq: 2});
		expect(await service.cleanup(NOW)).toEqual({deleted: 1, acked: 1, expired: 0});
		expect(repository.remainingSeqs(ORIGIN_A)).toEqual([]);
	});

	it('does not wait for desynced instances during cleanup', async () => {
		const repository = new MemoryRelayRepository();
		const service = new RelayService({config: makeConfig(), repository});
		await service.receive(buildEvent(ORIGIN_A, 1), headersFor(ORIGIN_A), NOW);
		await service.receive(buildEvent(ORIGIN_A, 2), headersFor(ORIGIN_A), NOW);

		await service.resync(ORIGIN_B, {cursors: {}}, NOW);
		await service.ack(ORIGIN_B, {origin: ORIGIN_A, seq: 2}, NOW);
		expect(await service.getInstanceState(ORIGIN_C, NOW)).toBe('desynced');

		expect(await service.cleanup(NOW)).toEqual({deleted: 2, acked: 2, expired: 0});
		expect(repository.remainingSeqs(ORIGIN_A)).toEqual([]);
	});

	it('cleans up events after retention even without acknowledgements', async () => {
		const repository = new MemoryRelayRepository();
		const service = new RelayService({
			config: makeConfig({FLUXER_RELAY_RETENTION_MS: '60000'}),
			repository,
		});
		await service.receive(buildEvent(ORIGIN_A, 1), headersFor(ORIGIN_A), NOW);
		await service.receive(buildEvent(ORIGIN_A, 2), headersFor(ORIGIN_A), NOW);

		const afterRetention = new Date(NOW.getTime() + 60_001);
		expect(await service.cleanup(afterRetention)).toEqual({deleted: 2, acked: 0, expired: 2});
		expect(repository.remainingSeqs(ORIGIN_A)).toEqual([]);
	});

	it('resync sets ack cursors and returns an instance to synced', async () => {
		const repository = new MemoryRelayRepository();
		const service = new RelayService({config: makeConfig(), repository});
		await repository.putInstanceState(ORIGIN_B, 'desynced', NOW, NOW);

		const result = await service.resync(ORIGIN_B, {cursors: {[ORIGIN_A]: 7}}, NOW);
		expect(result).toEqual({ok: true, state: 'synced', lastSyncAt: NOW});
		expect(await service.getInstanceState(ORIGIN_B, NOW)).toBe('synced');
		expect(await repository.getAck(ORIGIN_A, ORIGIN_B)).toMatchObject({last_acked_seq: 7n});
	});
});
