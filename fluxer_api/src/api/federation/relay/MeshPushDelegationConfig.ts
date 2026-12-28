// SPDX-License-Identifier: AGPL-3.0-or-later

import {existsSync, readFileSync} from 'node:fs';
import {readEnvValue} from '@fluxer/config/src/config_loader/EnvironmentOverrides';

const DEFAULT_TIMEOUT_MS = 110_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
export const DEFAULT_MESH_PUSH_CENTRAL_SECRET_FILE = '/run/secrets/fluxer_relay_mesh_push_central_secret';

export const MESH_PUSH_CENTRAL_ENDPOINT_ENV = 'FLUXER_RELAY_MESH_PUSH_CENTRAL_ENDPOINT';
export const MESH_PUSH_CENTRAL_SECRET_ENV = 'FLUXER_RELAY_MESH_PUSH_CENTRAL_SECRET';
export const MESH_PUSH_CENTRAL_TIMEOUT_ENV = 'FLUXER_RELAY_MESH_PUSH_CENTRAL_TIMEOUT_MS';

export interface MeshPushDelegationConfig {
	centralEndpoint: string | null;
	centralSecret: string | null;
	centralTimeoutMs: number;
}

function readTrimmed(env: NodeJS.ProcessEnv, name: string): string | undefined {
	return readEnvValue(env, name)?.trim();
}

function parseEndpoint(raw: string | undefined): string | null {
	if (raw === undefined || raw.length === 0) return null;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`${MESH_PUSH_CENTRAL_ENDPOINT_ENV} must be a valid URL`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(`${MESH_PUSH_CENTRAL_ENDPOINT_ENV} must use http or https`);
	}
	return url.toString();
}

function readFileSecret(filePath: string): string | null {
	if (!existsSync(filePath)) return null;
	const value = readFileSync(filePath, 'utf8').trim();
	return value.length > 0 ? value : null;
}

function parseTimeout(raw: string | undefined): number {
	if (raw === undefined || raw.length === 0) return DEFAULT_TIMEOUT_MS;
	if (!/^\d+$/.test(raw)) {
		throw new Error(`${MESH_PUSH_CENTRAL_TIMEOUT_ENV} must be a non-negative integer`);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
		throw new Error(`${MESH_PUSH_CENTRAL_TIMEOUT_ENV} must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
	}
	return value;
}

export function loadMeshPushDelegationConfig(
	env: NodeJS.ProcessEnv = process.env,
	secretFilePath: string = DEFAULT_MESH_PUSH_CENTRAL_SECRET_FILE,
): MeshPushDelegationConfig {
	const centralEndpoint = parseEndpoint(readTrimmed(env, MESH_PUSH_CENTRAL_ENDPOINT_ENV));
	const secret = readTrimmed(env, MESH_PUSH_CENTRAL_SECRET_ENV);
	const centralSecret = (secret && secret.length > 0 ? secret : null) ?? readFileSecret(secretFilePath);
	if (centralEndpoint !== null && centralSecret === null) {
		throw new Error(`${MESH_PUSH_CENTRAL_SECRET_ENV} is required when ${MESH_PUSH_CENTRAL_ENDPOINT_ENV} is set`);
	}
	return {
		centralEndpoint,
		centralSecret,
		centralTimeoutMs: parseTimeout(readTrimmed(env, MESH_PUSH_CENTRAL_TIMEOUT_ENV)),
	};
}

let cachedConfig: MeshPushDelegationConfig | null = null;

export function getMeshPushDelegationConfig(): MeshPushDelegationConfig {
	cachedConfig ??= loadMeshPushDelegationConfig();
	return cachedConfig;
}
