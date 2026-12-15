// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID} from '@app/api/BrandedTypes';
import {mapChannelToResponse} from '@app/api/channel/ChannelMappers';
import {dispatchChannelEvent} from '@app/api/channel/services/ChannelGatewayDispatch';
import {
	dispatchMessageCreateBroadcast,
	dispatchMessageDelete,
	dispatchMessageUpdateBroadcast,
} from '@app/api/channel/services/message/MessageGatewayDispatch';
import type {FederationMessageDispatcher} from '@app/api/federation/FederationApplyService';
import {mapGuildToGuildResponse} from '@app/api/guild/GuildModel';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {UserCacheService} from '@app/api/infrastructure/UserCacheService';
import {createRequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import type {Channel} from '@app/api/models/Channel';
import type {Guild} from '@app/api/models/Guild';
import type {Message} from '@app/api/models/Message';

export class GatewayFederationMessageDispatcher implements FederationMessageDispatcher {
	constructor(
		private readonly gatewayService: IGatewayService,
		private readonly userCacheService: UserCacheService,
	) {}

	async dispatchMessageCreate(params: {channel: Channel; message: Message; origin: string}): Promise<void> {
		await dispatchMessageCreateBroadcast({
			gatewayService: this.gatewayService,
			channel: params.channel,
			message: params.message,
			sourceGuildId: params.channel.guildId,
		});
	}

	async dispatchMessageUpdate(params: {channel: Channel; message: Message; origin: string}): Promise<void> {
		await dispatchMessageUpdateBroadcast({
			gatewayService: this.gatewayService,
			channel: params.channel,
			message: params.message,
			sourceGuildId: params.channel.guildId,
		});
	}

	async dispatchMessageDelete(params: {channel: Channel; message: Message; origin: string}): Promise<void> {
		await dispatchMessageDelete({
			gatewayService: this.gatewayService,
			channel: params.channel,
			messageId: params.message.id,
			message: params.message,
		});
	}

	async dispatchGuildUpdate(params: {guild: Guild; origin: string}): Promise<void> {
		await this.gatewayService.dispatchGuild({
			guildId: params.guild.id,
			event: 'GUILD_UPDATE',
			data: mapGuildToGuildResponse(params.guild),
		});
	}

	async dispatchGuildDelete(params: {guildId: string; origin: string}): Promise<void> {
		await this.gatewayService.dispatchGuild({
			guildId: createGuildID(BigInt(params.guildId)),
			event: 'GUILD_DELETE',
			data: {id: params.guildId},
		});
	}

	async dispatchChannelUpdate(params: {channel: Channel; origin: string}): Promise<void> {
		await dispatchChannelEvent({
			gatewayService: this.gatewayService,
			channel: params.channel,
			event: 'CHANNEL_UPDATE',
			data: await mapChannelToResponse({
				channel: params.channel,
				currentUserId: null,
				userCacheService: this.userCacheService,
				requestCache: createRequestCache(),
			}),
		});
	}

	async dispatchChannelDelete(params: {channel: Channel; origin: string}): Promise<void> {
		await dispatchChannelEvent({
			gatewayService: this.gatewayService,
			channel: params.channel,
			event: 'CHANNEL_DELETE',
			data: await mapChannelToResponse({
				channel: params.channel,
				currentUserId: null,
				userCacheService: this.userCacheService,
				requestCache: createRequestCache(),
			}),
		});
	}
}
