// SPDX-License-Identifier: AGPL-3.0-or-later

import {executeConditional, fetchOne} from '@app/api/database/CassandraQueryExecution';
import type {FederationEntityType, FederationRemoteEntityRow} from '@app/api/database/types/FederationTypes';
import {FederationRemoteEntities} from '@app/api/Tables';

export interface FederationRemoteResolution {
	localId: bigint;
	created: boolean;
}

export interface IFederationRemoteRepository {
	getLocalId(origin: string, entityType: FederationEntityType, remoteId: string): Promise<bigint | null>;
	getOrCreateLocalId(
		origin: string,
		entityType: FederationEntityType,
		remoteId: string,
		generate: () => bigint | Promise<bigint>,
	): Promise<FederationRemoteResolution>;
}

export class FederationRemoteRepository implements IFederationRemoteRepository {
	async getLocalId(origin: string, entityType: FederationEntityType, remoteId: string): Promise<bigint | null> {
		const query = FederationRemoteEntities.select({
			where: [
				FederationRemoteEntities.where.eq('origin'),
				FederationRemoteEntities.where.eq('entity_type'),
				FederationRemoteEntities.where.eq('remote_id'),
			],
			limit: 1,
		});
		const row = await fetchOne<FederationRemoteEntityRow>(
			query.bind({origin, entity_type: entityType, remote_id: remoteId}),
		);
		if (!row) return null;
		return parseLocalId(row.local_id);
	}

	async getOrCreateLocalId(
		origin: string,
		entityType: FederationEntityType,
		remoteId: string,
		generate: () => bigint | Promise<bigint>,
	): Promise<FederationRemoteResolution> {
		const existing = await this.getLocalId(origin, entityType, remoteId);
		if (existing !== null) {
			return {localId: existing, created: false};
		}
		const candidate = await generate();
		const inserted = await executeConditional(
			FederationRemoteEntities.insertIfNotExists({
				origin,
				entity_type: entityType,
				remote_id: remoteId,
				local_id: candidate.toString(),
				first_seen_at: new Date(),
			}),
		);
		if (inserted) {
			return {localId: candidate, created: true};
		}
		const winner = await this.getLocalId(origin, entityType, remoteId);
		if (winner === null) {
			throw new Error(`Federation remote entity ${entityType}:${remoteId} was inserted but could not be read back`);
		}
		return {localId: winner, created: false};
	}
}

function parseLocalId(value: string): bigint {
	let parsed: bigint;
	try {
		parsed = BigInt(value);
	} catch {
		throw new Error(`Invalid federation local id: ${value}`);
	}
	if (parsed < 0n) {
		throw new Error(`Invalid federation local id: ${value}`);
	}
	return parsed;
}
