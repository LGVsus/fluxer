// SPDX-License-Identifier: AGPL-3.0-or-later

import {RequestError, TimeoutError} from '@nats-io/transport-node';
import type {INatsConnectionManager} from '@pkgs/nats/src/INatsConnectionManager';

export const MESH_PUSH_MESSAGE_SUBJECT = 'push.job.message';
export const MESH_PUSH_MESSAGE_TIMEOUT_MS = 100_000;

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

export type MeshMessageJobPublishResult =
	| {ok: true}
	| {ok: false; reason: string; retryable: boolean};

export interface MeshMessageJobPublisher {
	publishMessage(job: MeshPushMessageJob): Promise<MeshMessageJobPublishResult>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const NON_RETRYABLE_REASONS = new Set(['invalid_job', 'invalid_response']);

function decodePublishResponse(responseText: string): MeshMessageJobPublishResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(responseText) as unknown;
	} catch {
		return {ok: false, reason: 'invalid_response', retryable: false};
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return {ok: false, reason: 'invalid_response', retryable: false};
	}
	const response = parsed as Record<string, unknown>;
	if (response.ok === true) return {ok: true};
	const reason =
		typeof response.error === 'string' && response.error.length > 0 ? response.error : 'invalid_response';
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
		return decodePublishResponse(responseText);
	}
}
