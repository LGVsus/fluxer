// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import {
	buildMeshChatBody,
	channelIdFromMeshSpaceId,
	meshLocalMessageToWireMessage,
	meshSpaceIdForChannel,
	parseMeshChatBody,
} from '@app/features/mesh/MeshChatPayload';
import type {MeshLocalMessage} from '@app/features/mesh/MeshWebStore';
import {MessageStates, MessageTypes} from '@fluxer/constants/src/ChannelConstants';
import type {MessageReference} from '@fluxer/schema/src/domains/message/MessageResponseSchemas';
import type {UserPartial} from '@fluxer/schema/src/domains/user/UserResponseSchemas';

const CHANNEL_ID = '5001';
const AUTHOR: UserPartial = {
	id: '1001',
	username: 'alice',
	discriminator: '0',
	global_name: 'Alice',
	avatar: null,
	avatar_color: null,
	flags: 0,
	bot: false,
	system: false,
};

function localMessage(overrides: Partial<MeshLocalMessage> = {}): MeshLocalMessage {
	return {
		message_id: '9001',
		sender_node_id: 'node_a',
		space_id: meshSpaceIdForChannel(CHANNEL_ID),
		kind: 'message',
		body: buildMeshChatBody({content: 'hello mesh', author: AUTHOR}),
		created_at: '2026-12-27T12:00:00.000Z',
		expires_at: '2026-12-28T12:00:00.000Z',
		received_at: '2026-12-27T12:00:00.000Z',
		...overrides,
	};
}

test('maps channel ids to valid opaque Mesh space ids', () => {
	const spaceId = meshSpaceIdForChannel(CHANNEL_ID);
	assert.match(spaceId, /^sp_[A-Za-z0-9_-]{16,128}$/);
	assert.equal(channelIdFromMeshSpaceId(spaceId), CHANNEL_ID);
	assert.equal(channelIdFromMeshSpaceId(meshSpaceIdForChannel('1480000000000000000')), '1480000000000000000');
	assert.equal(channelIdFromMeshSpaceId('sp_channel_short'), null);
	assert.equal(channelIdFromMeshSpaceId('sp_other_000000000005001'), null);
	assert.throws(() => meshSpaceIdForChannel('not-a-channel'));
});

test('sanitizes author fields and converts a local message to a wire message', () => {
	const unsafeAuthor = {
		...AUTHOR,
		email: 'alice@example.com',
		phone: '+10000000000',
		password_hash: 'secret',
	} as UserPartial;
	const body = buildMeshChatBody({content: 'hello mesh', author: unsafeAuthor});
	const parsed = parseMeshChatBody(body);
	assert.ok(parsed);
	assert.equal(parsed.author.id, AUTHOR.id);
	assert.equal(parsed.author.username, AUTHOR.username);
	assert.equal('email' in parsed.author, false);
	assert.equal('phone' in parsed.author, false);
	assert.equal('password_hash' in parsed.author, false);
	assert.deepEqual(parsed.author, AUTHOR);

	const wire = meshLocalMessageToWireMessage(localMessage(), {id: CHANNEL_ID, guildId: '7001'});
	assert.ok(wire);
	assert.equal(wire.id, '9001');
	assert.equal(wire.channel_id, CHANNEL_ID);
	assert.equal(wire.guild_id, '7001');
	assert.equal(wire.nonce, '9001');
	assert.equal(wire.content, 'hello mesh');
	assert.equal(wire.author.username, 'alice');
	assert.equal(wire.type, MessageTypes.DEFAULT);
	assert.equal(wire.state, MessageStates.SENT);
	assert.equal(wire.timestamp, '2026-12-27T12:00:00.000Z');
	assert.deepEqual(wire.attachments, []);
});

test('keeps only safe reply reference fields and marks reply type', () => {
	const reference: MessageReference = {
		channel_id: CHANNEL_ID,
		message_id: '8001',
		guild_id: '7001',
		type: 0,
		attachment_ids: ['secret-attachment'],
		embed_indices: [0],
	};
	const body = buildMeshChatBody({content: 'replying', author: AUTHOR, messageReference: reference});
	const parsed = parseMeshChatBody(body);
	assert.ok(parsed);
	assert.deepEqual(parsed.message_reference, {
		channel_id: CHANNEL_ID,
		message_id: '8001',
		guild_id: '7001',
		type: 0,
	});
	const wire = meshLocalMessageToWireMessage(localMessage({body}), {id: CHANNEL_ID});
	assert.ok(wire);
	assert.equal(wire.type, MessageTypes.REPLY);
	assert.deepEqual(wire.message_reference, parsed.message_reference);
});

test('rejects malformed, mismatched, empty, and oversized messages', () => {
	assert.equal(parseMeshChatBody({content: 'x', author: {id: '../../', username: 'a'}}), null);
	assert.equal(parseMeshChatBody({content: 'x'.repeat(4001), author: AUTHOR}), null);
	assert.equal(parseMeshChatBody({content: 'x', author: AUTHOR, flags: -1}), null);
	assert.equal(
		meshLocalMessageToWireMessage(localMessage({message_id: 'bad id'}), {id: CHANNEL_ID}),
		null,
	);
	assert.equal(
		meshLocalMessageToWireMessage(localMessage({kind: 'thumbnail'}), {id: CHANNEL_ID}),
		null,
	);
	assert.equal(
		meshLocalMessageToWireMessage(localMessage({space_id: meshSpaceIdForChannel('5002')}), {id: CHANNEL_ID}),
		null,
	);
	assert.equal(
		meshLocalMessageToWireMessage(localMessage({body: buildMeshChatBody({content: '   ', author: AUTHOR})}), {
			id: CHANNEL_ID,
		}),
		null,
	);
	assert.equal(
		meshLocalMessageToWireMessage(localMessage({created_at: 'not-a-date'}), {id: CHANNEL_ID}),
		null,
	);
});
