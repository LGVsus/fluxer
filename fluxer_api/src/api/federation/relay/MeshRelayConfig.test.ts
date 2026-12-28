// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	deriveMeshNodeId,
	exportMeshSigningPublicKey,
	generateMeshSigningIdentity,
} from '@app/api/federation/mesh/MeshCrypto';
import {loadMeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import {describe, expect, it} from 'vitest';

const NODE = generateMeshSigningIdentity();

function staticNodesJson(entries: Array<{node_id: string; public_key: string}>) {
	return JSON.stringify(entries);
}

describe('loadMeshRelayConfig', () => {
	it('is disabled unless explicitly enabled', () => {
		expect(loadMeshRelayConfig({})).toMatchObject({
			enabled: false,
			staticNodes: [],
			registrationSecret: null,
		});
		expect(loadMeshRelayConfig({FLUXER_RELAY_ENABLED: 'true'}).enabled).toBe(false);
		expect(loadMeshRelayConfig({FLUXER_SELF_HOSTED: 'false'}).enabled).toBe(false);
	});

	it('defaults to enabled on self-hosted deployments unless explicitly disabled', () => {
		expect(loadMeshRelayConfig({FLUXER_SELF_HOSTED: 'true'}).enabled).toBe(true);
		expect(
			loadMeshRelayConfig({FLUXER_SELF_HOSTED: 'true', FLUXER_RELAY_MESH_ENABLED: 'false'}).enabled,
		).toBe(false);
		expect(
			loadMeshRelayConfig({FLUXER_SELF_HOSTED: 'false', FLUXER_RELAY_MESH_ENABLED: 'true'}).enabled,
		).toBe(true);
	});

	it('loads a verified static node allowlist', () => {
		const config = loadMeshRelayConfig({
			FLUXER_RELAY_MESH_ENABLED: 'true',
			FLUXER_RELAY_MESH_NODES: staticNodesJson([
				{node_id: NODE.nodeId, public_key: exportMeshSigningPublicKey(NODE.publicKey)},
			]),
			FLUXER_RELAY_MESH_REGISTRATION_SECRET: 'secret-value',
		});
		expect(config.enabled).toBe(true);
		expect(config.staticNodeById.get(NODE.nodeId)?.nodeId).toBe(NODE.nodeId);
		expect(config.registrationSecret).toBe('secret-value');
		expect(config.retentionMs).toBe(30 * 24 * 60 * 60 * 1000);
	});

	it('rejects a node id that does not match its public key', () => {
		const other = generateMeshSigningIdentity();
		expect(deriveMeshNodeId(other.publicKey)).not.toBe(NODE.nodeId);
		expect(() =>
			loadMeshRelayConfig({
				FLUXER_RELAY_MESH_ENABLED: 'true',
				FLUXER_RELAY_MESH_NODES: staticNodesJson([
					{node_id: NODE.nodeId, public_key: exportMeshSigningPublicKey(other.publicKey)},
				]),
			}),
		).toThrow(/does not match/);
	});

	it('rejects duplicate nodes and invalid bounds', () => {
		const entry = {node_id: NODE.nodeId, public_key: exportMeshSigningPublicKey(NODE.publicKey)};
		expect(() =>
			loadMeshRelayConfig({
				FLUXER_RELAY_MESH_ENABLED: 'true',
				FLUXER_RELAY_MESH_NODES: staticNodesJson([entry, entry]),
			}),
		).toThrow(/duplicate/);
		expect(() =>
			loadMeshRelayConfig({
				FLUXER_RELAY_MESH_ENABLED: 'true',
				FLUXER_RELAY_MESH_PENDING_EVENT_QUOTA: '0',
			}),
		).toThrow(/between/);
		expect(() =>
			loadMeshRelayConfig({
				FLUXER_RELAY_MESH_ENABLED: 'true',
				FLUXER_RELAY_MESH_PULL_LIMIT: '1001',
			}),
		).toThrow(/between/);
	});

	it('loads mesh push fallback settings', () => {
		const defaults = loadMeshRelayConfig({FLUXER_RELAY_MESH_ENABLED: 'true'});
		expect(defaults.pushEnabled).toBe(true);
		expect(defaults.pushDelayMs).toBe(60_000);
		const disabled = loadMeshRelayConfig({
			FLUXER_RELAY_MESH_ENABLED: 'false',
			FLUXER_RELAY_MESH_PUSH_ENABLED: 'true',
		});
		expect(disabled.pushEnabled).toBe(false);
		const custom = loadMeshRelayConfig({
			FLUXER_RELAY_MESH_ENABLED: 'true',
			FLUXER_RELAY_MESH_PUSH_ENABLED: 'false',
			FLUXER_RELAY_MESH_PUSH_DELAY_MS: '0',
		});
		expect(custom.pushEnabled).toBe(false);
		expect(custom.pushDelayMs).toBe(0);
		expect(() =>
			loadMeshRelayConfig({
				FLUXER_RELAY_MESH_ENABLED: 'true',
				FLUXER_RELAY_MESH_PUSH_ENABLED: 'maybe',
			}),
		).toThrow(/true or false/);
		expect(() =>
			loadMeshRelayConfig({
				FLUXER_RELAY_MESH_ENABLED: 'true',
				FLUXER_RELAY_MESH_PUSH_DELAY_MS: '86400001',
			}),
		).toThrow(/between/);
	});

	it('allows enabling with an empty allowlist when registration is available', () => {
		const config = loadMeshRelayConfig({
			FLUXER_RELAY_MESH_ENABLED: 'true',
			FLUXER_RELAY_MESH_REGISTRATION_SECRET: 'bootstrap',
		});
		expect(config.enabled).toBe(true);
		expect(config.staticNodes).toEqual([]);
		expect(config.registrationSecret).toBe('bootstrap');
	});
});
