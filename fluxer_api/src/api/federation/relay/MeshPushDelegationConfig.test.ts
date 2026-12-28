// SPDX-License-Identifier: AGPL-3.0-or-later

import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	loadMeshPushDelegationConfig,
	MESH_PUSH_CENTRAL_ENDPOINT_ENV,
	MESH_PUSH_CENTRAL_SECRET_ENV,
	MESH_PUSH_CENTRAL_TIMEOUT_ENV,
} from '@app/api/federation/relay/MeshPushDelegationConfig';
import {describe, expect, it} from 'vitest';

describe('loadMeshPushDelegationConfig', () => {
	it('uses NATS delivery when no central endpoint is configured', () => {
		expect(loadMeshPushDelegationConfig({})).toEqual({
			centralEndpoint: null,
			centralSecret: null,
			centralTimeoutMs: 110_000,
		});
	});

	it('loads central delivery settings', () => {
		expect(
			loadMeshPushDelegationConfig({
				[MESH_PUSH_CENTRAL_ENDPOINT_ENV]: 'https://central.example/api/mesh-push/inbox',
				[MESH_PUSH_CENTRAL_SECRET_ENV]: ' shared-secret ',
				[MESH_PUSH_CENTRAL_TIMEOUT_ENV]: '15000',
			}),
		).toEqual({
			centralEndpoint: 'https://central.example/api/mesh-push/inbox',
			centralSecret: 'shared-secret',
			centralTimeoutMs: 15_000,
		});
	});

	it('requires a secret when the central endpoint is configured', () => {
		expect(() =>
			loadMeshPushDelegationConfig({
				[MESH_PUSH_CENTRAL_ENDPOINT_ENV]: 'https://central.example/api/mesh-push/inbox',
			}),
		).toThrow(/SECRET/);
		expect(() =>
			loadMeshPushDelegationConfig({
				[MESH_PUSH_CENTRAL_ENDPOINT_ENV]: 'https://central.example/api/mesh-push/inbox',
				[MESH_PUSH_CENTRAL_SECRET_ENV]: '   ',
			}),
		).toThrow(/SECRET/);
	});

	it('rejects invalid endpoints and timeouts', () => {
		expect(() =>
			loadMeshPushDelegationConfig({
				[MESH_PUSH_CENTRAL_ENDPOINT_ENV]: 'not-a-url',
				[MESH_PUSH_CENTRAL_SECRET_ENV]: 'secret',
			}),
		).toThrow(/valid URL/);
		expect(() =>
			loadMeshPushDelegationConfig({
				[MESH_PUSH_CENTRAL_ENDPOINT_ENV]: 'ftp://central.example/push',
				[MESH_PUSH_CENTRAL_SECRET_ENV]: 'secret',
			}),
		).toThrow(/http or https/);
		expect(() =>
			loadMeshPushDelegationConfig({
				[MESH_PUSH_CENTRAL_ENDPOINT_ENV]: 'https://central.example/push',
				[MESH_PUSH_CENTRAL_SECRET_ENV]: 'secret',
				[MESH_PUSH_CENTRAL_TIMEOUT_ENV]: '999',
			}),
		).toThrow(/between/);
		expect(() =>
			loadMeshPushDelegationConfig({
				[MESH_PUSH_CENTRAL_TIMEOUT_ENV]: 'soon',
			}),
		).toThrow(/non-negative integer/);
	});
});

describe('mesh push central secret file', () => {
	it('loads the central secret from a docker secret file when env is absent', () => {
		const directory = mkdtempSync(join(tmpdir(), 'mesh-push-secret-'));
		try {
			const file = join(directory, 'secret');
			writeFileSync(file, 'file-secret\n');
			expect(loadMeshPushDelegationConfig({}, file)).toEqual({
				centralEndpoint: null,
				centralSecret: 'file-secret',
				centralTimeoutMs: 110_000,
			});
		} finally {
			rmSync(directory, {recursive: true, force: true});
		}
	});

	it('prefers the env secret over the secret file', () => {
		const directory = mkdtempSync(join(tmpdir(), 'mesh-push-secret-'));
		try {
			const file = join(directory, 'secret');
			writeFileSync(file, 'file-secret');
			expect(loadMeshPushDelegationConfig({[MESH_PUSH_CENTRAL_SECRET_ENV]: 'env-secret'}, file)).toMatchObject({
				centralSecret: 'env-secret',
			});
		} finally {
			rmSync(directory, {recursive: true, force: true});
		}
	});
});
