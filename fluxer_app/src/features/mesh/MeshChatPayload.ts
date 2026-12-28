// SPDX-License-Identifier: AGPL-3.0-or-later

import type {MeshLocalMessage} from '@app/features/mesh/MeshWebStore';
import {MessageStates, MessageTypes} from '@fluxer/constants/src/ChannelConstants';
import {MAX_MESSAGE_LENGTH_PREMIUM} from '@fluxer/constants/src/LimitConstants';
import type {MessageReference, Message as WireMessage} from '@fluxer/schema/src/domains/message/MessageResponseSchemas';
import type {UserPartial} from '@fluxer/schema/src/domains/user/UserResponseSchemas';

const SNOWFLAKE_PATTERN = /^[1-9]\d{0,19}$/;
const CHANNEL_SPACE_PREFIX = 'sp_channel_';
const CHANNEL_SPACE_DIGITS = 16;

export interface MeshChatMessageBody {
	content: string;
	author: UserPartial;
	flags: number;
	message_reference?: MessageReference;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSnowflake(value: unknown): value is string {
	return typeof value === 'string' && SNOWFLAKE_PATTERN.test(value);
}

function isNullableString(value: unknown): value is string | null {
	return value === null || typeof value === 'string';
}

function isInt(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value);
}

function parseAuthor(value: unknown): UserPartial | null {
	if (!isRecord(value) || !isSnowflake(value.id)) return null;
	if (typeof value.username !== 'string' || typeof value.discriminator !== 'string') return null;
	if (!isNullableString(value.global_name) || !isNullableString(value.avatar)) return null;
	if (value.avatar_color !== null && !isInt(value.avatar_color)) return null;
	if (!isInt(value.flags) || value.flags < 0) return null;
	if (value.bot !== undefined && typeof value.bot !== 'boolean') return null;
	if (value.system !== undefined && typeof value.system !== 'boolean') return null;
	return {
		id: value.id,
		username: value.username,
		discriminator: value.discriminator,
		global_name: value.global_name,
		avatar: value.avatar,
		avatar_color: value.avatar_color,
		flags: value.flags,
		...(value.bot === undefined ? {} : {bot: value.bot}),
		...(value.system === undefined ? {} : {system: value.system}),
	};
}

function parseMessageReference(value: unknown): MessageReference | null {
	if (!isRecord(value) || !isSnowflake(value.channel_id)) return null;
	if (value.message_id !== undefined && !isSnowflake(value.message_id)) return null;
	if (value.guild_id !== undefined && !isSnowflake(value.guild_id)) return null;
	if (value.type !== undefined && (!isInt(value.type) || value.type < 0)) return null;
	return {
		channel_id: value.channel_id,
		...(value.message_id === undefined ? {} : {message_id: value.message_id}),
		...(value.guild_id === undefined ? {} : {guild_id: value.guild_id}),
		...(value.type === undefined ? {} : {type: value.type}),
	};
}

export function meshSpaceIdForChannel(channelId: string): string {
	if (!isSnowflake(channelId)) throw new Error('Mesh channel id must be a snowflake');
	return `${CHANNEL_SPACE_PREFIX}${channelId.padStart(CHANNEL_SPACE_DIGITS, '0')}`;
}

export function channelIdFromMeshSpaceId(spaceId: string): string | null {
	if (!spaceId.startsWith(CHANNEL_SPACE_PREFIX)) return null;
	const raw = spaceId.slice(CHANNEL_SPACE_PREFIX.length);
	if (!/^\d{16,20}$/.test(raw)) return null;
	const channelId = raw.replace(/^0+/, '');
	return isSnowflake(channelId) ? channelId : null;
}

export function buildMeshChatBody(input: {
	content: string;
	author: UserPartial;
	flags?: number;
	messageReference?: MessageReference;
}): Record<string, unknown> {
	return {
		content: input.content,
		author: parseAuthor(input.author),
		flags: input.flags ?? 0,
		...(input.messageReference === undefined
			? {}
			: {message_reference: parseMessageReference(input.messageReference)}),
	};
}

export function parseMeshChatBody(body: Record<string, unknown>): MeshChatMessageBody | null {
	if (typeof body.content !== 'string' || body.content.length > MAX_MESSAGE_LENGTH_PREMIUM) return null;
	const author = parseAuthor(body.author);
	if (author === null) return null;
	const flags = body.flags === undefined ? 0 : body.flags;
	if (!isInt(flags) || flags < 0) return null;
	if (body.message_reference === undefined) {
		return {content: body.content, author, flags};
	}
	const messageReference = parseMessageReference(body.message_reference);
	if (messageReference === null) return null;
	return {content: body.content, author, flags, message_reference: messageReference};
}

export function meshLocalMessageToWireMessage(
	message: MeshLocalMessage,
	channel: {id: string; guildId?: string},
): WireMessage | null {
	if (message.kind !== 'message' || !isSnowflake(message.message_id)) return null;
	if (channelIdFromMeshSpaceId(message.space_id) !== channel.id) return null;
	const body = parseMeshChatBody(message.body);
	if (body === null || body.content.trim().length === 0) return null;
	const createdAt = new Date(message.created_at);
	if (!Number.isFinite(createdAt.getTime())) return null;
	return {
		id: message.message_id,
		channel_id: channel.id,
		guild_id: channel.guildId,
		author: body.author,
		type: body.message_reference ? MessageTypes.REPLY : MessageTypes.DEFAULT,
		flags: body.flags,
		pinned: false,
		mention_everyone: false,
		tts: false,
		content: body.content,
		timestamp: createdAt.toISOString(),
		edited_timestamp: null,
		mentions: [],
		mention_roles: [],
		mention_channels: [],
		embeds: [],
		attachments: [],
		stickers: [],
		reactions: [],
		...(body.message_reference === undefined ? {} : {message_reference: body.message_reference}),
		nonce: message.message_id,
		state: MessageStates.SENT,
	};
}
