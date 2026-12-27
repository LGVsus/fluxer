// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
	MeshRelayCursorRow,
	MeshRelayEventRow,
	MeshRelayNodeRow,
	MeshRelayNodeStatus,
} from '@app/api/database/types/MeshRelayTypes';
import {
	exportMeshSigningPublicKey,
	generateMeshSigningIdentity,
	type MeshSigningIdentity,
	signMeshBytes,
} from '@app/api/federation/mesh/MeshCrypto';
import {
	createMeshEvent,
	createMeshEventId,
	createMeshSpaceId,
	type SignedMeshEvent,
} from '@app/api/federation/mesh/MeshEvent';
import {loadMeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import type {IMeshRelayRepository} from '@app/api/federation/relay/MeshRelayRepository';
import {MeshRelayService} from '@app/api/federation/relay/MeshRelayService';
import {buildRelayRequestSigningBytes} from '@app/api/federation/relay/RelayAuth';
import {describe, expect, it} from 'vitest';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const SECRET = 'test-registration-secret-0123456789';
const NODE_A = generateMeshSigningIdentity();
const NODE_B = generateMeshSigningIdentity();
const NODE_C = generateMeshSigningIdentity();
const GROUP_KEY = Buffer.alloc(32, 0x5a);
const SPACE_ONE = createMeshSpaceId();
const SPACE_TWO = createMeshSpaceId();

function staticNodes(identities: Array<MeshSigningIdentity>) {
	return JSON.stringify(
		identities.map((identity) => ({
			node_id: identity.nodeId,
			public_key: exportMeshSigningPublicKey(identity.publicKey),
		})),
	);
}

function makeConfig(overrides: Record<string, string> = {}) {
	return loadMeshRelayConfig({
		FLUXER_RELAY_MESH_ENABLED: 'true',
		FLUXER_RELAY_MESH_NODES: staticNodes([NODE_A, NODE_B]),
		FLUXER_RELAY_MESH_REGISTRATION_SECRET: SECRET,
		...overrides,
	});
}

function tamperSignature(signature: string): string {
	const bytes = Buffer.from(signature.slice('ed25519:'.length), 'base64url');
	bytes[0] = (bytes[0] ?? 0) ^ 1;
	return `ed25519:${bytes.toString('base64url')}`;
}

function buildEvent(
	identity: MeshSigningIdentity,
	seq: number,
	options: {spaceId?: string; eventId?: string; content?: string; occurredAt?: Date} = {},
): SignedMeshEvent {
	const occurredAt = options.occurredAt ?? NOW;
	return createMeshEvent({
		eventId: options.eventId ?? createMeshEventId(),
		origin: identity.nodeId,
		seq,
		spaceId: options.spaceId ?? SPACE_ONE,
		epoch: 0,
		occurredAt,
		content: {
			type: 'message.create',
			author: {user_id: '100000000000000001', device_id: identity.nodeId},
			content: options.content ?? `private message ${seq}`,
			created_at: occurredAt.toISOString(),
			reply_to: null,
		},
		groupKey: GROUP_KEY,
		sign: (bytes) => signMeshBytes(bytes, identity.privateKey),
	});
}

function buildChunkEvent(
	identity: MeshSigningIdentity,
	seq: number,
	options: {spaceId?: string; occurredAt?: Date} = {},
): SignedMeshEvent {
	const occurredAt = options.occurredAt ?? NOW;
	return createMeshEvent({
		eventId: createMeshEventId(),
		origin: identity.nodeId,
		seq,
		spaceId: options.spaceId ?? SPACE_ONE,
		epoch: 0,
		occurredAt,
		content: {
			type: 'attachment.chunk',
			author: {user_id: '100000000000000001', device_id: identity.nodeId},
			attachment_id: 'att_0123456789abcdef',
			message_event_id: '01Jfixture0000000000000000',
			chunk_index: 0,
			data: 'AQID',
			created_at: occurredAt.toISOString(),
		},
		groupKey: GROUP_KEY,
		sign: (bytes) => signMeshBytes(bytes, identity.privateKey),
	});
}

function signRequest(identity: MeshSigningIdentity, path: string, payload: unknown, timestampMs = NOW.getTime()) {
	const body = JSON.stringify(payload);
	const timestamp = String(timestampMs);
	return {
		path,
		body,
		headers: {
			nodeId: identity.nodeId,
			timestamp,
			signature: signMeshBytes(
				buildRelayRequestSigningBytes({method: 'POST', path, timestamp, body}),
				identity.privateKey,
			),
		},
	};
}

async function authenticate(service: MeshRelayService, identity: MeshSigningIdentity, path: string, payload: unknown, now = NOW) {
	const signed = signRequest(identity, path, payload, now.getTime());
	return service.authenticateRequest({
		method: 'POST',
		path,
		headers: signed.headers,
		body: signed.body,
		now,
	});
}

async function publish(service: MeshRelayService, identity: MeshSigningIdentity, event: SignedMeshEvent, now = NOW) {
	const auth = await authenticate(service, identity, '/relay/v2/events', event, now);
	if (!auth.ok) throw new Error(`auth failed: ${auth.reason}`);
	return service.receive(auth.node.nodeId, event, now);
}

class MemoryMeshRelayRepository implements IMeshRelayRepository {
	readonly nodes = new Map<string, MeshRelayNodeRow>();
	readonly events = new Map<string, Map<bigint, MeshRelayEventRow>>();
	readonly cursors = new Map<string, Map<string, MeshRelayCursorRow>>();

	async getNode(nodeId: string): Promise<MeshRelayNodeRow | null> {
		const row = this.nodes.get(nodeId);
		return row ? {...row} : null;
	}

	async listNodes(limit = 10_000): Promise<Array<MeshRelayNodeRow>> {
		return [...this.nodes.values()].slice(0, limit).map((row) => ({...row}));
	}

	async upsertNode(row: MeshRelayNodeRow): Promise<void> {
		this.nodes.set(row.node_id, {...row});
	}

	async putNodeStatus(nodeId: string, status: MeshRelayNodeStatus, updatedAt: Date): Promise<void> {
		const row = this.nodes.get(nodeId);
		if (!row) return;
		this.nodes.set(nodeId, {...row, status, updated_at: updatedAt});
	}

	async putNodeSyncAt(nodeId: string, at: Date): Promise<void> {
		const row = this.nodes.get(nodeId);
		if (!row) return;
		this.nodes.set(nodeId, {...row, last_sync_at: at, updated_at: at});
	}

	async getEvent(origin: string, seq: bigint): Promise<MeshRelayEventRow | null> {
		const row = this.events.get(origin)?.get(seq);
		return row ? {...row} : null;
	}

	async insertEventIfAbsent(row: MeshRelayEventRow): Promise<boolean> {
		let partition = this.events.get(row.origin);
		if (!partition) {
			partition = new Map();
			this.events.set(row.origin, partition);
		}
		if (partition.has(row.seq)) return false;
		partition.set(row.seq, {...row});
		return true;
	}

	async listEventsAfter(origin: string, afterSeq: bigint, limit: number): Promise<Array<MeshRelayEventRow>> {
		const partition = this.events.get(origin);
		if (!partition) return [];
		return [...partition.values()]
			.filter((row) => row.seq > afterSeq)
			.sort((left, right) => (left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0))
			.slice(0, limit)
			.map((row) => ({...row}));
	}

	async deleteEvent(origin: string, seq: bigint): Promise<void> {
		this.events.get(origin)?.delete(seq);
	}

	async getCursor(readerId: string, origin: string): Promise<MeshRelayCursorRow | null> {
		const row = this.cursors.get(readerId)?.get(origin);
		return row ? {...row} : null;
	}

	async listCursors(readerId: string): Promise<Array<MeshRelayCursorRow>> {
		return [...(this.cursors.get(readerId)?.values() ?? [])].map((row) => ({...row}));
	}

	async putCursor(
		readerId: string,
		origin: string,
		lastAckedSeq: bigint,
		updatedAt: Date,
	): Promise<void> {
		let partition = this.cursors.get(readerId);
		if (!partition) {
			partition = new Map();
			this.cursors.set(readerId, partition);
		}
		partition.set(origin, {
			reader_id: readerId,
			origin,
			last_acked_seq: lastAckedSeq,
			updated_at: updatedAt,
		});
	}
}

function makeService(repository: MemoryMeshRelayRepository, overrides: Record<string, string> = {}) {
	const config = makeConfig(overrides);
	return {config, service: new MeshRelayService({config, repository, now: () => NOW})};
}

describe('MeshRelayService authentication', () => {
	it('verifies signed node requests and rejects stale or forged ones', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository);
		const payload = {origin: NODE_A.nodeId, after_seq: 0};
		const auth = await authenticate(service, NODE_B, '/relay/v2/pull', payload);
		expect(auth).toMatchObject({ok: true, node: {nodeId: NODE_B.nodeId, status: 'active'}});

		const stale = signRequest(NODE_B, '/relay/v2/pull', payload, NOW.getTime() - 10 * 60 * 1000);
		expect(
			await service.authenticateRequest({
				method: 'POST',
				path: stale.path,
				headers: stale.headers,
				body: stale.body,
				now: NOW,
			}),
		).toEqual({ok: false, reason: 'stale_request', status: 401});

		const forged = signRequest(NODE_C, '/relay/v2/pull', payload);
		expect(
			await service.authenticateRequest({
				method: 'POST',
				path: forged.path,
				headers: forged.headers,
				body: forged.body,
				now: NOW,
			}),
		).toMatchObject({ok: false, reason: 'unknown_node', status: 403});

		const wrongBody = signRequest(NODE_B, '/relay/v2/pull', payload);
		expect(
			await service.authenticateRequest({
				method: 'POST',
				path: wrongBody.path,
				headers: wrongBody.headers,
				body: `${wrongBody.body} `,
				now: NOW,
			}),
		).toEqual({ok: false, reason: 'invalid_signature', status: 401});

		expect(
			await service.authenticateRequest({
				method: 'POST',
				path: '/relay/v2/pull',
				headers: {nodeId: '', timestamp: '', signature: ''},
				body: '{}',
				now: NOW,
			}),
		).toEqual({ok: false, reason: 'missing_mesh_headers', status: 400});
	});

	it('requires registration secrets and supports revocation', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository);
		const publicKey = exportMeshSigningPublicKey(NODE_C.publicKey);

		expect(
			await service.registerNode({node_id: NODE_C.nodeId, public_key: publicKey}, 'wrong-secret'),
		).toEqual({ok: false, reason: 'invalid_registration_secret', status: 401});
		expect(
			await service.registerNode({node_id: NODE_C.nodeId, public_key: publicKey}, SECRET),
		).toEqual({ok: true, nodeId: NODE_C.nodeId, status: 'active', created: true});
		expect(
			await service.registerNode({node_id: NODE_C.nodeId, public_key: publicKey}, SECRET),
		).toEqual({ok: true, nodeId: NODE_C.nodeId, status: 'active', created: false});

		expect(await service.revokeNode({node_id: NODE_C.nodeId}, SECRET)).toEqual({
			ok: true,
			nodeId: NODE_C.nodeId,
			status: 'revoked',
		});
		const auth = await authenticate(service, NODE_C, '/relay/v2/pull', {origin: NODE_A.nodeId, after_seq: 0});
		expect(auth).toEqual({ok: false, reason: 'node_revoked', status: 403});
		expect(
			await service.registerNode({node_id: NODE_C.nodeId, public_key: publicKey}, SECRET),
		).toEqual({ok: false, reason: 'node_revoked', status: 409});
		expect(await service.revokeNode({node_id: NODE_A.nodeId}, SECRET)).toEqual({
			ok: true,
			nodeId: NODE_A.nodeId,
			status: 'revoked',
		});
		expect(await authenticate(service, NODE_A, '/relay/v2/pull', {origin: NODE_B.nodeId, after_seq: 0})).toMatchObject({
			ok: false,
			reason: 'node_revoked',
		});
	});

	it('disables registration without a secret', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository, {FLUXER_RELAY_MESH_REGISTRATION_SECRET: ''});
		expect(
			await service.registerNode(
				{node_id: NODE_C.nodeId, public_key: exportMeshSigningPublicKey(NODE_C.publicKey)},
				'',
			),
		).toEqual({ok: false, reason: 'registration_disabled', status: 403});
	});
});

describe('MeshRelayService mailbox', () => {
	it('stores an opaque signed envelope and delivers it after an offline period', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository);
		const first = buildEvent(NODE_A, 1, {content: 'hola malla privada'});
		const second = buildEvent(NODE_A, 2, {content: 'mensaje offline'});

		expect(await publish(service, NODE_A, first)).toEqual({ok: true, duplicate: false});
		expect(await publish(service, NODE_A, second)).toEqual({ok: true, duplicate: false});

		const stored = await repository.getEvent(NODE_A.nodeId, 1n);
		expect(stored?.envelope).not.toContain('hola malla privada');
		expect(stored?.envelope).not.toContain('message.create');
		expect(stored?.envelope).not.toContain('private message');
		expect(stored?.envelope_hash).toMatch(/^sha256:[0-9a-f]{64}$/);

		const resync = await authenticate(service, NODE_B, '/relay/v2/resync', {cursors: {}}, NOW);
		expect(resync.ok).toBe(true);
		if (!resync.ok) return;
		const pulled = await service.pull(
			resync.node.nodeId,
			{origin: NODE_A.nodeId, afterSeq: 0},
			NOW,
		);
		expect(pulled.ok).toBe(true);
		if (!pulled.ok) return;
		expect(pulled.events).toEqual([first, second]);
		expect(pulled.nextSeq).toBe(2);
		expect(pulled.hasMore).toBe(false);

		expect(await service.ack(NODE_B.nodeId, {origin: NODE_A.nodeId, seq: 1}, NOW)).toEqual({
			ok: true,
			ackedSeq: 1,
		});
		const next = await service.pull(NODE_B.nodeId, {origin: NODE_A.nodeId, afterSeq: 1}, NOW);
		expect(next.ok).toBe(true);
		if (next.ok) expect(next.events.map((event) => event.seq)).toEqual([2]);
	});

	it('deduplicates identical events and rejects conflicting sequences and bad signatures', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository);
		const event = buildEvent(NODE_A, 1, {eventId: 'EVENT_ONE', content: 'primero'});

		expect(await publish(service, NODE_A, event)).toEqual({ok: true, duplicate: false});
		expect(await publish(service, NODE_A, event)).toEqual({ok: true, duplicate: true});
		const conflict = buildEvent(NODE_A, 1, {eventId: 'EVENT_TWO', content: 'cambiado'});
		expect(await publish(service, NODE_A, conflict)).toEqual({
			ok: false,
			reason: 'event_conflict',
			status: 409,
		});

		const tampered = {...event, signature: tamperSignature(event.signature)};
		const result = await publish(service, NODE_A, tampered);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.status).toBe(422);

		const authB = await authenticate(service, NODE_B, '/relay/v2/events', event, NOW);
		expect(authB.ok).toBe(true);
		if (authB.ok) {
			const wrongNode = await service.receive(authB.node.nodeId, event, NOW);
			expect(wrongNode).toMatchObject({ok: false, status: 422});
		}
	});

	it('enforces per-node event and byte quotas', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository, {FLUXER_RELAY_MESH_PENDING_EVENT_QUOTA: '1'});
		expect(await publish(service, NODE_A, buildEvent(NODE_A, 1))).toEqual({
			ok: true,
			duplicate: false,
		});
		expect(await publish(service, NODE_A, buildEvent(NODE_A, 2))).toEqual({
			ok: false,
			reason: 'node_quota_exceeded',
			status: 429,
		});

		const byteRepository = new MemoryMeshRelayRepository();
		const {service: byteService} = makeService(byteRepository, {
			FLUXER_RELAY_MESH_PENDING_BYTES_QUOTA: '1024',
		});
		const first = buildEvent(NODE_A, 1, {content: 'x'.repeat(100)});
		const second = buildEvent(NODE_A, 2, {content: 'x'.repeat(100)});
		const firstResult = await publish(byteService, NODE_A, first);
		expect(firstResult.ok).toBe(true);
		const secondResult = await publish(byteService, NODE_A, second);
		expect(secondResult).toEqual({ok: false, reason: 'node_bytes_quota_exceeded', status: 429});
	});

	it('filters by space and paginates without losing rows', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository);
		const eventOne = buildEvent(NODE_A, 1, {spaceId: SPACE_ONE});
		const eventOther = buildEvent(NODE_A, 2, {spaceId: SPACE_TWO});
		const eventTwo = buildEvent(NODE_A, 3, {spaceId: SPACE_ONE});
		for (const event of [eventOne, eventOther, eventTwo]) {
			expect(await publish(service, NODE_A, event)).toEqual({ok: true, duplicate: false});
		}

		const firstPage = await service.pull(
			NODE_B.nodeId,
			{origin: NODE_A.nodeId, afterSeq: 0, limit: 1, spaceId: SPACE_ONE},
			NOW,
		);
		expect(firstPage.ok).toBe(true);
		if (!firstPage.ok) return;
		expect(firstPage.events.map((event) => event.seq)).toEqual([1]);
		expect(firstPage.hasMore).toBe(true);
		const secondPage = await service.pull(
			NODE_B.nodeId,
			{origin: NODE_A.nodeId, afterSeq: firstPage.nextSeq, limit: 1, spaceId: SPACE_ONE},
			NOW,
		);
		expect(secondPage.ok).toBe(true);
		if (!secondPage.ok) return;
		expect(secondPage.events.map((event) => event.seq)).toEqual([3]);
		expect(secondPage.hasMore).toBe(false);
		expect(secondPage.nextSeq).toBe(3);

		const missing = await service.pull(
			NODE_B.nodeId,
			{origin: NODE_A.nodeId, afterSeq: 0, spaceId: createMeshSpaceId()},
			NOW,
		);
		expect(missing).toEqual({ok: true, events: [], nextSeq: 3, hasMore: false});
	});

	it('filters by signed stream and advances over skipped rows', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository);
		const mainOne = buildEvent(NODE_A, 1);
		const attachment = buildChunkEvent(NODE_A, 2);
		const mainTwo = buildEvent(NODE_A, 3);
		for (const event of [mainOne, attachment, mainTwo]) {
			expect(await publish(service, NODE_A, event)).toEqual({ok: true, duplicate: false});
		}
		expect(mainOne.stream).toBe('main');
		expect(attachment.stream).toBe('attachment');

		const firstPage = await service.pull(
			NODE_B.nodeId,
			{origin: NODE_A.nodeId, afterSeq: 0, limit: 1, stream: 'main'},
			NOW,
		);
		expect(firstPage).toMatchObject({
			ok: true,
			events: [{seq: 1}],
			nextSeq: 1,
			hasMore: true,
		});
		if (!firstPage.ok) return;
		const secondPage = await service.pull(
			NODE_B.nodeId,
			{origin: NODE_A.nodeId, afterSeq: firstPage.nextSeq, limit: 1, stream: 'main'},
			NOW,
		);
		expect(secondPage).toMatchObject({
			ok: true,
			events: [{seq: 3}],
			nextSeq: 3,
			hasMore: false,
		});
		const attachmentPage = await service.pull(
			NODE_B.nodeId,
			{origin: NODE_A.nodeId, afterSeq: 0, limit: 10, stream: 'attachment'},
			NOW,
		);
		expect(attachmentPage).toMatchObject({
			ok: true,
			events: [{seq: 2}],
			nextSeq: 3,
			hasMore: false,
		});
	});

	it('keeps acknowledgements monotonic and allows resync overwrite', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository);
		for (let seq = 1; seq <= 3; seq++) {
			expect(await publish(service, NODE_A, buildEvent(NODE_A, seq))).toEqual({
				ok: true,
				duplicate: false,
			});
		}
		expect(await service.ack(NODE_B.nodeId, {origin: NODE_A.nodeId, seq: 2}, NOW)).toEqual({
			ok: true,
			ackedSeq: 2,
		});
		expect(await service.ack(NODE_B.nodeId, {origin: NODE_A.nodeId, seq: 1}, NOW)).toEqual({
			ok: true,
			ackedSeq: 2,
		});
		expect(await service.resync(NODE_B.nodeId, {cursors: {[NODE_A.nodeId]: 0}}, NOW)).toMatchObject({
			ok: true,
			state: 'synced',
		});
		expect(await service.ack(NODE_B.nodeId, {origin: NODE_A.nodeId, seq: 1}, NOW)).toEqual({
			ok: true,
			ackedSeq: 1,
		});
		expect(repository.cursors.get(NODE_B.nodeId)?.get(NODE_A.nodeId)?.last_acked_seq).toBe(1n);
	});

	it('updates last_sync_at for registered nodes', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository);
		await service.registerNode(
			{node_id: NODE_C.nodeId, public_key: exportMeshSigningPublicKey(NODE_C.publicKey)},
			SECRET,
			NOW,
		);
		expect(await service.resync(NODE_C.nodeId, {cursors: {}}, NOW)).toMatchObject({ok: true});
		expect(repository.nodes.get(NODE_C.nodeId)?.last_sync_at).toEqual(NOW);
	});

	it('expires stored envelopes by retention and deletes them', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository, {FLUXER_RELAY_MESH_RETENTION_MS: '60000'});
		const event = buildEvent(NODE_A, 1);
		expect(await publish(service, NODE_A, event, NOW)).toEqual({ok: true, duplicate: false});
		const retention = 60_000;
		expect(await service.cleanup(new Date(NOW.getTime() + retention - 1))).toEqual({
			deleted: 0,
			expired: 0,
		});
		expect(await service.cleanup(new Date(NOW.getTime() + retention + 1))).toEqual({
			deleted: 1,
			expired: 1,
		});
		expect(repository.events.get(NODE_A.nodeId)?.size ?? 0).toBe(0);
	});
});

describe('MeshRelayService signaling', () => {
	it('delivers an opaque signal once to the target node', async () => {
		const {service} = makeService(new MemoryMeshRelayRepository());
		const payload = JSON.stringify({t: 'offer', s: 'session-1', sdp: 'v=0'});
		expect(await service.sendSignal(NODE_A.nodeId, {to: NODE_B.nodeId, payload})).toEqual({ok: true});

		const polled = await service.pollSignals(NODE_B.nodeId, {});
		expect(polled).toMatchObject({ok: true});
		if (!polled.ok) return;
		expect(polled.signals).toHaveLength(1);
		expect(polled.signals[0]).toMatchObject({from: NODE_A.nodeId, payload});

		const again = await service.pollSignals(NODE_B.nodeId, {});
		expect(again).toEqual({ok: true, signals: []});
		const sender = await service.pollSignals(NODE_A.nodeId, {});
		expect(sender).toEqual({ok: true, signals: []});
	});

	it('rejects invalid targets, payloads and unknown nodes', async () => {
		const {service} = makeService(new MemoryMeshRelayRepository());
		expect(await service.sendSignal(NODE_A.nodeId, {to: NODE_A.nodeId, payload: 'x'})).toEqual({
			ok: false,
			reason: 'invalid_target',
			status: 400,
		});
		expect(await service.sendSignal(NODE_A.nodeId, {to: 'not-a-node', payload: 'x'})).toEqual({
			ok: false,
			reason: 'invalid_target',
			status: 400,
		});
		expect(await service.sendSignal(NODE_A.nodeId, {to: NODE_B.nodeId, payload: ''})).toEqual({
			ok: false,
			reason: 'invalid_payload',
			status: 400,
		});
		expect(await service.sendSignal(NODE_A.nodeId, {to: NODE_B.nodeId, payload: {a: 1}})).toEqual({
			ok: false,
			reason: 'invalid_payload',
			status: 400,
		});
		expect(await service.sendSignal(NODE_A.nodeId, {to: NODE_C.nodeId, payload: 'x'})).toEqual({
			ok: false,
			reason: 'unknown_target',
			status: 404,
		});
		expect(await service.sendSignal(NODE_C.nodeId, {to: NODE_B.nodeId, payload: 'x'})).toEqual({
			ok: false,
			reason: 'unknown_node',
			status: 403,
		});
		expect(
			await service.sendSignal(NODE_A.nodeId, {to: NODE_B.nodeId, payload: 'x'.repeat(16_001)}),
		).toEqual({ok: false, reason: 'payload_too_large', status: 413});
		expect(await service.pollSignals(NODE_C.nodeId, {})).toEqual({
			ok: false,
			reason: 'unknown_node',
			status: 403,
		});
	});

	it('validates poll parameters', async () => {
		const {service} = makeService(new MemoryMeshRelayRepository());
		expect(await service.pollSignals(NODE_B.nodeId, {limit: 0})).toEqual({
			ok: false,
			reason: 'invalid_limit',
			status: 400,
		});
		expect(await service.pollSignals(NODE_B.nodeId, {waitMs: -1})).toEqual({
			ok: false,
			reason: 'invalid_wait',
			status: 400,
		});
	});

	it('wakes a long poll as soon as a signal arrives', async () => {
		const {service} = makeService(new MemoryMeshRelayRepository());
		const waiting = service.pollSignals(NODE_B.nodeId, {waitMs: 10_000});
		await service.sendSignal(NODE_A.nodeId, {to: NODE_B.nodeId, payload: 'ping'});
		const polled = await waiting;
		expect(polled.ok).toBe(true);
		if (!polled.ok) return;
		expect(polled.signals.map((signal) => signal.payload)).toEqual(['ping']);
	});

	it('does not store signals in the signed event log', async () => {
		const repository = new MemoryMeshRelayRepository();
		const {service} = makeService(repository);
		await service.sendSignal(NODE_A.nodeId, {to: NODE_B.nodeId, payload: 'ephemeral'});
		expect(repository.events.get(NODE_A.nodeId)?.size ?? 0).toBe(0);
		expect(repository.events.get(NODE_B.nodeId)?.size ?? 0).toBe(0);
	});
});

describe('MeshRelayService swarms', () => {
	it('announces and queries seed and leech peers with legacy seeder compatibility', () => {
		const {service} = makeService(new MemoryMeshRelayRepository());
		const contentKey = 'c'.repeat(64);
		const bitfield = Buffer.from([0b10100000]).toString('base64url');
		const descriptor = JSON.stringify({v: 1, chunk_size: 262144, chunks: 3});

		expect(service.announceSeeder(NODE_A.nodeId, {content_key: contentKey, descriptor})).toMatchObject({ok: true});
		expect(
			service.announceSwarm(NODE_B.nodeId, {content_key: contentKey, role: 'leech', bitfield, descriptor}),
		).toMatchObject({ok: true});

		expect(service.querySeeders(NODE_A.nodeId, {content_key: contentKey})).toEqual({
			ok: true,
			seeders: [{nodeId: NODE_A.nodeId, descriptor}],
		});
		expect(service.querySwarm(NODE_A.nodeId, {content_key: contentKey})).toEqual({
			ok: true,
			peers: [
				{nodeId: NODE_A.nodeId, role: 'seed', descriptor},
				{nodeId: NODE_B.nodeId, role: 'leech', bitfield, descriptor},
			],
		});
		expect(service.withdrawSwarm(NODE_B.nodeId, {content_key: contentKey})).toEqual({ok: true, removed: true});
		expect(service.querySwarm(NODE_A.nodeId, {content_key: contentKey})).toEqual({
			ok: true,
			peers: [{nodeId: NODE_A.nodeId, role: 'seed', descriptor}],
		});
	});

	it('rejects invalid swarm roles, descriptors and bitfields', () => {
		const {service} = makeService(new MemoryMeshRelayRepository());
		const contentKey = 'd'.repeat(64);
		expect(service.announceSwarm(NODE_A.nodeId, {content_key: contentKey, descriptor: '{}'})).toEqual({
			ok: false,
			reason: 'invalid_role',
			status: 400,
		});
		expect(
			service.announceSwarm(NODE_A.nodeId, {content_key: contentKey, role: 'seed', descriptor: 'not-json'}),
		).toEqual({ok: false, reason: 'invalid_descriptor', status: 400});
		expect(
			service.announceSwarm(NODE_A.nodeId, {
				content_key: contentKey,
				role: 'leech',
				bitfield: 'not base64!',
				descriptor: '{}',
			}),
		).toEqual({ok: false, reason: 'invalid_bitfield', status: 400});
	});
});
