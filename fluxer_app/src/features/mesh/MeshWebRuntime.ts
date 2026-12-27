// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	MeshInboxRelayClient,
	type MeshRegisteredDevice,
} from '@app/features/mesh/MeshInboxRelayClient';
import {type MeshInboxSyncResult, syncMeshInbox} from '@app/features/mesh/MeshInboxSync';
import {
	MESH_INBOX_MAX_TARGETS,
	type MeshSealedPayload,
	sealMeshEnvelope,
	type MeshTargetDevice,
	type MeshWebIdentity,
} from '@app/features/mesh/MeshWebCrypto';
import {
	type MeshLocalMessage,
	MeshLocalMessageStore,
	MeshWebIdentityStore,
} from '@app/features/mesh/MeshWebStore';

const DEFAULT_SYNC_INTERVAL_MS = 15_000;
const DEFAULT_ENVELOPE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_QUERY_USERS = 32;

export class MeshRuntimeError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'MeshRuntimeError';
		this.code = code;
	}
}

export interface MeshSessionInput {
	accountKey: string;
	userId: string;
	authToken: string;
	apiBaseUrl: string;
}

export type MeshRuntimeStatus = 'idle' | 'registering' | 'ready' | 'syncing' | 'error';

export interface MeshRuntimeSnapshot {
	readonly status: MeshRuntimeStatus;
	readonly accountKey: string | null;
	readonly userId: string | null;
	readonly nodeId: string | null;
	readonly lastSyncAt: string | null;
	readonly lastSync: MeshInboxSyncResult | null;
	readonly lastError: string | null;
}

export interface MeshSendInput {
	spaceId: string;
	channelId: string;
	recipientUserIds: Array<string>;
	kind?: MeshSealedPayload['kind'];
	body: Record<string, unknown>;
	messageId?: string;
	ttlMs?: number;
}

export interface MeshSendResult {
	messageId: string;
	targetCount: number;
	expiresAt: string;
}

export interface MeshMessageEvent {
	accountKey: string;
	message: MeshLocalMessage;
}

export interface MeshWebRuntimeOptions {
	identityStore: Pick<MeshWebIdentityStore, 'loadOrCreate'>;
	messageStore: Pick<MeshLocalMessageStore, 'putMessage' | 'listBySpace'>;
	fetchImpl?: typeof fetch;
	now?: () => number;
	autoSync?: boolean;
	syncIntervalMs?: number;
	envelopeTtlMs?: number;
}

interface ActiveMeshSession extends MeshSessionInput {
	identity: MeshWebIdentity;
	relay: MeshInboxRelayClient;
	timer: ReturnType<typeof setInterval> | null;
	wakeListenersInstalled: boolean;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function snapshotIdle(): MeshRuntimeSnapshot {
	return {
		status: 'idle',
		accountKey: null,
		userId: null,
		nodeId: null,
		lastSyncAt: null,
		lastSync: null,
		lastError: null,
	};
}

function assertNonEmpty(value: string, label: string): void {
	if (value.trim().length === 0) {
		throw new MeshRuntimeError('invalid_session', `Mesh session ${label} is required`);
	}
}

export class MeshWebRuntime {
	private readonly identityStore: Pick<MeshWebIdentityStore, 'loadOrCreate'>;
	private readonly messageStore: Pick<MeshLocalMessageStore, 'putMessage' | 'listBySpace'>;
	private readonly fetchImpl: typeof fetch | undefined;
	private readonly now: () => number;
	private readonly autoSync: boolean;
	private readonly syncIntervalMs: number;
	private readonly envelopeTtlMs: number;
	private active: ActiveMeshSession | null = null;
	private syncPromise: Promise<MeshInboxSyncResult> | null = null;
	private generation = 0;
	private snapshot: MeshRuntimeSnapshot = snapshotIdle();
	private readonly listeners = new Set<(snapshot: MeshRuntimeSnapshot) => void>();
	private readonly messageListeners = new Set<(event: MeshMessageEvent) => void>();

	constructor(options: MeshWebRuntimeOptions) {
		this.identityStore = options.identityStore;
		this.messageStore = options.messageStore;
		this.fetchImpl = options.fetchImpl;
		this.now = options.now ?? (() => Date.now());
		this.autoSync = options.autoSync ?? true;
		this.syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
		this.envelopeTtlMs = options.envelopeTtlMs ?? DEFAULT_ENVELOPE_TTL_MS;
	}

	getSnapshot(): MeshRuntimeSnapshot {
		return this.snapshot;
	}

	subscribe(listener: (snapshot: MeshRuntimeSnapshot) => void): () => void {
		this.listeners.add(listener);
		listener(this.snapshot);
		return () => {
			this.listeners.delete(listener);
		};
	}

	subscribeMessages(listener: (event: MeshMessageEvent) => void): () => void {
		this.messageListeners.add(listener);
		return () => {
			this.messageListeners.delete(listener);
		};
	}

	async activate(input: MeshSessionInput): Promise<MeshRuntimeSnapshot> {
		assertNonEmpty(input.accountKey, 'account key');
		assertNonEmpty(input.userId, 'user id');
		assertNonEmpty(input.authToken, 'auth token');
		assertNonEmpty(input.apiBaseUrl, 'API base URL');
		const existing = this.active;
		if (
			existing &&
			existing.accountKey === input.accountKey &&
			existing.userId === input.userId &&
			existing.apiBaseUrl === input.apiBaseUrl
		) {
			existing.authToken = input.authToken;
			return this.syncNow().then(() => this.snapshot);
		}
		this.stopInternal();
		const generation = ++this.generation;
		const stores = this.resolveStores();
		const identity = await stores.identityStore.loadOrCreate(input.accountKey);
		if (generation !== this.generation) return this.snapshot;
		const relay = new MeshInboxRelayClient({
			identity,
			baseUrl: input.apiBaseUrl,
			fetchImpl: this.fetchImpl,
			now: this.now,
		});
		const session: ActiveMeshSession = {
			...input,
			identity,
			relay,
			timer: null,
			wakeListenersInstalled: false,
		};
		this.active = session;
		this.setSnapshot({
			status: 'registering',
			accountKey: input.accountKey,
			userId: input.userId,
			nodeId: identity.nodeId,
			lastSyncAt: null,
			lastSync: null,
			lastError: null,
		});
		try {
			await relay.registerDevice({userId: input.userId, authToken: input.authToken});
		} catch (error) {
			if (this.active === session) {
				this.stopInternal();
				this.setSnapshot({...snapshotIdle(), status: 'error', lastError: errorMessage(error)});
			}
			throw error;
		}
		if (this.active !== session || generation !== this.generation) return this.snapshot;
		this.installWakeListeners(session);
		if (this.autoSync && this.syncIntervalMs > 0) {
			session.timer = setInterval(() => this.wake(), this.syncIntervalMs);
		}
		this.setSnapshot({status: 'ready', lastError: null});
		try {
			await this.syncNow();
		} catch {
			return this.snapshot;
		}
		return this.snapshot;
	}

	deactivate(expectedAccountKey?: string): void {
		if (expectedAccountKey !== undefined && this.active?.accountKey !== expectedAccountKey) return;
		this.stopInternal();
		this.setSnapshot(snapshotIdle());
	}

	async syncNow(): Promise<MeshInboxSyncResult> {
		const session = this.active;
		if (!session) throw new MeshRuntimeError('not_active', 'Mesh session is not active');
		if (this.syncPromise) return this.syncPromise;
		const generation = this.generation;
		const stores = this.resolveStores();
		const promise = (async () => {
			if (this.active === session && generation === this.generation) {
				this.setSnapshot({status: 'syncing', lastError: null});
			}
			try {
				const result = await syncMeshInbox({
					identity: session.identity,
					relay: session.relay,
					isCancelled: () => this.active !== session || generation !== this.generation,
					onOpened: async ({envelope, payload}) => {
						const message: MeshLocalMessage = {
							message_id: payload.message_id,
							sender_node_id: envelope.sender_node_id,
							space_id: payload.space_id,
							kind: payload.kind,
							body: payload.body,
							created_at: envelope.created_at,
							expires_at: envelope.expires_at,
							received_at: new Date(this.now()).toISOString(),
						};
						await stores.messageStore.putMessage(session.accountKey, message);
						this.emitMessage({accountKey: session.accountKey, message});
					},
					onRejected: () => {},
				});
				if (this.active === session && generation === this.generation) {
					this.setSnapshot({
						status: 'ready',
						lastSyncAt: new Date(this.now()).toISOString(),
						lastSync: result,
						lastError: null,
					});
				}
				return result;
			} catch (error) {
				if (this.active === session && generation === this.generation) {
					this.setSnapshot({status: 'error', lastError: errorMessage(error)});
				}
				throw error;
			}
		})();
		this.syncPromise = promise;
		try {
			return await promise;
		} finally {
			if (this.syncPromise === promise) this.syncPromise = null;
		}
	}

	async sendMessage(input: MeshSendInput): Promise<MeshSendResult> {
		const session = this.active;
		if (!session) throw new MeshRuntimeError('not_active', 'Mesh session is not active');
		const stores = this.resolveStores();
		if (!Array.isArray(input.recipientUserIds) || input.recipientUserIds.length === 0) {
			throw new MeshRuntimeError('invalid_recipients', 'At least one recipient user is required');
		}
		const recipientUserIds = [...new Set(input.recipientUserIds)];
		const targetsByNode = new Map<string, MeshTargetDevice>();
		for (let offset = 0; offset < recipientUserIds.length; offset += MAX_QUERY_USERS) {
			const users = await session.relay.queryDevices({
				channelId: input.channelId,
				userIds: recipientUserIds.slice(offset, offset + MAX_QUERY_USERS),
				authToken: session.authToken,
			});
			for (const user of users) {
				for (const device of user.devices) {
					if (device.node_id === session.identity.nodeId) continue;
					targetsByNode.set(device.node_id, {
						nodeId: device.node_id,
						encryptionPublicKey: device.encryption_public_key,
					});
				}
			}
		}
		const targets = [...targetsByNode.values()];
		if (targets.length === 0) {
			throw new MeshRuntimeError('no_target_devices', 'Recipients have no active Mesh devices');
		}
		if (targets.length > MESH_INBOX_MAX_TARGETS) {
			throw new MeshRuntimeError('too_many_target_devices', 'Too many recipient devices in one message');
		}
		const messageId =
			input.messageId ?? `msg_${globalThis.crypto.randomUUID().replaceAll('-', '')}`;
		if (!MESSAGE_ID_PATTERN.test(messageId)) {
			throw new MeshRuntimeError('invalid_message_id', 'Mesh message id is invalid');
		}
		const ttlMs = input.ttlMs ?? this.envelopeTtlMs;
		if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
			throw new MeshRuntimeError('invalid_ttl', 'Mesh message TTL is invalid');
		}
		const nowMs = this.now();
		const createdAt = new Date(nowMs);
		const expiresAt = new Date(nowMs + ttlMs);
		const kind = input.kind ?? 'message';
		const sealed = await sealMeshEnvelope({
			identity: session.identity,
			messageId,
			spaceId: input.spaceId,
			targets,
			payload: {
				message_id: messageId,
				space_id: input.spaceId,
				kind,
				body: input.body,
			},
			createdAt,
			expiresAt,
		});
		const queued = await session.relay.enqueue({
			messageId,
			spaceId: input.spaceId,
			targetDevices: targets.map((target) => target.nodeId),
			envelope: sealed.serialized,
		});
		const message: MeshLocalMessage = {
			message_id: messageId,
			sender_node_id: session.identity.nodeId,
			space_id: input.spaceId,
			kind,
			body: input.body,
			created_at: createdAt.toISOString(),
			expires_at: expiresAt.toISOString(),
			received_at: createdAt.toISOString(),
		};
		await stores.messageStore.putMessage(session.accountKey, message);
		this.emitMessage({accountKey: session.accountKey, message});
		return {
			messageId,
			targetCount: queued.targetCount,
			expiresAt: queued.expiresAt,
		};
	}

	async listLocalMessages(spaceId: string): Promise<Array<MeshLocalMessage>> {
		const session = this.active;
		if (!session) throw new MeshRuntimeError('not_active', 'Mesh session is not active');
		return this.resolveStores().messageStore.listBySpace(session.accountKey, spaceId);
	}

	listRegisteredDevices(): Promise<Array<MeshRegisteredDevice>> {
		const session = this.active;
		if (!session) throw new MeshRuntimeError('not_active', 'Mesh session is not active');
		return session.relay.listOwnDevices(session.authToken);
	}

	revokeOwnDevice(nodeId: string): Promise<{revoked: boolean}> {
		const session = this.active;
		if (!session) throw new MeshRuntimeError('not_active', 'Mesh session is not active');
		return session.relay.revokeDevice({nodeId, authToken: session.authToken});
	}

	private resolveStores(): {
		identityStore: Pick<MeshWebIdentityStore, 'loadOrCreate'>;
		messageStore: Pick<MeshLocalMessageStore, 'putMessage' | 'listBySpace'>;
	} {
		return {identityStore: this.identityStore, messageStore: this.messageStore};
	}

	private installWakeListeners(session: ActiveMeshSession): void {
		if (typeof window === 'undefined' || session.wakeListenersInstalled) return;
		window.addEventListener('online', this.wake);
		window.addEventListener('focus', this.wake);
		if (typeof document !== 'undefined') {
			document.addEventListener('visibilitychange', this.onVisibilityChange);
		}
		session.wakeListenersInstalled = true;
	}

	private removeWakeListeners(session: ActiveMeshSession): void {
		if (typeof window !== 'undefined') {
			window.removeEventListener('online', this.wake);
			window.removeEventListener('focus', this.wake);
		}
		if (typeof document !== 'undefined') {
			document.removeEventListener('visibilitychange', this.onVisibilityChange);
		}
		session.wakeListenersInstalled = false;
	}

	private readonly wake = (): void => {
		if (!this.active) return;
		void this.syncNow().catch(() => {});
	};

	private readonly onVisibilityChange = (): void => {
		if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
			this.wake();
		}
	};

	private stopInternal(): void {
		const session = this.active;
		this.active = null;
		this.generation++;
		this.syncPromise = null;
		if (!session) return;
		if (session.timer !== null) {
			clearInterval(session.timer);
			session.timer = null;
		}
		this.removeWakeListeners(session);
	}

	private setSnapshot(partial: Partial<MeshRuntimeSnapshot>): void {
		this.snapshot = {...this.snapshot, ...partial};
		for (const listener of this.listeners) {
			listener(this.snapshot);
		}
	}

	private emitMessage(event: MeshMessageEvent): void {
		for (const listener of this.messageListeners) {
			listener(event);
		}
	}
}

