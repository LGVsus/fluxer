// SPDX-License-Identifier: AGPL-3.0-or-later

import {getFederationConfig} from '@app/api/federation/FederationConfig';
import {getRelaySyncService} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

const syncFederationRelay: WorkerTaskHandler = async () => {
	if (!getFederationConfig().relay) return;
	await getRelaySyncService().syncOnce();
};

export default syncFederationRelay;
