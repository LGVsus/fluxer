// SPDX-License-Identifier: AGPL-3.0-or-later

export const MESH_SEEDER_CONTENT_KEY_PATTERN = /^[0-9a-f]{64}$/;
export const MESH_SEEDER_DEFAULT_TTL_MS = 5 * 60 * 1000;
export const MESH_SEEDER_MAX_DESCRIPTOR_BYTES = 16 * 1024;
export const MESH_SEEDER_MAX_PER_CONTENT = 64;

export interface MeshSeederEntry {
	nodeId: string;
	descriptor: string;
	expiresAt: number;
}

export interface MeshSeederQueryEntry {
	nodeId: string;
	descriptor: string;
}

export type MeshSeederAnnounceResult =
	| {ok: true; expiresAt: number}
	| {ok: false; reason: string; status: number};

export class MeshSeederRegistry {
	private readonly entries = new Map<string, Map<string, MeshSeederEntry>>();

	constructor(
		private readonly ttlMs: number = MESH_SEEDER_DEFAULT_TTL_MS,
		private readonly maxPerContent: number = MESH_SEEDER_MAX_PER_CONTENT,
	) {}

	announce(nodeId: string, contentKey: string, descriptor: string, now: number = Date.now()): MeshSeederAnnounceResult {
		if (!MESH_SEEDER_CONTENT_KEY_PATTERN.test(contentKey)) {
			return {ok: false, reason: 'invalid_content_key', status: 400};
		}
		if (descriptor.length === 0 || Buffer.byteLength(descriptor, 'utf8') > MESH_SEEDER_MAX_DESCRIPTOR_BYTES) {
			return {ok: false, reason: 'invalid_descriptor', status: 400};
		}
		const active = this.activeEntries(contentKey, now);
		if (!active.has(nodeId) && active.size >= this.maxPerContent) {
			return {ok: false, reason: 'too_many_seeders', status: 429};
		}
		const expiresAt = now + this.ttlMs;
		active.set(nodeId, {nodeId, descriptor, expiresAt});
		this.entries.set(contentKey, active);
		return {ok: true, expiresAt};
	}

	withdraw(nodeId: string, contentKey: string, now: number = Date.now()): boolean {
		if (!MESH_SEEDER_CONTENT_KEY_PATTERN.test(contentKey)) {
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

	query(contentKey: string, now: number = Date.now()): Array<MeshSeederQueryEntry> {
		if (!MESH_SEEDER_CONTENT_KEY_PATTERN.test(contentKey)) {
			return [];
		}
		const active = this.activeEntries(contentKey, now);
		if (active.size === 0) {
			this.entries.delete(contentKey);
			return [];
		}
		this.entries.set(contentKey, active);
		return [...active.values()].map((entry) => ({nodeId: entry.nodeId, descriptor: entry.descriptor}));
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

	private activeEntries(contentKey: string, now: number): Map<string, MeshSeederEntry> {
		const active = new Map<string, MeshSeederEntry>();
		const stored = this.entries.get(contentKey);
		if (!stored) return active;
		for (const [nodeId, entry] of stored) {
			if (entry.expiresAt > now) active.set(nodeId, entry);
		}
		return active;
	}
}
