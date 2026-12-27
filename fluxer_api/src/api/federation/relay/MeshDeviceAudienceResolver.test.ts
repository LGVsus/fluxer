// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChannelID, createGuildID, createUserID, type UserID} from '@app/api/BrandedTypes';
import {
	MeshDeviceAudienceResolver,
	type MeshDeviceAudienceChannel,
} from '@app/api/federation/relay/MeshDeviceAudienceResolver';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
import {describe, expect, it} from 'vitest';

const ALICE = createUserID(1001n);
const BOB = createUserID(1002n);
const CHARLIE = createUserID(1003n);
const GUILD = createGuildID(4001n);
const GUILD_CHANNEL = createChannelID(5001n);
const DM_CHANNEL = createChannelID(5002n);
const PRIVATE_THREAD = createChannelID(5003n);
const PUBLIC_THREAD = createChannelID(5004n);

function makeResolver(options: {
	channel: MeshDeviceAudienceChannel | null;
	guildMembers?: ReadonlyArray<UserID>;
	threadMembers?: ReadonlyArray<UserID>;
	threadType?: number;
}) {
	return new MeshDeviceAudienceResolver({
		channelRepository: {
			channelData: {
				findUnique: async () => options.channel,
			},
			threads: {
				getState: async () => (options.threadType === undefined ? null : {type: options.threadType}),
				getMember: async (_threadId, userId) => (options.threadMembers?.includes(userId) ? {} : null),
			},
		},
		guildRepository: {
			getMember: async (_guildId, userId) => (options.guildMembers?.includes(userId) ? {} : null),
		},
	});
}

describe('MeshDeviceAudienceResolver', () => {
	it('allows guild members and excludes non-members', async () => {
		const resolver = makeResolver({
			channel: {id: GUILD_CHANNEL, guildId: GUILD, recipientIds: new Set()},
			guildMembers: [ALICE, BOB],
		});
		expect(
			await resolver.resolve({
				requesterId: ALICE,
				channelId: GUILD_CHANNEL,
				targetUserIds: [BOB, CHARLIE],
			}),
		).toEqual({ok: true, allowedUserIds: new Set([BOB])});
	});

	it('rejects guild channels for non-members without confirming the channel exists', async () => {
		const resolver = makeResolver({
			channel: {id: GUILD_CHANNEL, guildId: GUILD, recipientIds: new Set()},
			guildMembers: [BOB],
		});
		expect(
			await resolver.resolve({
				requesterId: ALICE,
				channelId: GUILD_CHANNEL,
				targetUserIds: [BOB],
			}),
		).toEqual({ok: false, reason: 'channel_not_accessible', status: 403});

		const missingResolver = makeResolver({channel: null});
		expect(
			await missingResolver.resolve({
				requesterId: ALICE,
				channelId: GUILD_CHANNEL,
				targetUserIds: [BOB],
			}),
		).toEqual({ok: false, reason: 'channel_not_accessible', status: 403});
	});

	it('restricts DM queries to conversation recipients', async () => {
		const resolver = makeResolver({
			channel: {id: DM_CHANNEL, guildId: null, recipientIds: new Set([ALICE, BOB])},
		});
		expect(
			await resolver.resolve({
				requesterId: ALICE,
				channelId: DM_CHANNEL,
				targetUserIds: [BOB, CHARLIE],
			}),
		).toEqual({ok: true, allowedUserIds: new Set([BOB])});
		expect(
			await resolver.resolve({
				requesterId: CHARLIE,
				channelId: DM_CHANNEL,
				targetUserIds: [BOB],
			}),
		).toEqual({ok: false, reason: 'channel_not_accessible', status: 403});
	});

	it('requires private thread membership for both requester and targets', async () => {
		const resolver = makeResolver({
			channel: {
				id: PRIVATE_THREAD,
				guildId: GUILD,
				recipientIds: new Set(),
				isThread: () => true,
			},
			guildMembers: [ALICE, BOB, CHARLIE],
			threadMembers: [ALICE, BOB],
			threadType: ChannelTypes.PRIVATE_THREAD,
		});
		expect(
			await resolver.resolve({
				requesterId: ALICE,
				channelId: PRIVATE_THREAD,
				targetUserIds: [BOB, CHARLIE],
			}),
		).toEqual({ok: true, allowedUserIds: new Set([BOB])});
		expect(
			await resolver.resolve({
				requesterId: CHARLIE,
				channelId: PRIVATE_THREAD,
				targetUserIds: [BOB],
			}),
		).toEqual({ok: false, reason: 'channel_not_accessible', status: 403});
	});

	it('allows guild members in public threads without thread membership rows', async () => {
		const resolver = makeResolver({
			channel: {
				id: PUBLIC_THREAD,
				guildId: GUILD,
				recipientIds: new Set(),
				isThread: () => true,
			},
			guildMembers: [ALICE, BOB],
			threadMembers: [],
			threadType: ChannelTypes.PUBLIC_THREAD,
		});
		expect(
			await resolver.resolve({
				requesterId: ALICE,
				channelId: PUBLIC_THREAD,
				targetUserIds: [BOB],
			}),
		).toEqual({ok: true, allowedUserIds: new Set([BOB])});
	});
});
