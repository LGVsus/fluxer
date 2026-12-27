// SPDX-License-Identifier: AGPL-3.0-or-later

import type {UserID} from '@app/api/BrandedTypes';
import {
	fetchMany,
	fetchPage,
	type PagedQueryResult,
	upsertOne,
} from '@app/api/database/CassandraQueryExecution';
import {Db} from '@app/api/database/CassandraTypes';
import type {MeshDeviceByUserRow, MeshDeviceRow} from '@app/api/database/types/MeshDeviceTypes';
import {MeshDevices, MeshDevicesByUser} from '@app/api/Tables';

export const MESH_DEVICE_MAX_PER_USER = 64;

export interface IMeshDeviceRepository {
	getDevice(nodeId: string): Promise<MeshDeviceRow | null>;
	listDevicesByUser(userId: UserID, limit?: number): Promise<Array<MeshDeviceByUserRow>>;
	countActiveDevicesByUser(userId: UserID, limit?: number): Promise<number>;
	putDevice(row: MeshDeviceRow): Promise<void>;
}

export class MeshDeviceRepository implements IMeshDeviceRepository {
	async getDevice(nodeId: string): Promise<MeshDeviceRow | null> {
		const rows = await fetchMany<MeshDeviceRow>(
			MeshDevices.select({
				where: MeshDevices.where.eq('node_id'),
				limit: 1,
			}).bind({node_id: nodeId}),
		);
		return rows[0] ?? null;
	}

	async listDevicesByUser(userId: UserID, limit: number = MESH_DEVICE_MAX_PER_USER): Promise<Array<MeshDeviceByUserRow>> {
		return fetchMany<MeshDeviceByUserRow>(
			MeshDevicesByUser.select({
				where: MeshDevicesByUser.where.eq('user_id'),
				limit,
			}).bind({user_id: userId}),
		);
	}

	async countActiveDevicesByUser(userId: UserID, limit: number = MESH_DEVICE_MAX_PER_USER): Promise<number> {
		let count = 0;
		let pageState: string | null = null;
		do {
			const page: PagedQueryResult<MeshDeviceByUserRow> = await fetchPage<MeshDeviceByUserRow>(
				MeshDevicesByUser.select({
					where: MeshDevicesByUser.where.eq('user_id'),
				}).bind({user_id: userId}),
				undefined,
				{pageSize: MESH_DEVICE_MAX_PER_USER + 1, pageState},
			);
			for (const row of page.rows) {
				if (row.status === 'active') {
					count++;
					if (count >= limit) return count;
				}
			}
			pageState = page.pageState;
		} while (pageState !== null);
		return count;
	}

	async putDevice(row: MeshDeviceRow): Promise<void> {
		await upsertOne(
			MeshDevices.patchByPk(
				{node_id: row.node_id},
				{
					user_id: Db.set(row.user_id),
					signing_public_key: Db.set(row.signing_public_key),
					encryption_public_key: Db.set(row.encryption_public_key),
					status: Db.set(row.status),
					created_at: Db.set(row.created_at),
					updated_at: Db.set(row.updated_at),
				},
			),
		);
		await upsertOne(
			MeshDevicesByUser.patchByPk(
				{user_id: row.user_id, node_id: row.node_id},
				{
					signing_public_key: Db.set(row.signing_public_key),
					encryption_public_key: Db.set(row.encryption_public_key),
					status: Db.set(row.status),
					created_at: Db.set(row.created_at),
					updated_at: Db.set(row.updated_at),
				},
			),
		);
	}
}
