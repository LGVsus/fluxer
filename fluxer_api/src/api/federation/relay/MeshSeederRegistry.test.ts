// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {MESH_SEEDER_MAX_PER_CONTENT, MeshSeederRegistry} from '@app/api/federation/relay/MeshSeederRegistry';

const KEY = 'a'.repeat(64);

describe('MeshSeederRegistry', () => {
	it('announces, queries and withdraws seeders', () => {
		const registry = new MeshSeederRegistry(1000);
		expect(registry.announce('node-a', KEY, '{"v":1}', 100)).toEqual({ok: true, expiresAt: 1100});
		expect(registry.query(KEY, 100)).toEqual([{nodeId: 'node-a', descriptor: '{"v":1}'}]);
		expect(registry.withdraw('node-a', KEY, 100)).toBe(true);
		expect(registry.query(KEY, 100)).toEqual([]);
	});

	it('drops expired seeders and enforces the per-content cap', () => {
		const registry = new MeshSeederRegistry(1000, 1);
		expect(registry.announce('node-a', KEY, '{}', 0).ok).toBe(true);
		expect(registry.announce('node-b', KEY, '{}', 500)).toEqual({ok: false, reason: 'too_many_seeders', status: 429});
		expect(registry.query(KEY, 1000)).toEqual([]);
		expect(registry.announce('node-b', KEY, '{}', 1000).ok).toBe(true);
	});

	it('purges only expired seeders during cleanup', () => {
		const registry = new MeshSeederRegistry(1000);
		const otherKey = 'b'.repeat(64);
		registry.announce('node-a', KEY, '{}', 0);
		registry.announce('node-b', KEY, '{}', 500);
		registry.announce('node-c', otherKey, '{}', 0);
		expect(registry.cleanup(1200)).toBe(2);
		expect(registry.query(KEY, 1200)).toEqual([{nodeId: 'node-b', descriptor: '{}'}]);
		expect(registry.query(otherKey, 1200)).toEqual([]);
		expect(registry.announce('node-c', otherKey, '{}', 1200).ok).toBe(true);
	});

	it('rejects invalid content keys and oversized descriptors', () => {
		const registry = new MeshSeederRegistry();
		expect(registry.announce('node-a', 'bad', '{}').ok).toBe(false);
		expect(registry.announce('node-a', KEY, 'x'.repeat(17 * 1024)).ok).toBe(false);
		expect(registry.query('bad')).toEqual([]);
		expect(MESH_SEEDER_MAX_PER_CONTENT).toBeGreaterThan(0);
	});
});
