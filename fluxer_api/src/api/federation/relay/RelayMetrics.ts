// SPDX-License-Identifier: AGPL-3.0-or-later

import {registerCounter} from '@fluxer/hono/src/middleware/Metrics';

export const relayEventsTotal = registerCounter('fluxer_api_relay_events_total', 'Relay events, by result');
