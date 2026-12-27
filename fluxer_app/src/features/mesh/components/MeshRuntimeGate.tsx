// SPDX-License-Identifier: AGPL-3.0-or-later

import MeshRuntimeStatus from '@app/features/mesh/MeshRuntimeStatus';
import styles from '@app/features/mesh/components/MeshRuntimeGate.module.css';
import {Button} from '@app/features/ui/button/Button';
import {Spinner} from '@app/features/ui/components/Spinner';
import AdvancedSettings from '@app/features/user/state/AdvancedSettings';
import {Trans} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';

export const MeshRuntimeGate = observer(() => {
	const snapshot = MeshRuntimeStatus.snapshot;
	const failed = snapshot.status === 'error';
	return (
		<div className={styles.container} data-flx="mesh.runtime-gate.container">
			<div className={styles.content} data-flx="mesh.runtime-gate.content">
				{!failed && <Spinner />}
				<h2 className={styles.title} data-flx="mesh.runtime-gate.title">
					<Trans>Mesh device required</Trans>
				</h2>
				<p className={styles.description} data-flx="mesh.runtime-gate.description">
					{failed ? (
						<Trans>This browser could not register as a Mesh device. Check your connection or disable Mesh to continue.</Trans>
					) : (
						<Trans>Registering this browser as a Mesh device before opening communities and direct messages.</Trans>
					)}
				</p>
				{failed && snapshot.lastError && (
					<p className={styles.error} data-flx="mesh.runtime-gate.error">
						{snapshot.lastError}
					</p>
				)}
				<Button
					variant="secondary"
					onClick={() => AdvancedSettings.setMeshEnabled(false)}
					data-flx="mesh.runtime-gate.disable-mesh"
				>
					<Trans>Disable Mesh</Trans>
				</Button>
			</div>
		</div>
	);
});
