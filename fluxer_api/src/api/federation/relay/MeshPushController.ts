// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	MESH_PUSH_AUTH_HEADER,
	type MeshMessageJobPublisher,
	type MeshPushMessageJob,
	parseMeshPushMessageJob,
} from '@app/api/federation/relay/MeshInboxPushPublisher';
import type {MeshPushDelegationConfig} from '@app/api/federation/relay/MeshPushDelegationConfig';
import type {HonoApp, HonoEnv} from '@app/api/types/HonoEnv';
import {constantTimeEquals} from '@app/api/utils/SecretHash';
import type {Context} from 'hono';

export const MESH_PUSH_INBOX_PATH = '/mesh-push/inbox';
const MAX_BODY_BYTES = 65_536;

export interface MeshPushLogger {
	warn(meta: unknown, message: string): void;
}

export interface MeshPushControllerDeps {
	config: MeshPushDelegationConfig;
	publisher: MeshMessageJobPublisher;
	logger: MeshPushLogger;
}

function contentLengthTooLarge(ctx: Context<HonoEnv>): boolean {
	const length = Number(ctx.req.header('content-length') ?? '0');
	return Number.isFinite(length) && length > MAX_BODY_BYTES;
}

async function readJsonBody(
	ctx: Context<HonoEnv>,
): Promise<{ok: true; value: unknown} | {ok: false; status: 400 | 413}> {
	if (contentLengthTooLarge(ctx)) return {ok: false, status: 413};
	const raw = await ctx.req.text();
	if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return {ok: false, status: 413};
	try {
		return {ok: true, value: JSON.parse(raw) as unknown};
	} catch {
		return {ok: false, status: 400};
	}
}

function authorized(ctx: Context<HonoEnv>, expected: string): boolean {
	const provided = ctx.req.header(MESH_PUSH_AUTH_HEADER) ?? '';
	return constantTimeEquals(expected, provided);
}

export function MeshPushController(app: HonoApp, deps: MeshPushControllerDeps): void {
	app.post(MESH_PUSH_INBOX_PATH, async (ctx) => {
		const config = deps.config;
		if (config.centralEndpoint !== null || !config.centralSecret) {
			return ctx.json({ok: false, error: 'not_found'}, 404);
		}
		if (!authorized(ctx, config.centralSecret)) return ctx.json({ok: false, error: 'unauthorized'}, 401);

		const parsed = await readJsonBody(ctx);
		if (!parsed.ok) {
			return ctx.json({ok: false, error: parsed.status === 413 ? 'payload_too_large' : 'invalid_json'}, parsed.status);
		}
		const job: MeshPushMessageJob | null = parseMeshPushMessageJob(parsed.value);
		if (job === null) return ctx.json({ok: false, error: 'invalid_job'}, 400);

		const publisher = deps.publisher;
		const logger = deps.logger;
		try {
			const result = await publisher.publishMessage(job);
			if (result.ok) return ctx.json({ok: true});
			logger.warn({reason: result.reason, retryable: result.retryable}, 'Central mesh inbox push was not delivered');
			return ctx.json({ok: false, error: result.reason}, result.retryable ? 503 : 400);
		} catch (error) {
			logger.warn({err: error}, 'Central mesh inbox push publisher failed');
			return ctx.json({ok: false, error: 'request_failed'}, 503);
		}
	});
}
