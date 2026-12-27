// SPDX-License-Identifier: AGPL-3.0-or-later

import {type ChannelID, createChannelID, createUserID, type UserID} from '@app/api/BrandedTypes';
import type {MeshDeviceByUserRow, MeshDeviceRow} from '@app/api/database/types/MeshDeviceTypes';
import {
	exportMeshEncryptionPublicKey,
	exportMeshSigningPublicKey,
	generateMeshEncryptionIdentity,
	generateMeshSigningIdentity,
	signMeshBytes,
} from '@app/api/federation/mesh/MeshCrypto';
import type {
	MeshDeviceAudienceAuthorizer,
	MeshDeviceAudienceResult,
} from '@app/api/federation/relay/MeshDeviceAudienceResolver';
import type {IMeshDeviceRepository} from '@app/api/federation/relay/MeshDeviceRepository';
import {
	buildMeshDeviceRegistrationSigningBytes,
	MeshDeviceService,
	type MeshDeviceNodeRegistry,
} from '@app/api/federation/relay/MeshDeviceService';
import type {MeshRelayFailure} from '@app/api/federation/relay/MeshRelayService';
import {describe, expect, it} from 'vitest';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const ALICE = createUserID(1001n);
const BOB = createUserID(1002n);
const CHANNEL = createChannelID(5001n);

class MemoryMeshDeviceRepository implements IMeshDeviceRepository {
	readonly devices = new Map<string, MeshDeviceRow>();

	async getDevice(nodeId: string): Promise<MeshDeviceRow | null> {
		const row = this.devices.get(nodeId);
		return row ? {...row} : null;
	}

	async listDevicesByUser(userId: bigint): Promise<Array<MeshDeviceByUserRow>> {
		return [...this.devices.values()]
			.filter((row) => row.user_id === userId)
			.map((row) => ({...row}));
	}

	async countActiveDevicesByUser(userId: bigint, limit = 64): Promise<number> {
		return [...this.devices.values()].filter((row) => row.user_id === userId && row.status === 'active').length >= limit
			? limit
			: [...this.devices.values()].filter((row) => row.user_id === userId && row.status === 'active').length;
	}

	async putDevice(row: MeshDeviceRow): Promise<void> {
		this.devices.set(row.node_id, {...row});
	}
}

class MemoryNodeRegistry implements MeshDeviceNodeRegistry {
	readonly active = new Set<string>();
	readonly revoked = new Set<string>();

	async activateNode(nodeId: string, _publicKey: string, _now: Date): Promise<{ok: true} | MeshRelayFailure> {
		if (this.revoked.has(nodeId)) return {ok: false, reason: 'node_revoked', status: 409};
		this.active.add(nodeId);
		return {ok: true};
	}

	async revokeNode(nodeId: string, _now: Date): Promise<{ok: true} | MeshRelayFailure> {
		if (!this.active.has(nodeId) && !this.revoked.has(nodeId)) {
			return {ok: false, reason: 'unknown_node', status: 404};
		}
		this.active.delete(nodeId);
		this.revoked.add(nodeId);
		return {ok: true};
	}

	async isActiveNode(nodeId: string): Promise<boolean> {
		return this.active.has(nodeId);
	}
}

function makeService(options: {allowedUserIds?: ReadonlyArray<UserID>; audienceResult?: MeshDeviceAudienceResult} = {}) {
	const repository = new MemoryMeshDeviceRepository();
	const registry = new MemoryNodeRegistry();
	const audience: MeshDeviceAudienceAuthorizer = {
		resolve: async ({targetUserIds}) =>
			options.audienceResult ?? {
				ok: true,
				allowedUserIds: new Set(options.allowedUserIds ?? targetUserIds),
			},
	};
	const service = new MeshDeviceService({repository, registry, audience, now: () => NOW});
	return {repository, registry, service};
}

function queryInput(userIds: Array<string>, channelId: ChannelID = CHANNEL) {
	return {channel_id: channelId.toString(), user_ids: userIds};
}

function makeRegistration(userId = ALICE.toString(), node?: ReturnType<typeof generateMeshSigningIdentity>) {
	const signing = node ?? generateMeshSigningIdentity();
	const encryption = generateMeshEncryptionIdentity();
	const timestamp = String(NOW.getTime());
	const signingPublicKey = exportMeshSigningPublicKey(signing.publicKey);
	const encryptionPublicKey = exportMeshEncryptionPublicKey(encryption.publicKey);
	const proof = signMeshBytes(
		buildMeshDeviceRegistrationSigningBytes({
			userId,
			timestamp,
			nodeId: signing.nodeId,
			signingPublicKey,
			encryptionPublicKey,
		}),
		signing.privateKey,
	);
	return {
		signing,
		encryption,
		input: {
			node_id: signing.nodeId,
			signing_public_key: signingPublicKey,
			encryption_public_key: encryptionPublicKey,
			timestamp,
			proof,
		},
	};
}

describe('MeshDeviceService', () => {
	it('registers an authenticated device and exposes active devices to queried users', async () => {
		const {service, repository, registry} = makeService();
		const registration = makeRegistration();
		const registered = await service.register(ALICE, registration.input);
		expect(registered).toMatchObject({
			ok: true,
			created: true,
			device: {
				user_id: ALICE.toString(),
				node_id: registration.signing.nodeId,
				signing_public_key: exportMeshSigningPublicKey(registration.signing.publicKey),
				encryption_public_key: exportMeshEncryptionPublicKey(registration.encryption.publicKey),
			},
		});
		expect(repository.devices.has(registration.signing.nodeId)).toBe(true);
		expect(registry.active.has(registration.signing.nodeId)).toBe(true);

		const duplicate = await service.register(ALICE, registration.input);
		expect(duplicate).toMatchObject({ok: true, created: false});

		const own = await service.listOwn(ALICE);
		expect(own).toMatchObject({
			ok: true,
			devices: [expect.objectContaining({node_id: registration.signing.nodeId})],
		});

		const queried = await service.queryUsers(ALICE, queryInput([BOB.toString(), ALICE.toString(), ALICE.toString()]));
		expect(queried).toEqual({
			ok: true,
			users: [
				{user_id: BOB.toString(), devices: []},
				{
					user_id: ALICE.toString(),
					devices: [
						expect.objectContaining({
							node_id: registration.signing.nodeId,
							encryption_public_key: exportMeshEncryptionPublicKey(registration.encryption.publicKey),
						}),
					],
				},
			],
		});
	});

	it('enforces the active device limit while allowing new devices after revocation', async () => {
		const {service, repository, registry} = makeService();
		const makeStoredRow = (index: number, status: 'active' | 'revoked'): MeshDeviceRow => ({
			node_id: `node_${index.toString(16).padStart(32, '0')}`,
			user_id: ALICE,
			signing_public_key: `signing_${index}`,
			encryption_public_key: `encryption_${index}`,
			status,
			created_at: NOW,
			updated_at: NOW,
		});
		for (let index = 1; index <= 64; index++) {
			await repository.putDevice(makeStoredRow(index, 'active'));
		}
		const blockedRegistration = makeRegistration();
		expect(await service.register(ALICE, blockedRegistration.input)).toEqual({
			ok: false,
			reason: 'device_limit_reached',
			status: 409,
		});
		expect(registry.active.has(blockedRegistration.signing.nodeId)).toBe(false);
		await repository.putDevice(makeStoredRow(1, 'revoked'));
		const allowedRegistration = makeRegistration();
		expect(await service.register(ALICE, allowedRegistration.input)).toMatchObject({ok: true, created: true});
		expect(registry.active.has(allowedRegistration.signing.nodeId)).toBe(true);
	});

	it('rejects stale, forged, malformed, and misbound registration proofs', async () => {
		const {service, repository, registry} = makeService();
		const registration = makeRegistration();
		const staleTimestamp = String(NOW.getTime() - 6 * 60 * 1000);
		const staleRegistration = makeRegistration();
		const staleSigning = signMeshBytes(
			buildMeshDeviceRegistrationSigningBytes({
				userId: ALICE.toString(),
				timestamp: staleTimestamp,
				nodeId: staleRegistration.signing.nodeId,
				signingPublicKey: staleRegistration.input.signing_public_key,
				encryptionPublicKey: staleRegistration.input.encryption_public_key,
			}),
			staleRegistration.signing.privateKey,
		);
		expect(
			await service.register(ALICE, {...staleRegistration.input, timestamp: staleTimestamp, proof: staleSigning}),
		).toEqual({ok: false, reason: 'stale_proof', status: 401});

		expect(await service.register(ALICE, {...registration.input, proof: 'ed25519:AAAA'})).toEqual({
			ok: false,
			reason: 'invalid_proof',
			status: 401,
		});
		expect(await service.register(ALICE, {...registration.input, node_id: 'node_bad'})).toEqual({
			ok: false,
			reason: 'invalid_node_id',
			status: 400,
		});
		expect(
			await service.register(ALICE, {
				...registration.input,
				signing_public_key: exportMeshSigningPublicKey(generateMeshSigningIdentity().publicKey),
			}),
		).toEqual({ok: false, reason: 'invalid_node_id', status: 400});
		expect(await service.register(ALICE, {...registration.input, encryption_public_key: 'bad'})).toEqual({
			ok: false,
			reason: 'invalid_encryption_public_key',
			status: 400,
		});

		const bobSignedAliceDevice = makeRegistration(BOB.toString(), registration.signing);
		expect(
			await service.register(ALICE, {
				...registration.input,
				proof: bobSignedAliceDevice.input.proof,
			}),
		).toEqual({ok: false, reason: 'invalid_proof', status: 401});

		expect(repository.devices.size).toBe(0);
		expect(registry.active.size).toBe(0);
	});

	it('prevents device ownership conflicts and lets only the owner revoke it', async () => {
		const {service, registry} = makeService();
		const registration = makeRegistration();
		await expect(service.register(ALICE, registration.input)).resolves.toMatchObject({ok: true});

		const bobRegistration = makeRegistration(BOB.toString(), registration.signing);
		expect(await service.register(BOB, bobRegistration.input)).toEqual({
			ok: false,
			reason: 'device_owned_by_another_user',
			status: 409,
		});
		expect(await service.revoke(BOB, registration.signing.nodeId)).toEqual({
			ok: false,
			reason: 'unknown_device',
			status: 404,
		});

		expect(await service.revoke(ALICE, registration.signing.nodeId)).toEqual({
			ok: true,
			nodeId: registration.signing.nodeId,
			revoked: true,
		});
		expect(registry.active.has(registration.signing.nodeId)).toBe(false);
		expect(registry.revoked.has(registration.signing.nodeId)).toBe(true);
		expect(await service.listOwn(ALICE)).toEqual({ok: true, devices: []});
		expect(await service.queryUsers(ALICE, queryInput([ALICE.toString()]))).toEqual({
			ok: true,
			users: [{user_id: ALICE.toString(), devices: []}],
		});
		expect(await service.revoke(ALICE, registration.signing.nodeId)).toEqual({
			ok: true,
			nodeId: registration.signing.nodeId,
			revoked: false,
		});
		expect(await service.register(ALICE, registration.input)).toEqual({
			ok: false,
			reason: 'device_revoked',
			status: 409,
		});
	});

	it('only discloses devices for users in the requested channel audience', async () => {
		const {service} = makeService({allowedUserIds: [ALICE]});
		const aliceRegistration = makeRegistration(ALICE.toString());
		const bobRegistration = makeRegistration(BOB.toString());
		await service.register(ALICE, aliceRegistration.input);
		await service.register(BOB, bobRegistration.input);

		const result = await service.queryUsers(ALICE, queryInput([ALICE.toString(), BOB.toString()]));
		expect(result).toEqual({
			ok: true,
			users: [
				{
					user_id: ALICE.toString(),
					devices: [expect.objectContaining({node_id: aliceRegistration.signing.nodeId})],
				},
				{user_id: BOB.toString(), devices: []},
			],
		});
	});

	it('rejects queries for inaccessible channels without disclosing the reason', async () => {
		const {service} = makeService({
			audienceResult: {ok: false, reason: 'channel_not_accessible', status: 403},
		});
		expect(await service.queryUsers(ALICE, queryInput([BOB.toString()]))).toEqual({
			ok: false,
			reason: 'channel_not_accessible',
			status: 403,
		});
	});

	it('validates device query input', async () => {
		const {service} = makeService();
		expect(await service.queryUsers(ALICE, {user_ids: [BOB.toString()]})).toEqual({
			ok: false,
			reason: 'invalid_channel_id',
			status: 400,
		});
		expect(await service.queryUsers(ALICE, {channel_id: '0', user_ids: [BOB.toString()]})).toEqual({
			ok: false,
			reason: 'invalid_channel_id',
			status: 400,
		});
		expect(await service.queryUsers(ALICE, {channel_id: 'not-a-channel', user_ids: [BOB.toString()]})).toEqual({
			ok: false,
			reason: 'invalid_channel_id',
			status: 400,
		});
		expect(await service.queryUsers(ALICE, queryInput([]))).toEqual({
			ok: false,
			reason: 'invalid_user_ids',
			status: 400,
		});
		expect(await service.queryUsers(ALICE, queryInput(['0']))).toEqual({
			ok: false,
			reason: 'invalid_user_ids',
			status: 400,
		});
		expect(await service.queryUsers(ALICE, queryInput(['not-a-user']))).toEqual({
			ok: false,
			reason: 'invalid_user_ids',
			status: 400,
		});
		expect(await service.queryUsers(ALICE, queryInput(Array.from({length: 33}, (_, i) => String(i + 1))))).toEqual({
			ok: false,
			reason: 'invalid_user_ids',
			status: 400,
		});
	});
});
