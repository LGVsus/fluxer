// SPDX-License-Identifier: AGPL-3.0-or-later

import {deleteOneOrMany, executeConditional, fetchMany, upsertOne} from '@app/api/database/CassandraQueryExecution';
import {Db} from '@app/api/database/CassandraTypes';
import type {
	MeshRelayCursorRow,
	MeshRelayEventRow,
	MeshRelayNodeRow,
	MeshRelayNodeStatus,
} from '@app/api/database/types/MeshRelayTypes';
import {MeshRelayCursors, MeshRelayEvents, MeshRelayNodes} from '@app/api/Tables';

const MAX_LISTED_NODES = 10_000;

export interface IMeshRelayRepository {
	getNode(nodeId: string): Promise<MeshRelayNodeRow | null>;
	listNodes(limit?: number): Promise<Array<MeshRelayNodeRow>>;
	upsertNode(row: MeshRelayNodeRow): Promise<void>;
	putNodeStatus(nodeId: string, status: MeshRelayNodeStatus, updatedAt: Date): Promise<void>;
	putNodeSyncAt(nodeId: string, at: Date): Promise<void>;
	getEvent(origin: string, seq: bigint): Promise<MeshRelayEventRow | null>;
	insertEventIfAbsent(row: MeshRelayEventRow): Promise<boolean>;
	listEventsAfter(origin: string, afterSeq: bigint, limit: number): Promise<Array<MeshRelayEventRow>>;
	deleteEvent(origin: string, seq: bigint): Promise<void>;
	getCursor(readerId: string, origin: string): Promise<MeshRelayCursorRow | null>;
	listCursors(readerId: string): Promise<Array<MeshRelayCursorRow>>;
	putCursor(readerId: string, origin: string, lastAckedSeq: bigint, updatedAt: Date): Promise<void>;
}

export class MeshRelayRepository implements IMeshRelayRepository {
	async getNode(nodeId: string): Promise<MeshRelayNodeRow | null> {
		const rows = await fetchMany<MeshRelayNodeRow>(
			MeshRelayNodes.select({
				where: MeshRelayNodes.where.eq('node_id'),
				limit: 1,
			}).bind({node_id: nodeId}),
		);
		return rows[0] ?? null;
	}

	async listNodes(limit: number = MAX_LISTED_NODES): Promise<Array<MeshRelayNodeRow>> {
		return fetchMany<MeshRelayNodeRow>(MeshRelayNodes.select({limit}).bind({}));
	}

	async upsertNode(row: MeshRelayNodeRow): Promise<void> {
		await upsertOne(
			MeshRelayNodes.patchByPk(
				{node_id: row.node_id},
				{
					public_key: Db.set(row.public_key),
					status: Db.set(row.status),
					created_at: Db.set(row.created_at),
					updated_at: Db.set(row.updated_at),
					last_sync_at: row.last_sync_at === null ? Db.clear() : Db.set(row.last_sync_at),
				},
			),
		);
	}

	async putNodeStatus(nodeId: string, status: MeshRelayNodeStatus, updatedAt: Date): Promise<void> {
		await upsertOne(
			MeshRelayNodes.patchByPk(
				{node_id: nodeId},
				{
					status: Db.set(status),
					updated_at: Db.set(updatedAt),
				},
			),
		);
	}

	async putNodeSyncAt(nodeId: string, at: Date): Promise<void> {
		await upsertOne(
			MeshRelayNodes.patchByPk(
				{node_id: nodeId},
				{
					last_sync_at: Db.set(at),
					updated_at: Db.set(at),
				},
			),
		);
	}

	async getEvent(origin: string, seq: bigint): Promise<MeshRelayEventRow | null> {
		const rows = await fetchMany<MeshRelayEventRow>(
			MeshRelayEvents.select({
				where: [MeshRelayEvents.where.eq('origin'), MeshRelayEvents.where.eq('seq')],
				limit: 1,
			}).bind({origin, seq}),
		);
		return rows[0] ?? null;
	}

	async insertEventIfAbsent(row: MeshRelayEventRow): Promise<boolean> {
		return executeConditional(MeshRelayEvents.insertIfNotExists(row));
	}

	async listEventsAfter(origin: string, afterSeq: bigint, limit: number): Promise<Array<MeshRelayEventRow>> {
		const query = MeshRelayEvents.select({
			where: [MeshRelayEvents.where.eq('origin'), MeshRelayEvents.where.gt('seq', 'after_seq')],
			orderBy: {col: 'seq', direction: 'ASC'},
			limit,
		});
		return fetchMany<MeshRelayEventRow>(query.bind({origin, after_seq: afterSeq}));
	}

	async deleteEvent(origin: string, seq: bigint): Promise<void> {
		await deleteOneOrMany(MeshRelayEvents.deleteByPk({origin, seq}));
	}

	async getCursor(readerId: string, origin: string): Promise<MeshRelayCursorRow | null> {
		const rows = await fetchMany<MeshRelayCursorRow>(
			MeshRelayCursors.select({
				where: [MeshRelayCursors.where.eq('reader_id'), MeshRelayCursors.where.eq('origin')],
				limit: 1,
			}).bind({reader_id: readerId, origin}),
		);
		return rows[0] ?? null;
	}

	async listCursors(readerId: string): Promise<Array<MeshRelayCursorRow>> {
		return fetchMany<MeshRelayCursorRow>(
			MeshRelayCursors.select({where: MeshRelayCursors.where.eq('reader_id')}).bind({reader_id: readerId}),
		);
	}

	async putCursor(
		readerId: string,
		origin: string,
		lastAckedSeq: bigint,
		updatedAt: Date,
	): Promise<void> {
		await upsertOne(
			MeshRelayCursors.patchByPk(
				{reader_id: readerId, origin},
				{
					last_acked_seq: Db.set(lastAckedSeq),
					updated_at: Db.set(updatedAt),
				},
			),
		);
	}
}
