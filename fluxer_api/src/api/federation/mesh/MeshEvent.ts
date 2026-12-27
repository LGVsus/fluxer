// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomBytes, type KeyObject} from 'node:crypto';
import {canonicalizeJson} from '@app/api/federation/FederationEvent';
import {sha256Tagged} from '@app/api/federation/FederationCrypto';
import {
	decryptMeshBytes,
	deriveMeshGroupKeyId,
	deriveMeshNodeId,
	encryptMeshBytes,
	isValidMeshNodeId,
	MESH_AEAD_ALG,
	MESH_AEAD_NONCE_BYTES,
	MESH_AEAD_TAG_BYTES,
	MeshCryptoError,
	signMeshBytes,
	verifyMeshBytes,
} from './MeshCrypto';

export const MESH_PROTOCOL_VERSION = 1;
export const DEFAULT_MESH_CLOCK_SKEW_MS = 5 * 60 * 1000;

const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SPACE_ID_PATTERN = /^sp_[A-Za-z0-9_-]{16,128}$/;
const GROUP_KEY_ID_PATTERN = /^gk_[A-Za-z0-9_-]{8,64}$/;
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SIGNATURE_PATTERN = /^ed25519:[A-Za-z0-9_-]+={0,2}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

export const MESH_STREAM_MAIN = 'main';
export const MESH_STREAM_ATTACHMENT = 'attachment';
export type MeshStream = typeof MESH_STREAM_MAIN | typeof MESH_STREAM_ATTACHMENT;

export type MeshEventContentType =
	| 'message.create'
	| 'message.edit'
	| 'message.delete'
	| 'attachment.chunk'
	| 'group.invite'
	| 'group.member.add'
	| 'group.member.remove'
	| 'group.key.envelope'
	| 'group.key.rotate'
	| 'group.meta.update'
	| 'user.traffic_visibility';

export type MeshEventContent = {
	type: MeshEventContentType;
} & Record<string, unknown>;

export interface MeshCipherField {
	alg: typeof MESH_AEAD_ALG;
	key_id: string;
	nonce: string;
	ciphertext: string;
}

export interface SignedMeshEvent {
	v: typeof MESH_PROTOCOL_VERSION;
	event_id: string;
	origin: string;
	seq: number;
	space_id: string;
	stream: MeshStream;
	epoch: number;
	occurred_at: string;
	prev_hash: string | null;
	cipher: MeshCipherField;
	signature: string;
}

export interface CreateMeshEventParams {
	eventId: string;
	origin: string;
	seq: number;
	spaceId: string;
	epoch: number;
	occurredAt: Date | string;
	prevHash?: string | null;
	content: MeshEventContent;
	groupKey: Uint8Array;
	nonce?: Uint8Array | string;
	sign: (bytes: Uint8Array) => string;
}

export interface VerifyMeshEventOptions {
	publicKey: KeyObject;
	now?: Date;
	maxClockSkewMs?: number;
	lastSeq?: number | null;
}

export type MeshEventErrorCode =
	| 'invalid_shape'
	| 'unsupported_version'
	| 'invalid_event_id'
	| 'invalid_origin'
	| 'invalid_seq'
	| 'invalid_space_id'
	| 'invalid_stream'
	| 'invalid_epoch'
	| 'invalid_timestamp'
	| 'invalid_prev_hash'
	| 'invalid_cipher'
	| 'invalid_content'
	| 'invalid_signature'
	| 'key_id_mismatch'
	| 'decryption_failed';

export class MeshEventError extends Error {
	readonly code: MeshEventErrorCode;

	constructor(code: MeshEventErrorCode, message: string) {
		super(message);
		this.name = 'MeshEventError';
		this.code = code;
	}
}

export type MeshEventVerificationFailureReason =
	| 'invalid_event'
	| 'origin_mismatch'
	| 'clock_skew'
	| 'replayed_seq'
	| 'invalid_signature';

export type MeshEventVerification =
	| {ok: true; event: SignedMeshEvent}
	| {
			ok: false;
			reason: MeshEventVerificationFailureReason;
			detail?: string;
			driftMs?: number;
			lastSeq?: number;
	  };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function isBase64UrlBytes(value: string, minBytes: number, maxBytes?: number): boolean {
	if (!BASE64URL_PATTERN.test(value)) return false;
	const bytes = Buffer.from(value, 'base64url');
	if (bytes.length < minBytes) return false;
	return maxBytes === undefined || bytes.length <= maxBytes;
}

export function isMeshEventContentType(value: unknown): value is MeshEventContentType {
	return (
		value === 'message.create' ||
		value === 'message.edit' ||
		value === 'message.delete' ||
		value === 'attachment.chunk' ||
		value === 'group.invite' ||
		value === 'group.member.add' ||
		value === 'group.member.remove' ||
		value === 'group.key.envelope' ||
		value === 'group.key.rotate' ||
		value === 'group.meta.update' ||
		value === 'user.traffic_visibility'
	);
}

export function isValidMeshSpaceId(value: string): boolean {
	return SPACE_ID_PATTERN.test(value);
}

export function isMeshStream(value: unknown): value is MeshStream {
	return value === MESH_STREAM_MAIN || value === MESH_STREAM_ATTACHMENT;
}

export function meshStreamForContentType(value: MeshEventContentType): MeshStream {
	return value === 'attachment.chunk' ? MESH_STREAM_ATTACHMENT : MESH_STREAM_MAIN;
}

export function createMeshSpaceId(): string {
	return `sp_${randomBytes(16).toString('base64url')}`;
}

export function createMeshEventId(): string {
	return `01J${randomBytes(12).toString('base64url')}`;
}

function parseCipher(value: unknown): MeshCipherField {
	if (!isPlainRecord(value)) {
		throw new MeshEventError('invalid_cipher', 'cipher must be a JSON object');
	}
	if (value.alg !== MESH_AEAD_ALG) {
		throw new MeshEventError('invalid_cipher', 'cipher.alg must be xchacha20poly1305');
	}
	if (typeof value.key_id !== 'string' || !GROUP_KEY_ID_PATTERN.test(value.key_id)) {
		throw new MeshEventError('invalid_cipher', 'cipher.key_id is invalid');
	}
	if (
		typeof value.nonce !== 'string' ||
		!isBase64UrlBytes(value.nonce, MESH_AEAD_NONCE_BYTES, MESH_AEAD_NONCE_BYTES)
	) {
		throw new MeshEventError('invalid_cipher', 'cipher.nonce must be 24 bytes base64url');
	}
	if (typeof value.ciphertext !== 'string' || !isBase64UrlBytes(value.ciphertext, MESH_AEAD_TAG_BYTES)) {
		throw new MeshEventError('invalid_cipher', 'cipher.ciphertext must contain an AEAD tag');
	}
	return {
		alg: MESH_AEAD_ALG,
		key_id: value.key_id,
		nonce: value.nonce,
		ciphertext: value.ciphertext,
	};
}

export function parseMeshEvent(value: unknown): SignedMeshEvent {
	if (!isPlainRecord(value)) {
		throw new MeshEventError('invalid_shape', 'Mesh event must be a JSON object');
	}
	if (value.v !== MESH_PROTOCOL_VERSION) {
		throw new MeshEventError('unsupported_version', `Unsupported mesh protocol version: ${String(value.v)}`);
	}
	const eventId = value.event_id;
	if (typeof eventId !== 'string' || !EVENT_ID_PATTERN.test(eventId)) {
		throw new MeshEventError('invalid_event_id', 'event_id must be a ULID-like identifier');
	}
	const origin = value.origin;
	if (typeof origin !== 'string' || !isValidMeshNodeId(origin)) {
		throw new MeshEventError('invalid_origin', 'origin must be a valid mesh node id');
	}
	const seq = value.seq;
	if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
		throw new MeshEventError('invalid_seq', 'seq must be a positive safe integer');
	}
	const spaceId = value.space_id;
	if (typeof spaceId !== 'string' || !isValidMeshSpaceId(spaceId)) {
		throw new MeshEventError('invalid_space_id', 'space_id must be a valid mesh space id');
	}
	const stream = value.stream === undefined || value.stream === null ? MESH_STREAM_MAIN : value.stream;
	if (!isMeshStream(stream)) {
		throw new MeshEventError('invalid_stream', 'stream must be main or attachment');
	}
	const epoch = value.epoch;
	if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
		throw new MeshEventError('invalid_epoch', 'epoch must be a non-negative safe integer');
	}
	const occurredAt = value.occurred_at;
	if (typeof occurredAt !== 'string' || !TIMESTAMP_PATTERN.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) {
		throw new MeshEventError('invalid_timestamp', 'occurred_at must be an ISO-8601 UTC timestamp');
	}
	const prevHash = value.prev_hash;
	if (prevHash !== null && prevHash !== undefined && (typeof prevHash !== 'string' || !HASH_PATTERN.test(prevHash))) {
		throw new MeshEventError('invalid_prev_hash', 'prev_hash must be null or a sha256 digest');
	}
	const cipher = parseCipher(value.cipher);
	const signature = value.signature;
	if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) {
		throw new MeshEventError('invalid_signature', 'signature must be an Ed25519 signature');
	}
	return {
		v: MESH_PROTOCOL_VERSION,
		event_id: eventId,
		origin,
		seq,
		space_id: spaceId,
		stream,
		epoch,
		occurred_at: occurredAt,
		prev_hash: typeof prevHash === 'string' ? prevHash : null,
		cipher,
		signature,
	};
}

function toUnsignedMeshEvent(
	event: SignedMeshEvent,
	includeStream = true,
): Omit<SignedMeshEvent, 'signature' | 'stream'> & {stream?: MeshStream} {
	if (!includeStream) {
		const {stream: _stream, signature: _signature, ...legacy} = event;
		return legacy;
	}
	return {
		v: event.v,
		event_id: event.event_id,
		origin: event.origin,
		seq: event.seq,
		space_id: event.space_id,
		stream: event.stream,
		epoch: event.epoch,
		occurred_at: event.occurred_at,
		prev_hash: event.prev_hash,
		cipher: event.cipher,
	};
}

export function meshEventSigningBytes(event: SignedMeshEvent, includeStream = true): Uint8Array {
	return Buffer.from(canonicalizeJson(toUnsignedMeshEvent(event, includeStream)), 'utf8');
}

export function meshEventHash(event: SignedMeshEvent): string {
	return sha256Tagged(canonicalizeJson(event));
}

export function nextMeshPrevHash(previous: SignedMeshEvent | null): string | null {
	return previous ? meshEventHash(previous) : null;
}

export function buildMeshEventAad(params: {
	eventId: string;
	origin: string;
	seq: number;
	spaceId: string;
	epoch: number;
	keyId: string;
	alg?: typeof MESH_AEAD_ALG;
}): string {
	return canonicalizeJson({
		v: MESH_PROTOCOL_VERSION,
		event_id: params.eventId,
		origin: params.origin,
		seq: params.seq,
		space_id: params.spaceId,
		epoch: params.epoch,
		cipher: {
			alg: params.alg ?? MESH_AEAD_ALG,
			key_id: params.keyId,
		},
	});
}

function validateContent(value: unknown): MeshEventContent {
	if (!isPlainRecord(value)) {
		throw new MeshEventError('invalid_content', 'Mesh event content must be a JSON object');
	}
	if (!isMeshEventContentType(value.type)) {
		throw new MeshEventError('invalid_content', `Unsupported mesh event content type: ${String(value.type)}`);
	}
	return value as MeshEventContent;
}

export function createMeshEvent(params: CreateMeshEventParams): SignedMeshEvent {
	const content = validateContent(params.content);
	const occurredAt = params.occurredAt instanceof Date ? params.occurredAt.toISOString() : params.occurredAt;
	const keyId = deriveMeshGroupKeyId(params.groupKey);
	const aad = buildMeshEventAad({
		eventId: params.eventId,
		origin: params.origin,
		seq: params.seq,
		spaceId: params.spaceId,
		epoch: params.epoch,
		keyId,
	});
	let encrypted: {nonce: string; ciphertext: string};
	try {
		encrypted = encryptMeshBytes({
			key: params.groupKey,
			plaintext: canonicalizeJson(content),
			aad,
			nonce: params.nonce,
		});
	} catch (error) {
		if (error instanceof MeshCryptoError) {
			throw new MeshEventError('invalid_cipher', error.message);
		}
		throw error;
	}
	const unsigned = {
		v: MESH_PROTOCOL_VERSION,
		event_id: params.eventId,
		origin: params.origin,
		seq: params.seq,
		space_id: params.spaceId,
		stream: meshStreamForContentType(content.type),
		epoch: params.epoch,
		occurred_at: occurredAt,
		prev_hash: params.prevHash ?? null,
		cipher: {
			alg: MESH_AEAD_ALG,
			key_id: keyId,
			nonce: encrypted.nonce,
			ciphertext: encrypted.ciphertext,
		},
	};
	const unsignedEvent = parseMeshEvent({...unsigned, signature: 'ed25519:AA'});
	const signature = params.sign(meshEventSigningBytes(unsignedEvent));
	return parseMeshEvent({...unsigned, signature});
}

export function verifyMeshEvent(value: unknown, options: VerifyMeshEventOptions): MeshEventVerification {
	let event: SignedMeshEvent;
	try {
		event = parseMeshEvent(value);
	} catch (error) {
		return {
			ok: false,
			reason: 'invalid_event',
			detail: error instanceof Error ? error.message : String(error),
		};
	}
	let expectedOrigin: string;
	try {
		expectedOrigin = deriveMeshNodeId(options.publicKey);
	} catch (error) {
		return {
			ok: false,
			reason: 'invalid_signature',
			detail: error instanceof Error ? error.message : String(error),
		};
	}
	if (event.origin !== expectedOrigin) {
		return {ok: false, reason: 'origin_mismatch'};
	}
	const occurredAtMs = Date.parse(event.occurred_at);
	const nowMs = options.now?.getTime() ?? Date.now();
	const maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_MESH_CLOCK_SKEW_MS;
	const driftMs = Math.abs(nowMs - occurredAtMs);
	if (driftMs > maxClockSkewMs) {
		return {ok: false, reason: 'clock_skew', driftMs};
	}
	if (options.lastSeq !== undefined && options.lastSeq !== null && event.seq <= options.lastSeq) {
		return {ok: false, reason: 'replayed_seq', lastSeq: options.lastSeq};
	}
	const signedBytes = meshEventSigningBytes(event);
	const signed = verifyMeshBytes(signedBytes, event.signature, options.publicKey);
	const legacySigned =
		!signed &&
		event.stream === MESH_STREAM_MAIN &&
		verifyMeshBytes(meshEventSigningBytes(event, false), event.signature, options.publicKey);
	if (!signed && !legacySigned) {
		return {ok: false, reason: 'invalid_signature'};
	}
	return {ok: true, event};
}

export function decryptMeshEventContent(event: SignedMeshEvent, groupKey: Uint8Array): MeshEventContent {
	const parsedEvent = parseMeshEvent(event);
	let keyId: string;
	try {
		keyId = deriveMeshGroupKeyId(groupKey);
	} catch (error) {
		if (error instanceof MeshCryptoError) {
			throw new MeshEventError('invalid_content', error.message);
		}
		throw error;
	}
	if (parsedEvent.cipher.key_id !== keyId) {
		throw new MeshEventError('key_id_mismatch', 'Mesh event was encrypted with a different group key');
	}
	const aad = buildMeshEventAad({
		eventId: parsedEvent.event_id,
		origin: parsedEvent.origin,
		seq: parsedEvent.seq,
		spaceId: parsedEvent.space_id,
		epoch: parsedEvent.epoch,
		keyId,
		alg: parsedEvent.cipher.alg,
	});
	let plaintext: Buffer;
	try {
		plaintext = decryptMeshBytes({
			key: groupKey,
			nonce: parsedEvent.cipher.nonce,
			ciphertext: parsedEvent.cipher.ciphertext,
			aad,
		});
	} catch (error) {
		if (error instanceof MeshCryptoError) {
			throw new MeshEventError('decryption_failed', error.message);
		}
		throw error;
	}
	let content: unknown;
	try {
		content = JSON.parse(plaintext.toString('utf8'));
	} catch {
		throw new MeshEventError('invalid_content', 'Decrypted mesh event content is not valid JSON');
	}
	return validateContent(content);
}

export function signMeshEvent(event: SignedMeshEvent, privateKey: KeyObject): SignedMeshEvent {
	const parsed = parseMeshEvent(event);
	return parseMeshEvent({
		...parsed,
		signature: signMeshBytes(meshEventSigningBytes(parsed), privateKey),
	});
}
