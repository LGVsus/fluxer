// SPDX-License-Identifier: AGPL-3.0-or-later

import {verifyRelayRequestAuth} from '@app/api/federation/relay/RelayAuth';
import {getRelayConfig} from '@app/api/federation/relay/RelayConfig';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {getRelayService} from '@app/api/middleware/ServiceSingletons';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp, HonoEnv} from '@app/api/types/HonoEnv';
import type {Context} from 'hono';
import type {ContentfulStatusCode} from 'hono/utils/http-status';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function authenticateSignedRequest(ctx: Context<HonoEnv>, rawBody: string) {
	const config = getRelayConfig();
	const url = new URL(ctx.req.url);
	return verifyRelayRequestAuth({
		config,
		method: ctx.req.method,
		path: `${url.pathname}${url.search}`,
		instanceId: ctx.req.header('x-fluxer-instance-id') ?? '',
		timestamp: ctx.req.header('x-fluxer-timestamp') ?? '',
		body: rawBody,
		signature: ctx.req.header('x-fluxer-signature') ?? '',
	});
}

function contentLengthTooLarge(ctx: Context<HonoEnv>, maxBytes: number): boolean {
	const contentLength = Number(ctx.req.header('content-length') ?? '0');
	return Number.isFinite(contentLength) && contentLength > maxBytes;
}

export function RelayController(app: HonoApp) {
	app.post('/relay/v1/events', RateLimitMiddleware(RateLimitConfigs.ACTIVITY_PUB_DOCUMENT), async (ctx) => {
		const config = getRelayConfig();
		if (!config.enabled) return ctx.json({error: 'relay_disabled'}, 404);
		if (contentLengthTooLarge(ctx, config.maxEventBytes)) {
			return ctx.json({error: 'payload_too_large'}, 413);
		}
		const keyId = ctx.req.header('x-fluxer-key-id') ?? '';
		const origin = ctx.req.header('x-fluxer-origin') ?? '';
		if (keyId.length === 0 || origin.length === 0) {
			return ctx.json({error: 'missing_federation_headers'}, 400);
		}
		const rawBody = await ctx.req.text();
		if (Buffer.byteLength(rawBody, 'utf8') > config.maxEventBytes) {
			return ctx.json({error: 'payload_too_large'}, 413);
		}
		let body: unknown;
		try {
			body = JSON.parse(rawBody) as unknown;
		} catch {
			return ctx.json({error: 'invalid_json'}, 400);
		}
		const result = await getRelayService().receive(body, {keyId, origin});
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, duplicate: result.duplicate}, 202);
	});

	app.post('/relay/v1/pull', RateLimitMiddleware(RateLimitConfigs.ACTIVITY_PUB_DOCUMENT), async (ctx) => {
		const config = getRelayConfig();
		if (!config.enabled) return ctx.json({error: 'relay_disabled'}, 404);
		if (contentLengthTooLarge(ctx, config.maxEventBytes)) {
			return ctx.json({error: 'payload_too_large'}, 413);
		}
		const rawBody = await ctx.req.text();
		if (Buffer.byteLength(rawBody, 'utf8') > config.maxEventBytes) {
			return ctx.json({error: 'payload_too_large'}, 413);
		}
		const auth = authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status);
		let body: unknown;
		try {
			body = JSON.parse(rawBody) as unknown;
		} catch {
			return ctx.json({error: 'invalid_json'}, 400);
		}
		if (!isRecord(body) || typeof body.origin !== 'string') {
			return ctx.json({error: 'invalid_request'}, 400);
		}
		const origin = body.origin;
		const afterSeqValue = body.after_seq;
		if (afterSeqValue !== undefined && typeof afterSeqValue !== 'number') {
			return ctx.json({error: 'invalid_cursor'}, 400);
		}
		const limitValue = body.limit;
		if (limitValue !== undefined && typeof limitValue !== 'number') {
			return ctx.json({error: 'invalid_limit'}, 400);
		}
		const result = await getRelayService().pull(auth.participant.instanceId, {
			origin,
			afterSeq: afterSeqValue ?? 0,
			limit: limitValue,
		});
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, events: result.events, next_seq: result.nextSeq, has_more: result.hasMore});
	});

	app.post('/relay/v1/ack', RateLimitMiddleware(RateLimitConfigs.ACTIVITY_PUB_DOCUMENT), async (ctx) => {
		const config = getRelayConfig();
		if (!config.enabled) return ctx.json({error: 'relay_disabled'}, 404);
		if (contentLengthTooLarge(ctx, config.maxEventBytes)) {
			return ctx.json({error: 'payload_too_large'}, 413);
		}
		const rawBody = await ctx.req.text();
		if (Buffer.byteLength(rawBody, 'utf8') > config.maxEventBytes) {
			return ctx.json({error: 'payload_too_large'}, 413);
		}
		const auth = authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status);
		let body: unknown;
		try {
			body = JSON.parse(rawBody) as unknown;
		} catch {
			return ctx.json({error: 'invalid_json'}, 400);
		}
		if (!isRecord(body) || typeof body.origin !== 'string' || typeof body.seq !== 'number') {
			return ctx.json({error: 'invalid_request'}, 400);
		}
		const result = await getRelayService().ack(auth.participant.instanceId, {
			origin: body.origin,
			seq: body.seq,
		});
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, acked_seq: result.ackedSeq});
	});

	app.post('/relay/v1/resync', RateLimitMiddleware(RateLimitConfigs.ACTIVITY_PUB_DOCUMENT), async (ctx) => {
		const config = getRelayConfig();
		if (!config.enabled) return ctx.json({error: 'relay_disabled'}, 404);
		if (contentLengthTooLarge(ctx, config.maxEventBytes)) {
			return ctx.json({error: 'payload_too_large'}, 413);
		}
		const rawBody = await ctx.req.text();
		if (Buffer.byteLength(rawBody, 'utf8') > config.maxEventBytes) {
			return ctx.json({error: 'payload_too_large'}, 413);
		}
		const auth = authenticateSignedRequest(ctx, rawBody);
		if (!auth.ok) return ctx.json({error: auth.reason}, auth.status);
		let body: unknown;
		try {
			body = JSON.parse(rawBody) as unknown;
		} catch {
			return ctx.json({error: 'invalid_json'}, 400);
		}
		if (!isRecord(body) || !isRecord(body.cursors)) {
			return ctx.json({error: 'invalid_cursors'}, 400);
		}
		const cursors: Record<string, number> = {};
		for (const [origin, seq] of Object.entries(body.cursors)) {
			if (typeof seq !== 'number') return ctx.json({error: 'invalid_cursor'}, 400);
			cursors[origin] = seq;
		}
		const result = await getRelayService().resync(auth.participant.instanceId, {cursors});
		if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
		return ctx.json({ok: true, state: result.state, last_sync_at: result.lastSyncAt.toISOString()});
	});
}
