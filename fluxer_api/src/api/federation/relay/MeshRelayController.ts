// SPDX-License-Identifier: AGPL-3.0-or-later

import {getMeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import {getMeshInboxService, getMeshRelayService} from '@app/api/middleware/ServiceSingletons';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import {isMeshStream, type MeshStream} from '@app/api/federation/mesh/MeshEvent';
import type {HonoApp, HonoEnv} from '@app/api/types/HonoEnv';
import type {Context} from 'hono';
import type {ContentfulStatusCode} from 'hono/utils/http-status';

const REGISTRATION_SECRET_HEADER = 'x-fluxer-registration-secret';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function contentLengthTooLarge(ctx: Context<HonoEnv>, maxBytes: number): boolean {
	const contentLength = Number(ctx.req.header('content-length') ?? '0');
	return Number.isFinite(contentLength) && contentLength > maxBytes;
}

async function readRawBody(ctx: Context<HonoEnv>, maxBytes: number): Promise<string | null> {
	if (contentLengthTooLarge(ctx, maxBytes)) return null;
	const rawBody = await ctx.req.text();
	if (Buffer.byteLength(rawBody, 'utf8') > maxBytes) return null;
	return rawBody;
}

function parseJsonBody(rawBody: string): {ok: true; body: unknown} | {ok: false} {
	try {
		return {ok: true, body: JSON.parse(rawBody) as unknown};
	} catch {
		return {ok: false};
	}
}

async function authenticateSignedRequest(ctx: Context<HonoEnv>, rawBody: string) {
	const url = new URL(ctx.req.url);
	return getMeshRelayService().authenticateRequest({
		method: ctx.req.method,
		path: `${url.pathname}${url.search}`,
		headers: {
			nodeId: ctx.req.header('x-fluxer-node-id') ?? '',
			timestamp: ctx.req.header('x-fluxer-timestamp') ?? '',
			signature: ctx.req.header('x-fluxer-signature') ?? '',
		},
		body: rawBody,
	});
}

export function MeshRelayController(app: HonoApp) {
	app.post('/relay/v2/nodes', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_NODE), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshRelayService().registerNode(
			parsed.body,
			ctx.req.header(REGISTRATION_SECRET_HEADER) ?? '',
		);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json(
			{ok: true, node_id: result.nodeId, status: result.status, created: result.created},
			result.created ? 201 : 200,
		);
	});

	app.post(
		'/relay/v2/nodes/revoke',
		RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_NODE),
		async (ctx) => {
			const config = getMeshRelayConfig();
			if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
			const rawBody = await readRawBody(ctx, config.maxEventBytes);
			if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
			const parsed = parseJsonBody(rawBody);
			if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
			const result = await getMeshRelayService().revokeNode(
				parsed.body,
				ctx.req.header(REGISTRATION_SECRET_HEADER) ?? '',
			);
			if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
			return ctx.json({ok: true, node_id: result.nodeId, status: result.status});
		},
	);

	app.post('/relay/v2/inbox/enqueue', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SYNC), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshInboxService().enqueue(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json(
			{
				ok: true,
				duplicate: result.duplicate,
				target_count: result.targetCount,
				expires_at: result.expiresAt.toISOString(),
			},
			result.duplicate ? 200 : 202,
		);
	});

	app.post('/relay/v2/inbox/pull', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SYNC), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshInboxService().pull(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, entries: result.entries, has_more: result.hasMore});
	});

	app.post('/relay/v2/inbox/ack', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SYNC), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshInboxService().ack(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, remaining: result.remaining, deleted: result.deleted});
	});

	app.post('/relay/v2/events', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SYNC), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshRelayService().receive(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, duplicate: result.duplicate}, 202);
	});

	app.post('/relay/v2/pull', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SYNC), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const body = parsed.body;
		if (!isRecord(body) || typeof body.origin !== 'string') {
			return ctx.json({error: 'invalid_request'}, 400);
		}
		if (body.after_seq !== undefined && typeof body.after_seq !== 'number') {
			return ctx.json({error: 'invalid_cursor'}, 400);
		}
		if (body.limit !== undefined && typeof body.limit !== 'number') {
			return ctx.json({error: 'invalid_limit'}, 400);
		}
		if (body.space_id !== undefined && typeof body.space_id !== 'string') {
			return ctx.json({error: 'invalid_space_id'}, 400);
		}
		let stream: MeshStream | undefined;
		if (body.stream !== undefined) {
			if (!isMeshStream(body.stream)) {
				return ctx.json({error: 'invalid_stream'}, 400);
			}
			stream = body.stream;
		}
		const afterSeq = body.after_seq ?? 0;
		const limit = body.limit;
		const spaceId = body.space_id;
		const result = await getMeshRelayService().pull(auth.node.nodeId, {
			origin: body.origin,
			afterSeq,
			limit,
			spaceId,
			stream,
		});
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({
			ok: true,
			events: result.events,
			next_seq: result.nextSeq,
			has_more: result.hasMore,
		});
	});

	app.post('/relay/v2/signal/send', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SIGNAL), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const body = parsed.body;
		if (!isRecord(body)) return ctx.json({error: 'invalid_request'}, 400);
		const result = await getMeshRelayService().sendSignal(auth.node.nodeId, {
			to: body.to,
			payload: body.payload,
		});
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true}, 202);
	});

	app.post('/relay/v2/signal/poll', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SIGNAL), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const body = parsed.body;
		if (!isRecord(body)) return ctx.json({error: 'invalid_request'}, 400);
		const result = await getMeshRelayService().pollSignals(auth.node.nodeId, {
			limit: body.limit,
			waitMs: body.wait_ms,
		});
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({
			ok: true,
			signals: result.signals.map((signal) => ({
				id: signal.id,
				from: signal.from,
				payload: signal.payload,
				at: signal.at,
			})),
		});
	});

	app.post('/relay/v2/seeders/announce', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SEEDERS), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshRelayService().announceSeeder(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, expires_at: result.expiresAt});
	});

	app.post('/relay/v2/seeders/withdraw', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SEEDERS), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshRelayService().withdrawSeeder(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, removed: result.removed});
	});

	app.post('/relay/v2/seeders/query', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SEEDERS), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshRelayService().querySeeders(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({
			ok: true,
			seeders: result.seeders.map((seeder) => ({
				node_id: seeder.nodeId,
				descriptor: seeder.descriptor,
			})),
		});
	});

	app.post('/relay/v2/swarms/announce', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SEEDERS), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshRelayService().announceSwarm(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, expires_at: result.expiresAt});
	});

	app.post('/relay/v2/swarms/withdraw', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SEEDERS), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshRelayService().withdrawSwarm(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, removed: result.removed});
	});

	app.post('/relay/v2/swarms/query', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SEEDERS), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const result = await getMeshRelayService().querySwarm(auth.node.nodeId, parsed.body);
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({
			ok: true,
			peers: result.peers.map((peer) => ({
				node_id: peer.nodeId,
				role: peer.role,
				...(peer.bitfield === undefined ? {} : {bitfield: peer.bitfield}),
				descriptor: peer.descriptor,
			})),
		});
	});

	app.post('/relay/v2/ack', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SYNC), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const body = parsed.body;
		if (!isRecord(body) || typeof body.origin !== 'string' || typeof body.seq !== 'number') {
			return ctx.json({error: 'invalid_request'}, 400);
		}
		const result = await getMeshRelayService().ack(auth.node.nodeId, {
			origin: body.origin,
			seq: body.seq,
		});
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, acked_seq: result.ackedSeq});
	});

	app.post('/relay/v2/resync', RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SYNC), async (ctx) => {
		const config = getMeshRelayConfig();
		if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
		const rawBody = await readRawBody(ctx, config.maxEventBytes);
		if (rawBody === null) return ctx.json({error: 'payload_too_large'}, 413);
		const auth = await authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status as ContentfulStatusCode);
		const parsed = parseJsonBody(rawBody);
		if (!parsed.ok) return ctx.json({error: 'invalid_json'}, 400);
		const body = parsed.body;
		if (!isRecord(body) || !isRecord(body.cursors)) {
			return ctx.json({error: 'invalid_cursors'}, 400);
		}
		const cursors: Record<string, number> = {};
		for (const [origin, seq] of Object.entries(body.cursors)) {
			if (typeof seq !== 'number') return ctx.json({error: 'invalid_cursor'}, 400);
			cursors[origin] = seq;
		}
		const result = await getMeshRelayService().resync(auth.node.nodeId, {cursors});
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({
			ok: true,
			state: result.state,
			last_sync_at: result.lastSyncAt.toISOString(),
		});
	});
}
