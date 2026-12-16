// SPDX-License-Identifier: AGPL-3.0-or-later

import type {FederationConfig} from '@app/api/federation/FederationConfig';
import type {SignedFederationEvent} from '@app/api/federation/FederationEvent';
import type {IRelaySyncCursor} from '@app/api/federation/relay/RelaySyncCursor';
import type {IRelaySyncTransport, RelayPullBody} from '@app/api/federation/relay/RelaySyncTransport';

const MAX_PULL_PAGES = 10;
const RELAY_KEY_ID = 'relay';

export interface RelaySyncLogger {
	info(obj: unknown, message?: string): void;
	warn(obj: unknown, message?: string): void;
}

export interface RelayIncomingApplier {
	receive(
		event: unknown,
		headers: {keyId: string; origin: string},
		options?: {now?: Date; maxClockSkewMs?: number},
	): Promise<{ok: boolean; reason?: string}>;
}

export interface RelaySyncServiceDeps {
	config: FederationConfig;
	cursor: IRelaySyncCursor;
	transport: IRelaySyncTransport;
	incoming: RelayIncomingApplier;
	logger?: RelaySyncLogger;
	now?: () => Date;
}

interface ParsedPullPage {
	events: Array<SignedFederationEvent>;
	nextSeq: number;
	hasMore: boolean;
}

function parsePullBody(body: RelayPullBody | null): ParsedPullPage {
	if (
		!body ||
		!Array.isArray(body.events) ||
		typeof body.next_seq !== 'number' ||
		!Number.isSafeInteger(body.next_seq) ||
		body.next_seq < 0
	) {
		throw new Error('Relay pull returned an invalid response');
	}
	return {
		events: body.events,
		nextSeq: body.next_seq,
		hasMore: body.has_more === true,
	};
}

export class RelaySyncService {
	private readonly logger: RelaySyncLogger | undefined;
	private readonly now: () => Date;

	constructor(private readonly deps: RelaySyncServiceDeps) {
		this.logger = deps.logger;
		this.now = deps.now ?? (() => new Date());
	}

	async syncOnce(): Promise<void> {
		const {config} = this.deps;
		const relay = config.relay;
		if (!config.enabled || !relay || config.privateKey === null) return;
		const origins = config.peers.map((peer) => peer.instanceId);
		if (origins.length === 0) return;
		const now = this.now();
		const lastSyncAt = await this.deps.cursor.getLastSyncAt();
		const canAutoResync =
			lastSyncAt === null || now.getTime() - lastSyncAt.getTime() <= relay.syncTimeoutMs;
		let resyncAttempted = false;

		const resyncFromLocalCursors = async (): Promise<boolean> => {
			if (resyncAttempted) return true;
			resyncAttempted = true;
			const cursors: Record<string, number> = {};
			for (const origin of origins) {
				cursors[origin] = (await this.deps.cursor.getLastSeq(origin)) ?? 0;
			}
			try {
				const response = await this.deps.transport.resync({cursors});
				if (response.status < 200 || response.status >= 300) {
					this.logger?.warn(
						{status: response.status, error: response.body?.error},
						'Relay resync failed',
					);
					return false;
				}
				this.logger?.info({origins}, 'Relay instance resynced from local cursors');
				return true;
			} catch (error) {
				this.logger?.warn({err: error}, 'Relay resync request failed');
				return false;
			}
		};

		if (lastSyncAt === null) {
			const resynced = await resyncFromLocalCursors();
			if (!resynced) return;
		}

		let syncedAny = false;
		for (const origin of origins) {
			try {
				let after = (await this.deps.cursor.getLastSeq(origin)) ?? 0;
				let response = await this.deps.transport.pull({origin, afterSeq: after});
				if (response.status === 409 && response.body?.error === 'instance_desynced') {
					if (!canAutoResync) {
						this.logger?.warn(
							{origin, lastSyncAt},
							'Relay instance is desynced; peer backfill and explicit resync are required',
						);
						continue;
					}
					const resynced = await resyncFromLocalCursors();
					if (!resynced) continue;
					response = await this.deps.transport.pull({origin, afterSeq: after});
				}
				for (let page = 0; page < MAX_PULL_PAGES; page++) {
					if (response.status < 200 || response.status >= 300) {
						throw new Error(`Relay pull returned ${response.status}: ${response.body?.error ?? 'unknown_error'}`);
					}
					const parsed = parsePullBody(response.body);
					for (const event of parsed.events) {
						const applied = await this.deps.incoming.receive(
							event,
							{keyId: RELAY_KEY_ID, origin},
							{now: this.now(), maxClockSkewMs: Number.MAX_SAFE_INTEGER},
						);
						if (!applied.ok && applied.reason !== 'replayed_seq') {
							throw new Error(`Relay event rejected: ${applied.reason ?? 'unknown_reason'}`);
						}
					}
					await this.deps.cursor.setLastSeq(origin, parsed.nextSeq);
					if (parsed.events.length > 0 || parsed.nextSeq > after) {
						const ack = await this.deps.transport.ack({origin, seq: parsed.nextSeq});
						if (ack.status < 200 || ack.status >= 300) {
							this.logger?.warn(
								{origin, seq: parsed.nextSeq, status: ack.status, error: ack.body?.error},
								'Relay ack failed',
							);
						}
					}
					after = parsed.nextSeq;
					syncedAny = true;
					if (!parsed.hasMore) break;
					response = await this.deps.transport.pull({origin, afterSeq: after});
				}
			} catch (error) {
				this.logger?.warn({origin, err: error}, 'Relay sync failed for origin');
			}
		}
		if (syncedAny) {
			await this.deps.cursor.setLastSyncAt(this.now());
		}
	}
}
