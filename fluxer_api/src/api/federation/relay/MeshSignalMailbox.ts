// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Ephemeral mailbox for peer-to-peer signaling (WebRTC offers/answers/ICE and
 * "who has this file" queries) between mesh nodes.
 *
 * Nothing here is persisted or written to the signed event log: signals live in memory for
 * a short TTL and are removed as soon as the recipient polls them. The relay treats payloads
 * as opaque strings and never carries file bytes.
 */

export const MESH_SIGNAL_DEFAULT_TTL_MS = 2 * 60 * 1000;
export const MESH_SIGNAL_DEFAULT_MAX_PAYLOAD_BYTES = 16_000;
export const MESH_SIGNAL_DEFAULT_MAX_PER_NODE = 64;
export const MESH_SIGNAL_DEFAULT_MAX_PER_SENDER = 16;
export const MESH_SIGNAL_DEFAULT_MAX_WAIT_MS = 25_000;
export const MESH_SIGNAL_DEFAULT_POLL_LIMIT = 32;

export interface MeshSignal {
	id: string;
	from: string;
	payload: string;
	at: number;
}

export interface MeshSignalMailboxOptions {
	ttlMs?: number;
	maxPayloadBytes?: number;
	maxPerNode?: number;
	maxPerSender?: number;
	now?: () => number;
}

export type MeshSignalEnqueueResult =
	| {ok: true; id: string}
	| {ok: false; reason: 'payload_too_large' | 'mailbox_full' | 'sender_limit'};

export class MeshSignalMailbox {
	private readonly ttlMs: number;
	private readonly maxPayloadBytes: number;
	private readonly maxPerNode: number;
	private readonly maxPerSender: number;
	private readonly now: () => number;
	private readonly queues = new Map<string, Array<MeshSignal>>();
	private readonly waiters = new Map<string, Set<() => void>>();
	private counter = 0;

	constructor(options: MeshSignalMailboxOptions = {}) {
		this.ttlMs = options.ttlMs ?? MESH_SIGNAL_DEFAULT_TTL_MS;
		this.maxPayloadBytes = options.maxPayloadBytes ?? MESH_SIGNAL_DEFAULT_MAX_PAYLOAD_BYTES;
		this.maxPerNode = options.maxPerNode ?? MESH_SIGNAL_DEFAULT_MAX_PER_NODE;
		this.maxPerSender = options.maxPerSender ?? MESH_SIGNAL_DEFAULT_MAX_PER_SENDER;
		this.now = options.now ?? (() => Date.now());
	}

	get payloadLimitBytes(): number {
		return this.maxPayloadBytes;
	}

	private live(nodeId: string): Array<MeshSignal> {
		const queue = this.queues.get(nodeId);
		if (!queue) return [];
		const cutoff = this.now() - this.ttlMs;
		const fresh = queue.filter((signal) => signal.at > cutoff);
		if (fresh.length === 0) {
			this.queues.delete(nodeId);
			return [];
		}
		if (fresh.length !== queue.length) this.queues.set(nodeId, fresh);
		return fresh;
	}

	enqueue(from: string, to: string, payload: string): MeshSignalEnqueueResult {
		if (Buffer.byteLength(payload, 'utf8') > this.maxPayloadBytes) {
			return {ok: false, reason: 'payload_too_large'};
		}
		const queue = this.live(to);
		if (queue.length >= this.maxPerNode) return {ok: false, reason: 'mailbox_full'};
		if (queue.filter((signal) => signal.from === from).length >= this.maxPerSender) {
			return {ok: false, reason: 'sender_limit'};
		}
		this.counter += 1;
		const signal: MeshSignal = {
			id: `${this.now().toString(36)}-${this.counter.toString(36)}`,
			from,
			payload,
			at: this.now(),
		};
		queue.push(signal);
		this.queues.set(to, queue);
		const waiting = this.waiters.get(to);
		if (waiting) {
			for (const wake of [...waiting]) wake();
		}
		return {ok: true, id: signal.id};
	}

	/** Removes and returns up to [limit] live signals for [nodeId], oldest first. */
	take(nodeId: string, limit: number = MESH_SIGNAL_DEFAULT_POLL_LIMIT): Array<MeshSignal> {
		const queue = this.live(nodeId);
		if (queue.length === 0) return [];
		const taken = queue.slice(0, limit);
		const rest = queue.slice(limit);
		if (rest.length === 0) this.queues.delete(nodeId);
		else this.queues.set(nodeId, rest);
		return taken;
	}

	pending(nodeId: string): number {
		return this.live(nodeId).length;
	}

	/** Resolves when a signal for [nodeId] arrives or after [waitMs], whichever is first. */
	wait(nodeId: string, waitMs: number): Promise<void> {
		if (waitMs <= 0 || this.pending(nodeId) > 0) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const waiting = this.waiters.get(nodeId) ?? new Set<() => void>();
			this.waiters.set(nodeId, waiting);
			const finish = () => {
				clearTimeout(timer);
				waiting.delete(finish);
				if (waiting.size === 0) this.waiters.delete(nodeId);
				resolve();
			};
			const timer = setTimeout(finish, waitMs);
			waiting.add(finish);
		});
	}

	/** Drops every expired signal. Returns how many were removed. */
	purgeExpired(): number {
		let removed = 0;
		for (const nodeId of [...this.queues.keys()]) {
			const before = this.queues.get(nodeId)?.length ?? 0;
			removed += before - this.live(nodeId).length;
		}
		return removed;
	}
}
