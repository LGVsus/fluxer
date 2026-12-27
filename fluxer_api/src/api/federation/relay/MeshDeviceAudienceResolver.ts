// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelID, GuildID, UserID} from '@app/api/BrandedTypes';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';

export type MeshDeviceAudienceResult =
	| {ok: true; allowedUserIds: ReadonlySet<UserID>}
	| {ok: false; reason: string; status: number};

export interface MeshDeviceAudienceAuthorizer {
	resolve(params: {
		requesterId: UserID;
		channelId: ChannelID;
		targetUserIds: ReadonlyArray<UserID>;
	}): Promise<MeshDeviceAudienceResult>;
}

export interface MeshDeviceAudienceChannel {
	readonly id: ChannelID;
	readonly guildId: GuildID | null;
	readonly recipientIds: ReadonlySet<UserID>;
	isThread?(): boolean;
}

export interface MeshDeviceAudienceDeps {
	channelRepository: {
		channelData: {
			findUnique(channelId: ChannelID): Promise<MeshDeviceAudienceChannel | null>;
		};
		threads?: {
			getState?(threadId: ChannelID): Promise<{type: number} | null>;
			getMember?(threadId: ChannelID, userId: UserID): Promise<unknown | null>;
		};
	};
	guildRepository: {
		getMember(guildId: GuildID, userId: UserID): Promise<unknown | null>;
	};
}

function inaccessible(): MeshDeviceAudienceResult {
	return {ok: false, reason: 'channel_not_accessible', status: 403};
}

export class MeshDeviceAudienceResolver implements MeshDeviceAudienceAuthorizer {
	constructor(private readonly deps: MeshDeviceAudienceDeps) {}

	async resolve(params: {
		requesterId: UserID;
		channelId: ChannelID;
		targetUserIds: ReadonlyArray<UserID>;
	}): Promise<MeshDeviceAudienceResult> {
		const channel = await this.deps.channelRepository.channelData.findUnique(params.channelId);
		if (!channel) return inaccessible();

		if (channel.guildId === null) {
			if (!channel.recipientIds.has(params.requesterId)) return inaccessible();
			return {
				ok: true,
				allowedUserIds: new Set(params.targetUserIds.filter((userId) => channel.recipientIds.has(userId))),
			};
		}

		const guildId = channel.guildId;
		const requesterMember = await this.deps.guildRepository.getMember(guildId, params.requesterId);
		if (!requesterMember) return inaccessible();

		if (channel.isThread?.()) {
			const threads = this.deps.channelRepository.threads;
			const state = await threads?.getState?.(channel.id);
			if (!threads || !state) return inaccessible();
			if (state.type === ChannelTypes.PRIVATE_THREAD) {
				const requesterThreadMember = await threads.getMember?.(channel.id, params.requesterId);
				if (!requesterThreadMember) return inaccessible();
				const allowed = new Set<UserID>();
				await Promise.all(
					params.targetUserIds.map(async (userId) => {
						if (!(await threads.getMember?.(channel.id, userId))) return;
						if (await this.deps.guildRepository.getMember(guildId, userId)) allowed.add(userId);
					}),
				);
				return {ok: true, allowedUserIds: allowed};
			}
		}

		const allowed = new Set<UserID>();
		await Promise.all(
			params.targetUserIds.map(async (userId) => {
				if (await this.deps.guildRepository.getMember(guildId, userId)) {
					allowed.add(userId);
				}
			}),
		);
		return {ok: true, allowedUserIds: allowed};
	}
}
