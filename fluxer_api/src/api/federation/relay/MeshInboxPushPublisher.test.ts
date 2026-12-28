// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	HttpMeshMessageJobPublisher,
	MESH_PUSH_AUTH_HEADER,
	MESH_PUSH_MESSAGE_SUBJECT,
	MESH_PUSH_MESSAGE_TIMEOUT_MS,
	type MeshPushMessageJob,
	NatsMeshMessageJobPublisher,
	parseMeshPushMessageJob,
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

describe('HttpMeshMessageJobPublisher', () => {
	it('posts the generic job to the central endpoint with its shared secret', async () => {
		const calls: Array<{url: string; init?: RequestInit}> = [];
		const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			calls.push({url: String(input), init});
			return new Response(JSON.stringify({ok: true}), {status: 200});
		}) as typeof fetch;
		const publisher = new HttpMeshMessageJobPublisher({
			endpoint: 'https://central.example/api/mesh-push/inbox',
			secret: 'shared-secret',
			timeoutMs: 1234,
			fetchImpl,
		});

		expect(await publisher.publishMessage(JOB)).toEqual({ok: true});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe('https://central.example/api/mesh-push/inbox');
		expect(calls[0]?.init?.method).toBe('POST');
		expect(calls[0]?.init?.headers).toEqual({
			accept: 'application/json',
			'content-type': 'application/json',
			[MESH_PUSH_AUTH_HEADER]: 'shared-secret',
		});
		expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(JOB);
		expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
	});

	it('maps central responses to retryable or rejected results', async () => {
		const respond = (status: number, body: string, contentType = 'application/json') =>
			new HttpMeshMessageJobPublisher({
				endpoint: 'https://central.example/api/mesh-push/inbox',
				secret: 'shared-secret',
				fetchImpl: (async () => new Response(body, {status, headers: {'content-type': contentType}})) as typeof fetch,
			});

		expect(await respond(503, JSON.stringify({ok: false, error: 'no_responders'})).publishMessage(JOB)).toEqual({
			ok: false,
			reason: 'no_responders',
			retryable: true,
		});
		expect(await respond(400, JSON.stringify({ok: false, error: 'invalid_job'})).publishMessage(JOB)).toEqual({
			ok: false,
			reason: 'invalid_job',
			retryable: false,
		});
		expect(await respond(502, '<html>bad gateway</html>', 'text/html').publishMessage(JOB)).toEqual({
			ok: false,
			reason: 'http_502',
			retryable: true,
		});
		expect(await respond(200, 'not json', 'text/plain').publishMessage(JOB)).toEqual({
			ok: false,
			reason: 'invalid_response',
			retryable: false,
		});
	});

	it('marks transport failures as retryable', async () => {
		const network = new HttpMeshMessageJobPublisher({
			endpoint: 'https://central.example/api/mesh-push/inbox',
			secret: 'shared-secret',
			fetchImpl: (async () => {
				throw new TypeError('fetch failed');
			}) as typeof fetch,
		});
		expect(await network.publishMessage(JOB)).toEqual({ok: false, reason: 'request_failed', retryable: true});

		const timeout = new HttpMeshMessageJobPublisher({
			endpoint: 'https://central.example/api/mesh-push/inbox',
			secret: 'shared-secret',
			fetchImpl: (async () => {
				throw new DOMException('The operation was aborted', 'AbortError');
			}) as typeof fetch,
		});
		expect(await timeout.publishMessage(JOB)).toEqual({ok: false, reason: 'timeout', retryable: true});
	});
});

describe('parseMeshPushMessageJob', () => {
	it('accepts the generic fallback job shape', () => {
		expect(parseMeshPushMessageJob(JOB)).toEqual(JOB);
	});

	it('rejects malformed generic jobs', () => {
		expect(parseMeshPushMessageJob(null)).toBeNull();
		expect(parseMeshPushMessageJob({...JOB, v: 2})).toBeNull();
		expect(parseMeshPushMessageJob({...JOB, guild_id: 'guild'})).toBeNull();
		expect(parseMeshPushMessageJob({...JOB, channel_id: 'channel'})).toBeNull();
		expect(parseMeshPushMessageJob({...JOB, notification: {...JOB.notification, url: 'https://x'}})).toBeNull();
		expect(parseMeshPushMessageJob({...JOB, user_ids: []})).toBeNull();
		expect(parseMeshPushMessageJob({...JOB, user_ids: ['not-a-user']})).toBeNull();
	});
});
