// SPDX-License-Identifier: AGPL-3.0-or-later

import {RequestError, TimeoutError} from '@nats-io/transport-node';
import type {INatsConnectionManager} from '@pkgs/nats/src/INatsConnectionManager';

export const MESH_PUSH_MESSAGE_SUBJECT = 'push.job.message';
export const MESH_PUSH_MESSAGE_TIMEOUT_MS = 100_000;
export const MESH_PUSH_AUTH_HEADER = 'x-fluxer-mesh-push-auth';

const MAX_MESH_PUSH_USERS = 1_000;
const MAX_TITLE_LENGTH = 256;
const MAX_BODY_LENGTH = 1_024;
const MAX_URL_LENGTH = 2_048;
const MAX_TAG_LENGTH = 256;
const MAX_MESSAGE_ID_LENGTH = 128;
const SNOWFLAKE_PATTERN = /^\d{1,20}$/;
const GUILD_ID_PATTERN = /^(?:0|\d{1,20})$/;

export interface MeshPushNotification {
	title: string;
	body: string;
	icon: string;
	tag: string;
	notification_tag: string;
	url: string;
}

export interface MeshPushMessageJob {
	v: 1;
	guild_id: string;
	channel_id: string;
	message_id: string;
	notification: MeshPushNotification;
	user_ids: Array<string>;
}

export type MeshMessageJobPublishResult = {ok: true} | {ok: false; reason: string; retryable: boolean};

export interface MeshMessageJobPublisher {
	publishMessage(job: MeshPushMessageJob): Promise<MeshMessageJobPublishResult>;
}

export interface HttpMeshMessageJobPublisherOptions {
	endpoint: string;
	secret: string;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const NON_RETRYABLE_REASONS = new Set(['invalid_job', 'invalid_response']);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function parseNotification(value: unknown): MeshPushNotification | null {
	if (!isRecord(value)) return null;
	if (!isBoundedString(value.title, MAX_TITLE_LENGTH)) return null;
	if (!isBoundedString(value.body, MAX_BODY_LENGTH)) return null;
	if (!isBoundedString(value.icon, MAX_URL_LENGTH)) return null;
	if (!isBoundedString(value.tag, MAX_TAG_LENGTH)) return null;
	if (!isBoundedString(value.notification_tag, MAX_TAG_LENGTH)) return null;
	if (!isBoundedString(value.url, MAX_URL_LENGTH) || !value.url.startsWith('/')) return null;
	return {
		title: value.title,
		body: value.body,
		icon: value.icon,
		tag: value.tag,
		notification_tag: value.notification_tag,
		url: value.url,
	};
}

export function parseMeshPushMessageJob(value: unknown): MeshPushMessageJob | null {
	if (!isRecord(value)) return null;
	if (value.v !== 1) return null;
	if (typeof value.guild_id !== 'string' || !GUILD_ID_PATTERN.test(value.guild_id)) return null;
	if (typeof value.channel_id !== 'string' || !SNOWFLAKE_PATTERN.test(value.channel_id)) return null;
	if (!isBoundedString(value.message_id, MAX_MESSAGE_ID_LENGTH)) return null;
	const notification = parseNotification(value.notification);
	if (notification === null) return null;
	if (!Array.isArray(value.user_ids) || value.user_ids.length === 0 || value.user_ids.length > MAX_MESH_PUSH_USERS) {
		return null;
	}
	const userIds: Array<string> = [];
	for (const userId of value.user_ids) {
		if (typeof userId !== 'string' || !SNOWFLAKE_PATTERN.test(userId)) return null;
		userIds.push(userId);
	}
	return {
		v: 1,
		guild_id: value.guild_id,
		channel_id: value.channel_id,
		message_id: value.message_id,
		notification,
		user_ids: userIds,
	};
}

export function decodeMeshPushPublishResponse(responseText: string): MeshMessageJobPublishResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(responseText) as unknown;
	} catch {
		return {ok: false, reason: 'invalid_response', retryable: false};
	}
	if (!isRecord(parsed)) return {ok: false, reason: 'invalid_response', retryable: false};
	if (parsed.ok === true) return {ok: true};
	const reason = typeof parsed.error === 'string' && parsed.error.length > 0 ? parsed.error : 'invalid_response';
	return {ok: false, reason, retryable: !NON_RETRYABLE_REASONS.has(reason)};
}

function requestErrorReason(error: unknown): string {
	if (error instanceof RequestError && error.isNoResponders()) return 'no_responders';
	if (error instanceof TimeoutError) return 'timeout';
	return 'request_failed';
}

export class NatsMeshMessageJobPublisher implements MeshMessageJobPublisher {
	constructor(
		private readonly connectionManager: INatsConnectionManager,
		private readonly timeoutMs: number = MESH_PUSH_MESSAGE_TIMEOUT_MS,
	) {}

	async publishMessage(job: MeshPushMessageJob): Promise<MeshMessageJobPublishResult> {
		let responseText: string;
		try {
			if (this.connectionManager.isClosed()) {
				await this.connectionManager.connect();
			}
			const response = await this.connectionManager
				.getConnection()
				.request(MESH_PUSH_MESSAGE_SUBJECT, textEncoder.encode(JSON.stringify(job)), {
					timeout: this.timeoutMs,
				});
			responseText = textDecoder.decode(response.data);
		} catch (error) {
			return {ok: false, reason: requestErrorReason(error), retryable: true};
		}
		return decodeMeshPushPublishResponse(responseText);
	}
}

function decodeHttpPublishResponse(status: number, responseText: string): MeshMessageJobPublishResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(responseText) as unknown;
	} catch {
		if (status >= 200 && status < 300) return {ok: false, reason: 'invalid_response', retryable: false};
		return {ok: false, reason: `http_${status}`, retryable: true};
	}
	if (status >= 200 && status < 300 && isRecord(parsed) && parsed.ok === true) return {ok: true};
	if (isRecord(parsed) && typeof parsed.error === 'string' && parsed.error.length > 0) {
		const reason = parsed.error;
		return {ok: false, reason, retryable: !NON_RETRYABLE_REASONS.has(reason)};
	}
	if (status >= 200 && status < 300) return {ok: false, reason: 'invalid_response', retryable: false};
	return {ok: false, reason: `http_${status}`, retryable: true};
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export class HttpMeshMessageJobPublisher implements MeshMessageJobPublisher {
	private readonly endpoint: string;
	private readonly secret: string;
	private readonly timeoutMs: number;
	private readonly fetchImpl: typeof fetch;

	constructor(options: HttpMeshMessageJobPublisherOptions) {
		this.endpoint = options.endpoint;
		this.secret = options.secret;
		this.timeoutMs = options.timeoutMs ?? MESH_PUSH_MESSAGE_TIMEOUT_MS;
		this.fetchImpl = options.fetchImpl ?? fetch;
	}

	async publishMessage(job: MeshPushMessageJob): Promise<MeshMessageJobPublishResult> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);
		try {
			const response = await this.fetchImpl(this.endpoint, {
				method: 'POST',
				headers: {
					accept: 'application/json',
					'content-type': 'application/json',
					[MESH_PUSH_AUTH_HEADER]: this.secret,
				},
				body: JSON.stringify(job),
				signal: controller.signal,
			});
			const responseText = await response.text();
			return decodeHttpPublishResponse(response.status, responseText);
		} catch (error) {
			return {ok: false, reason: isAbortError(error) ? 'timeout' : 'request_failed', retryable: true};
		} finally {
			clearTimeout(timer);
		}
	}
}
