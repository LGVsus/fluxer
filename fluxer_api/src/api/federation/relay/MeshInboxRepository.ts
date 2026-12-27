// SPDX-License-Identifier: AGPL-3.0-or-later

import {deleteOneOrMany, executeConditional, fetchMany, upsertOne} from '@app/api/database/CassandraQueryExecution';
import {Db} from '@app/api/database/CassandraTypes';
import type {
	MeshInboxAckRow,
	MeshInboxMessageRow,
	MeshInboxTargetRow,
} from '@app/api/database/types/MeshInboxTypes';
import {MeshInboxAcks, MeshInboxMessages, MeshInboxTargets} from '@app/api/Tables';

export interface IMeshInboxRepository {
	insertMessageIfAbsent(row: MeshInboxMessageRow): Promise<boolean>;
	getMessage(senderNodeId: string, messageId: string): Promise<MeshInboxMessageRow | null>;
	listMessages(senderNodeId: string, limit: number): Promise<Array<MeshInboxMessageRow>>;
	deleteMessage(senderNodeId: string, messageId: string): Promise<void>;
	putTarget(row: MeshInboxTargetRow): Promise<void>;
	listTargets(targetNodeId: string, limit: number): Promise<Array<MeshInboxTargetRow>>;
	deleteTarget(targetNodeId: string, messageId: string): Promise<void>;
	putAck(row: MeshInboxAckRow): Promise<void>;
	getAck(messageId: string, targetNodeId: string): Promise<MeshInboxAckRow | null>;
	listAcks(messageId: string, limit: number): Promise<Array<MeshInboxAckRow>>;
	deleteAck(messageId: string, targetNodeId: string): Promise<void>;
}

export class MeshInboxRepository implements IMeshInboxRepository {
	async insertMessageIfAbsent(row: MeshInboxMessageRow): Promise<boolean> {
		return executeConditional(MeshInboxMessages.insertIfNotExists(row));
	}

	async getMessage(senderNodeId: string, messageId: string): Promise<MeshInboxMessageRow | null> {
		const rows = await fetchMany<MeshInboxMessageRow>(
			MeshInboxMessages.select({
				where: [MeshInboxMessages.where.eq('sender_node_id'), MeshInboxMessages.where.eq('message_id')],
				limit: 1,
			}).bind({sender_node_id: senderNodeId, message_id: messageId}),
		);
		return rows[0] ?? null;
	}

	async listMessages(senderNodeId: string, limit: number): Promise<Array<MeshInboxMessageRow>> {
		return fetchMany<MeshInboxMessageRow>(
			MeshInboxMessages.select({
				where: MeshInboxMessages.where.eq('sender_node_id'),
				orderBy: {col: 'message_id', direction: 'ASC'},
				limit,
			}).bind({sender_node_id: senderNodeId}),
		);
	}

	async deleteMessage(senderNodeId: string, messageId: string): Promise<void> {
		await deleteOneOrMany(MeshInboxMessages.deleteByPk({sender_node_id: senderNodeId, message_id: messageId}));
	}

	async putTarget(row: MeshInboxTargetRow): Promise<void> {
		await upsertOne(
			MeshInboxTargets.patchByPk(
				{target_node_id: row.target_node_id, message_id: row.message_id},
				{
					sender_node_id: Db.set(row.sender_node_id),
					space_id: Db.set(row.space_id),
					expires_at: Db.set(row.expires_at),
				},
			),
		);
	}

	async listTargets(targetNodeId: string, limit: number): Promise<Array<MeshInboxTargetRow>> {
		return fetchMany<MeshInboxTargetRow>(
			MeshInboxTargets.select({
				where: MeshInboxTargets.where.eq('target_node_id'),
				orderBy: {col: 'message_id', direction: 'ASC'},
				limit,
			}).bind({target_node_id: targetNodeId}),
		);
	}

	async deleteTarget(targetNodeId: string, messageId: string): Promise<void> {
		await deleteOneOrMany(MeshInboxTargets.deleteByPk({target_node_id: targetNodeId, message_id: messageId}));
	}

	async putAck(row: MeshInboxAckRow): Promise<void> {
		await upsertOne(
			MeshInboxAcks.patchByPk(
				{message_id: row.message_id, target_node_id: row.target_node_id},
				{acked_at: Db.set(row.acked_at)},
			),
		);
	}

	async getAck(messageId: string, targetNodeId: string): Promise<MeshInboxAckRow | null> {
		const rows = await fetchMany<MeshInboxAckRow>(
			MeshInboxAcks.select({
				where: [MeshInboxAcks.where.eq('message_id'), MeshInboxAcks.where.eq('target_node_id')],
				limit: 1,
			}).bind({message_id: messageId, target_node_id: targetNodeId}),
		);
		return rows[0] ?? null;
	}

	async listAcks(messageId: string, limit: number): Promise<Array<MeshInboxAckRow>> {
		return fetchMany<MeshInboxAckRow>(
			MeshInboxAcks.select({
				where: MeshInboxAcks.where.eq('message_id'),
				orderBy: {col: 'target_node_id', direction: 'ASC'},
				limit,
			}).bind({message_id: messageId}),
		);
	}

	async deleteAck(messageId: string, targetNodeId: string): Promise<void> {
		await deleteOneOrMany(MeshInboxAcks.deleteByPk({message_id: messageId, target_node_id: targetNodeId}));
	}
}
