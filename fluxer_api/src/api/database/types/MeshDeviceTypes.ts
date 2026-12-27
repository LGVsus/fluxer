// SPDX-License-Identifier: AGPL-3.0-or-later

import type {UserID} from '@app/api/BrandedTypes';

export type MeshDeviceStatus = 'active' | 'revoked';

export interface MeshDeviceRow {
	node_id: string;
	user_id: UserID;
	signing_public_key: string;
	encryption_public_key: string;
	status: MeshDeviceStatus;
	created_at: Date;
	updated_at: Date;
}

export const MESH_DEVICE_COLUMNS = [
	'node_id',
	'user_id',
	'signing_public_key',
	'encryption_public_key',
	'status',
	'created_at',
	'updated_at',
] as const satisfies ReadonlyArray<keyof MeshDeviceRow>;

export interface MeshDeviceByUserRow {
	user_id: UserID;
	node_id: string;
	signing_public_key: string;
	encryption_public_key: string;
	status: MeshDeviceStatus;
	created_at: Date;
	updated_at: Date;
}

export const MESH_DEVICE_BY_USER_COLUMNS = [
	'user_id',
	'node_id',
	'signing_public_key',
	'encryption_public_key',
	'status',
	'created_at',
	'updated_at',
] as const satisfies ReadonlyArray<keyof MeshDeviceByUserRow>;
