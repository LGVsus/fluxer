// SPDX-License-Identifier: AGPL-3.0-or-later

import type {KeyObject} from 'node:crypto';
import {createUserID, type UserID} from '@app/api/BrandedTypes';
import {importFederationPrivateKey, importFederationPublicKey} from '@app/api/federation/FederationCrypto';
import {isValidFederationOrigin} from '@app/api/federation/FederationEvent';
import {readEnvValue} from '@fluxer/config/src/config_loader/EnvironmentOverrides';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_RETENTION_MS = 60_000;
const MAX_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const DEFAULT_RELAY_SYNC_TIMEOUT_MS = 3 * 24 * 60 * 60 * 1000;
const MIN_RELAY_SYNC_TIMEOUT_MS = 60_000;
const MAX_RELAY_SYNC_TIMEOUT_MS = 365 * 24 * 60 * 60 * 1000;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 3_600_000;
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const GUILD_ID_PATTERN = /^\d{1,20}$/;
const USER_ID_PATTERN = /^\d{1,20}$/;

export interface FederationPeerConfig {
	instanceId: string;
	baseUrl: string;
	publicKey: KeyObject;
}

export interface FederationRelayConfig {
	baseUrl: string;
	syncTimeoutMs: number;
}

export interface FederationConfig {
	enabled: boolean;
	instanceId: string;
	keyId: string;
	privateKey: KeyObject | null;
	peers: ReadonlyArray<FederationPeerConfig>;
	guildIds: ReadonlySet<string>;
	testChannelId: string | null;
	mirrorGuilds: boolean;
	mirrorLocalUserIds: ReadonlyArray<UserID>;
	timeoutMs: number;
	retentionMs: number;
	retryBaseMs: number;
	retryMaxMs: number;
	relay?: FederationRelayConfig | null;
}

interface FederationPeerConfigInput {
	instance_id: string;
	base_url: string;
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

function normalizeBaseUrl(value: string, peerInstanceId: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`Invalid federation peer base_url for ${peerInstanceId}`);
	}
	if (
		(url.protocol !== 'https:' && url.protocol !== 'http:') ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new Error(`Invalid federation peer base_url for ${peerInstanceId}`);
	}
	return url.toString().replace(/\/+$/, '');
}

function normalizeRelayBaseUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error('Invalid FLUXER_FEDERATION_RELAY_URL');
	}
	if (
		(url.protocol !== 'https:' && url.protocol !== 'http:') ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new Error('Invalid FLUXER_FEDERATION_RELAY_URL');
	}
	return url.toString().replace(/\/+$/, '');
}

function parsePeers(raw: string | undefined): Array<FederationPeerConfig> {
	if (raw === undefined) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error('FLUXER_FEDERATION_PEERS must be valid JSON');
	}
	if (!Array.isArray(parsed)) {
		throw new Error('FLUXER_FEDERATION_PEERS must be a JSON array');
	}
	const seen = new Set<string>();
	const peers: Array<FederationPeerConfig> = [];
	for (const entry of parsed) {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
			throw new Error('FLUXER_FEDERATION_PEERS entries must be objects');
		}
		const input = entry as Partial<FederationPeerConfigInput>;
		if (typeof input.instance_id !== 'string' || !isValidFederationOrigin(input.instance_id)) {
			throw new Error('FLUXER_FEDERATION_PEERS contains an invalid instance_id');
		}
		if (typeof input.base_url !== 'string' || input.base_url.trim().length === 0) {
			throw new Error(`FLUXER_FEDERATION_PEERS is missing base_url for ${input.instance_id}`);
		}
		if (typeof input.public_key !== 'string' || input.public_key.trim().length === 0) {
			throw new Error(`FLUXER_FEDERATION_PEERS is missing public_key for ${input.instance_id}`);
		}
		if (seen.has(input.instance_id)) {
			throw new Error(`FLUXER_FEDERATION_PEERS contains duplicate instance_id ${input.instance_id}`);
		}
		let publicKey: KeyObject;
		try {
			publicKey = importFederationPublicKey(input.public_key.trim());
		} catch {
			throw new Error(`FLUXER_FEDERATION_PEERS contains an invalid public_key for ${input.instance_id}`);
		}
		seen.add(input.instance_id);
		peers.push({
			instanceId: input.instance_id,
			baseUrl: normalizeBaseUrl(input.base_url.trim(), input.instance_id),
			publicKey,
		});
	}
	return peers;
}

function parseGuildIds(raw: string | undefined): Set<string> {
	const guildIds = new Set<string>();
	if (raw === undefined) return guildIds;
	for (const entry of raw.split(',')) {
		const guildId = entry.trim();
		if (guildId.length === 0) continue;
		if (!GUILD_ID_PATTERN.test(guildId)) {
			throw new Error(`FLUXER_FEDERATION_GUILD_IDS contains an invalid guild id: ${guildId}`);
		}
		guildIds.add(guildId);
	}
	return guildIds;
}

function parseUserIds(raw: string | undefined): Array<UserID> {
	const userIds: Array<UserID> = [];
	if (raw === undefined) return userIds;
	const seen = new Set<string>();
	for (const entry of raw.split(',')) {
		const userId = entry.trim();
		if (userId.length === 0) continue;
		if (!USER_ID_PATTERN.test(userId)) {
			throw new Error(`FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS contains an invalid user id: ${userId}`);
		}
		if (seen.has(userId))
			throw new Error(`FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS contains duplicate user id ${userId}`);
		seen.add(userId);
		userIds.push(createUserID(BigInt(userId)));
	}
	return userIds;
}

function parseRelay(env: NodeJS.ProcessEnv): FederationRelayConfig | null {
	const raw = readTrimmed(env, 'FLUXER_FEDERATION_RELAY_URL');
	if (raw === undefined) return null;
	const syncTimeoutMs = readInteger(
		env,
		'FLUXER_FEDERATION_RELAY_SYNC_TIMEOUT_MS',
		DEFAULT_RELAY_SYNC_TIMEOUT_MS,
	);
	if (syncTimeoutMs < MIN_RELAY_SYNC_TIMEOUT_MS || syncTimeoutMs > MAX_RELAY_SYNC_TIMEOUT_MS) {
		throw new Error('FLUXER_FEDERATION_RELAY_SYNC_TIMEOUT_MS must be between 60000 and 31536000000');
	}
	return {baseUrl: normalizeRelayBaseUrl(raw), syncTimeoutMs};
}

function disabledConfig(env: NodeJS.ProcessEnv): FederationConfig {
	return {
		enabled: false,
		instanceId: readTrimmed(env, 'FLUXER_FEDERATION_INSTANCE_ID') ?? '',
		keyId: readTrimmed(env, 'FLUXER_FEDERATION_KEY_ID') ?? '',
		privateKey: null,
		peers: [],
		guildIds: new Set(),
		testChannelId: null,
		mirrorGuilds: false,
		mirrorLocalUserIds: [],
		timeoutMs: DEFAULT_TIMEOUT_MS,
		retentionMs: DEFAULT_RETENTION_MS,
		retryBaseMs: DEFAULT_RETRY_BASE_MS,
		retryMaxMs: DEFAULT_RETRY_MAX_MS,
		relay: null,
	};
}

export function loadFederationConfig(env: NodeJS.ProcessEnv = process.env): FederationConfig {
	if (readBoolean(env, 'FLUXER_FEDERATION_ENABLED') !== true) {
		return disabledConfig(env);
	}
	const instanceId = readTrimmed(env, 'FLUXER_FEDERATION_INSTANCE_ID');
	if (instanceId === undefined || !isValidFederationOrigin(instanceId)) {
		throw new Error('FLUXER_FEDERATION_INSTANCE_ID must be a lowercase federation instance identifier');
	}
	const keyId = readTrimmed(env, 'FLUXER_FEDERATION_KEY_ID');
	if (keyId === undefined || !KEY_ID_PATTERN.test(keyId)) {
		throw new Error('FLUXER_FEDERATION_KEY_ID must be 1 to 64 characters of letters, digits, dot, underscore or dash');
	}
	const privateKeyValue = readEnvValue(env, 'FLUXER_FEDERATION_PRIVATE_KEY');
	if (privateKeyValue === undefined) {
		throw new Error('FLUXER_FEDERATION_PRIVATE_KEY is required when federation is enabled');
	}
	const privateKey = importFederationPrivateKey(privateKeyValue);
	const peers = parsePeers(readEnvValue(env, 'FLUXER_FEDERATION_PEERS'));
	if (peers.length === 0) {
		throw new Error('FLUXER_FEDERATION_PEERS must contain at least one peer when federation is enabled');
	}
	const guildIds = parseGuildIds(readEnvValue(env, 'FLUXER_FEDERATION_GUILD_IDS'));
	if (guildIds.size === 0) {
		throw new Error('FLUXER_FEDERATION_GUILD_IDS must contain at least one guild id when federation is enabled');
	}
	const testChannelIdRaw = readTrimmed(env, 'FLUXER_FEDERATION_TEST_CHANNEL_ID');
	if (testChannelIdRaw !== undefined && !GUILD_ID_PATTERN.test(testChannelIdRaw)) {
		throw new Error('FLUXER_FEDERATION_TEST_CHANNEL_ID must be a numeric snowflake');
	}
	const mirrorGuilds = readBoolean(env, 'FLUXER_FEDERATION_MIRROR_GUILDS') ?? false;
	const mirrorLocalUserIds = parseUserIds(readEnvValue(env, 'FLUXER_FEDERATION_MIRROR_LOCAL_USER_IDS'));
	const timeoutMs = readInteger(env, 'FLUXER_FEDERATION_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
	if (timeoutMs < 100 || timeoutMs > 60_000) {
		throw new Error('FLUXER_FEDERATION_TIMEOUT_MS must be between 100 and 60000');
	}
	const retentionMs = readInteger(env, 'FLUXER_FEDERATION_RETENTION_MS', DEFAULT_RETENTION_MS);
	if (retentionMs < MIN_RETENTION_MS || retentionMs > MAX_RETENTION_MS) {
		throw new Error('FLUXER_FEDERATION_RETENTION_MS must be between 60000 and 31536000000');
	}
	const retryBaseMs = readInteger(env, 'FLUXER_FEDERATION_RETRY_BASE_MS', DEFAULT_RETRY_BASE_MS);
	if (retryBaseMs < 100) {
		throw new Error('FLUXER_FEDERATION_RETRY_BASE_MS must be at least 100');
	}
	const retryMaxMs = readInteger(env, 'FLUXER_FEDERATION_RETRY_MAX_MS', DEFAULT_RETRY_MAX_MS);
	if (retryMaxMs < retryBaseMs) {
		throw new Error('FLUXER_FEDERATION_RETRY_MAX_MS must be at least FLUXER_FEDERATION_RETRY_BASE_MS');
	}
	const relay = parseRelay(env);
	return {
		enabled: true,
		instanceId,
		keyId,
		privateKey,
		peers,
		guildIds,
		testChannelId: testChannelIdRaw ?? null,
		mirrorGuilds,
		mirrorLocalUserIds,
		timeoutMs,
		retentionMs,
		retryBaseMs,
		retryMaxMs,
		relay,
	};
}

let cachedConfig: FederationConfig | null = null;

export function getFederationConfig(): FederationConfig {
	cachedConfig ??= loadFederationConfig();
	return cachedConfig;
}
