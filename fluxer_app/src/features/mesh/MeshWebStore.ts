// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	generateMeshWebIdentity,
	identityFromKeyPairs,
	type MeshSealedPayload,
	type MeshWebIdentity,
} from '@app/features/mesh/MeshWebCrypto';

const DATABASE_NAME = 'fluxer-mesh-v1';
const DATABASE_VERSION = 2;
const IDENTITY_STORE = 'identity';
const MESSAGES_STORE = 'messages';
const ACCOUNT_INDEX = 'account_key';
const ACCOUNT_SPACE_INDEX = 'account_space';

export interface MeshLocalMessage {
	message_id: string;
	sender_node_id: string;
	space_id: string;
	kind: MeshSealedPayload['kind'];
	body: Record<string, unknown>;
	created_at: string;
	expires_at: string;
	received_at: string;
}

interface StoredMeshIdentity {
	account_key: string;
	node_id: string;
	signing_public_key: string;
	encryption_public_key: string;
	signing_key_pair: CryptoKeyPair;
	encryption_key_pair: CryptoKeyPair;
}

interface StoredMeshMessage extends MeshLocalMessage {
	id: string;
	account_key: string;
}

function assertAccountKey(accountKey: string): void {
	if (accountKey.length === 0) throw new Error('Mesh account key is required');
}

function storedMessageKey(accountKey: string, messageId: string): string {
	return JSON.stringify([accountKey, messageId]);
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
	});
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
		transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
	});
}

async function openMeshDatabase(factory: IDBFactory): Promise<IDBDatabase> {
	const request = factory.open(DATABASE_NAME, DATABASE_VERSION);
	request.onupgradeneeded = (event) => {
		const database = request.result;
		if (event.oldVersion > 0 && event.oldVersion < 2) {
			for (const storeName of [IDENTITY_STORE, MESSAGES_STORE]) {
				if (database.objectStoreNames.contains(storeName)) {
					database.deleteObjectStore(storeName);
				}
			}
		}
		if (!database.objectStoreNames.contains(IDENTITY_STORE)) {
			database.createObjectStore(IDENTITY_STORE, {keyPath: 'account_key'});
		}
		if (!database.objectStoreNames.contains(MESSAGES_STORE)) {
			const messages = database.createObjectStore(MESSAGES_STORE, {keyPath: 'id'});
			messages.createIndex(ACCOUNT_INDEX, 'account_key', {unique: false});
			messages.createIndex(ACCOUNT_SPACE_INDEX, ['account_key', 'space_id'], {unique: false});
		}
	};
	return requestToPromise(request);
}

export class MeshWebIdentityStore {
	constructor(private readonly factory: IDBFactory) {}

	async load(accountKey: string): Promise<MeshWebIdentity | null> {
		assertAccountKey(accountKey);
		const database = await openMeshDatabase(this.factory);
		try {
			const transaction = database.transaction(IDENTITY_STORE, 'readonly');
			const stored = (await requestToPromise(
				transaction.objectStore(IDENTITY_STORE).get(accountKey),
			)) as StoredMeshIdentity | undefined;
			if (!stored) return null;
			if (stored.account_key !== accountKey) throw new Error('Stored mesh identity belongs to another account');
			const identity = await identityFromKeyPairs(stored.signing_key_pair, stored.encryption_key_pair);
			if (identity.nodeId !== stored.node_id) throw new Error('Stored mesh identity is corrupted');
			return identity;
		} finally {
			database.close();
		}
	}

	async loadOrCreate(accountKey: string): Promise<MeshWebIdentity> {
		const existing = await this.load(accountKey);
		if (existing) return existing;
		const identity = await generateMeshWebIdentity();
		await this.save(accountKey, identity);
		const persisted = await this.load(accountKey);
		if (!persisted) throw new Error('Mesh identity was not persisted');
		return persisted;
	}

	async save(accountKey: string, identity: MeshWebIdentity): Promise<void> {
		assertAccountKey(accountKey);
		const database = await openMeshDatabase(this.factory);
		try {
			const transaction = database.transaction(IDENTITY_STORE, 'readwrite');
			const record: StoredMeshIdentity = {
				account_key: accountKey,
				node_id: identity.nodeId,
				signing_public_key: identity.signingPublicKey,
				encryption_public_key: identity.encryptionPublicKey,
				signing_key_pair: identity.signingKeyPair,
				encryption_key_pair: identity.encryptionKeyPair,
			};
			transaction.objectStore(IDENTITY_STORE).put(record);
			await transactionDone(transaction);
		} finally {
			database.close();
		}
	}

	async delete(accountKey: string): Promise<void> {
		assertAccountKey(accountKey);
		const database = await openMeshDatabase(this.factory);
		try {
			const transaction = database.transaction(IDENTITY_STORE, 'readwrite');
			transaction.objectStore(IDENTITY_STORE).delete(accountKey);
			await transactionDone(transaction);
		} finally {
			database.close();
		}
	}
}

export class MeshLocalMessageStore {
	constructor(private readonly factory: IDBFactory) {}

	async putMessage(accountKey: string, message: MeshLocalMessage): Promise<void> {
		assertAccountKey(accountKey);
		const database = await openMeshDatabase(this.factory);
		try {
			const transaction = database.transaction(MESSAGES_STORE, 'readwrite');
			const record: StoredMeshMessage = {
				...message,
				id: storedMessageKey(accountKey, message.message_id),
				account_key: accountKey,
			};
			transaction.objectStore(MESSAGES_STORE).put(record);
			await transactionDone(transaction);
		} finally {
			database.close();
		}
	}

	async getMessage(accountKey: string, messageId: string): Promise<MeshLocalMessage | null> {
		assertAccountKey(accountKey);
		const database = await openMeshDatabase(this.factory);
		try {
			const transaction = database.transaction(MESSAGES_STORE, 'readonly');
			const stored = (await requestToPromise(
				transaction.objectStore(MESSAGES_STORE).get(storedMessageKey(accountKey, messageId)),
			)) as StoredMeshMessage | undefined;
			if (!stored) return null;
			if (stored.account_key !== accountKey) throw new Error('Stored mesh message belongs to another account');
			const {id: _id, account_key: _accountKey, ...message} = stored;
			return message;
		} finally {
			database.close();
		}
	}

	async listBySpace(accountKey: string, spaceId: string): Promise<Array<MeshLocalMessage>> {
		assertAccountKey(accountKey);
		const database = await openMeshDatabase(this.factory);
		try {
			const transaction = database.transaction(MESSAGES_STORE, 'readonly');
			const index = transaction.objectStore(MESSAGES_STORE).index(ACCOUNT_SPACE_INDEX);
			const rows = (await requestToPromise(
				index.getAll(IDBKeyRange.only([accountKey, spaceId])),
			)) as Array<StoredMeshMessage>;
			return rows
				.sort((left, right) => left.received_at.localeCompare(right.received_at))
				.map(({id: _id, account_key: _accountKey, ...message}) => message);
		} finally {
			database.close();
		}
	}

	async deleteMessage(accountKey: string, messageId: string): Promise<void> {
		assertAccountKey(accountKey);
		const database = await openMeshDatabase(this.factory);
		try {
			const transaction = database.transaction(MESSAGES_STORE, 'readwrite');
			transaction.objectStore(MESSAGES_STORE).delete(storedMessageKey(accountKey, messageId));
			await transactionDone(transaction);
		} finally {
			database.close();
		}
	}

	async clear(accountKey: string): Promise<void> {
		assertAccountKey(accountKey);
		const database = await openMeshDatabase(this.factory);
		try {
			const transaction = database.transaction(MESSAGES_STORE, 'readwrite');
			const store = transaction.objectStore(MESSAGES_STORE);
			const request = store.index(ACCOUNT_INDEX).openKeyCursor(IDBKeyRange.only(accountKey));
			request.onsuccess = () => {
				const cursor = request.result;
				if (!cursor) return;
				store.delete(cursor.primaryKey);
				cursor.continue();
			};
			await transactionDone(transaction);
		} finally {
			database.close();
		}
	}
}
