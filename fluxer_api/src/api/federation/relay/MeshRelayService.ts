// SPDX-License-Identifier: AGPL-3.0-or-later

import {type KeyObject, timingSafeEqual} from 'node:crypto';
import {canonicalizeJson} from '@app/api/federation/FederationEvent';
import {
	deriveMeshNodeId,
	exportMeshSigningPublicKey,
	importMeshSigningPublicKey,
	isValidMeshNodeId,
	verifyMeshBytes,
} from '@app/api/federation/mesh/MeshCrypto';
import {
	isMeshStream,
	isValidMeshSpaceId,
	meshEventHash,
	parseMeshEvent,
	type MeshStream,
	type SignedMeshEvent,
	verifyMeshEvent,
} from '@app/api/federation/mesh/MeshEvent';
import type {MeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import {meshRelayEventsTotal} from '@app/api/federation/relay/RelayMetrics';
import type {IMeshRelayRepository} from '@app/api/federation/relay/MeshRelayRepository';
import type {
	MeshRelayEventRow,
	MeshRelayNodeRow,
	MeshRelayNodeStatus,
} from '@app/api/database/types/MeshRelayTypes';
import {buildRelayRequestSigningBytes} from '@app/api/federation/relay/RelayAuth';
import {
	MESH_SIGNAL_DEFAULT_MAX_WAIT_MS,
	MESH_SIGNAL_DEFAULT_POLL_LIMIT,
	MeshSignalMailbox,
	type MeshSignal,
} from '@app/api/federation/relay/MeshSignalMailbox';
import {
	MESH_SEEDER_CONTENT_KEY_PATTERN,
	type MeshSeederQueryEntry,
} from '@app/api/federation/relay/MeshSeederRegistry';
import {
	MeshSwarmRegistry,
	type MeshSwarmQueryEntry,
	type MeshSwarmRole,
} from '@app/api/federation/relay/MeshSwarmRegistry';

const TIMESTAMP_PATTERN = /^\d{1,16}$/;
const INITIAL_SEQ = -1n;

export interface MeshRelayLogger {
	debug(obj: unknown, message?: string): void;
	warn(obj: unknown, message?: string): void;
}

export interface MeshRelayServiceDeps {
	config: MeshRelayConfig;
	repository: IMeshRelayRepository;
	logger?: MeshRelayLogger;
	now?: () => Date;
	signalMailbox?: MeshSignalMailbox;
}

export interface MeshRelayAuthHeaders {
	nodeId: string;
	timestamp: string;
	signature: string;
}

export interface MeshRelayAuthRequest {
	method: string;
	path: string;
	headers: MeshRelayAuthHeaders;
	body: string;
	now?: Date;
}

export interface MeshRelayRequestAuth {
	nodeId: string;
	status: MeshRelayNodeStatus;
	persisted: boolean;
}

export type MeshRelayFailure = {ok: false; reason: string; status: number};

export type MeshRelayAuthResult = {ok: true; node: MeshRelayRequestAuth} | MeshRelayFailure;

export type MeshRelayReceiveResult = {ok: true; duplicate: boolean} | MeshRelayFailure;

export interface MeshRelayPullRequest {
	origin: string;
	afterSeq: number;
	limit?: number;
	spaceId?: string;
	stream?: MeshStream;
}

export type MeshRelayPullResult =
	| {ok: true; events: Array<SignedMeshEvent>; nextSeq: number; hasMore: boolean}
	| MeshRelayFailure;

export interface MeshRelaySignalSendRequest {
	to: unknown;
	payload: unknown;
}

export interface MeshRelaySignalPollRequest {
	limit?: unknown;
	waitMs?: unknown;
}

export type MeshRelaySignalSendResult = {ok: true} | MeshRelayFailure;

export type MeshRelaySignalPollResult = {ok: true; signals: Array<MeshSignal>} | MeshRelayFailure;

export type MeshRelayAckResult = {ok: true; ackedSeq: number} | MeshRelayFailure;

export type MeshRelayResyncResult =
	| {ok: true; state: 'synced'; lastSyncAt: Date}
	| MeshRelayFailure;

export type MeshRelaySeederAnnounceResult = {ok: true; expiresAt: number} | MeshRelayFailure;

export type MeshRelaySeederQueryResult = {ok: true; seeders: Array<MeshSeederQueryEntry>} | MeshRelayFailure;

export type MeshRelaySwarmAnnounceResult = {ok: true; expiresAt: number} | MeshRelayFailure;

export type MeshRelaySwarmQueryResult = {ok: true; peers: Array<MeshSwarmQueryEntry>} | MeshRelayFailure;

export type MeshRelayRegistrationResult =
	| {ok: true; nodeId: string; status: MeshRelayNodeStatus; created: boolean}
	| MeshRelayFailure;

export type MeshRelayRevocationResult =
	| {ok: true; nodeId: string; status: 'revoked'}
	| MeshRelayFailure;

export interface MeshRelayCleanupResult {
	deleted: number;
	expired: number;
}

interface ResolvedMeshNode extends MeshRelayRequestAuth {
	publicKey: KeyObject;
	publicKeyBase64Url: string;
}

interface MeshRelayPullPage {
	events: Array<SignedMeshEvent>;
	nextSeq: number;
	hasMore: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function failed(status: number, reason: string): MeshRelayFailure {
	return {ok: false, reason, status};
}

function secretsEqual(expected: string, provided: string): boolean {
	const expectedBytes = Buffer.from(expected, 'utf8');
	const providedBytes = Buffer.from(provided, 'utf8');
	if (expectedBytes.length !== providedBytes.length) return false;
	return timingSafeEqual(expectedBytes, providedBytes);
}

function parseRegistrationInput(
	value: unknown,
): {ok: true; nodeId: string; publicKey: KeyObject; publicKeyBase64Url: string} | MeshRelayFailure {
	if (!isRecord(value)) return failed(400, 'invalid_request');
	if (typeof value.node_id !== 'string' || !isValidMeshNodeId(value.node_id)) {
		return failed(400, 'invalid_node_id');
	}
	if (typeof value.public_key !== 'string' || value.public_key.trim().length === 0) {
		return failed(400, 'invalid_public_key');
	}
	let publicKey: KeyObject;
	let publicKeyBase64Url: string;
	let derivedNodeId: string;
	try {
		publicKey = importMeshSigningPublicKey(value.public_key.trim());
		publicKeyBase64Url = exportMeshSigningPublicKey(publicKey);
		derivedNodeId = deriveMeshNodeId(publicKey);
	} catch {
		return failed(400, 'invalid_public_key');
	}
	if (derivedNodeId !== value.node_id) return failed(400, 'invalid_node_id');
	return {ok: true, nodeId: derivedNodeId, publicKey, publicKeyBase64Url};
}

export class MeshRelayService {
	private readonly logger: MeshRelayLogger | undefined;
	private readonly now: () => Date;
	private readonly signals: MeshSignalMailbox;
	private readonly swarms: MeshSwarmRegistry;

	constructor(private readonly deps: MeshRelayServiceDeps) {
		this.logger = deps.logger;
		this.now = deps.now ?? (() => new Date());
		this.signals = deps.signalMailbox ?? new MeshSignalMailbox({now: () => this.now().getTime()});
		this.swarms = new MeshSwarmRegistry();
	}

	private get config(): MeshRelayConfig {
		return this.deps.config;
	}

	private get repository(): IMeshRelayRepository {
		return this.deps.repository;
	}

	private async resolveNode(nodeId: string): Promise<ResolvedMeshNode | null> {
		const row = await this.repository.getNode(nodeId);
		if (row) {
			try {
				const publicKey = importMeshSigningPublicKey(row.public_key);
				if (deriveMeshNodeId(publicKey) !== row.node_id) return null;
				return {
					nodeId: row.node_id,
					publicKey,
					publicKeyBase64Url: row.public_key,
					status: row.status,
					persisted: true,
				};
			} catch {
				return null;
			}
		}
		const seed = this.config.staticNodeById.get(nodeId);
		if (!seed) return null;
		return {
			nodeId: seed.nodeId,
			publicKey: seed.publicKey,
			publicKeyBase64Url: seed.publicKeyBase64Url,
			status: 'active',
			persisted: false,
		};
	}

	private async requireActiveNode(nodeId: string): Promise<ResolvedMeshNode | MeshRelayFailure> {
		const node = await this.resolveNode(nodeId);
		if (!node) return failed(403, 'unknown_node');
		if (node.status !== 'active') return failed(403, 'node_revoked');
		return node;
	}

	private async touchNodeSync(node: ResolvedMeshNode, now: Date): Promise<void> {
		if (!node.persisted) return;
		await this.repository.putNodeSyncAt(node.nodeId, now);
	}

	async authenticateRequest(input: MeshRelayAuthRequest): Promise<MeshRelayAuthResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		const {headers} = input;
		if (headers.nodeId.length === 0 || headers.timestamp.length === 0 || headers.signature.length === 0) {
			return failed(400, 'missing_mesh_headers');
		}
		const node = await this.resolveNode(headers.nodeId);
		if (!node) {
			meshRelayEventsTotal.inc('result="unknown_node"');
			return failed(403, 'unknown_node');
		}
		if (node.status !== 'active') {
			meshRelayEventsTotal.inc('result="node_revoked"');
			return failed(403, 'node_revoked');
		}
		if (!TIMESTAMP_PATTERN.test(headers.timestamp)) return failed(401, 'invalid_timestamp');
		const now = input.now ?? this.now();
		const timestampMs = Number(headers.timestamp);
		if (!Number.isSafeInteger(timestampMs) || Math.abs(now.getTime() - timestampMs) > this.config.requestSkewMs) {
			return failed(401, 'stale_request');
		}
		const signingBytes = buildRelayRequestSigningBytes({
			method: input.method,
			path: input.path,
			timestamp: headers.timestamp,
			body: input.body,
		});
		if (!verifyMeshBytes(signingBytes, headers.signature, node.publicKey)) {
			return failed(401, 'invalid_signature');
		}
		return {
			ok: true,
			node: {
				nodeId: node.nodeId,
				status: node.status,
				persisted: node.persisted,
			},
		};
	}

	async receive(nodeId: string, event: unknown, now: Date = this.now()): Promise<MeshRelayReceiveResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		const active = await this.requireActiveNode(nodeId);
		if ('ok' in active) return active;
		const verification = verifyMeshEvent(event, {
			publicKey: active.publicKey,
			now,
			maxClockSkewMs: Number.MAX_SAFE_INTEGER,
		});
		if (!verification.ok) {
			meshRelayEventsTotal.inc('result="invalid_event"');
			return failed(422, verification.reason);
		}
		const signedEvent = verification.event;
		if (signedEvent.origin !== nodeId) {
			meshRelayEventsTotal.inc('result="origin_mismatch"');
			return failed(422, 'origin_mismatch');
		}
		const envelope = canonicalizeJson(signedEvent);
		const envelopeHash = meshEventHash(signedEvent);
		const envelopeBytes = Buffer.byteLength(envelope, 'utf8');
		if (envelopeBytes > this.config.maxEventBytes) {
			meshRelayEventsTotal.inc('result="payload_too_large"');
			return failed(413, 'payload_too_large');
		}
		const seq = BigInt(signedEvent.seq);
		const existing = await this.repository.getEvent(nodeId, seq);
		if (existing) {
			if (existing.event_id === signedEvent.event_id && existing.envelope_hash === envelopeHash) {
				meshRelayEventsTotal.inc('result="duplicate"');
				return {ok: true, duplicate: true};
			}
			meshRelayEventsTotal.inc('result="conflict"');
			return failed(409, 'event_conflict');
		}
		const pendingRows = await this.repository.listEventsAfter(
			nodeId,
			INITIAL_SEQ,
			this.config.pendingEventQuota,
		);
		if (pendingRows.length >= this.config.pendingEventQuota) {
			meshRelayEventsTotal.inc('result="quota_exceeded"');
			return failed(429, 'node_quota_exceeded');
		}
		const pendingBytes = pendingRows.reduce((sum, row) => sum + Buffer.byteLength(row.envelope, 'utf8'), 0);
		if (pendingBytes + envelopeBytes > this.config.pendingBytesQuota) {
			meshRelayEventsTotal.inc('result="quota_exceeded"');
			return failed(429, 'node_bytes_quota_exceeded');
		}
		const row: MeshRelayEventRow = {
			origin: nodeId,
			seq,
			event_id: signedEvent.event_id,
			space_id: signedEvent.space_id,
			stream: signedEvent.stream,
			epoch: signedEvent.epoch,
			envelope,
			envelope_hash: envelopeHash,
			occurred_at: signedEvent.occurred_at,
			received_at: now,
		};
		const inserted = await this.repository.insertEventIfAbsent(row);
		if (!inserted) {
			const raced = await this.repository.getEvent(nodeId, seq);
			if (raced?.event_id === signedEvent.event_id && raced.envelope_hash === envelopeHash) {
				meshRelayEventsTotal.inc('result="duplicate"');
				return {ok: true, duplicate: true};
			}
			meshRelayEventsTotal.inc('result="conflict"');
			return failed(409, 'event_conflict');
		}
		meshRelayEventsTotal.inc('result="accepted"');
		this.logger?.debug(
			{nodeId, seq: signedEvent.seq, eventId: signedEvent.event_id},
			'Mesh relay stored signed envelope',
		);
		return {ok: true, duplicate: false};
	}

	private eventFromRow(row: MeshRelayEventRow): SignedMeshEvent {
		let parsed: unknown;
		try {
			parsed = JSON.parse(row.envelope) as unknown;
		} catch {
			throw new Error(`Stored mesh relay envelope for ${row.origin}:${row.seq} is invalid JSON`);
		}
		return parseMeshEvent(parsed);
	}

	private async readEvents(
		origin: string,
		afterSeq: number,
		limit: number,
		spaceId: string | undefined,
		stream: MeshStream | undefined,
	): Promise<MeshRelayPullPage> {
		if (spaceId === undefined && stream === undefined) {
			const rows = await this.repository.listEventsAfter(origin, BigInt(afterSeq), limit + 1);
			const hasMore = rows.length > limit;
			const page = hasMore ? rows.slice(0, limit) : rows;
			const events = page.map((row) => this.eventFromRow(row));
			return {
				events,
				nextSeq: events.length > 0 ? events[events.length - 1]!.seq : afterSeq,
				hasMore,
			};
		}
		let cursor = afterSeq;
		let lastScanned = afterSeq;
		const collected: Array<SignedMeshEvent> = [];
		const batchSize = Math.max(limit + 1, Math.min(1000, (limit + 1) * 4));
		let exhausted = false;
		while (collected.length <= limit && !exhausted) {
			const rows = await this.repository.listEventsAfter(origin, BigInt(cursor), batchSize);
			if (rows.length === 0) {
				exhausted = true;
				break;
			}
			for (const row of rows) {
				const seq = Number(row.seq);
				cursor = seq;
				lastScanned = seq;
				if (spaceId !== undefined && row.space_id !== spaceId) continue;
				if (stream !== undefined && (row.stream ?? this.eventFromRow(row).stream) !== stream) continue;
				collected.push(this.eventFromRow(row));
				if (collected.length > limit) break;
			}
			if (rows.length < batchSize) exhausted = true;
		}
		if (collected.length > limit) {
			const events = collected.slice(0, limit);
			return {events, nextSeq: events[events.length - 1]!.seq, hasMore: true};
		}
		return {events: collected, nextSeq: lastScanned, hasMore: false};
	}

	async pull(
		nodeId: string,
		request: MeshRelayPullRequest,
		now: Date = this.now(),
	): Promise<MeshRelayPullResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		const active = await this.requireActiveNode(nodeId);
		if ('ok' in active) return active;
		if (!isNonNegativeSafeInteger(request.afterSeq)) return failed(400, 'invalid_cursor');
		if (
			request.limit !== undefined &&
			(!Number.isSafeInteger(request.limit) || request.limit <= 0)
		) {
			return failed(400, 'invalid_limit');
		}
		if (request.spaceId !== undefined && !isValidMeshSpaceId(request.spaceId)) {
			return failed(400, 'invalid_space_id');
		}
		if (request.stream !== undefined && !isMeshStream(request.stream)) {
			return failed(400, 'invalid_stream');
		}
		const origin = await this.resolveNode(request.origin);
		if (!origin) return failed(400, 'unknown_origin');
		const limit = Math.min(request.limit ?? this.config.pullLimit, this.config.pullLimit);
		let page: MeshRelayPullPage;
		try {
			page = await this.readEvents(
				request.origin,
				request.afterSeq,
				limit,
				request.spaceId,
				request.stream,
			);
		} catch (error) {
			this.logger?.warn({origin: request.origin, err: error}, 'Mesh relay failed to read stored events');
			return failed(500, 'stored_event_invalid');
		}
		await this.touchNodeSync(active, now);
		return {ok: true, ...page};
	}

	/**
	 * Hands an opaque signaling payload to another active node. Signals are ephemeral (short TTL,
	 * in memory, never part of the signed log) and never carry file bytes.
	 */
	async sendSignal(nodeId: string, request: MeshRelaySignalSendRequest): Promise<MeshRelaySignalSendResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		const sender = await this.requireActiveNode(nodeId);
		if ('ok' in sender) return sender;
		if (typeof request.to !== 'string' || !isValidMeshNodeId(request.to)) return failed(400, 'invalid_target');
		if (request.to === nodeId) return failed(400, 'invalid_target');
		if (typeof request.payload !== 'string' || request.payload.length === 0) {
			return failed(400, 'invalid_payload');
		}
		const target = await this.resolveNode(request.to);
		if (!target || target.status !== 'active') return failed(404, 'unknown_target');
		const result = this.signals.enqueue(nodeId, request.to, request.payload);
		if (!result.ok) {
			return failed(result.reason === 'payload_too_large' ? 413 : 429, result.reason);
		}
		return {ok: true};
	}

	/** Returns and removes the signals waiting for [nodeId], optionally long-polling. */
	async pollSignals(nodeId: string, request: MeshRelaySignalPollRequest): Promise<MeshRelaySignalPollResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		const node = await this.requireActiveNode(nodeId);
		if ('ok' in node) return node;
		const {limit, waitMs} = request;
		if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0)) {
			return failed(400, 'invalid_limit');
		}
		if (waitMs !== undefined && (typeof waitMs !== 'number' || !Number.isSafeInteger(waitMs) || waitMs < 0)) {
			return failed(400, 'invalid_wait');
		}
		const cap = Math.min(limit ?? MESH_SIGNAL_DEFAULT_POLL_LIMIT, MESH_SIGNAL_DEFAULT_POLL_LIMIT);
		await this.signals.wait(nodeId, Math.min(waitMs ?? 0, MESH_SIGNAL_DEFAULT_MAX_WAIT_MS));
		return {ok: true, signals: this.signals.take(nodeId, cap)};
	}

	async ack(
		nodeId: string,
		request: {origin: string; seq: number},
		now: Date = this.now(),
	): Promise<MeshRelayAckResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		const active = await this.requireActiveNode(nodeId);
		if ('ok' in active) return active;
		if (!isNonNegativeSafeInteger(request.seq)) return failed(400, 'invalid_cursor');
		const origin = await this.resolveNode(request.origin);
		if (!origin) return failed(400, 'unknown_origin');
		const seq = BigInt(request.seq);
		const existing = await this.repository.getCursor(nodeId, request.origin);
		let ackedSeq = seq;
		if (existing && existing.last_acked_seq > seq) ackedSeq = existing.last_acked_seq;
		if (!existing || ackedSeq !== existing.last_acked_seq) {
			await this.repository.putCursor(nodeId, request.origin, ackedSeq, now);
		}
		await this.touchNodeSync(active, now);
		return {ok: true, ackedSeq: Number(ackedSeq)};
	}

	async resync(
		nodeId: string,
		request: {cursors: Record<string, number>},
		now: Date = this.now(),
	): Promise<MeshRelayResyncResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		const active = await this.requireActiveNode(nodeId);
		if ('ok' in active) return active;
		if (!isRecord(request.cursors)) return failed(400, 'invalid_cursors');
		const entries: Array<{origin: string; seq: number}> = [];
		for (const [origin, seq] of Object.entries(request.cursors)) {
			if (!(await this.resolveNode(origin))) return failed(400, 'unknown_origin');
			if (!isNonNegativeSafeInteger(seq)) return failed(400, 'invalid_cursor');
			entries.push({origin, seq});
		}
		for (const entry of entries) {
			await this.repository.putCursor(nodeId, entry.origin, BigInt(entry.seq), now);
		}
		await this.touchNodeSync(active, now);
		return {ok: true, state: 'synced', lastSyncAt: now};
	}

	async isActiveNode(nodeId: string): Promise<boolean> {
		if (!this.config.enabled) return false;
		const node = await this.resolveNode(nodeId);
		return node?.status === 'active';
	}

	async listKnownNodeIds(): Promise<Array<string>> {
		const ids = new Set<string>();
		for (const seed of this.config.staticNodes) ids.add(seed.nodeId);
		for (const row of await this.repository.listNodes()) ids.add(row.node_id);
		return [...ids];
	}

	async registerNode(
		input: unknown,
		providedSecret: string,
		now: Date = this.now(),
	): Promise<MeshRelayRegistrationResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!this.config.registrationSecret) return failed(403, 'registration_disabled');
		if (!secretsEqual(this.config.registrationSecret, providedSecret)) {
			return failed(401, 'invalid_registration_secret');
		}
		const parsed = parseRegistrationInput(input);
		if (!parsed.ok) return parsed;
		const existingRow = await this.repository.getNode(parsed.nodeId);
		if (existingRow) {
			if (existingRow.status === 'revoked') return failed(409, 'node_revoked');
			if (existingRow.public_key !== parsed.publicKeyBase64Url) return failed(409, 'node_exists');
			return {ok: true, nodeId: existingRow.node_id, status: existingRow.status, created: false};
		}
		const staticNode = this.config.staticNodeById.get(parsed.nodeId);
		if (staticNode) {
			if (staticNode.publicKeyBase64Url !== parsed.publicKeyBase64Url) return failed(409, 'node_exists');
			return {ok: true, nodeId: staticNode.nodeId, status: 'active', created: false};
		}
		const row: MeshRelayNodeRow = {
			node_id: parsed.nodeId,
			public_key: parsed.publicKeyBase64Url,
			status: 'active',
			created_at: now,
			updated_at: now,
			last_sync_at: null,
		};
		await this.repository.upsertNode(row);
		meshRelayEventsTotal.inc('result="node_registered"');
		return {ok: true, nodeId: row.node_id, status: row.status, created: true};
	}

	async revokeNode(
		input: unknown,
		providedSecret: string,
		now: Date = this.now(),
	): Promise<MeshRelayRevocationResult> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!this.config.registrationSecret) return failed(403, 'registration_disabled');
		if (!secretsEqual(this.config.registrationSecret, providedSecret)) {
			return failed(401, 'invalid_registration_secret');
		}
		if (!isRecord(input) || typeof input.node_id !== 'string' || !isValidMeshNodeId(input.node_id)) {
			return failed(400, 'invalid_node_id');
		}
		const node = await this.resolveNode(input.node_id);
		if (!node) return failed(404, 'unknown_node');
		if (node.persisted) {
			if (node.status !== 'revoked') {
				await this.repository.putNodeStatus(node.nodeId, 'revoked', now);
				meshRelayEventsTotal.inc('result="node_revoked"');
			}
			return {ok: true, nodeId: node.nodeId, status: 'revoked'};
		}
		const row: MeshRelayNodeRow = {
			node_id: node.nodeId,
			public_key: node.publicKeyBase64Url,
			status: 'revoked',
			created_at: now,
			updated_at: now,
			last_sync_at: null,
		};
		await this.repository.upsertNode(row);
		meshRelayEventsTotal.inc('result="node_revoked"');
		return {ok: true, nodeId: node.nodeId, status: 'revoked'};
	}

	async activateDeviceNode(
		nodeId: string,
		publicKey: string,
		now: Date = this.now(),
	): Promise<{ok: true; created: boolean} | MeshRelayFailure> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		const parsed = parseRegistrationInput({node_id: nodeId, public_key: publicKey});
		if (!parsed.ok) return parsed;
		const existingRow = await this.repository.getNode(parsed.nodeId);
		if (existingRow) {
			if (existingRow.status === 'revoked') return failed(409, 'node_revoked');
			if (existingRow.public_key !== parsed.publicKeyBase64Url) return failed(409, 'node_exists');
			return {ok: true, created: false};
		}
		const staticNode = this.config.staticNodeById.get(parsed.nodeId);
		if (staticNode) {
			if (staticNode.publicKeyBase64Url !== parsed.publicKeyBase64Url) return failed(409, 'node_exists');
			return {ok: true, created: false};
		}
		const row: MeshRelayNodeRow = {
			node_id: parsed.nodeId,
			public_key: parsed.publicKeyBase64Url,
			status: 'active',
			created_at: now,
			updated_at: now,
			last_sync_at: null,
		};
		await this.repository.upsertNode(row);
		meshRelayEventsTotal.inc('result="node_registered"');
		return {ok: true, created: true};
	}

	async revokeDeviceNode(nodeId: string, now: Date = this.now()): Promise<{ok: true} | MeshRelayFailure> {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!isValidMeshNodeId(nodeId)) return failed(400, 'invalid_node_id');
		const node = await this.resolveNode(nodeId);
		if (!node) return failed(404, 'unknown_node');
		if (node.persisted) {
			if (node.status !== 'revoked') {
				await this.repository.putNodeStatus(node.nodeId, 'revoked', now);
				meshRelayEventsTotal.inc('result="node_revoked"');
			}
			return {ok: true};
		}
		const row: MeshRelayNodeRow = {
			node_id: node.nodeId,
			public_key: node.publicKeyBase64Url,
			status: 'revoked',
			created_at: now,
			updated_at: now,
			last_sync_at: null,
		};
		await this.repository.upsertNode(row);
		meshRelayEventsTotal.inc('result="node_revoked"');
		return {ok: true};
	}

	announceSeeder(nodeId: string, body: unknown, now: Date = this.now()): MeshRelaySeederAnnounceResult {
		const result = this.announceSwarmEntry(nodeId, body, 'seed', now);
		if (!result.ok) return result;
		return {ok: true, expiresAt: result.expiresAt};
	}

	withdrawSeeder(nodeId: string, body: unknown, now: Date = this.now()): {ok: true; removed: boolean} | MeshRelayFailure {
		return this.withdrawSwarm(nodeId, body, now);
	}

	querySeeders(_nodeId: string, body: unknown, now: Date = this.now()): MeshRelaySeederQueryResult {
		const result = this.querySwarm(_nodeId, body, now);
		if (!result.ok) return result;
		const seeders: Array<MeshSeederQueryEntry> = [];
		for (const peer of result.peers) {
			if (peer.role === 'seed') seeders.push({nodeId: peer.nodeId, descriptor: peer.descriptor});
		}
		return {ok: true, seeders};
	}

	announceSwarm(nodeId: string, body: unknown, now: Date = this.now()): MeshRelaySwarmAnnounceResult {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!isRecord(body)) return failed(400, 'invalid_request');
		if (body.role !== 'seed' && body.role !== 'leech') return failed(400, 'invalid_role');
		const result = this.announceSwarmEntry(nodeId, body, body.role, now);
		if (!result.ok) return result;
		return {ok: true, expiresAt: result.expiresAt};
	}

	withdrawSwarm(nodeId: string, body: unknown, now: Date = this.now()): {ok: true; removed: boolean} | MeshRelayFailure {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!isRecord(body)) return failed(400, 'invalid_request');
		if (typeof body.content_key !== 'string' || !MESH_SEEDER_CONTENT_KEY_PATTERN.test(body.content_key)) {
			return failed(400, 'invalid_content_key');
		}
		return {ok: true, removed: this.swarms.withdraw(nodeId, body.content_key, now.getTime())};
	}

	querySwarm(_nodeId: string, body: unknown, now: Date = this.now()): MeshRelaySwarmQueryResult {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!isRecord(body)) return failed(400, 'invalid_request');
		if (typeof body.content_key !== 'string' || !MESH_SEEDER_CONTENT_KEY_PATTERN.test(body.content_key)) {
			return failed(400, 'invalid_content_key');
		}
		return {ok: true, peers: this.swarms.query(body.content_key, now.getTime())};
	}

	private announceSwarmEntry(
		nodeId: string,
		body: unknown,
		role: MeshSwarmRole,
		now: Date,
	): MeshRelaySwarmAnnounceResult {
		if (!this.config.enabled) return failed(404, 'mesh_relay_disabled');
		if (!isRecord(body)) return failed(400, 'invalid_request');
		if (typeof body.content_key !== 'string' || !MESH_SEEDER_CONTENT_KEY_PATTERN.test(body.content_key)) {
			return failed(400, 'invalid_content_key');
		}
		if (typeof body.descriptor !== 'string' || body.descriptor.length === 0) {
			return failed(400, 'invalid_descriptor');
		}
		const descriptor = body.descriptor;
		try {
			const parsed = JSON.parse(descriptor) as unknown;
			if (!isRecord(parsed)) return failed(400, 'invalid_descriptor');
		} catch {
			return failed(400, 'invalid_descriptor');
		}
		let bitfield: string | undefined;
		if (body.bitfield !== undefined) {
			if (typeof body.bitfield !== 'string') return failed(400, 'invalid_bitfield');
			bitfield = body.bitfield;
		}
		const result = this.swarms.announce(nodeId, body.content_key, role, descriptor, bitfield, now.getTime());
		if (!result.ok) {
			const reason = role === 'seed' && result.reason === 'too_many_peers' ? 'too_many_seeders' : result.reason;
			return failed(result.status, reason);
		}
		return {ok: true, expiresAt: result.expiresAt};
	}

	async cleanup(now: Date = this.now()): Promise<MeshRelayCleanupResult> {
		if (!this.config.enabled) return {deleted: 0, expired: 0};
		this.signals.purgeExpired();
		this.swarms.cleanup(now.getTime());
		const persisted = await this.repository.listNodes();
		const origins = new Set<string>();
		for (const seed of this.config.staticNodes) origins.add(seed.nodeId);
		for (const row of persisted) origins.add(row.node_id);
		const cutoff = now.getTime() - this.config.retentionMs;
		let deleted = 0;
		let expired = 0;
		for (const origin of origins) {
			let cursor = INITIAL_SEQ;
			while (true) {
				const rows = await this.repository.listEventsAfter(origin, cursor, this.config.cleanupBatchSize);
				if (rows.length === 0) break;
				for (const row of rows) {
					if (row.received_at.getTime() > cutoff) continue;
					await this.repository.deleteEvent(origin, row.seq);
					deleted++;
					expired++;
					meshRelayEventsTotal.inc('result="expired"');
				}
				cursor = rows[rows.length - 1]!.seq;
				if (rows.length < this.config.cleanupBatchSize) break;
			}
		}
		return {deleted, expired};
	}
}
