// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	decryptMeshBytes,
	deriveMeshGroupKeyId,
	deriveMeshNodeId,
	encryptMeshBytes,
	exportMeshEncryptionPrivateKey,
	exportMeshEncryptionPublicKey,
	exportMeshSigningPrivateKey,
	exportMeshSigningPublicKey,
	generateMeshEncryptionIdentity,
	generateMeshGroupKey,
	generateMeshSigningIdentity,
	hchacha20,
	importMeshEncryptionPrivateKey,
	importMeshEncryptionPublicKey,
	importMeshSigningPrivateKey,
	importMeshSigningPublicKey,
	MESH_AEAD_ALG,
	MeshCryptoError,
	signMeshBytes,
	unwrapMeshGroupKey,
	verifyMeshBytes,
	wrapMeshGroupKey,
} from '@app/api/federation/mesh/MeshCrypto';
import {describe, expect, it} from 'vitest';

const GROUP_KEY = Buffer.alloc(32, 0x42);
const AAD = 'fluxer-mesh-test-aad';

describe('MeshCrypto signing identity', () => {
	it('derives a stable node id and round-trips signing keys', () => {
		const identity = generateMeshSigningIdentity();
		const exportedPublic = exportMeshSigningPublicKey(identity.publicKey);
		const exportedPrivate = exportMeshSigningPrivateKey(identity.privateKey);

		const publicKey = importMeshSigningPublicKey(exportedPublic);
		const privateKey = importMeshSigningPrivateKey(exportedPrivate);

		expect(deriveMeshNodeId(publicKey)).toBe(identity.nodeId);
		expect(identity.nodeId).toMatch(/^node_[0-9a-f]{32}$/);
		expect(publicKey.type).toBe('public');
		expect(privateKey.type).toBe('private');
	});

	it('signs and verifies bytes with an Ed25519 key', () => {
		const identity = generateMeshSigningIdentity();
		const signature = signMeshBytes(Buffer.from('hola malla'), identity.privateKey);

		expect(signature.startsWith('ed25519:')).toBe(true);
		expect(verifyMeshBytes(Buffer.from('hola malla'), signature, identity.publicKey)).toBe(true);
		expect(verifyMeshBytes(Buffer.from('hola malla!'), signature, identity.publicKey)).toBe(false);
		expect(verifyMeshBytes(Buffer.from('hola malla'), signature, generateMeshSigningIdentity().publicKey)).toBe(false);
	});

	it('rejects non-Ed25519 keys and malformed signatures', () => {
		const x25519 = generateMeshEncryptionIdentity();
		const identity = generateMeshSigningIdentity();

		expect(() => deriveMeshNodeId(x25519.publicKey)).toThrow(MeshCryptoError);
		expect(verifyMeshBytes(Buffer.from('x'), 'not-a-signature', identity.publicKey)).toBe(false);
	});
});

describe('XChaCha20-Poly1305', () => {
	it('matches the HChaCha20 reference vector', () => {
		const key = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
		const nonce = Buffer.from('000000090000004a0000000031415927', 'hex');
		expect(hchacha20(key, nonce).toString('hex')).toBe(
			'82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc',
		);
	});

	it('encrypts and decrypts authenticated data with a 24-byte nonce', () => {
		const nonce = Buffer.alloc(24, 0x07);
		const encrypted = encryptMeshBytes({
			key: GROUP_KEY,
			plaintext: 'mensaje secreto',
			aad: AAD,
			nonce,
		});

		expect(encrypted.nonce).toBe(nonce.toString('base64url'));
		expect(decryptMeshBytes({key: GROUP_KEY, ...encrypted, aad: AAD}).toString('utf8')).toBe('mensaje secreto');
	});

	it('rejects the wrong key, wrong AAD and modified ciphertext', () => {
		const encrypted = encryptMeshBytes({key: GROUP_KEY, plaintext: 'secreto', aad: AAD});
		const wrongKey = Buffer.alloc(32, 0x24);
		const ciphertext = Buffer.from(encrypted.ciphertext, 'base64url');
		ciphertext[0] = (ciphertext[0] ?? 0) ^ 1;

		expect(() => decryptMeshBytes({key: wrongKey, ...encrypted, aad: AAD})).toThrow(MeshCryptoError);
		expect(() => decryptMeshBytes({key: GROUP_KEY, ...encrypted, aad: 'otro-aad'})).toThrow(MeshCryptoError);
		expect(() =>
			decryptMeshBytes({key: GROUP_KEY, nonce: encrypted.nonce, ciphertext: ciphertext.toString('base64url'), aad: AAD}),
		).toThrow(MeshCryptoError);
	});

	it('rejects malformed keys, nonces and ciphertexts', () => {
		expect(() => encryptMeshBytes({key: Buffer.alloc(31), plaintext: 'x'})).toThrow(/32 bytes/);
		expect(() => encryptMeshBytes({key: GROUP_KEY, plaintext: 'x', nonce: Buffer.alloc(12)})).toThrow(/24 bytes/);
		expect(() =>
			decryptMeshBytes({key: GROUP_KEY, nonce: 'AAAA', ciphertext: 'AAAA', aad: AAD}),
		).toThrow(MeshCryptoError);
	});
});

describe('Mesh group keys and envelopes', () => {
	it('derives stable group key ids and generates 32-byte keys', () => {
		const key = generateMeshGroupKey();
		const keyId = deriveMeshGroupKeyId(key);

		expect(key.length).toBe(32);
		expect(keyId).toMatch(/^gk_[0-9a-f]{32}$/);
		expect(deriveMeshGroupKeyId(key)).toBe(keyId);
		expect(deriveMeshGroupKeyId(generateMeshGroupKey())).not.toBe(keyId);
	});

	it('round-trips X25519 encryption keys as base64url', () => {
		const identity = generateMeshEncryptionIdentity();
		const publicKey = importMeshEncryptionPublicKey(exportMeshEncryptionPublicKey(identity.publicKey));
		const privateKey = importMeshEncryptionPrivateKey(exportMeshEncryptionPrivateKey(identity.privateKey));

		expect(exportMeshEncryptionPublicKey(publicKey)).toBe(identity.publicKeyBase64Url);
		expect(exportMeshEncryptionPrivateKey(privateKey)).toBe(identity.privateKeyBase64Url);
		expect(() => importMeshEncryptionPublicKey('AAAA')).toThrow(MeshCryptoError);
	});

	it('wraps a group key for one recipient only', () => {
		const recipient = generateMeshEncryptionIdentity();
		const other = generateMeshEncryptionIdentity();
		const envelope = wrapMeshGroupKey({
			groupKey: GROUP_KEY,
			recipientPublicKey: recipient.publicKey,
			aad: AAD,
		});

		expect(envelope.alg).toBe(MESH_AEAD_ALG);
		expect(unwrapMeshGroupKey({envelope, recipientPrivateKey: recipient.privateKey, aad: AAD})).toEqual(GROUP_KEY);
		expect(() => unwrapMeshGroupKey({envelope, recipientPrivateKey: other.privateKey, aad: AAD})).toThrow(
			MeshCryptoError,
		);
		expect(() => unwrapMeshGroupKey({envelope, recipientPrivateKey: recipient.privateKey, aad: 'otro'})).toThrow(
			MeshCryptoError,
		);
	});

	it('rejects tampered or malformed group key envelopes', () => {
		const recipient = generateMeshEncryptionIdentity();
		const envelope = wrapMeshGroupKey({
			groupKey: GROUP_KEY,
			recipientPublicKey: recipient.publicKey,
			aad: AAD,
		});
		const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
		ciphertext[0] = (ciphertext[0] ?? 0) ^ 1;
		const tampered = {...envelope, ciphertext: ciphertext.toString('base64url')};

		expect(() =>
			unwrapMeshGroupKey({envelope: tampered, recipientPrivateKey: recipient.privateKey, aad: AAD}),
		).toThrow(MeshCryptoError);
		expect(() =>
			unwrapMeshGroupKey({envelope: {alg: MESH_AEAD_ALG}, recipientPrivateKey: recipient.privateKey}),
		).toThrow(MeshCryptoError);
		expect(() =>
			unwrapMeshGroupKey({envelope: {alg: 'unknown'}, recipientPrivateKey: recipient.privateKey}),
		).toThrow(MeshCryptoError);
	});
});
