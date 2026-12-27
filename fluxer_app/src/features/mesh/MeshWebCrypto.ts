// SPDX-License-Identifier: AGPL-3.0-or-later

import {xchacha20poly1305} from '@noble/ciphers/chacha.js';
import {hkdf} from '@noble/hashes/hkdf.js';
import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex} from '@noble/hashes/utils.js';
import {
	base64UrlToBytes,
	bytesToBase64Url,
	canonicalizeJson,
	concatBytes,
	isPlainRecord,
	MeshCodecError,
	randomBytes,
	utf8Bytes,
	utf8String,
} from '@app/features/mesh/MeshCodec';

export const MESH_INBOX_ENVELOPE_VERSION = 1;
export const MESH_INBOX_AEAD_ALG = 'xchacha20poly1305';
export const MESH_INBOX_KEY_BYTES = 32;
export const MESH_INBOX_NONCE_BYTES = 24;
export const MESH_INBOX_MAX_TARGETS = 256;
const NODE_ID_PATTERN = /^node_[0-9a-f]{32}$/;
const GROUP_KEY_WRAP_INFO = utf8Bytes('fluxer-mesh-group-key-v1');
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

export class MeshWebCryptoError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MeshWebCryptoError';
	}
}

export interface MeshWebIdentity {
	nodeId: string;
	signingPublicKey: string;
	signingKeyPair: CryptoKeyPair;
	encryptionPublicKey: string;
	encryptionKeyPair: CryptoKeyPair;
}

export interface MeshTargetDevice {
	nodeId: string;
	encryptionPublicKey: string;
}

export interface MeshSealedPayload {
	message_id: string;
	space_id: string;
	kind: 'message' | 'thumbnail' | 'control' | 'receipt';
	body: Record<string, unknown>;
}

export interface MeshSealedKeyEntry {
	target_node_id: string;
	alg: typeof MESH_INBOX_AEAD_ALG;
	ephemeral_public_key: string;
	nonce: string;
	ciphertext: string;
}

export interface MeshSealedEnvelope {
	v: typeof MESH_INBOX_ENVELOPE_VERSION;
	message_id: string;
	space_id: string;
	sender_node_id: string;
	sender_signing_public_key: string;
	created_at: string;
	expires_at: string;
	target_devices: Array<string>;
	payload: {
		alg: typeof MESH_INBOX_AEAD_ALG;
		nonce: string;
		ciphertext: string;
	};
	keys: Array<MeshSealedKeyEntry>;
	signature: string;
}

export interface OpenMeshEnvelopeResult {
	envelope: MeshSealedEnvelope;
	payload: MeshSealedPayload;
}

function assertBytes(value: string, length: number | undefined, label: string): Uint8Array {
	if (!BASE64URL_PATTERN.test(value)) throw new MeshWebCryptoError(`${label} must be base64url`);
	let bytes: Uint8Array;
	try {
		bytes = base64UrlToBytes(value);
	} catch (error) {
		if (error instanceof MeshCodecError) throw new MeshWebCryptoError(error.message);
		throw error;
	}
	if (length !== undefined && bytes.length !== length) {
		throw new MeshWebCryptoError(`${label} must be ${length} bytes`);
	}
	return bytes;
}

const SEALED_PAYLOAD_KINDS: ReadonlyArray<MeshSealedPayload['kind']> = [
	'message',
	'thumbnail',
	'control',
	'receipt',
];

function isSealedPayloadKind(value: unknown): value is MeshSealedPayload['kind'] {
	return typeof value === 'string' && SEALED_PAYLOAD_KINDS.includes(value as MeshSealedPayload['kind']);
}

async function exportRawPublicKey(key: CryptoKey): Promise<string> {
	const jwk = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey;
	if (typeof jwk.x !== 'string' || !BASE64URL_PATTERN.test(jwk.x)) {
		throw new MeshWebCryptoError('Key does not contain a base64url x coordinate');
	}
	if (base64UrlToBytes(jwk.x).length !== 32) {
		throw new MeshWebCryptoError('Key x coordinate must be 32 bytes');
	}
	return jwk.x;
}

export function deriveNodeIdFromSigningPublicKey(publicKeyBase64Url: string): string {
	const raw = assertBytes(publicKeyBase64Url, 32, 'Ed25519 public key');
	const digest = bytesToHex(sha256(raw));
	return `node_${digest.slice(0, 32)}`;
}

export async function importSigningPublicKey(publicKeyBase64Url: string): Promise<CryptoKey> {
	const raw = assertBytes(publicKeyBase64Url, 32, 'Ed25519 public key');
	return crypto.subtle.importKey(
		'jwk',
		{kty: 'OKP', crv: 'Ed25519', x: bytesToBase64Url(raw)},
		{name: 'Ed25519'},
		true,
		['verify'],
	);
}

async function importEncryptionPublicKey(publicKeyBase64Url: string): Promise<CryptoKey> {
	const raw = assertBytes(publicKeyBase64Url, 32, 'X25519 public key');
	return crypto.subtle.importKey(
		'jwk',
		{kty: 'OKP', crv: 'X25519', x: bytesToBase64Url(raw)},
		{name: 'X25519'},
		true,
		[],
	);
}

export async function generateMeshWebIdentity(): Promise<MeshWebIdentity> {
	const signingKeyPair = (await crypto.subtle.generateKey({name: 'Ed25519'}, false, [
		'sign',
		'verify',
	])) as CryptoKeyPair;
	const encryptionKeyPair = (await crypto.subtle.generateKey({name: 'X25519'}, false, [
		'deriveBits',
	])) as CryptoKeyPair;
	return identityFromKeyPairs(signingKeyPair, encryptionKeyPair);
}

export async function identityFromKeyPairs(
	signingKeyPair: CryptoKeyPair,
	encryptionKeyPair: CryptoKeyPair,
): Promise<MeshWebIdentity> {
	const signingPublicKey = await exportRawPublicKey(signingKeyPair.publicKey);
	const encryptionPublicKey = await exportRawPublicKey(encryptionKeyPair.publicKey);
	return {
		nodeId: deriveNodeIdFromSigningPublicKey(signingPublicKey),
		signingPublicKey,
		signingKeyPair,
		encryptionPublicKey,
		encryptionKeyPair,
	};
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

export async function signMeshBytes(bytes: Uint8Array, privateKey: CryptoKey): Promise<string> {
	const signature = await crypto.subtle.sign({name: 'Ed25519'}, privateKey, toArrayBuffer(bytes));
	return `ed25519:${bytesToBase64Url(new Uint8Array(signature))}`;
}

export async function verifyMeshBytes(
	bytes: Uint8Array,
	signature: string,
	publicKeyBase64Url: string,
): Promise<boolean> {
	try {
		if (!signature.startsWith('ed25519:')) return false;
		const raw = assertBytes(signature.slice('ed25519:'.length), 64, 'Ed25519 signature');
		const publicKey = await importSigningPublicKey(publicKeyBase64Url);
		return await crypto.subtle.verify({name: 'Ed25519'}, publicKey, toArrayBuffer(raw), toArrayBuffer(bytes));
	} catch {
		return false;
	}
}

async function deriveSharedSecret(privateKey: CryptoKey, publicKey: CryptoKey): Promise<Uint8Array> {
	const bits = await crypto.subtle.deriveBits({name: 'X25519', public: publicKey}, privateKey, 256);
	return new Uint8Array(bits);
}

function deriveWrapKey(
	sharedSecret: Uint8Array,
	ephemeralPublicRaw: Uint8Array,
	recipientPublicRaw: Uint8Array,
): Uint8Array {
	return hkdf(
		sha256,
		sharedSecret,
		concatBytes(ephemeralPublicRaw, recipientPublicRaw),
		GROUP_KEY_WRAP_INFO,
		MESH_INBOX_KEY_BYTES,
	);
}

function wrapAad(params: {
	message_id: string;
	space_id: string;
	sender_node_id: string;
	target_node_id: string;
	recipient_public_key: string;
}): string {
	return canonicalizeJson(params);
}

function payloadAad(envelope: Omit<MeshSealedEnvelope, 'payload' | 'keys' | 'signature'>): string {
	return canonicalizeJson({
		v: envelope.v,
		message_id: envelope.message_id,
		space_id: envelope.space_id,
		sender_node_id: envelope.sender_node_id,
		sender_signing_public_key: envelope.sender_signing_public_key,
		created_at: envelope.created_at,
		expires_at: envelope.expires_at,
		target_devices: envelope.target_devices,
	});
}

function unsignedEnvelope(envelope: MeshSealedEnvelope): Omit<MeshSealedEnvelope, 'signature'> {
	return {
		v: envelope.v,
		message_id: envelope.message_id,
		space_id: envelope.space_id,
		sender_node_id: envelope.sender_node_id,
		sender_signing_public_key: envelope.sender_signing_public_key,
		created_at: envelope.created_at,
		expires_at: envelope.expires_at,
		target_devices: envelope.target_devices,
		payload: envelope.payload,
		keys: envelope.keys,
	};
}

async function wrapContentKey(params: {
	contentKey: Uint8Array;
	recipientPublicKey: string;
	aad: string;
}): Promise<{ephemeral_public_key: string; nonce: string; ciphertext: string}> {
	const ephemeral = (await crypto.subtle.generateKey({name: 'X25519'}, false, [
		'deriveBits',
	])) as CryptoKeyPair;
	const ephemeralPublicKey = await exportRawPublicKey(ephemeral.publicKey);
	const ephemeralPublicRaw = assertBytes(ephemeralPublicKey, 32, 'ephemeral X25519 public key');
	const recipientPublicRaw = assertBytes(params.recipientPublicKey, 32, 'recipient X25519 public key');
	const recipientKey = await importEncryptionPublicKey(params.recipientPublicKey);
	const shared = await deriveSharedSecret(ephemeral.privateKey, recipientKey);
	const wrapKey = deriveWrapKey(shared, ephemeralPublicRaw, recipientPublicRaw);
	shared.fill(0);
	const nonce = randomBytes(MESH_INBOX_NONCE_BYTES);
	const ciphertext = xchacha20poly1305(wrapKey, nonce, utf8Bytes(params.aad)).encrypt(params.contentKey);
	wrapKey.fill(0);
	return {
		ephemeral_public_key: ephemeralPublicKey,
		nonce: bytesToBase64Url(nonce),
		ciphertext: bytesToBase64Url(ciphertext),
	};
}

async function unwrapContentKey(params: {
	identity: MeshWebIdentity;
	entry: MeshSealedKeyEntry;
	aad: string;
}): Promise<Uint8Array> {
	const ephemeralPublicRaw = assertBytes(params.entry.ephemeral_public_key, 32, 'ephemeral X25519 public key');
	const recipientPublicRaw = assertBytes(params.identity.encryptionPublicKey, 32, 'recipient X25519 public key');
	const ephemeralKey = await importEncryptionPublicKey(params.entry.ephemeral_public_key);
	const shared = await deriveSharedSecret(params.identity.encryptionKeyPair.privateKey, ephemeralKey);
	const wrapKey = deriveWrapKey(shared, ephemeralPublicRaw, recipientPublicRaw);
	shared.fill(0);
	try {
		const nonce = assertBytes(params.entry.nonce, MESH_INBOX_NONCE_BYTES, 'wrap nonce');
		const ciphertext = assertBytes(params.entry.ciphertext, undefined, 'wrapped key ciphertext');
		return xchacha20poly1305(wrapKey, nonce, utf8Bytes(params.aad)).decrypt(ciphertext);
	} catch (error) {
		if (error instanceof MeshWebCryptoError) throw error;
		throw new MeshWebCryptoError('Could not unwrap the content key');
	} finally {
		wrapKey.fill(0);
	}
}

export async function sealMeshEnvelope(params: {
	identity: MeshWebIdentity;
	messageId: string;
	spaceId: string;
	targets: Array<MeshTargetDevice>;
	payload: MeshSealedPayload;
	createdAt?: Date;
	expiresAt?: Date;
}): Promise<{envelope: MeshSealedEnvelope; serialized: string}> {
	if (params.targets.length === 0 || params.targets.length > MESH_INBOX_MAX_TARGETS) {
		throw new MeshWebCryptoError('Invalid target device count');
	}
	const targetIds = params.targets.map((target) => target.nodeId).sort();
	if (new Set(targetIds).size !== targetIds.length) throw new MeshWebCryptoError('Duplicate target device');
	for (const target of params.targets) {
		if (!NODE_ID_PATTERN.test(target.nodeId)) throw new MeshWebCryptoError('Invalid target node id');
		assertBytes(target.encryptionPublicKey, 32, 'target X25519 public key');
	}
	if (params.payload.message_id !== params.messageId || params.payload.space_id !== params.spaceId) {
		throw new MeshWebCryptoError('Payload metadata does not match envelope metadata');
	}
	const createdAt = (params.createdAt ?? new Date()).toISOString();
	const expiresAt = (params.expiresAt ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)).toISOString();
	const base: Omit<MeshSealedEnvelope, 'payload' | 'keys' | 'signature'> = {
		v: MESH_INBOX_ENVELOPE_VERSION,
		message_id: params.messageId,
		space_id: params.spaceId,
		sender_node_id: params.identity.nodeId,
		sender_signing_public_key: params.identity.signingPublicKey,
		created_at: createdAt,
		expires_at: expiresAt,
		target_devices: targetIds,
	};
	const contentKey = randomBytes(MESH_INBOX_KEY_BYTES);
	const payloadNonce = randomBytes(MESH_INBOX_NONCE_BYTES);
	const payloadCiphertext = xchacha20poly1305(
		contentKey,
		payloadNonce,
		utf8Bytes(payloadAad(base)),
	).encrypt(utf8Bytes(canonicalizeJson(params.payload)));
	const keyEntries: Array<MeshSealedKeyEntry> = [];
	for (const target of params.targets.slice().sort((a, b) => a.nodeId.localeCompare(b.nodeId))) {
		const wrapped = await wrapContentKey({
			contentKey,
			recipientPublicKey: target.encryptionPublicKey,
			aad: wrapAad({
				message_id: params.messageId,
				space_id: params.spaceId,
				sender_node_id: params.identity.nodeId,
				target_node_id: target.nodeId,
				recipient_public_key: target.encryptionPublicKey,
			}),
		});
		keyEntries.push({target_node_id: target.nodeId, alg: MESH_INBOX_AEAD_ALG, ...wrapped});
	}
	contentKey.fill(0);
	const unsigned: Omit<MeshSealedEnvelope, 'signature'> = {
		...base,
		payload: {
			alg: MESH_INBOX_AEAD_ALG,
			nonce: bytesToBase64Url(payloadNonce),
			ciphertext: bytesToBase64Url(payloadCiphertext),
		},
		keys: keyEntries,
	};
	const signature = await signMeshBytes(
		utf8Bytes(canonicalizeJson(unsigned)),
		params.identity.signingKeyPair.privateKey,
	);
	const envelope: MeshSealedEnvelope = {...unsigned, signature};
	return {envelope, serialized: canonicalizeJson(envelope)};
}

function parseEnvelope(value: unknown): MeshSealedEnvelope {
	if (!isPlainRecord(value)) throw new MeshWebCryptoError('Envelope must be a JSON object');
	if (value.v !== MESH_INBOX_ENVELOPE_VERSION) throw new MeshWebCryptoError('Unsupported envelope version');
	const messageId = value.message_id;
	const spaceId = value.space_id;
	const senderNodeId = value.sender_node_id;
	const senderSigningPublicKey = value.sender_signing_public_key;
	if (typeof messageId !== 'string' || messageId.length === 0) {
		throw new MeshWebCryptoError('Envelope message id is invalid');
	}
	if (typeof spaceId !== 'string' || spaceId.length === 0) {
		throw new MeshWebCryptoError('Envelope space id is invalid');
	}
	if (typeof senderNodeId !== 'string' || !NODE_ID_PATTERN.test(senderNodeId)) {
		throw new MeshWebCryptoError('Envelope sender node id is invalid');
	}
	if (typeof senderSigningPublicKey !== 'string' || senderSigningPublicKey.length === 0) {
		throw new MeshWebCryptoError('Envelope sender signing key is invalid');
	}
	if (typeof value.created_at !== 'string' || typeof value.expires_at !== 'string') {
		throw new MeshWebCryptoError('Envelope timestamps are invalid');
	}
	if (!Array.isArray(value.target_devices)) throw new MeshWebCryptoError('Envelope target list is invalid');
	const targets: Array<string> = [];
	for (const target of value.target_devices) {
		if (typeof target !== 'string' || !NODE_ID_PATTERN.test(target)) {
			throw new MeshWebCryptoError('Envelope target list is invalid');
		}
		targets.push(target);
	}
	if (targets.length === 0 || targets.length > MESH_INBOX_MAX_TARGETS || new Set(targets).size !== targets.length) {
		throw new MeshWebCryptoError('Envelope target list is invalid');
	}
	if (!isPlainRecord(value.payload)) throw new MeshWebCryptoError('Envelope payload is invalid');
	const payload = value.payload;
	if (
		payload.alg !== MESH_INBOX_AEAD_ALG ||
		typeof payload.nonce !== 'string' ||
		typeof payload.ciphertext !== 'string'
	) {
		throw new MeshWebCryptoError('Envelope payload cipher is invalid');
	}
	if (!Array.isArray(value.keys)) throw new MeshWebCryptoError('Envelope keys are invalid');
	const keys: Array<MeshSealedKeyEntry> = [];
	for (const entry of value.keys) {
		if (!isPlainRecord(entry)) throw new MeshWebCryptoError('Envelope key entry is invalid');
		if (
			typeof entry.target_node_id !== 'string' ||
			!NODE_ID_PATTERN.test(entry.target_node_id) ||
			entry.alg !== MESH_INBOX_AEAD_ALG ||
			typeof entry.ephemeral_public_key !== 'string' ||
			typeof entry.nonce !== 'string' ||
			typeof entry.ciphertext !== 'string'
		) {
			throw new MeshWebCryptoError('Envelope key entry is invalid');
		}
		keys.push({
			target_node_id: entry.target_node_id,
			alg: entry.alg,
			ephemeral_public_key: entry.ephemeral_public_key,
			nonce: entry.nonce,
			ciphertext: entry.ciphertext,
		});
	}
	if (typeof value.signature !== 'string') throw new MeshWebCryptoError('Envelope signature is missing');
	return {
		v: MESH_INBOX_ENVELOPE_VERSION,
		message_id: messageId,
		space_id: spaceId,
		sender_node_id: senderNodeId,
		sender_signing_public_key: senderSigningPublicKey,
		created_at: value.created_at,
		expires_at: value.expires_at,
		target_devices: targets,
		payload: {
			alg: MESH_INBOX_AEAD_ALG,
			nonce: payload.nonce,
			ciphertext: payload.ciphertext,
		},
		keys,
		signature: value.signature,
	};
}

export async function openMeshEnvelope(
	serialized: string,
	identity: MeshWebIdentity,
	options: {now?: Date; checkExpiry?: boolean} = {},
): Promise<OpenMeshEnvelopeResult> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(serialized) as unknown;
	} catch {
		throw new MeshWebCryptoError('Envelope is not valid JSON');
	}
	const envelope = parseEnvelope(parsed);
	const expectedSender = deriveNodeIdFromSigningPublicKey(envelope.sender_signing_public_key);
	if (expectedSender !== envelope.sender_node_id) {
		throw new MeshWebCryptoError('Envelope sender node id does not match its signing key');
	}
	const unsigned = unsignedEnvelope(envelope);
	const validSignature = await verifyMeshBytes(
		utf8Bytes(canonicalizeJson(unsigned)),
		envelope.signature,
		envelope.sender_signing_public_key,
	);
	if (!validSignature) throw new MeshWebCryptoError('Envelope signature is invalid');
	if (options.checkExpiry !== false) {
		const now = (options.now ?? new Date()).getTime();
		const expiresAt = Date.parse(envelope.expires_at);
		if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new MeshWebCryptoError('Envelope has expired');
	}
	if (!envelope.target_devices.includes(identity.nodeId)) {
		throw new MeshWebCryptoError('Envelope is not addressed to this device');
	}
	const keyEntry = envelope.keys.find((entry) => entry.target_node_id === identity.nodeId);
	if (!keyEntry) throw new MeshWebCryptoError('Envelope has no key for this device');
	const contentKey = await unwrapContentKey({
		identity,
		entry: keyEntry,
		aad: wrapAad({
			message_id: envelope.message_id,
			space_id: envelope.space_id,
			sender_node_id: envelope.sender_node_id,
			target_node_id: identity.nodeId,
			recipient_public_key: identity.encryptionPublicKey,
		}),
	});
	try {
		const nonce = assertBytes(envelope.payload.nonce, MESH_INBOX_NONCE_BYTES, 'payload nonce');
		const ciphertext = assertBytes(envelope.payload.ciphertext, undefined, 'payload ciphertext');
		const plaintext = xchacha20poly1305(
			contentKey,
			nonce,
			utf8Bytes(payloadAad(unsignedEnvelope(envelope))),
		).decrypt(ciphertext);
		let payload: unknown;
		try {
			payload = JSON.parse(utf8String(plaintext)) as unknown;
		} catch {
			throw new MeshWebCryptoError('Decrypted payload is not valid JSON');
		}
		if (
			!isPlainRecord(payload) ||
			payload.message_id !== envelope.message_id ||
			payload.space_id !== envelope.space_id ||
			!isSealedPayloadKind(payload.kind) ||
			!isPlainRecord(payload.body)
		) {
			throw new MeshWebCryptoError('Decrypted payload metadata is invalid');
		}
		return {
			envelope,
			payload: {
				message_id: payload.message_id as string,
				space_id: payload.space_id as string,
				kind: payload.kind,
				body: payload.body,
			},
		};
	} catch (error) {
		if (error instanceof MeshWebCryptoError) throw error;
		throw new MeshWebCryptoError('Could not decrypt envelope payload');
	} finally {
		contentKey.fill(0);
	}
}

export async function buildRelaySigningBytes(params: {
	method: string;
	path: string;
	timestamp: string;
	body: string;
}): Promise<Uint8Array> {
	const bodyHash = bytesToHex(sha256(utf8Bytes(params.body)));
	return utf8Bytes(`${params.method.toUpperCase()}\n${params.path}\n${params.timestamp}\n${bodyHash}`);
}

export const MESH_DEVICE_REGISTRATION_CONTEXT = 'fluxer-mesh-device-registration-v1';

export function buildMeshDeviceRegistrationSigningBytes(params: {
	userId: string;
	timestamp: string;
	nodeId: string;
	signingPublicKey: string;
	encryptionPublicKey: string;
}): Uint8Array {
	return utf8Bytes(
		[
			MESH_DEVICE_REGISTRATION_CONTEXT,
			params.userId,
			params.timestamp,
			params.nodeId,
			params.signingPublicKey,
			params.encryptionPublicKey,
		].join('\n'),
	);
}
