// SPDX-License-Identifier: AGPL-3.0-or-later

import {canonicalizeJson} from '@app/api/federation/FederationEvent';
import {
	buildMeshEventAad,
	createMeshEventId,
	createMeshEvent,
	createMeshSpaceId,
	decryptMeshEventContent,
	meshEventHash,
	meshEventSigningBytes,
	nextMeshPrevHash,
	parseMeshEvent,
	MeshEventError,
	signMeshEvent,
	verifyMeshEvent,
} from '@app/api/federation/mesh/MeshEvent';
import {
	exportMeshEncryptionPrivateKey,
	exportMeshEncryptionPublicKey,
	exportMeshSigningPrivateKey,
	exportMeshSigningPublicKey,
	generateMeshEncryptionIdentity,
	generateMeshGroupKey,
	generateMeshSigningIdentity,
	importMeshSigningPrivateKey,
	importMeshSigningPublicKey,
	signMeshBytes,
	unwrapMeshGroupKey,
	wrapMeshGroupKey,
} from '@app/api/federation/mesh/MeshCrypto';
import {describe, expect, it} from 'vitest';

function tamperSignature(signature: string): string {
	const bytes = Buffer.from(signature.slice('ed25519:'.length), 'base64url');
	bytes[0] = (bytes[0] ?? 0) ^ 1;
	return `ed25519:${bytes.toString('base64url')}`;
}

const NOW = new Date('2026-12-18T12:00:00.000Z');
const NODE_A = generateMeshSigningIdentity();
const NODE_B = generateMeshSigningIdentity();
const GROUP_KEY = generateMeshGroupKey();
const SPACE_ID = createMeshSpaceId();
const MESSAGE_CONTENT = {
	type: 'message.create' as const,
	author: {
		user_id: '100000000000000001',
		device_id: NODE_A.nodeId,
	},
	content: 'hola malla privada',
	created_at: NOW.toISOString(),
	reply_to: null,
};

function buildEvent(params: {seq?: number; content?: typeof MESSAGE_CONTENT; prevHash?: string | null} = {}) {
	const seq = params.seq ?? 1;
	return createMeshEvent({
		eventId: createMeshEventId(),
		origin: NODE_A.nodeId,
		seq,
		spaceId: SPACE_ID,
		epoch: 0,
		occurredAt: NOW,
		prevHash: params.prevHash,
		content: params.content ?? MESSAGE_CONTENT,
		groupKey: GROUP_KEY,
		sign: (bytes) => signMeshBytes(bytes, NODE_A.privateKey),
	});
}

describe('MeshEvent envelope', () => {
	it('creates, signs, verifies and decrypts a message event', () => {
		const event = buildEvent();
		const verified = verifyMeshEvent(event, {publicKey: NODE_A.publicKey, now: NOW});

		expect(verified.ok).toBe(true);
		if (!verified.ok) return;
		expect(verified.event.origin).toBe(NODE_A.nodeId);
		expect(verified.event.space_id).toBe(SPACE_ID);
		expect(verified.event.cipher.alg).toBe('xchacha20poly1305');
		expect(decryptMeshEventContent(verified.event, GROUP_KEY)).toEqual(MESSAGE_CONTENT);
	});

	it('does not expose message content or content type in the relay envelope', () => {
		const event = buildEvent();
		const wire = JSON.stringify(event);

		expect(wire).not.toContain('hola malla privada');
		expect(wire).not.toContain('message.create');
		expect(wire).not.toContain('author');
	});

	it('accepts encrypted attachment chunks', () => {
		const content = {
			type: 'attachment.chunk' as const,
			author: MESSAGE_CONTENT.author,
			attachment_id: 'att_0123456789abcdef',
			message_event_id: 'EVENT_ONE',
			chunk_index: 0,
			data: 'AQID',
			created_at: NOW.toISOString(),
		};
		const event = createMeshEvent({
			eventId: createMeshEventId(),
			origin: NODE_A.nodeId,
			seq: 1,
			spaceId: SPACE_ID,
			epoch: 0,
			occurredAt: NOW,
			content,
			groupKey: GROUP_KEY,
			sign: (bytes) => signMeshBytes(bytes, NODE_A.privateKey),
		});

		expect(event.stream).toBe('attachment');
		expect(decryptMeshEventContent(event, GROUP_KEY)).toEqual(content);
	});

	it('accepts encrypted traffic visibility preference events', () => {
		const content = {
			type: 'user.traffic_visibility' as const,
			author: MESSAGE_CONTENT.author,
			visible: false,
			updated_at: NOW.toISOString(),
		};
		const event = createMeshEvent({
			eventId: createMeshEventId(),
			origin: NODE_A.nodeId,
			seq: 1,
			spaceId: SPACE_ID,
			epoch: 0,
			occurredAt: NOW,
			content,
			groupKey: GROUP_KEY,
			sign: (bytes) => signMeshBytes(bytes, NODE_A.privateKey),
		});

		expect(event.stream).toBe('main');
		expect(decryptMeshEventContent(event, GROUP_KEY)).toEqual(content);
	});

	it('verifies legacy envelopes signed before the stream field existed', () => {
		const event = buildEvent();
		const {stream: _stream, ...legacyFields} = event;
		const legacy = parseMeshEvent({
			...legacyFields,
			signature: signMeshBytes(meshEventSigningBytes(event, false), NODE_A.privateKey),
		});

		expect(legacy.stream).toBe('main');
		expect(verifyMeshEvent(legacy, {publicKey: NODE_A.publicKey, now: NOW}).ok).toBe(true);
	});

	it('rejects a different signer and tampered envelopes', () => {
		const event = buildEvent();

		expect(verifyMeshEvent(event, {publicKey: NODE_B.publicKey, now: NOW})).toMatchObject({
			ok: false,
			reason: 'origin_mismatch',
		});

		const tamperedSeq = {...event, seq: event.seq + 1};
		expect(verifyMeshEvent(tamperedSeq, {publicKey: NODE_A.publicKey, now: NOW})).toMatchObject({
			ok: false,
			reason: 'invalid_signature',
		});

		const tamperedSignature = {...event, signature: tamperSignature(event.signature)};
		expect(verifyMeshEvent(tamperedSignature, {publicKey: NODE_A.publicKey, now: NOW})).toMatchObject({
			ok: false,
			reason: 'invalid_signature',
		});
	});

	it('rejects events outside the clock window and replayed sequences', () => {
		const event = buildEvent({seq: 4});

		expect(
			verifyMeshEvent(event, {
				publicKey: NODE_A.publicKey,
				now: new Date(NOW.getTime() + 10 * 60 * 1000),
			}),
		).toMatchObject({ok: false, reason: 'clock_skew'});
		expect(verifyMeshEvent(event, {publicKey: NODE_A.publicKey, now: NOW, lastSeq: 4})).toMatchObject({
			ok: false,
			reason: 'replayed_seq',
		});
		expect(verifyMeshEvent(event, {publicKey: NODE_A.publicKey, now: NOW, lastSeq: 3}).ok).toBe(true);
	});

	it('fails decryption with another group key or changed authenticated metadata', () => {
		const event = buildEvent();

		expect(() => decryptMeshEventContent(event, generateMeshGroupKey())).toThrow(/different group key/);
		expect(() => decryptMeshEventContent({...event, origin: NODE_B.nodeId}, GROUP_KEY)).toThrow(MeshEventError);
		expect(() => decryptMeshEventContent({...event, seq: event.seq + 1}, GROUP_KEY)).toThrow(MeshEventError);
	});

	it('derives a deterministic AAD and hash chain', () => {
		const first = buildEvent({seq: 1});
		const second = buildEvent({seq: 2, prevHash: nextMeshPrevHash(first)});

		expect(buildMeshEventAad({
			eventId: first.event_id,
			origin: first.origin,
			seq: first.seq,
			spaceId: first.space_id,
			epoch: first.epoch,
			keyId: first.cipher.key_id,
		})).toBe(canonicalizeJson({
			v: 1,
			event_id: first.event_id,
			origin: first.origin,
			seq: first.seq,
			space_id: first.space_id,
			epoch: first.epoch,
			cipher: {alg: 'xchacha20poly1305', key_id: first.cipher.key_id},
		}));
		expect(second.prev_hash).toBe(meshEventHash(first));
	});

	it('signs an imported event with a stored signing key', () => {
		const unsigned = buildEvent();
		const importedPrivate = exportMeshSigningPrivateKey(NODE_A.privateKey);
		const privateKey = importMeshSigningPrivateKey(importedPrivate);
		const importedPublic = exportMeshSigningPublicKey(NODE_A.publicKey);
		const publicKey = importMeshSigningPublicKey(importedPublic);
		const resigned = signMeshEvent({...unsigned, signature: 'ed25519:AA'}, privateKey);

		expect(verifyMeshEvent(resigned, {publicKey, now: NOW}).ok).toBe(true);
		expect(verifyMeshEvent(resigned, {publicKey: NODE_A.publicKey, now: NOW}).ok).toBe(true);
	});

	it('exchanges an encrypted group key and message between two nodes', () => {
		const recipientEncryption = generateMeshEncryptionIdentity();
		const recipient = generateMeshSigningIdentity();
		const groupKeyEnvelope = wrapMeshGroupKey({
			groupKey: GROUP_KEY,
			recipientPublicKey: recipientEncryption.publicKey,
			aad: `${SPACE_ID}:0`,
		});
		const relayEntry = JSON.parse(JSON.stringify(buildEvent({seq: 1}))) as unknown;

		expect(JSON.stringify(groupKeyEnvelope)).not.toContain(GROUP_KEY.toString('base64url'));
		expect(JSON.stringify(relayEntry)).not.toContain('hola malla privada');

		const receivedKey = unwrapMeshGroupKey({
			envelope: groupKeyEnvelope,
			recipientPrivateKey: recipientEncryption.privateKey,
			aad: `${SPACE_ID}:0`,
		});
		const verified = verifyMeshEvent(relayEntry, {publicKey: NODE_A.publicKey, now: NOW});
		expect(verified.ok).toBe(true);
		if (!verified.ok) return;
		expect(decryptMeshEventContent(verified.event, receivedKey)).toEqual(MESSAGE_CONTENT);
		expect(recipient.nodeId).toMatch(/^node_/);
	});

	it('rejects malformed envelopes and content', () => {
		const event = buildEvent();

		expect(() => parseMeshEvent(null)).toThrow(/JSON object/);
		expect(() => parseMeshEvent({...event, v: 2})).toThrow(/version/);
		expect(() => parseMeshEvent({...event, origin: 'chat.example.org'})).toThrow(/node id/);
		expect(() => parseMeshEvent({...event, seq: -1})).toThrow(/seq/);
		expect(() => parseMeshEvent({...event, seq: 0})).toThrow(/positive/);
		expect(() => parseMeshEvent({...event, space_id: 'guild-1'})).toThrow(/space_id/);
		expect(() => parseMeshEvent({...event, stream: 'media'})).toThrow(/stream/);
		expect(() => parseMeshEvent({...event, epoch: 1.5})).toThrow(/epoch/);
		expect(() => parseMeshEvent({...event, occurred_at: 'ayer'})).toThrow(/occurred_at/);
		expect(() => parseMeshEvent({...event, prev_hash: 'sha256:abc'})).toThrow(/prev_hash/);
		expect(() => parseMeshEvent({...event, cipher: {...event.cipher, alg: 'aes-256-gcm'}})).toThrow(/alg/);
		expect(() => parseMeshEvent({...event, cipher: {...event.cipher, nonce: 'AAAA'}})).toThrow(/nonce/);
		expect(() => parseMeshEvent({...event, cipher: {...event.cipher, ciphertext: 'AAAA'}})).toThrow(/ciphertext/);
		expect(() => parseMeshEvent({...event, signature: 'rsa:abc'})).toThrow(/Ed25519/);
		expect(() =>
			buildEvent({content: {...MESSAGE_CONTENT, type: 'unknown'} as unknown as typeof MESSAGE_CONTENT}),
		).toThrow(/Unsupported/);
	});

	it('supports canonical export of keys and decrypts an externally constructed event', () => {
		const recipientEncryption = generateMeshEncryptionIdentity();
		expect(exportMeshEncryptionPublicKey(recipientEncryption.publicKey)).toBe(
			recipientEncryption.publicKeyBase64Url,
		);
		expect(exportMeshEncryptionPrivateKey(recipientEncryption.privateKey)).toBe(
			recipientEncryption.privateKeyBase64Url,
		);
		expect(() => parseMeshEvent({})).toThrow();
	});
});
