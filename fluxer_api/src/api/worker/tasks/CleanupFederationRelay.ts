// SPDX-License-Identifier: AGPL-3.0-or-later

import {getRelayConfig} from '@app/api/federation/relay/RelayConfig';
import {getRelayService} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

const cleanupFederationRelay: WorkerTaskHandler = async () => {
	if (!getRelayConfig().enabled) return;
	await getRelayService().cleanup();
};

export default cleanupFederationRelay;
