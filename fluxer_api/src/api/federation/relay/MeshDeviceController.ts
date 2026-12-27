// SPDX-License-Identifier: AGPL-3.0-or-later

import {getMeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import {DefaultUserOnly, LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {getMeshDeviceService} from '@app/api/middleware/ServiceSingletons';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp, HonoEnv} from '@app/api/types/HonoEnv';
import type {Context} from 'hono';
import type {ContentfulStatusCode} from 'hono/utils/http-status';

async function readJsonBody(ctx: Context<HonoEnv>, maxBytes: number): Promise<{ok: true; body: unknown} | {ok: false; status: 400 | 413; reason: string}> {
	const contentLength = Number(ctx.req.header('content-length') ?? '0');
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		return {ok: false, status: 413, reason: 'payload_too_large'};
	}
	const rawBody = await ctx.req.text();
	if (Buffer.byteLength(rawBody, 'utf8') > maxBytes) {
		return {ok: false, status: 413, reason: 'payload_too_large'};
	}
	try {
		return {ok: true, body: JSON.parse(rawBody) as unknown};
	} catch {
		return {ok: false, status: 400, reason: 'invalid_json'};
	}
}

export function MeshDeviceController(app: HonoApp): void {
	app.get(
		'/relay/v2/devices',
		RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SYNC),
		LoginRequired,
		DefaultUserOnly,
		async (ctx) => {
			if (!getMeshRelayConfig().enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
			const result = await getMeshDeviceService().listOwn(ctx.get('user').id);
			if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
			return ctx.json({ok: true, devices: result.devices});
		},
	);

	app.post(
		'/relay/v2/devices',
		RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_NODE),
		LoginRequired,
		DefaultUserOnly,
		async (ctx) => {
			const config = getMeshRelayConfig();
			if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
			const parsed = await readJsonBody(ctx, config.maxEventBytes);
			if (!parsed.ok) return ctx.json({error: parsed.reason}, parsed.status);
			const result = await getMeshDeviceService().register(ctx.get('user').id, parsed.body);
			if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
			return ctx.json({ok: true, device: result.device, created: result.created}, result.created ? 201 : 200);
		},
	);

	app.post(
		'/relay/v2/devices/query',
		RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_SYNC),
		LoginRequired,
		DefaultUserOnly,
		async (ctx) => {
			const config = getMeshRelayConfig();
			if (!config.enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
			const parsed = await readJsonBody(ctx, config.maxEventBytes);
			if (!parsed.ok) return ctx.json({error: parsed.reason}, parsed.status);
			const result = await getMeshDeviceService().queryUsers(ctx.get('user').id, parsed.body);
			if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
			return ctx.json({ok: true, users: result.users});
		},
	);

	app.delete(
		'/relay/v2/devices/:node_id',
		RateLimitMiddleware(RateLimitConfigs.MESH_RELAY_NODE),
		LoginRequired,
		DefaultUserOnly,
		async (ctx) => {
			if (!getMeshRelayConfig().enabled) return ctx.json({error: 'mesh_relay_disabled'}, 404);
			const result = await getMeshDeviceService().revoke(ctx.get('user').id, ctx.req.param('node_id'));
			if (!result.ok) return ctx.json({error: result.reason}, result.status as ContentfulStatusCode);
			return ctx.json({ok: true, node_id: result.nodeId, revoked: result.revoked});
		},
	);
}
