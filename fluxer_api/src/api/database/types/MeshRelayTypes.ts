// SPDX-License-Identifier: AGPL-3.0-or-later

import type {MeshStream} from '@app/api/federation/mesh/MeshEvent';

export type MeshRelayNodeStatus = 'active' | 'revoked';

export interface MeshRelayNodeRow {
	node_id: string;
	public_key: string;
	status: MeshRelayNodeStatus;
	created_at: Date;
	updated_at: Date;
	last_sync_at: Date | null;
}

export const MESH_RELAY_NODE_COLUMNS = [
	'node_id',
	'public_key',
	'status',
	'created_at',
	'updated_at',
	'last_sync_at',
] as const satisfies ReadonlyArray<keyof MeshRelayNodeRow>;

export interface MeshRelayEventRow {
	origin: string;
	seq: bigint;
	event_id: string;
	space_id: string;
	stream: MeshStream | null;
	epoch: number;
	envelope: string;
	envelope_hash: string;
	occurred_at: string;
	received_at: Date;
}

export const MESH_RELAY_EVENT_COLUMNS = [
	'origin',
	'seq',
	'event_id',
	'space_id',
	'stream',
	'epoch',
	'envelope',
	'envelope_hash',
	'occurred_at',
	'received_at',
] as const satisfies ReadonlyArray<keyof MeshRelayEventRow>;

export interface MeshRelayCursorRow {
	reader_id: string;
	origin: string;
	last_acked_seq: bigint;
	updated_at: Date;
}

export const MESH_RELAY_CURSOR_COLUMNS = [
	'reader_id',
	'origin',
	'last_acked_seq',
	'updated_at',
] as const satisfies ReadonlyArray<keyof MeshRelayCursorRow>;
