// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
	MeshInboxAckRow,
	MeshInboxMessageRow,
	MeshInboxTargetRow,
} from '@app/api/database/types/MeshInboxTypes';
import {generateMeshSigningIdentity} from '@app/api/federation/mesh/MeshCrypto';
import {createMeshSpaceId} from '@app/api/federation/mesh/MeshEvent';
import type {IMeshInboxRepository} from '@app/api/federation/relay/MeshInboxRepository';
import {MESH_INBOX_MAX_TARGETS, MeshInboxService} from '@app/api/federation/relay/MeshInboxService';
import {loadMeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import {describe, expect, it} from 'vitest';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const SENDER = generateMeshSigningIdentity().nodeId;
const DEVICE_A = generateMeshSigningIdentity().nodeId;
const DEVICE_B = generateMeshSigningIdentity().nodeId;
const SPACE = createMeshSpaceId();

class MemoryMeshInboxRepository implements IMeshInboxRepository {
	readonly messages = new Map<string, MeshInboxMessageRow>();
	readonly targets = new Map<string, MeshInboxTargetRow>();
	readonly acks = new Map<string, MeshInboxAckRow>();

	private messageKey(sender: string, messageId: string): string {
		return `${sender}:${messageId}`;
	}

	private targetKey(target: string, messageId: string): string {
		return `${target}:${messageId}`;
	}

	async insertMessageIfAbsent(row: MeshInboxMessageRow): Promise<boolean> {
		const key = this.messageKey(row.sender_node_id, row.message_id);
		if (this.messages.has(key)) return false;
		this.messages.set(key, {...row});
		return true;
	}

	async getMessage(senderNodeId: string, messageId: string): Promise<MeshInboxMessageRow | null> {
		const row = this.messages.get(this.messageKey(senderNodeId, messageId));
		return row ? {...row} : null;
	}

	async listMessages(senderNodeId: string, limit: number): Promise<Array<MeshInboxMessageRow>> {
		return [...this.messages.values()]
			.filter((row) => row.sender_node_id === senderNodeId)
			.sort((a, b) => a.message_id.localeCompare(b.message_id))
			.slice(0, limit)
			.map((row) => ({...row}));
	}

	async deleteMessage(senderNodeId: string, messageId: string): Promise<void> {
		this.messages.delete(this.messageKey(senderNodeId, messageId));
	}

	async putTarget(row: MeshInboxTargetRow): Promise<void> {
		this.targets.set(this.targetKey(row.target_node_id, row.message_id), {...row});
	}

	async listTargets(targetNodeId: string, limit: number): Promise<Array<MeshInboxTargetRow>> {
		return [...this.targets.values()]
			.filter((row) => row.target_node_id === targetNodeId)
			.sort((a, b) => a.message_id.localeCompare(b.message_id))
			.slice(0, limit)
			.map((row) => ({...row}));
	}

	async deleteTarget(targetNodeId: string, messageId: string): Promise<void> {
		this.targets.delete(this.targetKey(targetNodeId, messageId));
	}

	async putAck(row: MeshInboxAckRow): Promise<void> {
		this.acks.set(this.targetKey(row.target_node_id, row.message_id), {...row});
	}

	async getAck(messageId: string, targetNodeId: string): Promise<MeshInboxAckRow | null> {
		const row = this.acks.get(this.targetKey(targetNodeId, messageId));
		return row ? {...row} : null;
	}

	async listAcks(messageId: string, limit: number): Promise<Array<MeshInboxAckRow>> {
		return [...this.acks.values()]
			.filter((row) => row.message_id === messageId)
			.sort((a, b) => a.target_node_id.localeCompare(b.target_node_id))
			.slice(0, limit)
			.map((row) => ({...row}));
	}

	async deleteAck(messageId: string, targetNodeId: string): Promise<void> {
		this.acks.delete(this.targetKey(targetNodeId, messageId));
	}
}

function makeService(repository: MemoryMeshInboxRepository, active: Set<string>, now: () => Date) {
	const config = loadMeshRelayConfig({
		FLUXER_RELAY_MESH_ENABLED: 'true',
		FLUXER_RELAY_MESH_RETENTION_MS: '60000',
	});
	return new MeshInboxService({
		config,
		repository,
		isActiveNode: async (nodeId) => active.has(nodeId),
		listKnownNodeIds: async () => [...active],
		now,
	});
}

describe('MeshInboxService', () => {
	it('deletes an encrypted envelope only after every target device acknowledges', async () => {
		const repository = new MemoryMeshInboxRepository();
		const active = new Set([SENDER, DEVICE_A, DEVICE_B]);
		const service = makeService(repository, active, () => NOW);
		const input = {
			message_id: 'msg_01',
			space_id: SPACE,
			target_devices: [DEVICE_A, DEVICE_B],
			envelope: '{"ciphertext":"opaque"}',
		};

		expect(await service.enqueue(SENDER, input)).toMatchObject({ok: true, duplicate: false, targetCount: 2});
		expect(await service.enqueue(SENDER, input)).toMatchObject({ok: true, duplicate: true});
		expect(
			await service.enqueue(SENDER, {...input, envelope: '{"ciphertext":"different"}'}),
		).toMatchObject({ok: false, reason: 'message_conflict', status: 409});

		const firstPull = await service.pull(DEVICE_A, {});
		expect(firstPull).toMatchObject({ok: true, hasMore: false});
		if (!firstPull.ok) throw new Error('expected pull');
		expect(firstPull.entries).toHaveLength(1);
		expect(firstPull.entries[0]).toMatchObject({
			message_id: 'msg_01',
			sender_node_id: SENDER,
			space_id: SPACE,
			envelope: input.envelope,
			target_count: 2,
		});

		expect(await service.pull(SENDER, {})).toMatchObject({ok: true, entries: []});
		expect(await service.ack(DEVICE_A, {sender_node_id: SENDER, message_id: 'msg_01'})).toEqual({
			ok: true,
			remaining: 1,
			deleted: false,
		});
		expect(await repository.getMessage(SENDER, 'msg_01')).not.toBeNull();
		expect(await service.pull(DEVICE_A, {})).toMatchObject({ok: true, entries: []});
		expect(await service.pull(DEVICE_B, {})).toMatchObject({ok: true, entries: [expect.objectContaining({message_id: 'msg_01'})]});
		expect(await service.ack(DEVICE_B, {sender_node_id: SENDER, message_id: 'msg_01'})).toEqual({
			ok: true,
			remaining: 0,
			deleted: true,
		});
		expect(await repository.getMessage(SENDER, 'msg_01')).toBeNull();
		expect(repository.targets.size).toBe(0);
		expect(repository.acks.size).toBe(0);
		expect(await service.pull(DEVICE_B, {})).toMatchObject({ok: true, entries: []});
	});

	it('does not leave revoked target devices blocking deletion', async () => {
		const repository = new MemoryMeshInboxRepository();
		const active = new Set([SENDER, DEVICE_A, DEVICE_B]);
		const service = makeService(repository, active, () => NOW);
		await service.enqueue(SENDER, {
			message_id: 'msg_02',
			space_id: SPACE,
			target_devices: [DEVICE_A, DEVICE_B],
			envelope: '{"ciphertext":"opaque"}',
		});
		active.delete(DEVICE_B);
		expect(await service.ack(DEVICE_A, {sender_node_id: SENDER, message_id: 'msg_02'})).toEqual({
			ok: true,
			remaining: 0,
			deleted: true,
		});
		expect(await repository.getMessage(SENDER, 'msg_02')).toBeNull();
	});

	it('expires undelivered envelopes after the retention window', async () => {
		const repository = new MemoryMeshInboxRepository();
		const active = new Set([SENDER, DEVICE_A]);
		let now = NOW;
		const service = makeService(repository, active, () => now);
		await service.enqueue(SENDER, {
			message_id: 'msg_03',
			space_id: SPACE,
			target_devices: [DEVICE_A],
			envelope: '{"ciphertext":"opaque"}',
		});
		now = new Date(NOW.getTime() + 61_000);
		expect(await service.pull(DEVICE_A, {})).toMatchObject({ok: true, entries: []});
		expect(repository.messages.size).toBe(0);
		expect(repository.targets.size).toBe(0);

		await service.enqueue(SENDER, {
			message_id: 'msg_04',
			space_id: SPACE,
			target_devices: [DEVICE_A],
			envelope: '{"ciphertext":"opaque"}',
		});
		now = new Date(now.getTime() + 61_000);
		expect(await service.cleanup()).toEqual({expired: 1});
		expect(repository.messages.size).toBe(0);
	});

	it('rejects target lists that include nonexistent devices', async () => {
		const repository = new MemoryMeshInboxRepository();
		const active = new Set([SENDER, DEVICE_A]);
		const service = makeService(repository, active, () => NOW);
		expect(
			await service.enqueue(SENDER, {
				message_id: 'msg_05',
				space_id: SPACE,
				target_devices: [DEVICE_B],
				envelope: '{"ciphertext":"opaque"}',
			}),
		).toEqual({ok: false, reason: 'unknown_target_device', status: 422});
	});

	it('accepts target lists up to the inbox device limit and rejects larger ones', async () => {
		const makeNodeId = (index: number) => `node_${index.toString(16).padStart(32, '0')}`;
		const targets = Array.from({length: MESH_INBOX_MAX_TARGETS}, (_, index) => makeNodeId(index + 1));
		const repository = new MemoryMeshInboxRepository();
		const active = new Set([SENDER, ...targets]);
		const service = makeService(repository, active, () => NOW);
		expect(
			await service.enqueue(SENDER, {
				message_id: 'msg_06',
				space_id: SPACE,
				target_devices: targets,
				envelope: '{"ciphertext":"opaque"}',
			}),
		).toMatchObject({ok: true, duplicate: false, targetCount: MESH_INBOX_MAX_TARGETS});

		const tooMany = [...targets, makeNodeId(MESH_INBOX_MAX_TARGETS + 1)];
		expect(
			await service.enqueue(SENDER, {
				message_id: 'msg_07',
				space_id: SPACE,
				target_devices: tooMany,
				envelope: '{"ciphertext":"opaque"}',
			}),
		).toEqual({ok: false, reason: 'too_many_target_devices', status: 400});
	});
});
