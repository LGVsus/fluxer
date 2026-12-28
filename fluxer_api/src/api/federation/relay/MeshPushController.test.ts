// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	MESH_PUSH_AUTH_HEADER,
	type MeshMessageJobPublisher,
	type MeshMessageJobPublishResult,
	type MeshPushMessageJob,
} from '@app/api/federation/relay/MeshInboxPushPublisher';
import {MESH_PUSH_INBOX_PATH, MeshPushController} from '@app/api/federation/relay/MeshPushController';
import type {HonoEnv} from '@app/api/types/HonoEnv';
import {Hono} from 'hono';
import {describe, expect, it} from 'vitest';

const JOB: MeshPushMessageJob = {
	v: 1,
	guild_id: '0',
	channel_id: '5001',
	message_id: 'msg_push_01',
	notification: {
		title: 'New mesh message',
		body: 'Open Fluxer to view this encrypted message.',
		icon: 'https://cdn.example/icon.png',
		tag: 'channel:5001:msg_push_01',
		notification_tag: 'channel:5001',
		url: '/channels/@me/5001/msg_push_01',
	},
	user_ids: ['1001'],
};

class FakePublisher implements MeshMessageJobPublisher {
	readonly jobs: Array<MeshPushMessageJob> = [];
	result: MeshMessageJobPublishResult = {ok: true};

	async publishMessage(job: MeshPushMessageJob): Promise<MeshMessageJobPublishResult> {
		this.jobs.push(job);
		return this.result;
	}
}

function makeApp(
	options: {secret?: string | null; endpoint?: string | null; result?: MeshMessageJobPublishResult} = {},
) {
	const app = new Hono<HonoEnv>();
	const publisher = new FakePublisher();
	if (options.result) publisher.result = options.result;
	const warnings: Array<string> = [];
	MeshPushController(app, {
		config: {
			centralEndpoint: options.endpoint === undefined ? null : options.endpoint,
			centralSecret: options.secret === undefined ? 'shared-secret' : options.secret,
			centralTimeoutMs: 1_000,
		},
		publisher,
		logger: {
			warn: (_meta, message) => {
				warnings.push(message);
			},
		},
	});
	const request = (body: unknown, secret?: string) =>
		app.request(`http://api:8080${MESH_PUSH_INBOX_PATH}`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				...(secret === undefined ? {} : {[MESH_PUSH_AUTH_HEADER]: secret}),
			},
			body: JSON.stringify(body),
		});
	return {app, publisher, warnings, request};
}

describe('MeshPushController', () => {
	it('accepts an authenticated generic mesh push job', async () => {
		const {publisher, request} = makeApp();
		const response = await request(JOB, 'shared-secret');
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ok: true});
		expect(publisher.jobs).toEqual([JOB]);
	});

	it('hides the endpoint until a central secret is configured', async () => {
		const {publisher, request} = makeApp({secret: null});
		const response = await request(JOB, 'shared-secret');
		expect(response.status).toBe(404);
		expect(publisher.jobs).toEqual([]);
	});

	it('does not accept delegated jobs on a relay configured with a central endpoint', async () => {
		const {publisher, request} = makeApp({endpoint: 'https://central.example/api/mesh-push/inbox'});
		const response = await request(JOB, 'shared-secret');
		expect(response.status).toBe(404);
		expect(publisher.jobs).toEqual([]);
	});

	it('rejects a missing or invalid secret', async () => {
		const {publisher, request} = makeApp();
		expect((await request(JOB)).status).toBe(401);
		expect((await request(JOB, 'wrong')).status).toBe(401);
		expect(publisher.jobs).toEqual([]);
	});

	it('rejects invalid jobs before publishing', async () => {
		const {publisher, request} = makeApp();
		const response = await request({...JOB, user_ids: []}, 'shared-secret');
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ok: false, error: 'invalid_job'});
		expect(publisher.jobs).toEqual([]);
	});

	it('maps publisher results to retryable and rejected responses', async () => {
		const retryable = makeApp({result: {ok: false, reason: 'no_responders', retryable: true}});
		const retryResponse = await retryable.request(JOB, 'shared-secret');
		expect(retryResponse.status).toBe(503);
		expect(await retryResponse.json()).toEqual({ok: false, error: 'no_responders'});
		expect(retryable.warnings).toEqual(['Central mesh inbox push was not delivered']);

		const rejected = makeApp({result: {ok: false, reason: 'invalid_job', retryable: false}});
		const rejectResponse = await rejected.request(JOB, 'shared-secret');
		expect(rejectResponse.status).toBe(400);
		expect(await rejectResponse.json()).toEqual({ok: false, error: 'invalid_job'});
	});
});
