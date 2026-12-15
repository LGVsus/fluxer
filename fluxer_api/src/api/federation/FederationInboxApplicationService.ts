// SPDX-License-Identifier: AGPL-3.0-or-later

import type {FederationApplyResult, IFederationApplyService} from '@app/api/federation/FederationApplyService';
import type {SignedFederationEvent} from '@app/api/federation/FederationEvent';
import type {IFederationInboxRepository} from '@app/api/federation/FederationInboxRepository';
import {federationAppliedTotal} from '@app/api/federation/FederationMetrics';

export interface FederationApplyLogger {
	warn(obj: unknown, message?: string): void;
}

const NOOP_LOGGER: FederationApplyLogger = {warn() {}};

export class FederationInboxApplicationService {
	constructor(
		private readonly repository: IFederationInboxRepository,
		private readonly applyService: IFederationApplyService,
		private readonly logger: FederationApplyLogger = NOOP_LOGGER,
	) {}

	async apply(event: SignedFederationEvent): Promise<void> {
		try {
			const existing = await this.repository.get(event.origin, event.event_id);
			if (existing?.status !== 'received') {
				return;
			}
			let result: FederationApplyResult;
			if (event.type === 'message.create') {
				result = await this.applyService.applyMessageCreate(event);
			} else if (event.type === 'message.edit') {
				result = await this.applyService.applyMessageEdit(event);
			} else if (event.type === 'message.delete') {
				result = await this.applyService.applyMessageDelete(event);
			} else if (event.type === 'guild.update') {
				result = await this.applyService.applyGuildUpdate(event);
			} else if (event.type === 'guild.delete') {
				result = await this.applyService.applyGuildDelete(event);
			} else if (event.type === 'channel.update') {
				result = await this.applyService.applyChannelUpdate(event);
			} else if (event.type === 'channel.delete') {
				result = await this.applyService.applyChannelDelete(event);
			} else {
				await this.repository.markRejected(event.origin, event.event_id, 'unsupported_event_type');
				federationAppliedTotal.inc('result="rejected"');
				return;
			}
			if (!result.ok) {
				await this.repository.markRejected(event.origin, event.event_id, result.reason);
				federationAppliedTotal.inc('result="rejected"');
				return;
			}
			await this.repository.markApplied(event.origin, event.event_id, new Date());
			federationAppliedTotal.inc('result="applied"');
		} catch (error) {
			this.logger.warn(
				{err: error, eventId: event.event_id, origin: event.origin},
				'Failed to apply federation inbox event',
			);
			await this.repository.markRejected(event.origin, event.event_id, 'apply_failed');
			federationAppliedTotal.inc('result="failed"');
		}
	}
}
