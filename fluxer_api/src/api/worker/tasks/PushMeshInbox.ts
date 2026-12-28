// SPDX-License-Identifier: AGPL-3.0-or-later

import {getMeshRelayConfig} from '@app/api/federation/relay/MeshRelayConfig';
import {getMeshInboxPushService} from '@app/api/middleware/ServiceSingletons';
import type {WorkerTaskHandler} from '@pkgs/worker/src/contracts/WorkerTask';

const pushMeshInbox: WorkerTaskHandler = async () => {
	const config = getMeshRelayConfig();
	if (!config.enabled || !config.pushEnabled) return;
	await getMeshInboxPushService().sweep();
};

export default pushMeshInbox;
