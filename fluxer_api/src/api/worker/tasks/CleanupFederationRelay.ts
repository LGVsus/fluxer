// SPDX-License-Identifier: AGPL-3.0-or-later

import {getMeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import {getRelayConfig} from '@app/api/federation/relay/RelayConfig';
import {getMeshInboxService, getMeshRelayService, getRelayService} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

const cleanupFederationRelay: WorkerTaskHandler = async () => {
	if (getRelayConfig().enabled) {
		await getRelayService().cleanup();
	}
	if (getMeshRelayConfig().enabled) {
		await getMeshRelayService().cleanup();
		await getMeshInboxService().cleanup();
	}
};

export default cleanupFederationRelay;
