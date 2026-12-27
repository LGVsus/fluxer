// SPDX-License-Identifier: AGPL-3.0-or-later

import type {MeshRuntimeSnapshot} from '@app/features/mesh/MeshWebRuntime';
import {makeAutoObservable} from 'mobx';

export function idleMeshRuntimeSnapshot(): MeshRuntimeSnapshot {
	return {
		status: 'idle',
		accountKey: null,
		userId: null,
		nodeId: null,
		lastSyncAt: null,
		lastSync: null,
		lastError: null,
	};
}

class MeshRuntimeStatus {
	snapshot: MeshRuntimeSnapshot = idleMeshRuntimeSnapshot();

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
	}

	get hasActiveDevice(): boolean {
		if (this.snapshot.nodeId === null) return false;
		return (
			this.snapshot.status === 'ready' ||
			this.snapshot.status === 'syncing' ||
			this.snapshot.status === 'error'
		);
	}

	setSnapshot(snapshot: MeshRuntimeSnapshot): void {
		this.snapshot = snapshot;
	}
}

export default new MeshRuntimeStatus();
