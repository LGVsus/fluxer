// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	dispatchMessageCreateBroadcast,
	dispatchMessageDelete,
	dispatchMessageUpdateBroadcast,
} from '@app/api/channel/services/message/MessageGatewayDispatch';
import type {FederationMessageDispatcher} from '@app/api/federation/FederationApplyService';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {Channel} from '@app/api/models/Channel';
import type {Message} from '@app/api/models/Message';

export class GatewayFederationMessageDispatcher implements FederationMessageDispatcher {
	constructor(private readonly gatewayService: IGatewayService) {}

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
}
