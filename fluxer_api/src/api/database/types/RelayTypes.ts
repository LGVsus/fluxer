// SPDX-License-Identifier: AGPL-3.0-or-later

export interface RelayEventRow {
	origin: string;
	seq: bigint;
	event_id: string;
	type: string;
	payload: string;
	payload_hash: string;
	prev_hash: string | null;
	signature: string;
	key_id: string;
	occurred_at: string;
	received_at: Date;
}

export const RELAY_EVENT_COLUMNS = [
	'origin',
	'seq',
	'event_id',
	'type',
	'payload',
	'payload_hash',
	'prev_hash',
	'signature',
	'key_id',
	'occurred_at',
	'received_at',
] as const satisfies ReadonlyArray<keyof RelayEventRow>;

export type RelayInstanceState = 'synced' | 'desynced';

export interface RelayInstanceRow {
	instance_id: string;
	state: RelayInstanceState;
	last_sync_at: Date | null;
	updated_at: Date;
}

export const RELAY_INSTANCE_COLUMNS = [
	'instance_id',
	'state',
	'last_sync_at',
	'updated_at',
] as const satisfies ReadonlyArray<keyof RelayInstanceRow>;

export interface RelayAckRow {
	origin: string;
	instance_id: string;
	last_acked_seq: bigint;
	updated_at: Date;
}

export const RELAY_ACK_COLUMNS = [
	'origin',
	'instance_id',
	'last_acked_seq',
	'updated_at',
] as const satisfies ReadonlyArray<keyof RelayAckRow>;
