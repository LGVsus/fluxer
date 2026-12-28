// SPDX-License-Identifier: AGPL-3.0-or-later

import type {KeyObject} from 'node:crypto';
import {
	deriveMeshNodeId,
	exportMeshSigningPublicKey,
	importMeshSigningPublicKey,
	isValidMeshNodeId,
} from '@app/api/federation/mesh/MeshCrypto';
import {readEnvValue} from '@fluxer/config/src/config_loader/EnvironmentOverrides';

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
const DEFAULT_PUSH_DELAY_MS = 60_000;
const MIN_PUSH_DELAY_MS = 0;
const MAX_PUSH_DELAY_MS = 24 * 60 * 60 * 1000;

export interface MeshRelayStaticNode {
	nodeId: string;
	publicKey: KeyObject;
	publicKeyBase64Url: string;
}

export interface MeshRelayConfig {
	enabled: boolean;
	staticNodes: ReadonlyArray<MeshRelayStaticNode>;
	staticNodeById: ReadonlyMap<string, MeshRelayStaticNode>;
	registrationSecret: string | null;
	retentionMs: number;
	pendingEventQuota: number;
	pendingBytesQuota: number;
	pullLimit: number;
	requestSkewMs: number;
	maxEventBytes: number;
	cleanupBatchSize: number;
	pushEnabled: boolean;
	pushDelayMs: number;
}

interface MeshRelayStaticNodeInput {
	node_id: string;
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

function readBoundedInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
	const value = readInteger(env, name, fallback);
	if (value < min || value > max) {
		throw new Error(`${name} must be between ${min} and ${max}`);
	}
	return value;
}

function parseStaticNodes(raw: string | undefined): ReadonlyArray<MeshRelayStaticNode> {
	if (raw === undefined) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error('FLUXER_RELAY_MESH_NODES must be valid JSON');
	}
	if (!Array.isArray(parsed)) {
		throw new Error('FLUXER_RELAY_MESH_NODES must be a JSON array');
	}
	const seen = new Set<string>();
	const nodes: Array<MeshRelayStaticNode> = [];
	for (const entry of parsed) {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
			throw new Error('FLUXER_RELAY_MESH_NODES entries must be objects');
		}
		const input = entry as Partial<MeshRelayStaticNodeInput>;
		if (typeof input.node_id !== 'string' || !isValidMeshNodeId(input.node_id)) {
			throw new Error('FLUXER_RELAY_MESH_NODES contains an invalid node_id');
		}
		if (typeof input.public_key !== 'string' || input.public_key.trim().length === 0) {
			throw new Error(`FLUXER_RELAY_MESH_NODES is missing public_key for ${input.node_id}`);
		}
		let publicKey: KeyObject;
		try {
			publicKey = importMeshSigningPublicKey(input.public_key.trim());
		} catch {
			throw new Error(`FLUXER_RELAY_MESH_NODES contains an invalid public_key for ${input.node_id}`);
		}
		const publicKeyBase64Url = exportMeshSigningPublicKey(publicKey);
		if (deriveMeshNodeId(publicKey) !== input.node_id) {
			throw new Error(`FLUXER_RELAY_MESH_NODES node_id does not match public_key for ${input.node_id}`);
		}
		if (seen.has(input.node_id)) {
			throw new Error(`FLUXER_RELAY_MESH_NODES contains duplicate node_id ${input.node_id}`);
		}
		seen.add(input.node_id);
		nodes.push({nodeId: input.node_id, publicKey, publicKeyBase64Url});
	}
	return nodes;
}

function disabledConfig(): MeshRelayConfig {
	return {
		enabled: false,
		staticNodes: [],
		staticNodeById: new Map(),
		registrationSecret: null,
		retentionMs: DEFAULT_RETENTION_MS,
		pendingEventQuota: DEFAULT_PENDING_EVENT_QUOTA,
		pendingBytesQuota: DEFAULT_PENDING_BYTES_QUOTA,
		pullLimit: DEFAULT_PULL_LIMIT,
		requestSkewMs: DEFAULT_REQUEST_SKEW_MS,
		maxEventBytes: DEFAULT_MAX_EVENT_BYTES,
		cleanupBatchSize: DEFAULT_CLEANUP_BATCH_SIZE,
		pushEnabled: false,
		pushDelayMs: DEFAULT_PUSH_DELAY_MS,
	};
}

export function loadMeshRelayConfig(env: NodeJS.ProcessEnv = process.env): MeshRelayConfig {
	const enabled = readBoolean(env, 'FLUXER_RELAY_MESH_ENABLED');
	if (enabled === false || (enabled === undefined && readBoolean(env, 'FLUXER_SELF_HOSTED') !== true)) {
		return disabledConfig();
	}
	const staticNodes = parseStaticNodes(readEnvValue(env, 'FLUXER_RELAY_MESH_NODES'));
	const registrationSecret = readTrimmed(env, 'FLUXER_RELAY_MESH_REGISTRATION_SECRET') ?? null;
	return {
		enabled: true,
		staticNodes,
		staticNodeById: new Map(staticNodes.map((node) => [node.nodeId, node])),
		registrationSecret: registrationSecret && registrationSecret.length > 0 ? registrationSecret : null,
		retentionMs: readBoundedInteger(
			env,
			'FLUXER_RELAY_MESH_RETENTION_MS',
			DEFAULT_RETENTION_MS,
			MIN_RETENTION_MS,
			MAX_RETENTION_MS,
		),
		pendingEventQuota: readBoundedInteger(
			env,
			'FLUXER_RELAY_MESH_PENDING_EVENT_QUOTA',
			DEFAULT_PENDING_EVENT_QUOTA,
			MIN_PENDING_EVENT_QUOTA,
			MAX_PENDING_EVENT_QUOTA,
		),
		pendingBytesQuota: readBoundedInteger(
			env,
			'FLUXER_RELAY_MESH_PENDING_BYTES_QUOTA',
			DEFAULT_PENDING_BYTES_QUOTA,
			MIN_PENDING_BYTES_QUOTA,
			MAX_PENDING_BYTES_QUOTA,
		),
		pullLimit: readBoundedInteger(
			env,
			'FLUXER_RELAY_MESH_PULL_LIMIT',
			DEFAULT_PULL_LIMIT,
			MIN_PULL_LIMIT,
			MAX_PULL_LIMIT,
		),
		requestSkewMs: readBoundedInteger(
			env,
			'FLUXER_RELAY_MESH_REQUEST_SKEW_MS',
			DEFAULT_REQUEST_SKEW_MS,
			MIN_REQUEST_SKEW_MS,
			MAX_REQUEST_SKEW_MS,
		),
		maxEventBytes: readBoundedInteger(
			env,
			'FLUXER_RELAY_MESH_MAX_EVENT_BYTES',
			DEFAULT_MAX_EVENT_BYTES,
			MIN_MAX_EVENT_BYTES,
			MAX_MAX_EVENT_BYTES,
		),
		cleanupBatchSize: readBoundedInteger(
			env,
			'FLUXER_RELAY_MESH_CLEANUP_BATCH_SIZE',
			DEFAULT_CLEANUP_BATCH_SIZE,
			MIN_CLEANUP_BATCH_SIZE,
			MAX_CLEANUP_BATCH_SIZE,
		),
		pushEnabled: readBoolean(env, 'FLUXER_RELAY_MESH_PUSH_ENABLED') ?? true,
		pushDelayMs: readBoundedInteger(
			env,
			'FLUXER_RELAY_MESH_PUSH_DELAY_MS',
			DEFAULT_PUSH_DELAY_MS,
			MIN_PUSH_DELAY_MS,
			MAX_PUSH_DELAY_MS,
		),
	};
}

let cachedConfig: MeshRelayConfig | null = null;

export function getMeshRelayConfig(): MeshRelayConfig {
	cachedConfig ??= loadMeshRelayConfig();
	return cachedConfig;
}
