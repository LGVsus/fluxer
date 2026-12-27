// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createChannelID, createUserID, type UserID} from '@app/api/BrandedTypes';
import type {MeshDeviceByUserRow, MeshDeviceRow} from '@app/api/database/types/MeshDeviceTypes';
import {
	deriveMeshNodeId,
	exportMeshEncryptionPublicKey,
	exportMeshSigningPublicKey,
	importMeshEncryptionPublicKey,
	importMeshSigningPublicKey,
	isValidMeshNodeId,
	verifyMeshBytes,
} from '@app/api/federation/mesh/MeshCrypto';
import type {MeshDeviceAudienceAuthorizer} from '@app/api/federation/relay/MeshDeviceAudienceResolver';
import {
	type IMeshDeviceRepository,
	MESH_DEVICE_MAX_PER_USER,
} from '@app/api/federation/relay/MeshDeviceRepository';
import type {MeshRelayFailure} from '@app/api/federation/relay/MeshRelayService';

export const MESH_DEVICE_REGISTRATION_CONTEXT = 'fluxer-mesh-device-registration-v1';
export const MESH_DEVICE_DEFAULT_SKEW_MS = 5 * 60 * 1000;
export const MESH_DEVICE_QUERY_MAX_USERS = 32;
const TIMESTAMP_PATTERN = /^\d{1,16}$/;
const USER_ID_PATTERN = /^[1-9]\d{0,19}$/;
const MAX_UINT64 = 18446744073709551615n;

export interface MeshDeviceLogger {
	debug(obj: unknown, message?: string): void;
	warn(obj: unknown, message?: string): void;
}

export interface MeshDeviceNodeRegistry {
	activateNode(nodeId: string, publicKey: string, now: Date): Promise<{ok: true} | MeshRelayFailure>;
	revokeNode(nodeId: string, now: Date): Promise<{ok: true} | MeshRelayFailure>;
	isActiveNode(nodeId: string): Promise<boolean>;
}

export interface MeshDeviceServiceDeps {
	repository: IMeshDeviceRepository;
	registry: MeshDeviceNodeRegistry;
	audience: MeshDeviceAudienceAuthorizer;
	maxClockSkewMs?: number;
	now?: () => Date;
	logger?: MeshDeviceLogger;
}

export interface MeshDeviceDto {
	user_id: string;
	node_id: string;
	signing_public_key: string;
	encryption_public_key: string;
	created_at: string;
	updated_at: string;
}

export type MeshDeviceFailure = {ok: false; reason: string; status: number};

export type MeshDeviceRegistrationResult =
	| {ok: true; device: MeshDeviceDto; created: boolean}
	| MeshDeviceFailure;

export type MeshDeviceListResult = {ok: true; devices: Array<MeshDeviceDto>} | MeshDeviceFailure;

export type MeshDeviceRevokeResult = {ok: true; nodeId: string; revoked: boolean} | MeshDeviceFailure;

export type MeshDeviceQueryResult =
	| {ok: true; users: Array<{user_id: string; devices: Array<MeshDeviceDto>}>}
	| MeshDeviceFailure;

interface ParsedRegistration {
	nodeId: string;
	signingPublicKey: string;
	encryptionPublicKey: string;
	timestampText: string;
	timestamp: number;
	proof: string;
}

function failed(status: number, reason: string): MeshDeviceFailure {
	return {ok: false, reason, status};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function buildMeshDeviceRegistrationSigningBytes(input: {
	userId: string;
	timestamp: string;
	nodeId: string;
	signingPublicKey: string;
	encryptionPublicKey: string;
}): Uint8Array {
	return Buffer.from(
		[
			MESH_DEVICE_REGISTRATION_CONTEXT,
			input.userId,
			input.timestamp,
			input.nodeId,
			input.signingPublicKey,
			input.encryptionPublicKey,
		].join('\n'),
		'utf8',
	);
}

function parsePositiveSnowflake(value: unknown): bigint | null {
	if (typeof value !== 'string' || !USER_ID_PATTERN.test(value)) return null;
	try {
		const parsed = BigInt(value);
		if (parsed <= 0n || parsed > MAX_UINT64) return null;
		return parsed;
	} catch {
		return null;
	}
}

function parseUserId(value: unknown): UserID | null {
	const parsed = parsePositiveSnowflake(value);
	return parsed === null ? null : createUserID(parsed);
}

function parseChannelId(value: unknown): ChannelID | null {
	const parsed = parsePositiveSnowflake(value);
	return parsed === null ? null : createChannelID(parsed);
}

function toDto(row: MeshDeviceRow | MeshDeviceByUserRow): MeshDeviceDto {
	return {
		user_id: row.user_id.toString(),
		node_id: row.node_id,
		signing_public_key: row.signing_public_key,
		encryption_public_key: row.encryption_public_key,
		created_at: row.created_at.toISOString(),
		updated_at: row.updated_at.toISOString(),
	};
}

function parseRegistration(value: unknown): {ok: true; registration: ParsedRegistration} | MeshDeviceFailure {
	if (!isRecord(value)) return failed(400, 'invalid_request');
	const nodeId = value.node_id;
	if (typeof nodeId !== 'string' || !isValidMeshNodeId(nodeId)) return failed(400, 'invalid_node_id');
	const signingPublicKeyInput = value.signing_public_key;
	if (typeof signingPublicKeyInput !== 'string' || signingPublicKeyInput.trim().length === 0) {
		return failed(400, 'invalid_signing_public_key');
	}
	const encryptionPublicKeyInput = value.encryption_public_key;
	if (typeof encryptionPublicKeyInput !== 'string' || encryptionPublicKeyInput.trim().length === 0) {
		return failed(400, 'invalid_encryption_public_key');
	}
	if (typeof value.timestamp !== 'string' || !TIMESTAMP_PATTERN.test(value.timestamp)) {
		return failed(400, 'invalid_timestamp');
	}
	if (typeof value.proof !== 'string' || value.proof.length === 0) return failed(400, 'invalid_proof');

	let signingPublicKey: string;
	try {
		const key = importMeshSigningPublicKey(signingPublicKeyInput.trim());
		signingPublicKey = exportMeshSigningPublicKey(key);
		if (deriveMeshNodeId(key) !== nodeId) return failed(400, 'invalid_node_id');
	} catch {
		return failed(400, 'invalid_signing_public_key');
	}

	let encryptionPublicKey: string;
	try {
		encryptionPublicKey = exportMeshEncryptionPublicKey(
			importMeshEncryptionPublicKey(encryptionPublicKeyInput.trim()),
		);
	} catch {
		return failed(400, 'invalid_encryption_public_key');
	}

	return {
		ok: true,
		registration: {
			nodeId,
			signingPublicKey,
			encryptionPublicKey,
			timestampText: value.timestamp,
			timestamp: Number(value.timestamp),
			proof: value.proof,
		},
	};
}

export class MeshDeviceService {
	private readonly maxClockSkewMs: number;
	private readonly now: () => Date;

	constructor(private readonly deps: MeshDeviceServiceDeps) {
		this.maxClockSkewMs = deps.maxClockSkewMs ?? MESH_DEVICE_DEFAULT_SKEW_MS;
		this.now = deps.now ?? (() => new Date());
	}

	async register(userId: UserID, input: unknown, now: Date = this.now()): Promise<MeshDeviceRegistrationResult> {
		const parsed = parseRegistration(input);
		if (!parsed.ok) return parsed;
		const registration = parsed.registration;
		if (Math.abs(now.getTime() - registration.timestamp) > this.maxClockSkewMs) {
			return failed(401, 'stale_proof');
		}
		const signingBytes = buildMeshDeviceRegistrationSigningBytes({
			userId: userId.toString(),
			timestamp: registration.timestampText,
			nodeId: registration.nodeId,
			signingPublicKey: registration.signingPublicKey,
			encryptionPublicKey: registration.encryptionPublicKey,
		});
		const proofValid = verifyMeshBytes(
			signingBytes,
			registration.proof,
			importMeshSigningPublicKey(registration.signingPublicKey),
		);
		if (!proofValid) return failed(401, 'invalid_proof');

		const existing = await this.deps.repository.getDevice(registration.nodeId);
		if (existing) {
			if (existing.user_id !== userId) return failed(409, 'device_owned_by_another_user');
			if (existing.signing_public_key !== registration.signingPublicKey) {
				return failed(409, 'device_conflict');
			}
			if (existing.status === 'revoked') return failed(409, 'device_revoked');
		}

		if (!existing) {
			const activeDevices = await this.deps.repository.countActiveDevicesByUser(userId, MESH_DEVICE_MAX_PER_USER);
			if (activeDevices >= MESH_DEVICE_MAX_PER_USER) return failed(409, 'device_limit_reached');
		}

		const activated = await this.deps.registry.activateNode(
			registration.nodeId,
			registration.signingPublicKey,
			now,
		);
		if (!activated.ok) return activated;

		const row: MeshDeviceRow = {
			node_id: registration.nodeId,
			user_id: userId,
			signing_public_key: registration.signingPublicKey,
			encryption_public_key: registration.encryptionPublicKey,
			status: 'active',
			created_at: existing?.created_at ?? now,
			updated_at: now,
		};
		await this.deps.repository.putDevice(row);
		this.deps.logger?.debug(
			{userId: userId.toString(), nodeId: row.node_id, created: existing === null},
			'Mesh device registered',
		);
		return {ok: true, device: toDto(row), created: existing === null};
	}

	async listOwn(userId: UserID): Promise<MeshDeviceListResult> {
		const rows = await this.deps.repository.listDevicesByUser(userId);
		const devices: Array<MeshDeviceDto> = [];
		for (const row of rows) {
			if (row.status !== 'active') continue;
			if (!(await this.deps.registry.isActiveNode(row.node_id))) continue;
			devices.push(toDto(row));
		}
		devices.sort((left, right) => left.created_at.localeCompare(right.created_at));
		return {ok: true, devices};
	}

	async queryUsers(requesterId: UserID, input: unknown): Promise<MeshDeviceQueryResult> {
		if (!isRecord(input)) return failed(400, 'invalid_user_ids');
		const channelId = parseChannelId(input.channel_id);
		if (channelId === null) return failed(400, 'invalid_channel_id');
		if (!Array.isArray(input.user_ids)) return failed(400, 'invalid_user_ids');
		if (input.user_ids.length === 0 || input.user_ids.length > MESH_DEVICE_QUERY_MAX_USERS) {
			return failed(400, 'invalid_user_ids');
		}
		const userIds: Array<UserID> = [];
		for (const rawUserId of input.user_ids) {
			const userId = parseUserId(rawUserId);
			if (userId === null) return failed(400, 'invalid_user_ids');
			if (!userIds.includes(userId)) userIds.push(userId);
		}
		const audience = await this.deps.audience.resolve({
			requesterId,
			channelId,
			targetUserIds: userIds,
		});
		if (!audience.ok) return failed(audience.status, audience.reason);
		const users: Array<{user_id: string; devices: Array<MeshDeviceDto>}> = [];
		for (const userId of userIds) {
			if (!audience.allowedUserIds.has(userId)) {
				users.push({user_id: userId.toString(), devices: []});
				continue;
			}
			const listed = await this.listOwn(userId);
			if (!listed.ok) return listed;
			users.push({user_id: userId.toString(), devices: listed.devices});
		}
		return {ok: true, users};
	}

	async revoke(userId: UserID, nodeId: unknown, now: Date = this.now()): Promise<MeshDeviceRevokeResult> {
		if (typeof nodeId !== 'string' || !isValidMeshNodeId(nodeId)) return failed(400, 'invalid_node_id');
		const existing = await this.deps.repository.getDevice(nodeId);
		if (!existing || existing.user_id !== userId) return failed(404, 'unknown_device');
		if (existing.status === 'revoked') return {ok: true, nodeId, revoked: false};
		const revoked = await this.deps.registry.revokeNode(nodeId, now);
		if (!revoked.ok) return revoked;
		const row: MeshDeviceRow = {
			...existing,
			status: 'revoked',
			updated_at: now,
		};
		await this.deps.repository.putDevice(row);
		this.deps.logger?.debug({userId: userId.toString(), nodeId}, 'Mesh device revoked');
		return {ok: true, nodeId, revoked: true};
	}
}
