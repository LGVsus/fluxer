// SPDX-License-Identifier: AGPL-3.0-or-later

import type {SearchableSettingDescriptor} from '@app/features/user/components/settings_utils/search_index/SearchIndexTypes';
import {msg} from '@lingui/core/macro';

const UNREAD_BADGE_CUSTOMIZATION_DESCRIPTOR = msg({
	message: 'Unread badge customization',
	comment: 'Settings search entry label for opting into experimental per-community unread badge controls.',
});
const UNREAD_BADGES_DESCRIPTOR = msg({
	message: 'Unread badges',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const COMMUNITY_BADGES_DESCRIPTOR = msg({
	message: 'Community badges',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const CHANNEL_BADGES_DESCRIPTOR = msg({
	message: 'Channel badges',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const EXPERIMENTAL_DESCRIPTOR = msg({
	message: 'Experimental',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const OPT_IN_TO_EXPERIMENTAL_UNREAD_BADGE_CONTROLS_DESCRIPTOR = msg({
	message: 'Opt into experimental per-community and per-channel unread badge controls',
	comment: 'Settings search entry description. One-line summary of what the setting controls.',
});

const EMOJI_AND_STICKER_CLONING_SHORTCUTS_DESCRIPTOR = msg({
	message: 'Emoji and sticker cloning shortcuts',
	comment: 'Settings search entry label for opting into the emoji and sticker cloning shortcuts.',
});
const CLONE_EMOJI_DESCRIPTOR = msg({
	message: 'Clone emoji',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const CLONE_STICKER_DESCRIPTOR = msg({
	message: 'Clone sticker',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const COPY_EMOJI_DESCRIPTOR = msg({
	message: 'Copy emoji',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const COPY_STICKER_DESCRIPTOR = msg({
	message: 'Copy sticker',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const SHOW_A_ONE_CLICK_SHORTCUT_FOR_COPYING_EXPRESSIONS_DESCRIPTOR = msg({
	message: 'Show a one-click shortcut for copying custom emojis and stickers from communities that allow it',
	comment: 'Settings search entry description. One-line summary of what the setting controls.',
});

const HIDE_MESSAGES_FROM_BLOCKED_USERS_DESCRIPTOR = msg({
	message: 'Hide messages from blocked users',
	comment: 'Settings search entry label for opting into hiding messages from blocked users completely.',
});
const BLOCKED_USERS_DESCRIPTOR = msg({
	message: 'Blocked users',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const BLOCKED_MESSAGES_DESCRIPTOR = msg({
	message: 'Blocked messages',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const MESSAGES_FROM_BLOCKED_USERS_DONT_SHOW_DESCRIPTOR = msg({
	message: "Messages from people you've blocked don't show up in channels at all",
	comment: 'Settings search entry description. One-line summary of what the setting controls.',
});

const MESH_NETWORK_DESCRIPTOR = msg({
	message: 'Experimental peer-to-peer mesh',
	comment: 'Settings search entry label for opting this device into the encrypted peer-to-peer mesh.',
});
const MESH_DESCRIPTOR = msg({
	message: 'Mesh',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const P2P_DESCRIPTOR = msg({
	message: 'P2P',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const PEER_TO_PEER_DESCRIPTOR = msg({
	message: 'Peer-to-peer',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const END_TO_END_ENCRYPTION_DESCRIPTOR = msg({
	message: 'End-to-end encryption',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const E2EE_DESCRIPTOR = msg({
	message: 'E2EE',
	comment: 'Settings search synonym. Used to match this term when the user types it in the settings search bar.',
});
const MESH_NETWORK_DESCRIPTION_DESCRIPTOR = msg({
	message:
		'Stores an encrypted device key in this browser for encrypted peer-to-peer messaging. A temporary central queue holds encrypted messages and thumbnails until recipient devices receive them or they expire. Full attachments are transferred peer-to-peer. Other participants and the server cannot scan or moderate mesh contents.',
	comment:
		'Settings search entry description and consent warning for opting into the experimental encrypted peer-to-peer mesh.',
});

export const advancedSettingsIndex: Array<SearchableSettingDescriptor> = [
	{
		id: 'advanced-unread-badge-customization',
		tabType: 'advanced_settings',
		label: UNREAD_BADGE_CUSTOMIZATION_DESCRIPTOR,
		keywords: [
			UNREAD_BADGES_DESCRIPTOR,
			COMMUNITY_BADGES_DESCRIPTOR,
			CHANNEL_BADGES_DESCRIPTOR,
			EXPERIMENTAL_DESCRIPTOR,
		],
		description: OPT_IN_TO_EXPERIMENTAL_UNREAD_BADGE_CONTROLS_DESCRIPTOR,
		audience: 'advanced',
		tags: ['notifications'],
		addedAt: '2026-06-04T00:00:00.000Z',
		badges: ['experimental'],
	},
	{
		id: 'advanced-expression-clone-shortcuts',
		tabType: 'advanced_settings',
		label: EMOJI_AND_STICKER_CLONING_SHORTCUTS_DESCRIPTOR,
		keywords: [
			CLONE_EMOJI_DESCRIPTOR,
			CLONE_STICKER_DESCRIPTOR,
			COPY_EMOJI_DESCRIPTOR,
			COPY_STICKER_DESCRIPTOR,
			EXPERIMENTAL_DESCRIPTOR,
		],
		description: SHOW_A_ONE_CLICK_SHORTCUT_FOR_COPYING_EXPRESSIONS_DESCRIPTOR,
		audience: 'advanced',
		tags: ['chat'],
		addedAt: '2026-09-11T00:00:00.000Z',
		badges: ['experimental'],
	},
	{
		id: 'advanced-hide-blocked-messages',
		tabType: 'advanced_settings',
		label: HIDE_MESSAGES_FROM_BLOCKED_USERS_DESCRIPTOR,
		keywords: [BLOCKED_USERS_DESCRIPTOR, BLOCKED_MESSAGES_DESCRIPTOR, EXPERIMENTAL_DESCRIPTOR],
		description: MESSAGES_FROM_BLOCKED_USERS_DONT_SHOW_DESCRIPTOR,
		audience: 'advanced',
		tags: ['chat'],
		addedAt: '2026-10-24T00:00:00.000Z',
		badges: ['experimental'],
	},
	{
		id: 'advanced-mesh-network',
		tabType: 'advanced_settings',
		label: MESH_NETWORK_DESCRIPTOR,
		keywords: [
			MESH_DESCRIPTOR,
			P2P_DESCRIPTOR,
			PEER_TO_PEER_DESCRIPTOR,
			END_TO_END_ENCRYPTION_DESCRIPTOR,
			E2EE_DESCRIPTOR,
			EXPERIMENTAL_DESCRIPTOR,
		],
		description: MESH_NETWORK_DESCRIPTION_DESCRIPTOR,
		audience: 'advanced',
		tags: ['privacy', 'chat'],
		addedAt: '2026-12-27T00:00:00.000Z',
		badges: ['experimental'],
	},
];
