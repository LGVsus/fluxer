// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {MESH_SWARM_MAX_PER_CONTENT, MeshSwarmRegistry} from '@app/api/federation/relay/MeshSwarmRegistry';

const KEY = 'a'.repeat(64);
const BITFIELD = Buffer.from([0b10100000]).toString('base64url');

describe('MeshSwarmRegistry', () => {
	it('announces, queries and withdraws seeds and leechers with bitfields', () => {
		const registry = new MeshSwarmRegistry(1000);
		expect(registry.announce('node-seed', KEY, 'seed', '{"v":1}', undefined, 100)).toEqual({
			ok: true,
			expiresAt: 1100,
		});
		expect(registry.announce('node-leech', KEY, 'leech', '{"v":1}', BITFIELD, 100)).toEqual({
			ok: true,
			expiresAt: 1100,
		});
		expect(registry.query(KEY, 100)).toEqual([
			{nodeId: 'node-seed', role: 'seed', descriptor: '{"v":1}'},
			{nodeId: 'node-leech', role: 'leech', bitfield: BITFIELD, descriptor: '{"v":1}'},
		]);
		expect(registry.withdraw('node-leech', KEY, 100)).toBe(true);
		expect(registry.query(KEY, 100)).toEqual([{nodeId: 'node-seed', role: 'seed', descriptor: '{"v":1}'}]);
	});

	it('updates an existing peer in place', () => {
		const registry = new MeshSwarmRegistry(1000, 1);
		expect(registry.announce('node-a', KEY, 'leech', '{}', '', 0).ok).toBe(true);
		expect(registry.announce('node-a', KEY, 'seed', '{}', undefined, 100).ok).toBe(true);
		expect(registry.query(KEY, 100)).toEqual([
			{nodeId: 'node-a', role: 'seed', descriptor: '{}'},
		]);
	});

	it('drops expired peers and enforces the per-content cap', () => {
		const registry = new MeshSwarmRegistry(1000, 1);
		expect(registry.announce('node-a', KEY, 'seed', '{}', undefined, 0).ok).toBe(true);
		expect(registry.announce('node-b', KEY, 'seed', '{}', undefined, 500)).toEqual({
			ok: false,
			reason: 'too_many_peers',
			status: 429,
		});
		expect(registry.query(KEY, 1000)).toEqual([]);
		expect(registry.announce('node-b', KEY, 'seed', '{}', undefined, 1000).ok).toBe(true);
		expect(MESH_SWARM_MAX_PER_CONTENT).toBeGreaterThan(0);
	});

	it('purges only expired peers during cleanup', () => {
		const registry = new MeshSwarmRegistry(1000);
		const otherKey = 'b'.repeat(64);
		registry.announce('node-a', KEY, 'seed', '{}', undefined, 0);
		registry.announce('node-b', KEY, 'leech', '{}', BITFIELD, 500);
		registry.announce('node-c', otherKey, 'seed', '{}', undefined, 0);
		expect(registry.cleanup(1200)).toBe(2);
		expect(registry.query(KEY, 1200)).toEqual([
			{nodeId: 'node-b', role: 'leech', bitfield: BITFIELD, descriptor: '{}'},
		]);
		expect(registry.query(otherKey, 1200)).toEqual([]);
	});

	it('rejects invalid keys, roles, descriptors and bitfields', () => {
		const registry = new MeshSwarmRegistry();
		expect(registry.announce('node-a', 'bad', 'seed', '{}').ok).toBe(false);
		expect(registry.announce('node-a', KEY, 'bogus' as 'seed', '{}').ok).toBe(false);
		expect(registry.announce('node-a', KEY, 'seed', 'x'.repeat(65 * 1024)).ok).toBe(false);
		expect(registry.announce('node-a', KEY, 'leech', '{}', 'not base64!').ok).toBe(false);
		expect(registry.announce('node-a', KEY, 'leech', '{}', Buffer.alloc(4097).toString('base64url')).ok).toBe(false);
		expect(registry.query('bad')).toEqual([]);
	});
});
