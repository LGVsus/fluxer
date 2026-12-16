// SPDX-License-Identifier: AGPL-3.0-or-later

import type {KeyObject} from 'node:crypto';
import type {SignedFederationEvent} from '@app/api/federation/FederationEvent';
import {signFederationBytes} from '@app/api/federation/FederationCrypto';
import {buildRelayRequestSigningBytes} from '@app/api/federation/relay/RelayAuth';

export interface RelayPullBody {
	ok?: boolean;
	events?: Array<SignedFederationEvent>;
	next_seq?: number;
	has_more?: boolean;
	error?: string;
}

export interface RelayAckBody {
	ok?: boolean;
	acked_seq?: number;
	error?: string;
}

export interface RelayResyncBody {
	ok?: boolean;
	state?: string;
	last_sync_at?: string;
	error?: string;
}

export interface RelayTransportResponse<T> {
	status: number;
	body: T | null;
}

export interface IRelaySyncTransport {
	pull(input: {origin: string; afterSeq: number}): Promise<RelayTransportResponse<RelayPullBody>>;
	ack(input: {origin: string; seq: number}): Promise<RelayTransportResponse<RelayAckBody>>;
	resync(input: {cursors: Record<string, number>}): Promise<RelayTransportResponse<RelayResyncBody>>;
}

export interface HttpRelaySyncTransportOptions {
	baseUrl: string;
	timeoutMs: number;
	instanceId: string;
	keyId: string;
	privateKey: KeyObject;
	now?: () => Date;
}

export class HttpRelaySyncTransport implements IRelaySyncTransport {
	private readonly now: () => Date;

	constructor(private readonly options: HttpRelaySyncTransportOptions) {
		this.now = options.now ?? (() => new Date());
	}

	async pull(input: {origin: string; afterSeq: number}): Promise<RelayTransportResponse<RelayPullBody>> {
		return this.post<RelayPullBody>('/relay/v1/pull', {origin: input.origin, after_seq: input.afterSeq});
	}

	async ack(input: {origin: string; seq: number}): Promise<RelayTransportResponse<RelayAckBody>> {
		return this.post<RelayAckBody>('/relay/v1/ack', {origin: input.origin, seq: input.seq});
	}

	async resync(input: {cursors: Record<string, number>}): Promise<RelayTransportResponse<RelayResyncBody>> {
		return this.post<RelayResyncBody>('/relay/v1/resync', {cursors: input.cursors});
	}

	private async post<T>(path: string, payload: unknown): Promise<RelayTransportResponse<T>> {
		const body = JSON.stringify(payload);
		const timestamp = String(this.now().getTime());
		const signature = signFederationBytes(
			buildRelayRequestSigningBytes({method: 'POST', path, timestamp, body}),
			this.options.privateKey,
		);
		const response = await fetch(`${this.options.baseUrl}${path}`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-fluxer-instance-id': this.options.instanceId,
				'x-fluxer-key-id': this.options.keyId,
				'x-fluxer-timestamp': timestamp,
				'x-fluxer-signature': signature,
			},
			body,
			signal: AbortSignal.timeout(this.options.timeoutMs),
		});
		let parsed: T | null = null;
		const text = await response.text();
		if (text.length > 0) {
			try {
				parsed = JSON.parse(text) as T;
			} catch {
				parsed = null;
			}
		}
		return {status: response.status, body: parsed};
	}
}
