// SPDX-License-Identifier: AGPL-3.0-or-later

import {createHash} from 'node:crypto';
import {verifyFederationBytes} from '@app/api/federation/FederationCrypto';
import type {RelayConfig, RelayParticipantConfig} from '@app/api/federation/relay/RelayConfig';

const TIMESTAMP_PATTERN = /^\d{1,16}$/;

export interface RelayRequestAuthInput {
	config: RelayConfig;
	method: string;
	path: string;
	instanceId: string;
	timestamp: string;
	body: string;
	signature: string;
	now?: Date;
}

export type RelayRequestAuthResult =
	| {ok: true; participant: RelayParticipantConfig}
	| {ok: false; reason: string; status: 401 | 403};

export function buildRelayRequestSigningBytes(input: {
	method: string;
	path: string;
	timestamp: string;
	body: string;
}): Uint8Array {
	const bodyHash = createHash('sha256').update(input.body, 'utf8').digest('hex');
	return Buffer.from(
		`${input.method.toUpperCase()}\n${input.path}\n${input.timestamp}\n${bodyHash}`,
		'utf8',
	);
}

export function verifyRelayRequestAuth(input: RelayRequestAuthInput): RelayRequestAuthResult {
	const participant = input.config.participantById.get(input.instanceId);
	if (!participant) {
		return {ok: false, reason: 'unknown_instance', status: 403};
	}
	if (!TIMESTAMP_PATTERN.test(input.timestamp)) {
		return {ok: false, reason: 'invalid_timestamp', status: 401};
	}
	const timestampMs = Number(input.timestamp);
	const nowMs = input.now?.getTime() ?? Date.now();
	if (!Number.isSafeInteger(timestampMs) || Math.abs(nowMs - timestampMs) > input.config.requestSkewMs) {
		return {ok: false, reason: 'stale_request', status: 401};
	}
	const signingBytes = buildRelayRequestSigningBytes({
		method: input.method,
		path: input.path,
		timestamp: input.timestamp,
		body: input.body,
	});
	if (!verifyFederationBytes(signingBytes, input.signature, participant.publicKey)) {
		return {ok: false, reason: 'invalid_signature', status: 401};
	}
	return {ok: true, participant};
}
