// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	buildMeshDeviceRegistrationSigningBytes,
	buildRelaySigningBytes,
	type MeshWebIdentity,
	signMeshBytes,
} from '@app/features/mesh/MeshWebCrypto';

export class MeshRelayHttpError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string) {
		super(`Mesh relay request failed: ${code} (HTTP ${status})`);
		this.name = 'MeshRelayHttpError';
		this.status = status;
		this.code = code;
	}
}

export interface MeshInboxRelayEntry {
	message_id: string;
	sender_node_id: string;
	space_id: string;
	envelope: string;
	expires_at: string;
	target_count: number;
}

export interface MeshInboxPullPage {
	entries: Array<MeshInboxRelayEntry>;
	hasMore: boolean;
}

export interface MeshRegisteredDevice {
	user_id: string;
	node_id: string;
	signing_public_key: string;
	encryption_public_key: string;
	created_at: string;
	updated_at: string;
}

export interface MeshDeviceQueryResult {
	user_id: string;
	devices: Array<MeshRegisteredDevice>;
}

export interface MeshInboxRelayClientOptions {
	identity: MeshWebIdentity;
	baseUrl?: string;
	fetchImpl?: typeof fetch;
	now?: () => number;
}

export class MeshInboxRelayClient {
	private readonly identity: MeshWebIdentity;
	private readonly baseUrl: string;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => number;

	constructor(options: MeshInboxRelayClientOptions) {
		this.identity = options.identity;
		this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.now = options.now ?? (() => Date.now());
	}

	async registerNode(registrationSecret: string): Promise<{nodeId: string; created: boolean}> {
		const payload = {
			node_id: this.identity.nodeId,
			public_key: this.identity.signingPublicKey,
		};
		const response = await this.fetchImpl(this.resolveUrl('/relay/v2/nodes'), {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-fluxer-registration-secret': registrationSecret,
			},
			body: JSON.stringify(payload),
		});
		const result = await parseRelayResponse<{node_id: string; created: boolean}>(response);
		return {nodeId: result.node_id, created: result.created};
	}

	async registerDevice(input: {userId: string; authToken: string}): Promise<{device: MeshRegisteredDevice; created: boolean}> {
		const timestamp = String(this.now());
		const proof = await signMeshBytes(
			buildMeshDeviceRegistrationSigningBytes({
				userId: input.userId,
				timestamp,
				nodeId: this.identity.nodeId,
				signingPublicKey: this.identity.signingPublicKey,
				encryptionPublicKey: this.identity.encryptionPublicKey,
			}),
			this.identity.signingKeyPair.privateKey,
		);
		const result = await this.authenticatedRequest<{device: MeshRegisteredDevice; created: boolean}>(
			'/relay/v2/devices',
			'POST',
			input.authToken,
			{
				node_id: this.identity.nodeId,
				signing_public_key: this.identity.signingPublicKey,
				encryption_public_key: this.identity.encryptionPublicKey,
				timestamp,
				proof,
			},
		);
		return {device: result.device, created: result.created};
	}

	async listOwnDevices(authToken: string): Promise<Array<MeshRegisteredDevice>> {
		const result = await this.authenticatedRequest<{devices: Array<MeshRegisteredDevice>}>(
			'/relay/v2/devices',
			'GET',
			authToken,
		);
		return result.devices;
	}

	async queryDevices(input: {
		channelId: string;
		userIds: Array<string>;
		authToken: string;
	}): Promise<Array<MeshDeviceQueryResult>> {
		const result = await this.authenticatedRequest<{users: Array<MeshDeviceQueryResult>}>(
			'/relay/v2/devices/query',
			'POST',
			input.authToken,
			{channel_id: input.channelId, user_ids: input.userIds},
		);
		return result.users;
	}

	async revokeDevice(input: {nodeId: string; authToken: string}): Promise<{revoked: boolean}> {
		const result = await this.authenticatedRequest<{revoked: boolean}>(
			`/relay/v2/devices/${encodeURIComponent(input.nodeId)}`,
			'DELETE',
			input.authToken,
		);
		return {revoked: result.revoked};
	}

	async enqueue(input: {
		messageId: string;
		spaceId: string;
		targetDevices: Array<string>;
		envelope: string;
	}): Promise<{duplicate: boolean; targetCount: number; expiresAt: string}> {
		const result = await this.signedPost<{duplicate: boolean; target_count: number; expires_at: string}>(
			'/relay/v2/inbox/enqueue',
			{
				message_id: input.messageId,
				space_id: input.spaceId,
				target_devices: input.targetDevices,
				envelope: input.envelope,
			},
		);
		return {
			duplicate: result.duplicate,
			targetCount: result.target_count,
			expiresAt: result.expires_at,
		};
	}

	async pullInbox(options: {limit?: number} = {}): Promise<MeshInboxPullPage> {
		const payload = options.limit === undefined ? {} : {limit: options.limit};
		const result = await this.signedPost<{entries: Array<MeshInboxRelayEntry>; has_more: boolean}>(
			'/relay/v2/inbox/pull',
			payload,
		);
		return {entries: result.entries, hasMore: result.has_more};
	}

	async ackInbox(input: {senderNodeId: string; messageId: string}): Promise<{remaining: number; deleted: boolean}> {
		const result = await this.signedPost<{remaining: number; deleted: boolean}>('/relay/v2/inbox/ack', {
			sender_node_id: input.senderNodeId,
			message_id: input.messageId,
		});
		return {remaining: result.remaining, deleted: result.deleted};
	}

	private resolveUrl(path: string): string {
		if (this.baseUrl.length === 0) return path;
		return `${this.baseUrl}${path}`;
	}

	private async authenticatedRequest<T>(
		path: string,
		method: 'GET' | 'POST' | 'DELETE',
		authToken: string,
		payload?: unknown,
	): Promise<T> {
		const url = this.resolveUrl(path);
		const headers: Record<string, string> = {
			Authorization: authToken,
		};
		let body: string | undefined;
		if (payload !== undefined) {
			headers['content-type'] = 'application/json';
			body = JSON.stringify(payload);
		}
		const response = await this.fetchImpl(url, {
			method,
			headers,
			body,
		});
		return parseRelayResponse<T>(response);
	}

	private async signedPost<T>(path: string, payload: unknown): Promise<T> {
		const url = this.resolveUrl(path);
		const body = JSON.stringify(payload);
		const timestamp = String(this.now());
		const signingPath = this.externallyVisiblePath(url);
		const signature = await signMeshBytes(
			await buildRelaySigningBytes({method: 'POST', path: signingPath, timestamp, body}),
			this.identity.signingKeyPair.privateKey,
		);
		const response = await this.fetchImpl(url, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-fluxer-node-id': this.identity.nodeId,
				'x-fluxer-timestamp': timestamp,
				'x-fluxer-signature': signature,
			},
			body,
		});
		return parseRelayResponse<T>(response);
	}

	private externallyVisiblePath(url: string): string {
		const base = typeof globalThis.location?.href === 'string' ? globalThis.location.href : 'http://localhost/';
		const parsed = new URL(url, base);
		let pathname = parsed.pathname;
		if (this.baseUrl.length > 0) {
			const parsedBase = new URL(this.baseUrl, base);
			const prefix = parsedBase.pathname.replace(/\/+$/, '');
			if (prefix.length > 0 && (pathname === prefix || pathname.startsWith(`${prefix}/`))) {
				pathname = pathname.slice(prefix.length) || '/';
			}
		}
		return `${pathname}${parsed.search}`;
	}
}

async function parseRelayResponse<T>(response: Response): Promise<T> {
	let parsed: unknown;
	try {
		parsed = await response.json();
	} catch {
		if (!response.ok) throw new MeshRelayHttpError(response.status, `http_${response.status}`);
		throw new MeshRelayHttpError(response.status, 'invalid_json');
	}
	if (!response.ok) {
		const code =
			typeof parsed === 'object' && parsed !== null && typeof (parsed as {error?: unknown}).error === 'string'
				? (parsed as {error: string}).error
				: `http_${response.status}`;
		throw new MeshRelayHttpError(response.status, code);
	}
	if (typeof parsed !== 'object' || parsed === null) {
		throw new MeshRelayHttpError(response.status, 'invalid_response');
	}
	return parsed as T;
}
