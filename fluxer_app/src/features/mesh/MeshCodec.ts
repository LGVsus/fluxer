// SPDX-License-Identifier: AGPL-3.0-or-later

export class MeshCodecError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MeshCodecError';
	}
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

export function utf8Bytes(value: string): Uint8Array {
	return encoder.encode(value);
}

export function utf8String(bytes: Uint8Array): string {
	return decoder.decode(bytes);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (let index = 0; index < bytes.length; index += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(value: string): Uint8Array {
	if (!BASE64URL_PATTERN.test(value)) {
		throw new MeshCodecError('Value is not valid base64url');
	}
	const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
	const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

export function concatBytes(...chunks: Array<Uint8Array>): Uint8Array {
	const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
	const output = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.length;
	}
	return output;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function canonicalizeValue(value: unknown, path: string): string {
	if (value === null) return 'null';
	switch (typeof value) {
		case 'boolean':
			return value ? 'true' : 'false';
		case 'number':
			if (!Number.isFinite(value)) throw new MeshCodecError(`Non-finite number at ${path}`);
			return JSON.stringify(value);
		case 'string':
			return JSON.stringify(value);
		case 'object': {
			if (Array.isArray(value)) {
				return `[${value.map((entry, index) => canonicalizeValue(entry, `${path}[${index}]`)).join(',')}]`;
			}
			if (!isPlainRecord(value)) throw new MeshCodecError(`Non-JSON object at ${path}`);
			const members = Object.keys(value)
				.sort()
				.map((key) => {
					const entry = value[key];
					if (entry === undefined) throw new MeshCodecError(`undefined value at ${path}.${key}`);
					return `${JSON.stringify(key)}:${canonicalizeValue(entry, `${path}.${key}`)}`;
				});
			return `{${members.join(',')}}`;
		}
		default:
			throw new MeshCodecError(`Unsupported JSON value at ${path}`);
	}
}

export function canonicalizeJson(value: unknown): string {
	return canonicalizeValue(value, '$');
}

export function randomBytes(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	crypto.getRandomValues(bytes);
	return bytes;
}
