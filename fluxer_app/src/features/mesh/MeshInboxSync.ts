// SPDX-License-Identifier: AGPL-3.0-or-later

import type {MeshInboxRelayClient} from '@app/features/mesh/MeshInboxRelayClient';
import {
	type MeshWebIdentity,
	openMeshEnvelope,
	type OpenMeshEnvelopeResult,
} from '@app/features/mesh/MeshWebCrypto';

export interface MeshInboxSyncOptions {
	identity: MeshWebIdentity;
	relay: MeshInboxRelayClient;
	onOpened: (result: OpenMeshEnvelopeResult) => Promise<void> | void;
	onRejected?: (input: {messageId: string; senderNodeId: string; error: unknown}) => void;
	pageLimit?: number;
	maxPages?: number;
	isCancelled?: () => boolean;
}

export interface MeshInboxSyncResult {
	opened: number;
	acknowledged: number;
	rejected: number;
	cancelled: boolean;
}

export async function syncMeshInbox(options: MeshInboxSyncOptions): Promise<MeshInboxSyncResult> {
	let opened = 0;
	let acknowledged = 0;
	let rejected = 0;
	const maxPages = options.maxPages ?? 20;
	for (let page = 0; page < maxPages; page++) {
		if (options.isCancelled?.()) return {opened, acknowledged, rejected, cancelled: true};
		const pulled = await options.relay.pullInbox({limit: options.pageLimit});
		for (const entry of pulled.entries) {
			if (options.isCancelled?.()) return {opened, acknowledged, rejected, cancelled: true};
			try {
				const result = await openMeshEnvelope(entry.envelope, options.identity);
				if (
					result.envelope.sender_node_id !== entry.sender_node_id ||
					result.envelope.message_id !== entry.message_id ||
					result.envelope.space_id !== entry.space_id
				) {
					throw new Error('Inbox metadata does not match encrypted envelope');
				}
				if (options.isCancelled?.()) return {opened, acknowledged, rejected, cancelled: true};
				await options.onOpened(result);
				opened++;
				if (options.isCancelled?.()) return {opened, acknowledged, rejected, cancelled: true};
				await options.relay.ackInbox({
					senderNodeId: entry.sender_node_id,
					messageId: entry.message_id,
				});
				acknowledged++;
			} catch (error) {
				rejected++;
				options.onRejected?.({
					messageId: entry.message_id,
					senderNodeId: entry.sender_node_id,
					error,
				});
			}
		}
		if (!pulled.hasMore) return {opened, acknowledged, rejected, cancelled: false};
	}
	return {opened, acknowledged, rejected, cancelled: true};
}
