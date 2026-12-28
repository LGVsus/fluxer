// SPDX-License-Identifier: AGPL-3.0-or-later

import RuntimeConfig from '@app/features/app/state/RuntimeConfig';
import {MeshWebRuntime} from '@app/features/mesh/MeshWebRuntime';
import {attachMeshMessagingRuntime} from '@app/features/mesh/MeshMessaging';
import MeshRuntimeStatus, {idleMeshRuntimeSnapshot} from '@app/features/mesh/MeshRuntimeStatus';
import {MeshLocalMessageStore, MeshWebIdentityStore} from '@app/features/mesh/MeshWebStore';
import {AccountScopedWork} from '@app/features/platform/state/AccountScopedWork';
import SessionManager from '@app/features/platform/state/AuthSession';
import {getProtectedIndexedDB} from '@app/features/platform/state/ProtectedWebStorage';
import {Logger} from '@app/features/platform/utils/AppLogger';
import AdvancedSettings from '@app/features/user/state/AdvancedSettings';

const logger = new Logger('MeshWebRuntimeCoordinator');

let plannedUserId: string | null = null;
let activeRuntime: MeshWebRuntime | null = null;
let activeUserId: string | null = null;
let activeAccountKey: string | null = null;
let activeToken: string | null = null;
let activeApiBaseUrl: string | null = null;
let generation = 0;
let onlineListenerInstalled = false;
let runtimeStatusUnsubscribe: (() => void) | null = null;

function stopRuntime(): void {
	runtimeStatusUnsubscribe?.();
	runtimeStatusUnsubscribe = null;
	const runtime = activeRuntime;
	activeRuntime = null;
	activeUserId = null;
	activeAccountKey = null;
	activeToken = null;
	activeApiBaseUrl = null;
	attachMeshMessagingRuntime(null);
	runtime?.deactivate();
	MeshRuntimeStatus.setSnapshot(idleMeshRuntimeSnapshot());
}

function installOnlineListener(): void {
	if (onlineListenerInstalled || typeof window === 'undefined') return;
	onlineListenerInstalled = true;
	window.addEventListener('online', () => {
		void reconcileMeshRuntime();
	});
}

async function reconcileMeshRuntime(): Promise<void> {
	const userId = plannedUserId;
	if (!AdvancedSettings.meshEnabled || userId === null) {
		generation++;
		stopRuntime();
		return;
	}
	const token = SessionManager.token;
	const accountKey = SessionManager.currentAccountKey;
	if (SessionManager.userId !== userId || !token || !accountKey) {
		generation++;
		stopRuntime();
		return;
	}
	let apiBaseUrl: string;
	try {
		apiBaseUrl = RuntimeConfig.apiEndpoint;
	} catch (error) {
		logger.warn('Mesh runtime could not resolve the API endpoint', error);
		generation++;
		stopRuntime();
		return;
	}
	if (
		activeRuntime &&
		activeUserId === userId &&
		activeAccountKey === accountKey &&
		activeToken === token &&
		activeApiBaseUrl === apiBaseUrl
	) {
		return;
	}
	const factory = getProtectedIndexedDB();
	if (!factory) {
		logger.warn('Mesh runtime is unavailable because protected IndexedDB is unavailable');
		generation++;
		stopRuntime();
		return;
	}
	generation++;
	const runGeneration = generation;
	stopRuntime();
	const runtime = new MeshWebRuntime({
		identityStore: new MeshWebIdentityStore(factory),
		messageStore: new MeshLocalMessageStore(factory),
	});
	activeRuntime = runtime;
	activeUserId = userId;
	activeAccountKey = accountKey;
	activeToken = token;
	activeApiBaseUrl = apiBaseUrl;
	attachMeshMessagingRuntime(runtime);
	runtimeStatusUnsubscribe = runtime.subscribe((snapshot) => {
		if (activeRuntime === runtime) MeshRuntimeStatus.setSnapshot(snapshot);
	});
	installOnlineListener();
	try {
		await runtime.activate({
			accountKey,
			userId,
			authToken: token,
			apiBaseUrl,
		});
	} catch (error) {
		logger.warn('Mesh runtime failed to activate', error);
		if (runGeneration === generation && activeRuntime === runtime) {
			stopRuntime();
		}
	}
}

export function activateMeshRuntimeForAccount(userId: string): void {
	plannedUserId = userId;
	void reconcileMeshRuntime();
}

export function refreshMeshRuntimeAfterPreferenceChange(): void {
	if (!AdvancedSettings.meshEnabled) {
		plannedUserId = SessionManager.userId;
		generation++;
		stopRuntime();
		return;
	}
	if (SessionManager.userId) {
		activateMeshRuntimeForAccount(SessionManager.userId);
	}
}

export function getMeshWebRuntime(): MeshWebRuntime | null {
	return activeRuntime;
}

export function stopMeshRuntimeForTests(): void {
	plannedUserId = null;
	generation++;
	stopRuntime();
}

AdvancedSettings.subscribeMeshEnabled(() => {
	refreshMeshRuntimeAfterPreferenceChange();
});

AccountScopedWork.registerTransition({
	suspend: () => {
		generation++;
		stopRuntime();
	},
	resume: () => {},
	released: () => {
		if (plannedUserId !== null && SessionManager.userId === plannedUserId) {
			void reconcileMeshRuntime();
		} else {
			plannedUserId = null;
			generation++;
			stopRuntime();
		}
	},
});
