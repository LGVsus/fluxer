// SPDX-License-Identifier: AGPL-3.0-or-later

export const MESH_SWARM_CONTENT_KEY_PATTERN = /^[0-9a-f]{64}$/;
export const MESH_SWARM_DEFAULT_TTL_MS = 5 * 60 * 1000;
export const MESH_SWARM_MAX_DESCRIPTOR_BYTES = 64 * 1024;
export const MESH_SWARM_MAX_BITFIELD_BYTES = 4096;
export const MESH_SWARM_MAX_PER_CONTENT = 64;
export const MESH_SWARM_BITFIELD_PATTERN = /^[A-Za-z0-9_-]*$/;

export type MeshSwarmRole = 'seed' | 'leech';

export interface MeshSwarmEntry {
	nodeId: string;
	role: MeshSwarmRole;
	bitfield?: string;
	descriptor: string;
	expiresAt: number;
}

export interface MeshSwarmQueryEntry {
	nodeId: string;
	role: MeshSwarmRole;
	bitfield?: string;
	descriptor: string;
}

export type MeshSwarmAnnounceResult =
	| {ok: true; expiresAt: number}
	| {ok: false; reason: string; status: number};

function isValidBitfield(value: string): boolean {
	if (value.length === 0) return true;
	if (!MESH_SWARM_BITFIELD_PATTERN.test(value)) return false;
	const decoded = Buffer.from(value, 'base64url');
	return decoded.length <= MESH_SWARM_MAX_BITFIELD_BYTES;
}

export class MeshSwarmRegistry {
	private readonly entries = new Map<string, Map<string, MeshSwarmEntry>>();

	constructor(
		private readonly ttlMs: number = MESH_SWARM_DEFAULT_TTL_MS,
		private readonly maxPerContent: number = MESH_SWARM_MAX_PER_CONTENT,
	) {}

	announce(
		nodeId: string,
		contentKey: string,
		role: MeshSwarmRole,
		descriptor: string,
		bitfield?: string,
		now: number = Date.now(),
	): MeshSwarmAnnounceResult {
		if (!MESH_SWARM_CONTENT_KEY_PATTERN.test(contentKey)) {
			return {ok: false, reason: 'invalid_content_key', status: 400};
		}
		if (role !== 'seed' && role !== 'leech') {
			return {ok: false, reason: 'invalid_role', status: 400};
		}
		if (descriptor.length === 0 || Buffer.byteLength(descriptor, 'utf8') > MESH_SWARM_MAX_DESCRIPTOR_BYTES) {
			return {ok: false, reason: 'invalid_descriptor', status: 400};
		}
		if (bitfield !== undefined && !isValidBitfield(bitfield)) {
			return {ok: false, reason: 'invalid_bitfield', status: 400};
		}
		const active = this.activeEntries(contentKey, now);
		if (!active.has(nodeId) && active.size >= this.maxPerContent) {
			return {ok: false, reason: 'too_many_peers', status: 429};
		}
		const expiresAt = now + this.ttlMs;
		active.set(nodeId, {nodeId, role, ...(bitfield === undefined ? {} : {bitfield}), descriptor, expiresAt});
		this.entries.set(contentKey, active);
		return {ok: true, expiresAt};
	}

	withdraw(nodeId: string, contentKey: string, now: number = Date.now()): boolean {
		if (!MESH_SWARM_CONTENT_KEY_PATTERN.test(contentKey)) {
			return false;
		}
		const active = this.activeEntries(contentKey, now);
		const removed = active.delete(nodeId);
		if (active.size === 0) {
			this.entries.delete(contentKey);
		} else {
			this.entries.set(contentKey, active);
		}
		return removed;
	}

	query(contentKey: string, now: number = Date.now()): Array<MeshSwarmQueryEntry> {
		if (!MESH_SWARM_CONTENT_KEY_PATTERN.test(contentKey)) {
			return [];
		}
		const active = this.activeEntries(contentKey, now);
		if (active.size === 0) {
			this.entries.delete(contentKey);
			return [];
		}
		this.entries.set(contentKey, active);
		return [...active.values()].map((entry) => ({
			nodeId: entry.nodeId,
			role: entry.role,
			...(entry.bitfield === undefined ? {} : {bitfield: entry.bitfield}),
			descriptor: entry.descriptor,
		}));
	}

	cleanup(now: number = Date.now()): number {
		let removed = 0;
		for (const [contentKey, stored] of this.entries) {
			for (const [nodeId, entry] of stored) {
				if (entry.expiresAt <= now) {
					stored.delete(nodeId);
					removed++;
				}
			}
			if (stored.size === 0) this.entries.delete(contentKey);
		}
		return removed;
	}

	private activeEntries(contentKey: string, now: number): Map<string, MeshSwarmEntry> {
		const active = new Map<string, MeshSwarmEntry>();
		const stored = this.entries.get(contentKey);
		if (!stored) return active;
		for (const [nodeId, entry] of stored) {
			if (entry.expiresAt > now) active.set(nodeId, entry);
		}
		return active;
	}
}
