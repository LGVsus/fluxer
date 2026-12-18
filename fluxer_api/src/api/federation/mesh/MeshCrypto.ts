// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	createCipheriv,
	createDecipheriv,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
	randomBytes,
	type KeyObject,
} from 'node:crypto';
import {
	exportFederationPrivateKey,
	exportFederationPublicKey,
	generateFederationKeyPair,
	importFederationPrivateKey,
	importFederationPublicKey,
	sha256Hex,
	signFederationBytes,
	verifyFederationBytes,
} from '@app/api/federation/FederationCrypto';

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;
const NODE_ID_PATTERN = /^node_[0-9a-f]{32}$/;

export const MESH_NODE_ID_PREFIX = 'node_';
export const MESH_GROUP_KEY_ID_PREFIX = 'gk_';
export const MESH_GROUP_KEY_BYTES = 32;
export const MESH_AEAD_ALG = 'xchacha20poly1305' as const;
export const MESH_AEAD_NONCE_BYTES = 24;
export const MESH_AEAD_TAG_BYTES = 16;

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const GROUP_KEY_WRAP_INFO = Buffer.from('fluxer-mesh-group-key-v1', 'utf8');

export type MeshCryptoErrorCode =
	| 'invalid_key'
	| 'invalid_nonce'
	| 'invalid_ciphertext'
	| 'invalid_base64url'
	| 'decryption_failed';

export class MeshCryptoError extends Error {
	readonly code: MeshCryptoErrorCode;

	constructor(code: MeshCryptoErrorCode, message: string) {
		super(message);
		this.name = 'MeshCryptoError';
		this.code = code;
	}
}

export interface MeshSigningIdentity {
	nodeId: string;
	publicKey: KeyObject;
	privateKey: KeyObject;
}

export interface MeshEncryptionIdentity {
	publicKey: KeyObject;
	privateKey: KeyObject;
	publicKeyBase64Url: string;
	privateKeyBase64Url: string;
}

export interface MeshAeadField {
	nonce: string;
	ciphertext: string;
}

export interface MeshGroupKeyEnvelope {
	alg: typeof MESH_AEAD_ALG;
	ephemeral_public_key: string;
	nonce: string;
	ciphertext: string;
}

function assertKeyType(key: KeyObject, expected: 'ed25519' | 'x25519', kind: 'public' | 'private'): void {
	if (key.type !== kind || key.asymmetricKeyType !== expected) {
		throw new MeshCryptoError('invalid_key', `Mesh key must be an ${expected} ${kind} key`);
	}
}

function toBuffer(value: Uint8Array | string): Buffer {
	return typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
}

function decodeBase64Url(value: string): Buffer | null {
	if (!BASE64URL_PATTERN.test(value)) return null;
	return Buffer.from(value, 'base64url');
}

export function deriveMeshNodeId(publicKey: KeyObject): string {
	assertKeyType(publicKey, 'ed25519', 'public');
	const raw = Buffer.from(exportFederationPublicKey(publicKey).base64Url, 'base64url');
	return `${MESH_NODE_ID_PREFIX}${sha256Hex(raw).slice(0, 32)}`;
}

export function isValidMeshNodeId(value: string): boolean {
	return NODE_ID_PATTERN.test(value);
}

export function generateMeshSigningIdentity(): MeshSigningIdentity {
	const pair = generateFederationKeyPair();
	return {
		nodeId: deriveMeshNodeId(pair.publicKey),
		publicKey: pair.publicKey,
		privateKey: pair.privateKey,
	};
}

export function exportMeshSigningPublicKey(publicKey: KeyObject): string {
	return exportFederationPublicKey(publicKey).base64Url;
}

export function exportMeshSigningPrivateKey(privateKey: KeyObject): string {
	return exportFederationPrivateKey(privateKey).base64Url;
}

export function importMeshSigningPublicKey(value: string): KeyObject {
	return importFederationPublicKey(value);
}

export function importMeshSigningPrivateKey(value: string): KeyObject {
	return importFederationPrivateKey(value);
}

export function signMeshBytes(bytes: Uint8Array, privateKey: KeyObject): string {
	assertKeyType(privateKey, 'ed25519', 'private');
	return signFederationBytes(bytes, privateKey);
}

export function verifyMeshBytes(bytes: Uint8Array, signature: string, publicKey: KeyObject): boolean {
	try {
		assertKeyType(publicKey, 'ed25519', 'public');
		return verifyFederationBytes(bytes, signature, publicKey);
	} catch {
		return false;
	}
}

export function generateMeshEncryptionIdentity(): MeshEncryptionIdentity {
	const {publicKey, privateKey} = generateKeyPairSync('x25519');
	return {
		publicKey,
		privateKey,
		publicKeyBase64Url: exportMeshEncryptionPublicKey(publicKey),
		privateKeyBase64Url: exportMeshEncryptionPrivateKey(privateKey),
	};
}

export function exportMeshEncryptionPublicKey(publicKey: KeyObject): string {
	assertKeyType(publicKey, 'x25519', 'public');
	const jwk = publicKey.export({format: 'jwk'}) as {x?: unknown};
	if (typeof jwk.x !== 'string' || jwk.x.length === 0) {
		throw new MeshCryptoError('invalid_key', 'X25519 public key is missing JWK x');
	}
	return jwk.x;
}

export function exportMeshEncryptionPrivateKey(privateKey: KeyObject): string {
	assertKeyType(privateKey, 'x25519', 'private');
	const jwk = privateKey.export({format: 'jwk'}) as {d?: unknown};
	if (typeof jwk.d !== 'string' || jwk.d.length === 0) {
		throw new MeshCryptoError('invalid_key', 'X25519 private key is missing JWK d');
	}
	return jwk.d;
}

export function importMeshEncryptionPublicKey(value: string): KeyObject {
	const trimmed = value.trim();
	if (trimmed.includes('-----BEGIN')) {
		const key = createPublicKey(trimmed);
		assertKeyType(key, 'x25519', 'public');
		return key;
	}
	const raw = decodeBase64Url(trimmed);
	if (!raw || raw.length !== 32) {
		throw new MeshCryptoError('invalid_base64url', 'X25519 public key must be 32 bytes base64url');
	}
	const key = createPublicKey({
		key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
		format: 'der',
		type: 'spki',
	});
	assertKeyType(key, 'x25519', 'public');
	return key;
}

export function importMeshEncryptionPrivateKey(value: string): KeyObject {
	const trimmed = value.trim();
	if (trimmed.includes('-----BEGIN')) {
		const key = createPrivateKey(trimmed);
		assertKeyType(key, 'x25519', 'private');
		return key;
	}
	const raw = decodeBase64Url(trimmed);
	if (!raw || raw.length !== 32) {
		throw new MeshCryptoError('invalid_base64url', 'X25519 private key must be 32 bytes base64url');
	}
	const key = createPrivateKey({
		key: Buffer.concat([X25519_PKCS8_PREFIX, raw]),
		format: 'der',
		type: 'pkcs8',
	});
	assertKeyType(key, 'x25519', 'private');
	return key;
}

function rotl32(value: number, shift: number): number {
	return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

function add32(left: number, right: number): number {
	return (left + right) >>> 0;
}

function quarterRound(state: Uint32Array, a: number, b: number, c: number, d: number): void {
	state[a] = add32(state[a]!, state[b]!);
	state[d] = rotl32(state[d]! ^ state[a]!, 16);
	state[c] = add32(state[c]!, state[d]!);
	state[b] = rotl32(state[b]! ^ state[c]!, 12);
	state[a] = add32(state[a]!, state[b]!);
	state[d] = rotl32(state[d]! ^ state[a]!, 8);
	state[c] = add32(state[c]!, state[d]!);
	state[b] = rotl32(state[b]! ^ state[c]!, 7);
}

export function hchacha20(key: Uint8Array, nonce16: Uint8Array): Buffer {
	const keyBytes = Buffer.from(key);
	const nonceBytes = Buffer.from(nonce16);
	if (keyBytes.length !== 32) {
		throw new MeshCryptoError('invalid_key', 'HChaCha20 key must be 32 bytes');
	}
	if (nonceBytes.length !== 16) {
		throw new MeshCryptoError('invalid_nonce', 'HChaCha20 nonce must be 16 bytes');
	}
	const state = new Uint32Array(16);
	state[0] = 0x61707865;
	state[1] = 0x3320646e;
	state[2] = 0x79622d32;
	state[3] = 0x6b206574;
	for (let i = 0; i < 8; i++) {
		state[4 + i] = keyBytes.readUInt32LE(i * 4);
	}
	for (let i = 0; i < 4; i++) {
		state[12 + i] = nonceBytes.readUInt32LE(i * 4);
	}
	for (let i = 0; i < 10; i++) {
		quarterRound(state, 0, 4, 8, 12);
		quarterRound(state, 1, 5, 9, 13);
		quarterRound(state, 2, 6, 10, 14);
		quarterRound(state, 3, 7, 11, 15);
		quarterRound(state, 0, 5, 10, 15);
		quarterRound(state, 1, 6, 11, 12);
		quarterRound(state, 2, 7, 8, 13);
		quarterRound(state, 3, 4, 9, 14);
	}
	const out = Buffer.alloc(32);
	for (let i = 0; i < 4; i++) {
		out.writeUInt32LE(state[i]!, i * 4);
	}
	for (let i = 0; i < 4; i++) {
		out.writeUInt32LE(state[12 + i]!, (4 + i) * 4);
	}
	return out;
}

function deriveXChaChaSubkey(key: Buffer, nonce: Buffer): {subkey: Buffer; nonce12: Buffer} {
	const subkey = hchacha20(key, nonce.subarray(0, 16));
	const nonce12 = Buffer.alloc(12);
	nonce.copy(nonce12, 4, 16, 24);
	return {subkey, nonce12};
}

export function encryptMeshBytes(params: {
	key: Uint8Array;
	plaintext: Uint8Array | string;
	aad?: Uint8Array | string;
	nonce?: Uint8Array | string;
}): MeshAeadField {
	const key = Buffer.from(params.key);
	if (key.length !== MESH_GROUP_KEY_BYTES) {
		throw new MeshCryptoError('invalid_key', 'Mesh AEAD key must be 32 bytes');
	}
	let nonce: Buffer;
	if (params.nonce === undefined) {
		nonce = randomBytes(MESH_AEAD_NONCE_BYTES);
	} else if (typeof params.nonce === 'string') {
		const decoded = decodeBase64Url(params.nonce);
		if (!decoded) {
			throw new MeshCryptoError('invalid_nonce', 'Mesh AEAD nonce must be base64url');
		}
		nonce = decoded;
	} else {
		nonce = Buffer.from(params.nonce);
	}
	if (nonce.length !== MESH_AEAD_NONCE_BYTES) {
		throw new MeshCryptoError('invalid_nonce', 'XChaCha20-Poly1305 nonce must be 24 bytes');
	}
	const {subkey, nonce12} = deriveXChaChaSubkey(key, nonce);
	const cipher = createCipheriv('chacha20-poly1305', subkey, nonce12, {authTagLength: MESH_AEAD_TAG_BYTES});
	if (params.aad !== undefined) {
		cipher.setAAD(toBuffer(params.aad));
	}
	const encrypted = Buffer.concat([cipher.update(toBuffer(params.plaintext)), cipher.final()]);
	const tag = cipher.getAuthTag();
	return {
		nonce: nonce.toString('base64url'),
		ciphertext: Buffer.concat([encrypted, tag]).toString('base64url'),
	};
}

export function decryptMeshBytes(params: {
	key: Uint8Array;
	nonce: string | Uint8Array;
	ciphertext: string | Uint8Array;
	aad?: Uint8Array | string;
}): Buffer {
	const key = Buffer.from(params.key);
	if (key.length !== MESH_GROUP_KEY_BYTES) {
		throw new MeshCryptoError('invalid_key', 'Mesh AEAD key must be 32 bytes');
	}
	let nonce: Buffer;
	if (typeof params.nonce === 'string') {
		const decoded = decodeBase64Url(params.nonce);
		if (!decoded) {
			throw new MeshCryptoError('invalid_nonce', 'Mesh AEAD nonce must be base64url');
		}
		nonce = decoded;
	} else {
		nonce = Buffer.from(params.nonce);
	}
	if (nonce.length !== MESH_AEAD_NONCE_BYTES) {
		throw new MeshCryptoError('invalid_nonce', 'XChaCha20-Poly1305 nonce must be 24 bytes');
	}
	let ciphertext: Buffer;
	if (typeof params.ciphertext === 'string') {
		const decoded = decodeBase64Url(params.ciphertext);
		if (!decoded) {
			throw new MeshCryptoError('invalid_ciphertext', 'Mesh AEAD ciphertext must be base64url');
		}
		ciphertext = decoded;
	} else {
		ciphertext = Buffer.from(params.ciphertext);
	}
	if (ciphertext.length < MESH_AEAD_TAG_BYTES) {
		throw new MeshCryptoError('invalid_ciphertext', 'Mesh AEAD ciphertext is too short');
	}
	const encrypted = ciphertext.subarray(0, ciphertext.length - MESH_AEAD_TAG_BYTES);
	const tag = ciphertext.subarray(ciphertext.length - MESH_AEAD_TAG_BYTES);
	const {subkey, nonce12} = deriveXChaChaSubkey(key, nonce);
	try {
		const decipher = createDecipheriv('chacha20-poly1305', subkey, nonce12, {
			authTagLength: MESH_AEAD_TAG_BYTES,
		});
		if (params.aad !== undefined) {
			decipher.setAAD(toBuffer(params.aad));
		}
		decipher.setAuthTag(tag);
		return Buffer.concat([decipher.update(encrypted), decipher.final()]);
	} catch {
		throw new MeshCryptoError('decryption_failed', 'Mesh AEAD authentication failed');
	}
}

export function generateMeshGroupKey(): Buffer {
	return randomBytes(MESH_GROUP_KEY_BYTES);
}

export function deriveMeshGroupKeyId(groupKey: Uint8Array): string {
	const key = Buffer.from(groupKey);
	if (key.length !== MESH_GROUP_KEY_BYTES) {
		throw new MeshCryptoError('invalid_key', 'Mesh group key must be 32 bytes');
	}
	return `${MESH_GROUP_KEY_ID_PREFIX}${sha256Hex(key).slice(0, 32)}`;
}

function assertEncryptionPublicKey(key: KeyObject): KeyObject {
	assertKeyType(key, 'x25519', 'public');
	return key;
}

function assertEncryptionPrivateKey(key: KeyObject): KeyObject {
	assertKeyType(key, 'x25519', 'private');
	return key;
}

function deriveGroupKeyWrapKey(
	sharedSecret: Buffer,
	ephemeralPublicRaw: Buffer,
	recipientPublicRaw: Buffer,
): Buffer {
	const salt = Buffer.concat([ephemeralPublicRaw, recipientPublicRaw]);
	return Buffer.from(hkdfSync('sha256', sharedSecret, salt, GROUP_KEY_WRAP_INFO, MESH_GROUP_KEY_BYTES));
}

export function wrapMeshGroupKey(params: {
	groupKey: Uint8Array;
	recipientPublicKey: KeyObject;
	aad?: Uint8Array | string;
}): MeshGroupKeyEnvelope {
	const groupKey = Buffer.from(params.groupKey);
	if (groupKey.length !== MESH_GROUP_KEY_BYTES) {
		throw new MeshCryptoError('invalid_key', 'Mesh group key must be 32 bytes');
	}
	assertEncryptionPublicKey(params.recipientPublicKey);
	const ephemeral = generateKeyPairSync('x25519');
	const ephemeralPublicRaw = Buffer.from(exportMeshEncryptionPublicKey(ephemeral.publicKey), 'base64url');
	const recipientPublicRaw = Buffer.from(exportMeshEncryptionPublicKey(params.recipientPublicKey), 'base64url');
	const shared = diffieHellman({
		privateKey: ephemeral.privateKey,
		publicKey: params.recipientPublicKey,
	});
	const wrapKey = deriveGroupKeyWrapKey(shared, ephemeralPublicRaw, recipientPublicRaw);
	const encrypted = encryptMeshBytes({
		key: wrapKey,
		plaintext: groupKey,
		aad: params.aad,
	});
	wrapKey.fill(0);
	shared.fill(0);
	return {
		alg: MESH_AEAD_ALG,
		ephemeral_public_key: ephemeralPublicRaw.toString('base64url'),
		nonce: encrypted.nonce,
		ciphertext: encrypted.ciphertext,
	};
}

export function unwrapMeshGroupKey(params: {
	envelope: unknown;
	recipientPrivateKey: KeyObject;
	aad?: Uint8Array | string;
}): Buffer {
	assertEncryptionPrivateKey(params.recipientPrivateKey);
	if (typeof params.envelope !== 'object' || params.envelope === null || Array.isArray(params.envelope)) {
		throw new MeshCryptoError('invalid_ciphertext', 'Group key envelope must be an object');
	}
	const input = params.envelope as Partial<MeshGroupKeyEnvelope>;
	if (input.alg !== MESH_AEAD_ALG) {
		throw new MeshCryptoError('invalid_ciphertext', 'Unsupported group key envelope algorithm');
	}
	if (typeof input.ephemeral_public_key !== 'string' || typeof input.nonce !== 'string') {
		throw new MeshCryptoError('invalid_ciphertext', 'Group key envelope is missing fields');
	}
	if (typeof input.ciphertext !== 'string') {
		throw new MeshCryptoError('invalid_ciphertext', 'Group key envelope is missing ciphertext');
	}
	const ephemeralPublic = importMeshEncryptionPublicKey(input.ephemeral_public_key);
	const ephemeralPublicRaw = Buffer.from(exportMeshEncryptionPublicKey(ephemeralPublic), 'base64url');
	const recipientPublicRaw = Buffer.from(
		exportMeshEncryptionPublicKey(createPublicKey(params.recipientPrivateKey)),
		'base64url',
	);
	const shared = diffieHellman({
		privateKey: params.recipientPrivateKey,
		publicKey: ephemeralPublic,
	});
	const wrapKey = deriveGroupKeyWrapKey(shared, ephemeralPublicRaw, recipientPublicRaw);
	try {
		const groupKey = decryptMeshBytes({
			key: wrapKey,
			nonce: input.nonce,
			ciphertext: input.ciphertext,
			aad: params.aad,
		});
		if (groupKey.length !== MESH_GROUP_KEY_BYTES) {
			throw new MeshCryptoError('invalid_key', 'Unwrapped group key must be 32 bytes');
		}
		return groupKey;
	} finally {
		wrapKey.fill(0);
		shared.fill(0);
	}
}
