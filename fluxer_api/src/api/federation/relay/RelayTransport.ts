// SPDX-License-Identifier: AGPL-3.0-or-later

import type {SignedFederationEvent} from '@app/api/federation/FederationEvent';
import type {FederationDeliveryResult, IFederationTransport} from '@app/api/federation/FederationTransport';

export const FEDERATION_RELAY_TARGET_ID = 'fluxer-relay';

export interface HttpRelayTransportOptions {
	baseUrl: string;
	timeoutMs: number;
	keyId: string;
}

export class HttpRelayTransport implements IFederationTransport {
	constructor(private readonly options: HttpRelayTransportOptions) {}

	async send(
		_peer: {instanceId: string; baseUrl: string},
		event: SignedFederationEvent,
	): Promise<FederationDeliveryResult> {
		const response = await fetch(`${this.options.baseUrl}/relay/v1/events`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-fluxer-key-id': this.options.keyId,
				'x-fluxer-origin': event.origin,
			},
			body: JSON.stringify(event),
			signal: AbortSignal.timeout(this.options.timeoutMs),
		});
		return {status: response.status};
	}
}
