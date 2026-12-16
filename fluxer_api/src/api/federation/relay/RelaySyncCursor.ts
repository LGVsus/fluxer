// SPDX-License-Identifier: AGPL-3.0-or-later

import type {IKVProvider} from '@pkgs/kv_client/src/IKVProvider';

export interface IRelaySyncCursor {
	getLastSeq(origin: string): Promise<number | null>;
	setLastSeq(origin: string, seq: number): Promise<void>;
	getLastSyncAt(): Promise<Date | null>;
	setLastSyncAt(at: Date): Promise<void>;
}

export class RelaySyncCursor implements IRelaySyncCursor {
	constructor(
		private readonly kv: Pick<IKVProvider, 'get' | 'set'>,
		private readonly instanceId: string,
	) {}

	private seqKey(origin: string): string {
		return `federation:relay:last_seq:${this.instanceId}:${origin}`;
	}

	private lastSyncKey(): string {
		return `federation:relay:last_sync:${this.instanceId}`;
	}

	async getLastSeq(origin: string): Promise<number | null> {
		const raw = await this.kv.get(this.seqKey(origin));
		if (raw === null) return null;
		const value = Number(raw);
		return Number.isSafeInteger(value) && value >= 0 ? value : null;
	}

	async setLastSeq(origin: string, seq: number): Promise<void> {
		await this.kv.set(this.seqKey(origin), String(seq));
	}

	async getLastSyncAt(): Promise<Date | null> {
		const raw = await this.kv.get(this.lastSyncKey());
		if (raw === null) return null;
		const value = Number(raw);
		if (!Number.isSafeInteger(value) || value <= 0) return null;
		const date = new Date(value);
		return Number.isNaN(date.getTime()) ? null : date;
	}

	async setLastSyncAt(at: Date): Promise<void> {
		await this.kv.set(this.lastSyncKey(), String(at.getTime()));
	}
}
