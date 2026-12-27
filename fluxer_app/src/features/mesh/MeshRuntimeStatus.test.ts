// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import MeshRuntimeStatus, {idleMeshRuntimeSnapshot} from '@app/features/mesh/MeshRuntimeStatus';

test('requires a registered Mesh node before allowing channel access', () => {
	MeshRuntimeStatus.setSnapshot({...idleMeshRuntimeSnapshot(), status: 'registering', nodeId: 'node_alice'});
	assert.equal(MeshRuntimeStatus.hasActiveDevice, false);

	MeshRuntimeStatus.setSnapshot({...idleMeshRuntimeSnapshot(), status: 'ready', nodeId: 'node_alice'});
	assert.equal(MeshRuntimeStatus.hasActiveDevice, true);

	MeshRuntimeStatus.setSnapshot({
		...idleMeshRuntimeSnapshot(),
		status: 'error',
		nodeId: 'node_alice',
		lastError: 'temporary sync failure',
	});
	assert.equal(MeshRuntimeStatus.hasActiveDevice, true);

	MeshRuntimeStatus.setSnapshot({
		...idleMeshRuntimeSnapshot(),
		status: 'error',
		lastError: 'registration failed',
	});
	assert.equal(MeshRuntimeStatus.hasActiveDevice, false);

	MeshRuntimeStatus.setSnapshot(idleMeshRuntimeSnapshot());
	assert.equal(MeshRuntimeStatus.hasActiveDevice, false);
});
