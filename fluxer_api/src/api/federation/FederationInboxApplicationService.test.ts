// SPDX-License-Identifier: AGPL-3.0-or-later

import type {FederationInboxRow} from '@app/api/database/types/FederationTypes';
import type {FederationApplyResult, IFederationApplyService} from '@app/api/federation/FederationApplyService';
import {generateFederationKeyPair, signFederationBytes} from '@app/api/federation/FederationCrypto';
import {createFederationEvent, type SignedFederationEvent} from '@app/api/federation/FederationEvent';
import {FederationInboxApplicationService} from '@app/api/federation/FederationInboxApplicationService';
import type {IFederationInboxRepository} from '@app/api/federation/FederationInboxRepository';
import {describe, expect, it} from 'vitest';

const PEER_ID = 'chat-b.example.org';
const keyPair = generateFederationKeyPair();

class FakeInboxRepository implements IFederationInboxRepository {
	applied: Array<{origin: string; eventId: string; appliedAt: Date}> = [];
	rejected: Array<{origin: string; eventId: string; reason: string}> = [];
	readonly row: FederationInboxRow = {
		event_id: 'event-1',
		origin: PEER_ID,
		seq: 1n,
		type: 'message.create',
		payload: '{}',
		payload_hash: 'sha256:placeholder',
		prev_hash: null,
		signature: 'ed25519:placeholder',
		key_id: 'key-1',
		occurred_at: new Date(),
		received_at: new Date(),
		status: 'received',
		error_reason: null,
		applied_at: null,
	};

	async insertIfAbsent(): Promise<boolean> {
		return true;
	}

	async get(): Promise<FederationInboxRow | null> {
		return this.row;
	}

	async listPendingForOrigin(): Promise<Array<FederationInboxRow>> {
		return [this.row];
	}

	async markApplied(origin: string, eventId: string, appliedAt: Date): Promise<void> {
		this.applied.push({origin, eventId, appliedAt});
	}

	async markRejected(origin: string, eventId: string, reason: string): Promise<void> {
		this.rejected.push({origin, eventId, reason});
	}
}

class FakeApplyService implements IFederationApplyService {
	calls = 0;
	editCalls = 0;
	deleteCalls = 0;
	guildUpdateCalls = 0;
	guildDeleteCalls = 0;
	channelUpdateCalls = 0;
	channelDeleteCalls = 0;
	constructor(private readonly result: FederationApplyResult = {ok: true}) {}

	async applyMessageCreate(_event: SignedFederationEvent): Promise<FederationApplyResult> {
		this.calls += 1;
		return this.result;
	}

	async applyMessageEdit(_event: SignedFederationEvent): Promise<FederationApplyResult> {
		this.calls += 1;
		this.editCalls += 1;
		return this.result;
	}

	async applyMessageDelete(_event: SignedFederationEvent): Promise<FederationApplyResult> {
		this.calls += 1;
		this.deleteCalls += 1;
		return this.result;
	}

	async applyGuildUpdate(_event: SignedFederationEvent): Promise<FederationApplyResult> {
		this.calls += 1;
		this.guildUpdateCalls += 1;
		return this.result;
	}

	async applyGuildDelete(_event: SignedFederationEvent): Promise<FederationApplyResult> {
		this.calls += 1;
		this.guildDeleteCalls += 1;
		return this.result;
	}

	async applyChannelUpdate(_event: SignedFederationEvent): Promise<FederationApplyResult> {
		this.calls += 1;
		this.channelUpdateCalls += 1;
		return this.result;
	}

	async applyChannelDelete(_event: SignedFederationEvent): Promise<FederationApplyResult> {
		this.calls += 1;
		this.channelDeleteCalls += 1;
		return this.result;
	}
}

function buildEvent(
	overrides: {
		type?:
			| 'message.create'
			| 'message.edit'
			| 'message.delete'
			| 'guild.update'
			| 'guild.delete'
			| 'channel.update'
			| 'channel.delete';
	} = {},
) {
	return createFederationEvent({
		eventId: 'event-1',
		origin: PEER_ID,
		seq: 1,
		type: overrides.type ?? 'message.create',
		occurredAt: new Date(),
		payload: {
			guild: {origin: PEER_ID, id: '100'},
			channel: {origin: PEER_ID, id: '300'},
			message: {
				origin: PEER_ID,
				id: '400',
				author: {origin: PEER_ID, id: '500', handle: `ana@${PEER_ID}`, display_name: 'Ana'},
				content: 'hola',
				created_at: new Date().toISOString(),
			},
		},
		sign: (bytes) => signFederationBytes(bytes, keyPair.privateKey),
	});
}

describe('FederationInboxApplicationService', () => {
	it('marks the event applied when the apply service succeeds', async () => {
		const repository = new FakeInboxRepository();
		const applyService = new FakeApplyService({ok: true});
		const service = new FederationInboxApplicationService(repository, applyService);

		await service.apply(buildEvent());

		expect(applyService.calls).toBe(1);
		expect(repository.applied).toHaveLength(1);
		expect(repository.rejected).toHaveLength(0);
	});

	it('marks the event rejected with the apply service reason', async () => {
		const repository = new FakeInboxRepository();
		const service = new FederationInboxApplicationService(
			repository,
			new FakeApplyService({ok: false, reason: 'invalid_payload'}),
		);

		await service.apply(buildEvent());

		expect(repository.applied).toHaveLength(0);
		expect(repository.rejected).toEqual([{origin: PEER_ID, eventId: 'event-1', reason: 'invalid_payload'}]);
	});

	it('routes edit and delete events to their apply methods', async () => {
		const repository = new FakeInboxRepository();
		const applyService = new FakeApplyService();
		const service = new FederationInboxApplicationService(repository, applyService);

		await service.apply(buildEvent({type: 'message.edit'}));
		await service.apply(buildEvent({type: 'message.delete'}));

		expect(applyService.editCalls).toBe(1);
		expect(applyService.deleteCalls).toBe(1);
		expect(repository.rejected).toHaveLength(0);
	});

	it('routes guild and channel lifecycle events to their apply methods', async () => {
		const repository = new FakeInboxRepository();
		const applyService = new FakeApplyService();
		const service = new FederationInboxApplicationService(repository, applyService);

		await service.apply(buildEvent({type: 'guild.update'}));
		await service.apply(buildEvent({type: 'guild.delete'}));
		await service.apply(buildEvent({type: 'channel.update'}));
		await service.apply(buildEvent({type: 'channel.delete'}));

		expect(applyService.guildUpdateCalls).toBe(1);
		expect(applyService.guildDeleteCalls).toBe(1);
		expect(applyService.channelUpdateCalls).toBe(1);
		expect(applyService.channelDeleteCalls).toBe(1);
		expect(repository.rejected).toHaveLength(0);
	});

	it('does nothing when the inbox row is not received', async () => {
		const repository = new FakeInboxRepository();
		repository.row.status = 'applied';
		const applyService = new FakeApplyService();
		const service = new FederationInboxApplicationService(repository, applyService);

		await service.apply(buildEvent());

		expect(applyService.calls).toBe(0);
		expect(repository.applied).toHaveLength(0);
		expect(repository.rejected).toHaveLength(0);
	});
});
