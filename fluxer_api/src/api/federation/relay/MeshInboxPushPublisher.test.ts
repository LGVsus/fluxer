// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	MESH_PUSH_MESSAGE_SUBJECT,
	MESH_PUSH_MESSAGE_TIMEOUT_MS,
	type MeshPushMessageJob,
	NatsMeshMessageJobPublisher,
} from '@app/api/federation/relay/MeshInboxPushPublisher';
import {FakeNatsConnectionManager} from '@app/api/test/mocks/FakeNatsConnectionManager';
import {describe, expect, it} from 'vitest';

const JOB: MeshPushMessageJob = {
	v: 1,
	guild_id: '42',
	channel_id: '5001',
	message_id: 'msg_push_01',
	notification: {
		title: 'New mesh message',
		body: 'Open Fluxer to view this encrypted message.',
		icon: 'https://cdn.example/icon.png',
		tag: 'channel:5001:msg_push_01',
		notification_tag: 'channel:5001',
		url: '/channels/42/5001/msg_push_01',
	},
	user_ids: ['1001', '1002'],
};

describe('NatsMeshMessageJobPublisher', () => {
	it('connects and publishes a message job over NATS', async () => {
		const manager = new FakeNatsConnectionManager(() => ({ok: true}));
		const publisher = new NatsMeshMessageJobPublisher(manager);

		expect(await publisher.publishMessage(JOB)).toEqual({ok: true});
		expect(manager.connectCalls).toBe(1);
		expect(manager.requests).toEqual([
			{
				subject: MESH_PUSH_MESSAGE_SUBJECT,
				body: JOB,
				timeout: MESH_PUSH_MESSAGE_TIMEOUT_MS,
			},
		]);
	});

	it('classifies retryable delivery responses', async () => {
		for (const reason of ['overloaded', 'in_flight', 'rpc_unavailable', 'deadline_exceeded']) {
			const manager = new FakeNatsConnectionManager(() => ({ok: false, error: reason}));
			const publisher = new NatsMeshMessageJobPublisher(manager, 1234);

			expect(await publisher.publishMessage(JOB)).toEqual({ok: false, reason, retryable: true});
			expect(manager.requests[0]?.timeout).toBe(1234);
		}
	});

	it('does not retry invalid jobs or invalid responses', async () => {
		const invalidJobManager = new FakeNatsConnectionManager(() => ({ok: false, error: 'invalid_job'}));
		expect(await new NatsMeshMessageJobPublisher(invalidJobManager).publishMessage(JOB)).toEqual({
			ok: false,
			reason: 'invalid_job',
			retryable: false,
		});

		const malformedManager = new FakeNatsConnectionManager(() => 'not json');
		expect(await new NatsMeshMessageJobPublisher(malformedManager).publishMessage(JOB)).toEqual({
			ok: false,
			reason: 'invalid_response',
			retryable: false,
		});

		const unexpectedManager = new FakeNatsConnectionManager(() => ({ok: false}));
		expect(await new NatsMeshMessageJobPublisher(unexpectedManager).publishMessage(JOB)).toEqual({
			ok: false,
			reason: 'invalid_response',
			retryable: false,
		});
	});

	it('marks NATS request failures as retryable', async () => {
		const manager = new FakeNatsConnectionManager(() => new Error('connection lost'));
		expect(await new NatsMeshMessageJobPublisher(manager).publishMessage(JOB)).toEqual({
			ok: false,
			reason: 'request_failed',
			retryable: true,
		});
	});
});
