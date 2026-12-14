// SPDX-License-Identifier: AGPL-3.0-or-later

export function stripControlCharacters(value: string): string {
	let result = '';
	for (const character of value) {
		const code = character.codePointAt(0);
		if (code !== undefined && code > 0x1f && code !== 0x7f) {
			result += character;
		}
	}
	return result;
}
