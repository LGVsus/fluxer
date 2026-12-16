// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	exportFederationPublicKey,
	generateFederationKeyPair,
} from '@app/api/federation/FederationCrypto';
import {loadRelayConfig} from '@app/api/federation/relay/RelayConfig';
import {describe, expect, it} from 'vitest';

const KEY_A = generateFederationKeyPair();
const KEY_B = generateFederationKeyPair();
const INSTANCES = JSON.stringify([
	{instance_id: 'chat-a.example.org', public_key: exportFederationPublicKey(KEY_A.publicKey).base64Url},
	{instance_id: 'chat-b.example.org', public_key: exportFederationPublicKey(KEY_B.publicKey).base64Url},
]);

function validEnv(): NodeJS.ProcessEnv {
	return {
		FLUXER_RELAY_ENABLED: 'true',
		FLUXER_RELAY_INSTANCES: INSTANCES,
	};
}

describe('loadRelayConfig', () => {
	it('returns a disabled config when the feature flag is absent', () => {
		const config = loadRelayConfig({});

		expect(config.enabled).toBe(false);
		expect(config.participants).toEqual([]);
		expect(config.syncTimeoutMs).toBe(3 * 24 * 60 * 60 * 1000);
		expect(config.retentionMs).toBe(30 * 24 * 60 * 60 * 1000);
		expect(config.pendingEventQuota).toBe(1_000);
		expect(config.pendingBytesQuota).toBe(16 * 1024 * 1024);
	});

	it('ignores incomplete settings while disabled', () => {
		const config = loadRelayConfig({
			FLUXER_RELAY_ENABLED: 'false',
			FLUXER_RELAY_INSTANCES: 'not json',
			FLUXER_RELAY_SYNC_TIMEOUT_MS: 'invalid',
		});

		expect(config.enabled).toBe(false);
	});

	it('parses participants and limits', () => {
		const env = validEnv();
		env.FLUXER_RELAY_SYNC_TIMEOUT_MS = '600000';
		env.FLUXER_RELAY_RETENTION_MS = '1200000';
		env.FLUXER_RELAY_PENDING_EVENT_QUOTA = '25';
		env.FLUXER_RELAY_PENDING_BYTES_QUOTA = '4096';
		env.FLUXER_RELAY_PULL_LIMIT = '50';
		env.FLUXER_RELAY_REQUEST_SKEW_MS = '30000';
		env.FLUXER_RELAY_MAX_EVENT_BYTES = '2048';
		env.FLUXER_RELAY_CLEANUP_BATCH_SIZE = '10';

		const config = loadRelayConfig(env);

		expect(config.enabled).toBe(true);
		expect(config.participants.map((participant) => participant.instanceId)).toEqual([
			'chat-a.example.org',
			'chat-b.example.org',
		]);
		expect(config.participantById.get('chat-a.example.org')?.publicKey.type).toBe('public');
		expect(config.syncTimeoutMs).toBe(600000);
		expect(config.retentionMs).toBe(1200000);
		expect(config.pendingEventQuota).toBe(25);
		expect(config.pendingBytesQuota).toBe(4096);
		expect(config.pullLimit).toBe(50);
		expect(config.requestSkewMs).toBe(30000);
		expect(config.maxEventBytes).toBe(2048);
		expect(config.cleanupBatchSize).toBe(10);
	});

	it('rejects missing participants, duplicates and invalid keys', () => {
		expect(() => loadRelayConfig({FLUXER_RELAY_ENABLED: 'true'})).toThrow('FLUXER_RELAY_INSTANCES');
		expect(() =>
			loadRelayConfig({
				FLUXER_RELAY_ENABLED: 'true',
				FLUXER_RELAY_INSTANCES: JSON.stringify([
					{instance_id: 'chat-a.example.org', public_key: exportFederationPublicKey(KEY_A.publicKey).base64Url},
					{instance_id: 'chat-a.example.org', public_key: exportFederationPublicKey(KEY_B.publicKey).base64Url},
				]),
			}),
		).toThrow('duplicate instance_id');
		expect(() =>
			loadRelayConfig({
				FLUXER_RELAY_ENABLED: 'true',
				FLUXER_RELAY_INSTANCES: JSON.stringify([{instance_id: 'chat-a.example.org', public_key: 'abc'}]),
			}),
		).toThrow('invalid public_key');
	});

	it('rejects out-of-range limits', () => {
		const env = validEnv();
		env.FLUXER_RELAY_PENDING_EVENT_QUOTA = '0';
		env.FLUXER_RELAY_PENDING_BYTES_QUOTA = '100';
		env.FLUXER_RELAY_SYNC_TIMEOUT_MS = '1';
		env.FLUXER_RELAY_RETENTION_MS = '1';

		expect(() => loadRelayConfig(env)).toThrow('FLUXER_RELAY_SYNC_TIMEOUT_MS');
		env.FLUXER_RELAY_SYNC_TIMEOUT_MS = '600000';
		env.FLUXER_RELAY_RETENTION_MS = '60000';
		expect(() => loadRelayConfig(env)).toThrow('FLUXER_RELAY_PENDING_EVENT_QUOTA');
		env.FLUXER_RELAY_PENDING_EVENT_QUOTA = '10';
		expect(() => loadRelayConfig(env)).toThrow('FLUXER_RELAY_PENDING_BYTES_QUOTA');
	});
});
