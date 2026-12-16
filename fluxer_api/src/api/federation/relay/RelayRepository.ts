// SPDX-License-Identifier: AGPL-3.0-or-later

import {deleteOneOrMany, executeConditional, fetchMany, upsertOne} from '@app/api/database/CassandraQueryExecution';
import {Db} from '@app/api/database/CassandraTypes';
import type {
	RelayAckRow,
	RelayEventRow,
	RelayInstanceRow,
	RelayInstanceState,
} from '@app/api/database/types/RelayTypes';
import {RelayAcks, RelayEvents, RelayInstances} from '@app/api/Tables';

export interface IRelayRepository {
	getEvent(origin: string, seq: bigint): Promise<RelayEventRow | null>;
	insertEventIfAbsent(row: RelayEventRow): Promise<boolean>;
	listEventsAfter(origin: string, afterSeq: bigint, limit: number): Promise<Array<RelayEventRow>>;
	deleteEvent(origin: string, seq: bigint): Promise<void>;
	getInstance(instanceId: string): Promise<RelayInstanceRow | null>;
	putInstanceState(
		instanceId: string,
		state: RelayInstanceState,
		lastSyncAt: Date | null,
		updatedAt: Date,
	): Promise<void>;
	getAck(origin: string, instanceId: string): Promise<RelayAckRow | null>;
	listAcks(origin: string): Promise<Array<RelayAckRow>>;
	putAck(origin: string, instanceId: string, lastAckedSeq: bigint, updatedAt: Date): Promise<void>;
}

export class RelayRepository implements IRelayRepository {
	async getEvent(origin: string, seq: bigint): Promise<RelayEventRow | null> {
		const rows = await fetchMany<RelayEventRow>(
			RelayEvents.select({
				where: [RelayEvents.where.eq('origin'), RelayEvents.where.eq('seq')],
				limit: 1,
			}).bind({origin, seq}),
		);
		return rows[0] ?? null;
	}

	async insertEventIfAbsent(row: RelayEventRow): Promise<boolean> {
		return executeConditional(RelayEvents.insertIfNotExists(row));
	}

	async listEventsAfter(origin: string, afterSeq: bigint, limit: number): Promise<Array<RelayEventRow>> {
		const query = RelayEvents.select({
			where: [RelayEvents.where.eq('origin'), RelayEvents.where.gt('seq', 'after_seq')],
			orderBy: {col: 'seq', direction: 'ASC'},
			limit,
		});
		return fetchMany<RelayEventRow>(query.bind({origin, after_seq: afterSeq}));
	}

	async deleteEvent(origin: string, seq: bigint): Promise<void> {
		await deleteOneOrMany(RelayEvents.deleteByPk({origin, seq}));
	}

	async getInstance(instanceId: string): Promise<RelayInstanceRow | null> {
		const rows = await fetchMany<RelayInstanceRow>(
			RelayInstances.select({
				where: RelayInstances.where.eq('instance_id'),
				limit: 1,
			}).bind({instance_id: instanceId}),
		);
		return rows[0] ?? null;
	}

	async putInstanceState(
		instanceId: string,
		state: RelayInstanceState,
		lastSyncAt: Date | null,
		updatedAt: Date,
	): Promise<void> {
		await upsertOne(
			RelayInstances.patchByPk(
				{instance_id: instanceId},
				{
					state: Db.set(state),
					last_sync_at: lastSyncAt === null ? Db.clear() : Db.set(lastSyncAt),
					updated_at: Db.set(updatedAt),
				},
			),
		);
	}

	async getAck(origin: string, instanceId: string): Promise<RelayAckRow | null> {
		const rows = await fetchMany<RelayAckRow>(
			RelayAcks.select({
				where: [RelayAcks.where.eq('origin'), RelayAcks.where.eq('instance_id')],
				limit: 1,
			}).bind({origin, instance_id: instanceId}),
		);
		return rows[0] ?? null;
	}

	async listAcks(origin: string): Promise<Array<RelayAckRow>> {
		return fetchMany<RelayAckRow>(RelayAcks.select({where: RelayAcks.where.eq('origin')}).bind({origin}));
	}

	async putAck(origin: string, instanceId: string, lastAckedSeq: bigint, updatedAt: Date): Promise<void> {
		await upsertOne(
			RelayAcks.patchByPk(
				{origin, instance_id: instanceId},
				{
					last_acked_seq: Db.set(lastAckedSeq),
					updated_at: Db.set(updatedAt),
				},
			),
		);
	}
}
