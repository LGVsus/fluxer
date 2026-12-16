// SPDX-License-Identifier: AGPL-3.0-or-later

import type {FederationConfig} from '@app/api/federation/FederationConfig';
import {loadFederationConfig} from '@app/api/federation/FederationConfig';
import {
	exportFederationPrivateKey,
	exportFederationPublicKey,
	type FederationKeyPair,
	generateFederationKeyPair,
	signFederationBytes,
} from '@app/api/federation/FederationCrypto';
import {createFederationEvent, type SignedFederationEvent} from '@app/api/federation/FederationEvent';
import type {IRelaySyncCursor} from '@app/api/federation/relay/RelaySyncCursor';
import {RelaySyncService} from '@app/api/federation/relay/RelaySyncService';
import type {
	IRelaySyncTransport,
	RelayAckBody,
	RelayPullBody,
	RelayResyncBody,
	RelayTransportResponse,
} from '@app/api/federation/relay/RelaySyncTransport';
import {describe, expect, it} from 'vitest';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const ORIGIN_A = 'chat-a.example.org';
const ORIGIN_B = 'chat-b.example.org';
const KEY_A = generateFederationKeyPair();
const KEY_B = generateFederationKeyPair();

function buildConfig(overrides: Record<string, string> = {}): FederationConfig {
	return loadFederationConfig({
		FLUXER_FEDERATION_ENABLED: 'true',
		FLUXER_FEDERATION_INSTANCE_ID: ORIGIN_A,
		FLUXER_FEDERATION_KEY_ID: 'key-a',
		FLUXER_FEDERATION_PRIVATE_KEY: exportFederationPrivateKey(KEY_A.privateKey).base64Url,
		FLUXER_FEDERATION_PEERS: JSON.stringify([
			{
				instance_id: ORIGIN_B,
				base_url: 'https://chat-b.example.org',
				public_key: exportFederationPublicKey(KEY_B.publicKey).base64Url,
			},
		]),
		FLUXER_FEDERATION_GUILD_IDS: '100',
		FLUXER_FEDERATION_RELAY_URL: 'https://relay.example.org',
		FLUXER_FEDERATION_RELAY_SYNC_TIMEOUT_MS: '60000',
		...overrides,
	});
}

function buildEvent(origin: string, key: FederationKeyPair, seq: number): SignedFederationEvent {
	return createFederationEvent({
		eventId: `SYNC_${origin.split('.')[0]}_${seq}`,
		origin,
		seq,
		type: 'message.create',
		occurredAt: NOW,
		payload: {message: {origin, id: String(seq), content: `message ${seq}`}},
		sign: (bytes) => signFederationBytes(bytes, key.privateKey),
	});
}

class MemoryCursor implements IRelaySyncCursor {
	readonly seqs = new Map<string, number>();
	lastSyncAt: Date | null = null;

	async getLastSeq(origin: string): Promise<number | null> {
		return this.seqs.get(origin) ?? null;
	}

	async setLastSeq(origin: string, seq: number): Promise<void> {
		this.seqs.set(origin, seq);
	}

	async getLastSyncAt(): Promise<Date | null> {
		return this.lastSyncAt;
	}

	async setLastSyncAt(at: Date): Promise<void> {
		this.lastSyncAt = at;
	}
}

type PullHandler = (input: {origin: string; afterSeq: number}) => RelayTransportResponse<RelayPullBody>;

class FakeTransport implements IRelaySyncTransport {
	readonly pullRequests: Array<{origin: string; afterSeq: number}> = [];
	readonly ackRequests: Array<{origin: string; seq: number}> = [];
	readonly resyncRequests: Array<{cursors: Record<string, number>}> = [];
	pullHandler: PullHandler = (input) => ({
		status: 200,
		body: {ok: true, events: [], next_seq: input.afterSeq, has_more: false},
	});
	ackStatus = 200;
	resyncStatus = 200;

	async pull(input: {origin: string; afterSeq: number}) {
		this.pullRequests.push(input);
		return this.pullHandler(input);
	}

	async ack(input: {origin: string; seq: number}): Promise<RelayTransportResponse<RelayAckBody>> {
		this.ackRequests.push(input);
		return {status: this.ackStatus, body: {ok: this.ackStatus === 200, acked_seq: input.seq}};
	}

	async resync(input: {cursors: Record<string, number>}): Promise<RelayTransportResponse<RelayResyncBody>> {
		this.resyncRequests.push(input);
		return {
			status: this.resyncStatus,
			body: this.resyncStatus === 200 ? {ok: true, state: 'synced'} : {error: 'failed'},
		};
	}
}

class FakeIncoming {
	readonly received: Array<{
		event: unknown;
		headers: {keyId: string; origin: string};
		options?: {now?: Date; maxClockSkewMs?: number};
	}> = [];
	results: Array<{ok: boolean; reason?: string}> = [];

	async receive(
		event: unknown,
		headers: {keyId: string; origin: string},
		options?: {now?: Date; maxClockSkewMs?: number},
	): Promise<{ok: boolean; reason?: string}> {
		this.received.push({event, headers, options});
		return this.results.shift() ?? {ok: true};
	}
}

class FakeLogger {
	readonly warnings: Array<{obj: unknown; message?: string}> = [];

	info(): void {}

	warn(obj: unknown, message?: string): void {
		this.warnings.push({obj, message});
	}
}

function createService() {
	const config = buildConfig();
	const cursor = new MemoryCursor();
	const transport = new FakeTransport();
	const incoming = new FakeIncoming();
	const logger = new FakeLogger();
	const service = new RelaySyncService({
		config,
		cursor,
		transport,
		incoming,
		logger,
		now: () => NOW,
	});
	return {service, config, cursor, transport, incoming, logger};
}

describe('RelaySyncService', () => {
	it('resyncs from local cursors on first use, pulls and applies events, then ACKs them', async () => {
		const {service, cursor, transport, incoming} = createService();
		const event = buildEvent(ORIGIN_B, KEY_B, 1);
		transport.pullHandler = (input) => ({
			status: 200,
			body: {
				ok: true,
				events: input.afterSeq >= 1 ? [] : [event],
				next_seq: 1,
				has_more: false,
			},
		});

		await service.syncOnce();

		expect(transport.resyncRequests).toEqual([{cursors: {[ORIGIN_B]: 0}}]);
		expect(transport.pullRequests).toEqual([{origin: ORIGIN_B, afterSeq: 0}]);
		expect(incoming.received).toHaveLength(1);
		expect(incoming.received[0]!.event).toEqual(event);
		expect(incoming.received[0]!.headers).toEqual({keyId: 'relay', origin: ORIGIN_B});
		expect(incoming.received[0]!.options?.maxClockSkewMs).toBe(Number.MAX_SAFE_INTEGER);
		expect(transport.ackRequests).toEqual([{origin: ORIGIN_B, seq: 1}]);
		expect(cursor.seqs.get(ORIGIN_B)).toBe(1);
		expect(cursor.lastSyncAt).toEqual(NOW);
	});

	it('walks multiple pages and ACKs each page', async () => {
		const {service, cursor, transport, incoming} = createService();
		const first = buildEvent(ORIGIN_B, KEY_B, 1);
		const second = buildEvent(ORIGIN_B, KEY_B, 2);
		cursor.lastSyncAt = NOW;
		transport.pullHandler = (input) => {
			if (input.afterSeq === 0) {
				return {status: 200, body: {ok: true, events: [first], next_seq: 1, has_more: true}};
			}
			return {status: 200, body: {ok: true, events: [second], next_seq: 2, has_more: false}};
		};

		await service.syncOnce();

		expect(transport.resyncRequests).toHaveLength(0);
		expect(transport.pullRequests.map((request) => request.afterSeq)).toEqual([0, 1]);
		expect(incoming.received.map((entry) => (entry.event as SignedFederationEvent).seq)).toEqual([1, 2]);
		expect(transport.ackRequests).toEqual([
			{origin: ORIGIN_B, seq: 1},
			{origin: ORIGIN_B, seq: 2},
		]);
		expect(cursor.seqs.get(ORIGIN_B)).toBe(2);
	});

	it('auto-resyncs a recently synced instance when the relay reports it desynced', async () => {
		const {service, cursor, transport} = createService();
		const event = buildEvent(ORIGIN_B, KEY_B, 4);
		cursor.lastSyncAt = NOW;
		cursor.seqs.set(ORIGIN_B, 3);
		let attempts = 0;
		transport.pullHandler = (_input) => {
			attempts++;
			if (attempts === 1) {
				return {status: 409, body: {error: 'instance_desynced'}};
			}
			return {status: 200, body: {ok: true, events: [event], next_seq: 4, has_more: false}};
		};

		await service.syncOnce();

		expect(transport.resyncRequests).toEqual([{cursors: {[ORIGIN_B]: 3}}]);
		expect(transport.pullRequests).toEqual([
			{origin: ORIGIN_B, afterSeq: 3},
			{origin: ORIGIN_B, afterSeq: 3},
		]);
		expect(transport.ackRequests).toEqual([{origin: ORIGIN_B, seq: 4}]);
		expect(cursor.seqs.get(ORIGIN_B)).toBe(4);
	});

	it('does not auto-resync after the relay sync timeout and requires peer backfill', async () => {
		const {service, cursor, transport, logger} = createService();
		cursor.lastSyncAt = new Date(NOW.getTime() - 120_000);
		cursor.seqs.set(ORIGIN_B, 3);
		transport.pullHandler = () => ({status: 409, body: {error: 'instance_desynced'}});

		await service.syncOnce();

		expect(transport.resyncRequests).toHaveLength(0);
		expect(transport.ackRequests).toHaveLength(0);
		expect(cursor.lastSyncAt).toEqual(new Date(NOW.getTime() - 120_000));
		expect(logger.warnings.some((entry) => entry.message?.includes('peer backfill'))).toBe(true);
	});

	it('treats replayed seq as processed and still ACKs', async () => {
		const {service, cursor, transport, incoming} = createService();
		const event = buildEvent(ORIGIN_B, KEY_B, 1);
		cursor.lastSyncAt = NOW;
		incoming.results = [{ok: false, reason: 'replayed_seq'}];
		transport.pullHandler = (input) => ({
			status: 200,
			body: {ok: true, events: input.afterSeq >= 1 ? [] : [event], next_seq: 1, has_more: false},
		});

		await service.syncOnce();

		expect(transport.ackRequests).toEqual([{origin: ORIGIN_B, seq: 1}]);
		expect(cursor.seqs.get(ORIGIN_B)).toBe(1);
	});
});
