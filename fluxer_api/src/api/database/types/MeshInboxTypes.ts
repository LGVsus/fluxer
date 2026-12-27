// SPDX-License-Identifier: AGPL-3.0-or-later

export interface MeshInboxMessageRow {
	sender_node_id: string;
	message_id: string;
	space_id: string;
	target_devices: string;
	target_count: number;
	envelope: string;
	envelope_hash: string;
	created_at: Date;
	expires_at: Date;
}

export const MESH_INBOX_MESSAGE_COLUMNS = [
	'sender_node_id',
	'message_id',
	'space_id',
	'target_devices',
	'target_count',
	'envelope',
	'envelope_hash',
	'created_at',
	'expires_at',
] as const satisfies ReadonlyArray<keyof MeshInboxMessageRow>;

export interface MeshInboxTargetRow {
	target_node_id: string;
	message_id: string;
	sender_node_id: string;
	space_id: string;
	expires_at: Date;
}

export const MESH_INBOX_TARGET_COLUMNS = [
	'target_node_id',
	'message_id',
	'sender_node_id',
	'space_id',
	'expires_at',
] as const satisfies ReadonlyArray<keyof MeshInboxTargetRow>;

export interface MeshInboxAckRow {
	message_id: string;
	target_node_id: string;
	acked_at: Date;
}

export const MESH_INBOX_ACK_COLUMNS = [
	'message_id',
	'target_node_id',
	'acked_at',
] as const satisfies ReadonlyArray<keyof MeshInboxAckRow>;
