// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	exportFederationPublicKey,
	generateFederationKeyPair,
	signFederationBytes,
} from '@app/api/federation/FederationCrypto';
import {
	buildRelayRequestSigningBytes,
	verifyRelayRequestAuth,
} from '@app/api/federation/relay/RelayAuth';
import {loadRelayConfig} from '@app/api/federation/relay/RelayConfig';
import {describe, expect, it} from 'vitest';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const INSTANCE_ID = 'chat-a.example.org';
const KEY = generateFederationKeyPair();
const CONFIG = loadRelayConfig({
	FLUXER_RELAY_ENABLED: 'true',
	FLUXER_RELAY_INSTANCES: JSON.stringify([
		{instance_id: INSTANCE_ID, public_key: exportFederationPublicKey(KEY.publicKey).base64Url},
	]),
});

function signRequest(input: {method: string; path: string; timestamp: string; body: string}): string {
	return signFederationBytes(buildRelayRequestSigningBytes(input), KEY.privateKey);
}

describe('verifyRelayRequestAuth', () => {
	it('accepts a valid signed request', () => {
		const input = {method: 'POST', path: '/relay/v1/pull', timestamp: String(NOW.getTime()), body: '{"origin":"a"}'};
		const result = verifyRelayRequestAuth({
			config: CONFIG,
			...input,
			instanceId: INSTANCE_ID,
			signature: signRequest(input),
			now: NOW,
		});

		expect(result.ok).toBe(true);
		if (result.ok) expect(result.participant.instanceId).toBe(INSTANCE_ID);
	});

	it('rejects unknown instances, stale timestamps, tampered bodies and invalid signatures', () => {
		const input = {method: 'POST', path: '/relay/v1/pull', timestamp: String(NOW.getTime()), body: '{}'};
		const signature = signRequest(input);

		expect(
			verifyRelayRequestAuth({config: CONFIG, ...input, instanceId: 'chat-b.example.org', signature, now: NOW}),
		).toEqual({ok: false, reason: 'unknown_instance', status: 403});
		expect(
			verifyRelayRequestAuth({
				config: CONFIG,
				...input,
				instanceId: INSTANCE_ID,
				timestamp: String(NOW.getTime() - CONFIG.requestSkewMs - 1),
				signature,
				now: NOW,
			}),
		).toEqual({ok: false, reason: 'stale_request', status: 401});
		expect(
			verifyRelayRequestAuth({
				config: CONFIG,
				...input,
				instanceId: INSTANCE_ID,
				body: '{"tampered":true}',
				signature,
				now: NOW,
			}),
		).toEqual({ok: false, reason: 'invalid_signature', status: 401});
		expect(
			verifyRelayRequestAuth({
				config: CONFIG,
				...input,
				instanceId: INSTANCE_ID,
				signature: 'not-a-signature',
				now: NOW,
			}),
		).toEqual({ok: false, reason: 'invalid_signature', status: 401});
	});
});
