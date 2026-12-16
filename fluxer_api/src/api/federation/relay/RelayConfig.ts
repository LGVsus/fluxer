// SPDX-License-Identifier: AGPL-3.0-or-later

import type {KeyObject} from 'node:crypto';
import {importFederationPublicKey} from '@app/api/federation/FederationCrypto';
import {isValidFederationOrigin} from '@app/api/federation/FederationEvent';
import {readEnvValue} from '@fluxer/config/src/config_loader/EnvironmentOverrides';

const DEFAULT_SYNC_TIMEOUT_MS = 3 * 24 * 60 * 60 * 1000;
const MIN_SYNC_TIMEOUT_MS = 60_000;
const MAX_SYNC_TIMEOUT_MS = 365 * 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_RETENTION_MS = 60_000;
const MAX_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const DEFAULT_PENDING_EVENT_QUOTA = 1_000;
const MIN_PENDING_EVENT_QUOTA = 1;
const MAX_PENDING_EVENT_QUOTA = 100_000;
const DEFAULT_PENDING_BYTES_QUOTA = 16 * 1024 * 1024;
const MIN_PENDING_BYTES_QUOTA = 1_024;
const MAX_PENDING_BYTES_QUOTA = 1024 * 1024 * 1024;
const DEFAULT_PULL_LIMIT = 200;
const MIN_PULL_LIMIT = 1;
const MAX_PULL_LIMIT = 1_000;
const DEFAULT_REQUEST_SKEW_MS = 5 * 60 * 1000;
const MIN_REQUEST_SKEW_MS = 1_000;
const MAX_REQUEST_SKEW_MS = 60 * 60 * 1000;
const DEFAULT_MAX_EVENT_BYTES = 1_048_576;
const MIN_MAX_EVENT_BYTES = 1_024;
const MAX_MAX_EVENT_BYTES = 8 * 1024 * 1024;
const DEFAULT_CLEANUP_BATCH_SIZE = 500;
const MIN_CLEANUP_BATCH_SIZE = 1;
const MAX_CLEANUP_BATCH_SIZE = 5_000;

export interface RelayParticipantConfig {
	instanceId: string;
	publicKey: KeyObject;
}

export interface RelayConfig {
	enabled: boolean;
	participants: ReadonlyArray<RelayParticipantConfig>;
	participantById: ReadonlyMap<string, RelayParticipantConfig>;
	syncTimeoutMs: number;
	retentionMs: number;
	pendingEventQuota: number;
	pendingBytesQuota: number;
	pullLimit: number;
	requestSkewMs: number;
	maxEventBytes: number;
	cleanupBatchSize: number;
}

interface RelayParticipantInput {
	instance_id: string;
	public_key: string;
}

function readTrimmed(env: NodeJS.ProcessEnv, name: string): string | undefined {
	return readEnvValue(env, name)?.trim();
}

function readBoolean(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
	const raw = readTrimmed(env, name)?.toLowerCase();
	if (raw === undefined) return undefined;
	if (raw === 'true' || raw === '1') return true;
	if (raw === 'false' || raw === '0') return false;
	throw new Error(`${name} must be true or false`);
}

function readInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
	const raw = readTrimmed(env, name);
	if (raw === undefined) return fallback;
	if (!/^\d+$/.test(raw)) {
		throw new Error(`${name} must be a non-negative integer`);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value)) {
		throw new Error(`${name} must be a safe integer`);
	}
	return value;
}

function readBoundedInteger(
	env: NodeJS.ProcessEnv,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const value = readInteger(env, name, fallback);
	if (value < min || value > max) {
		throw new Error(`${name} must be between ${min} and ${max}`);
	}
	return value;
}

function parseParticipants(raw: string | undefined): ReadonlyArray<RelayParticipantConfig> {
	if (raw === undefined) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error('FLUXER_RELAY_INSTANCES must be valid JSON');
	}
	if (!Array.isArray(parsed)) {
		throw new Error('FLUXER_RELAY_INSTANCES must be a JSON array');
	}
	const seen = new Set<string>();
	const participants: Array<RelayParticipantConfig> = [];
	for (const entry of parsed) {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
			throw new Error('FLUXER_RELAY_INSTANCES entries must be objects');
		}
		const input = entry as Partial<RelayParticipantInput>;
		if (typeof input.instance_id !== 'string' || !isValidFederationOrigin(input.instance_id)) {
			throw new Error('FLUXER_RELAY_INSTANCES contains an invalid instance_id');
		}
		if (typeof input.public_key !== 'string' || input.public_key.trim().length === 0) {
			throw new Error(`FLUXER_RELAY_INSTANCES is missing public_key for ${input.instance_id}`);
		}
		if (seen.has(input.instance_id)) {
			throw new Error(`FLUXER_RELAY_INSTANCES contains duplicate instance_id ${input.instance_id}`);
		}
		let publicKey: KeyObject;
		try {
			publicKey = importFederationPublicKey(input.public_key.trim());
		} catch {
			throw new Error(`FLUXER_RELAY_INSTANCES contains an invalid public_key for ${input.instance_id}`);
		}
		seen.add(input.instance_id);
		participants.push({instanceId: input.instance_id, publicKey});
	}
	return participants;
}

function disabledConfig(): RelayConfig {
	return {
		enabled: false,
		participants: [],
		participantById: new Map(),
		syncTimeoutMs: DEFAULT_SYNC_TIMEOUT_MS,
		retentionMs: DEFAULT_RETENTION_MS,
		pendingEventQuota: DEFAULT_PENDING_EVENT_QUOTA,
		pendingBytesQuota: DEFAULT_PENDING_BYTES_QUOTA,
		pullLimit: DEFAULT_PULL_LIMIT,
		requestSkewMs: DEFAULT_REQUEST_SKEW_MS,
		maxEventBytes: DEFAULT_MAX_EVENT_BYTES,
		cleanupBatchSize: DEFAULT_CLEANUP_BATCH_SIZE,
	};
}

export function loadRelayConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
	if (readBoolean(env, 'FLUXER_RELAY_ENABLED') !== true) {
		return disabledConfig();
	}
	const participants = parseParticipants(readEnvValue(env, 'FLUXER_RELAY_INSTANCES'));
	if (participants.length === 0) {
		throw new Error('FLUXER_RELAY_INSTANCES must contain at least one instance when relay is enabled');
	}
	const participantById = new Map(participants.map((participant) => [participant.instanceId, participant]));
	return {
		enabled: true,
		participants,
		participantById,
		syncTimeoutMs: readBoundedInteger(
			env,
			'FLUXER_RELAY_SYNC_TIMEOUT_MS',
			DEFAULT_SYNC_TIMEOUT_MS,
			MIN_SYNC_TIMEOUT_MS,
			MAX_SYNC_TIMEOUT_MS,
		),
		retentionMs: readBoundedInteger(
			env,
			'FLUXER_RELAY_RETENTION_MS',
			DEFAULT_RETENTION_MS,
			MIN_RETENTION_MS,
			MAX_RETENTION_MS,
		),
		pendingEventQuota: readBoundedInteger(
			env,
			'FLUXER_RELAY_PENDING_EVENT_QUOTA',
			DEFAULT_PENDING_EVENT_QUOTA,
			MIN_PENDING_EVENT_QUOTA,
			MAX_PENDING_EVENT_QUOTA,
		),
		pendingBytesQuota: readBoundedInteger(
			env,
			'FLUXER_RELAY_PENDING_BYTES_QUOTA',
			DEFAULT_PENDING_BYTES_QUOTA,
			MIN_PENDING_BYTES_QUOTA,
			MAX_PENDING_BYTES_QUOTA,
		),
		pullLimit: readBoundedInteger(
			env,
			'FLUXER_RELAY_PULL_LIMIT',
			DEFAULT_PULL_LIMIT,
			MIN_PULL_LIMIT,
			MAX_PULL_LIMIT,
		),
		requestSkewMs: readBoundedInteger(
			env,
			'FLUXER_RELAY_REQUEST_SKEW_MS',
			DEFAULT_REQUEST_SKEW_MS,
			MIN_REQUEST_SKEW_MS,
			MAX_REQUEST_SKEW_MS,
		),
		maxEventBytes: readBoundedInteger(
			env,
			'FLUXER_RELAY_MAX_EVENT_BYTES',
			DEFAULT_MAX_EVENT_BYTES,
			MIN_MAX_EVENT_BYTES,
			MAX_MAX_EVENT_BYTES,
		),
		cleanupBatchSize: readBoundedInteger(
			env,
			'FLUXER_RELAY_CLEANUP_BATCH_SIZE',
			DEFAULT_CLEANUP_BATCH_SIZE,
			MIN_CLEANUP_BATCH_SIZE,
			MAX_CLEANUP_BATCH_SIZE,
		),
	};
}

let cachedConfig: RelayConfig | null = null;

export function getRelayConfig(): RelayConfig {
	cachedConfig ??= loadRelayConfig();
	return cachedConfig;
}
