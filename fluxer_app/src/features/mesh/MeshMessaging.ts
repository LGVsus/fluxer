// SPDX-License-Identifier: AGPL-3.0-or-later

import type {Channel} from '@app/features/channel/models/Channel';
import Channels from '@app/features/channel/state/Channels';
import GuildMembers from '@app/features/member/state/GuildMembers';
import {
	buildMeshChatBody,
	channelIdFromMeshSpaceId,
	meshLocalMessageToWireMessage,
	meshSpaceIdForChannel,
} from '@app/features/mesh/MeshChatPayload';
import {type MeshLocalMessage, MeshLocalMessageStore} from '@app/features/mesh/MeshWebStore';
import type {MeshWebRuntime} from '@app/features/mesh/MeshWebRuntime';
import Messages from '@app/features/messaging/state/MessagingMessages';
import SessionManager from '@app/features/platform/state/AuthSession';
import {getProtectedIndexedDB} from '@app/features/platform/state/ProtectedWebStorage';
import {Logger} from '@app/features/platform/utils/AppLogger';
import AdvancedSettings from '@app/features/user/state/AdvancedSettings';
import type {User} from '@app/features/user/models/User';
import Users from '@app/features/user/state/Users';
import {FLUXERBOT_ID} from '@fluxer/constants/src/AppConstants';
import {MAX_MESSAGE_LENGTH_PREMIUM} from '@fluxer/constants/src/LimitConstants';
import type {MessageReference, Message as WireMessage} from '@fluxer/schema/src/domains/message/MessageResponseSchemas';
import type {UserPartial} from '@fluxer/schema/src/domains/user/UserResponseSchemas';

const logger = new Logger('MeshMessaging');

export class MeshMessagingError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'MeshMessagingError';
		this.code = code;
	}
}

let activeRuntime: MeshWebRuntime | null = null;
let unsubscribeMessages: (() => void) | null = null;

function authorFromUser(user: User): UserPartial {
	return {
		id: user.id,
		username: user.username,
		discriminator: user.discriminator,
		global_name: user.globalName,
		avatar: user.avatar,
		avatar_color: user.avatarColor ?? null,
		bot: user.bot,
		system: user.system,
		flags: user.flags,
	};
}

function handleMeshMessage(message: MeshLocalMessage): void {
	const channelId = channelIdFromMeshSpaceId(message.space_id);
	if (channelId === null) return;
	const channel = Channels.getChannel(channelId);
	if (!channel) return;
	const wire = meshLocalMessageToWireMessage(message, {id: channel.id, guildId: channel.guildId});
	if (!wire) return;
	Messages.handleIncomingMessage({channelId: channel.id, message: wire});
}

export function attachMeshMessagingRuntime(runtime: MeshWebRuntime | null): void {
	if (activeRuntime === runtime) return;
	unsubscribeMessages?.();
	unsubscribeMessages = null;
	activeRuntime = runtime;
	if (!runtime) return;
	unsubscribeMessages = runtime.subscribeMessages((event) => {
		if (event.message.sender_node_id === runtime.getSnapshot().nodeId) return;
		handleMeshMessage(event.message);
	});
}

export function isMeshMessagingEnabled(): boolean {
	return AdvancedSettings.meshEnabled;
}

export function isMeshChannelHandled(channel: Channel): boolean {
	return AdvancedSettings.meshEnabled && !channel.isPersonalNotes();
}

function resolveRecipientUserIds(channel: Channel, currentUserId: string): Array<string> {
	const userIds = channel.isPrivate()
		? channel.recipientIds
		: channel.guildId
			? GuildMembers.getMembers(channel.guildId).map((member) => member.user.id)
			: [];
	return [...new Set(userIds)].filter((userId) => userId !== currentUserId && userId !== FLUXERBOT_ID);
}

export async function sendMeshChannelMessage(input: {
	channelId: string;
	messageId: string;
	content: string;
	flags?: number;
	messageReference?: MessageReference;
}): Promise<WireMessage> {
	const runtime = activeRuntime;
	if (!runtime || !AdvancedSettings.meshEnabled) {
		throw new MeshMessagingError('not_active', 'Mesh messaging is not active');
	}
	const snapshot = runtime.getSnapshot();
	if (snapshot.status === 'idle' || snapshot.status === 'registering' || !snapshot.nodeId) {
		throw new MeshMessagingError('not_ready', 'Mesh device is not ready');
	}
	const channel = Channels.getChannel(input.channelId);
	if (!channel) throw new MeshMessagingError('invalid_channel', 'Channel is not available');
	const currentUser = Users.getCurrentUser();
	if (!currentUser) throw new MeshMessagingError('invalid_user', 'Current user is not available');
	if (input.content.trim().length === 0 || input.content.length > MAX_MESSAGE_LENGTH_PREMIUM) {
		throw new MeshMessagingError('invalid_content', 'Mesh message content is invalid');
	}
	const recipientUserIds = resolveRecipientUserIds(channel, currentUser.id);
	if (recipientUserIds.length === 0) {
		throw new MeshMessagingError('no_recipients', 'Channel has no Mesh recipients');
	}
	const spaceId = meshSpaceIdForChannel(channel.id);
	const body = buildMeshChatBody({
		content: input.content,
		author: authorFromUser(currentUser),
		flags: input.flags,
		messageReference: input.messageReference,
	});
	const sent = await runtime.sendMessage({
		spaceId,
		channelId: channel.id,
		recipientUserIds,
		kind: 'message',
		body,
		messageId: input.messageId,
	});
	const now = new Date().toISOString();
	const local: MeshLocalMessage = {
		message_id: sent.messageId,
		sender_node_id: snapshot.nodeId,
		space_id: spaceId,
		kind: 'message',
		body,
		created_at: now,
		expires_at: sent.expiresAt,
		received_at: now,
	};
	const wire = meshLocalMessageToWireMessage(local, {id: channel.id, guildId: channel.guildId});
	if (!wire) throw new MeshMessagingError('invalid_message', 'Could not build the local Mesh message');
	return wire;
}

export async function loadMeshChannelMessages(channelId: string): Promise<Array<WireMessage>> {
	const channel = Channels.getChannel(channelId);
	if (!channel) return [];
	const accountKey = SessionManager.currentAccountKey;
	const factory = getProtectedIndexedDB();
	if (!accountKey || !factory) return [];
	try {
		const store = new MeshLocalMessageStore(factory);
		const messages = await store.listBySpace(accountKey, meshSpaceIdForChannel(channelId));
		const wires: Array<WireMessage> = [];
		for (const message of messages) {
			const wire = meshLocalMessageToWireMessage(message, {id: channel.id, guildId: channel.guildId});
			if (wire) wires.push(wire);
		}
		return wires;
	} catch (error) {
		logger.warn('Failed to load local Mesh messages', {channelId, error});
		return [];
	}
}

export function detachMeshMessagingRuntimeForTests(): void {
	attachMeshMessagingRuntime(null);
}
