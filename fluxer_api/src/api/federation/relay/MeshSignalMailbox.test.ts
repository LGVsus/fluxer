// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {MeshSignalMailbox} from '@app/api/federation/relay/MeshSignalMailbox';

function clock(start = 1_000_000) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe('MeshSignalMailbox', () => {
	it('delivers signals once, oldest first, and removes them', () => {
		const time = clock();
		const mailbox = new MeshSignalMailbox({now: time.now});
		mailbox.enqueue('a', 'b', '{"n":1}');
		mailbox.enqueue('a', 'b', '{"n":2}');
		const first = mailbox.take('b');
		expect(first.map((signal) => signal.payload)).toEqual(['{"n":1}', '{"n":2}']);
		expect(first.every((signal) => signal.from === 'a')).toBe(true);
		expect(mailbox.take('b')).toEqual([]);
	});

	it('keeps mailboxes separate per recipient', () => {
		const mailbox = new MeshSignalMailbox();
		mailbox.enqueue('a', 'b', 'for-b');
		mailbox.enqueue('a', 'c', 'for-c');
		expect(mailbox.take('c').map((signal) => signal.payload)).toEqual(['for-c']);
		expect(mailbox.take('b').map((signal) => signal.payload)).toEqual(['for-b']);
	});

	it('honors the poll limit and keeps the rest', () => {
		const mailbox = new MeshSignalMailbox();
		for (let i = 0; i < 5; i += 1) mailbox.enqueue('a', 'b', String(i));
		expect(mailbox.take('b', 2).map((signal) => signal.payload)).toEqual(['0', '1']);
		expect(mailbox.pending('b')).toBe(3);
	});

	it('drops signals after the TTL', () => {
		const time = clock();
		const mailbox = new MeshSignalMailbox({now: time.now, ttlMs: 1_000});
		mailbox.enqueue('a', 'b', 'old');
		time.advance(1_001);
		expect(mailbox.pending('b')).toBe(0);
		expect(mailbox.take('b')).toEqual([]);
		mailbox.enqueue('a', 'b', 'x');
		time.advance(2_000);
		expect(mailbox.purgeExpired()).toBe(1);
	});

	it('rejects oversized payloads', () => {
		const mailbox = new MeshSignalMailbox({maxPayloadBytes: 10});
		expect(mailbox.enqueue('a', 'b', 'x'.repeat(11))).toEqual({ok: false, reason: 'payload_too_large'});
		expect(mailbox.enqueue('a', 'b', 'x'.repeat(10)).ok).toBe(true);
	});

	it('limits pending signals per sender and per mailbox', () => {
		const mailbox = new MeshSignalMailbox({maxPerNode: 3, maxPerSender: 2});
		expect(mailbox.enqueue('a', 'b', '1').ok).toBe(true);
		expect(mailbox.enqueue('a', 'b', '2').ok).toBe(true);
		expect(mailbox.enqueue('a', 'b', '3')).toEqual({ok: false, reason: 'sender_limit'});
		expect(mailbox.enqueue('c', 'b', '4').ok).toBe(true);
		expect(mailbox.enqueue('d', 'b', '5')).toEqual({ok: false, reason: 'mailbox_full'});
		mailbox.take('b');
		expect(mailbox.enqueue('a', 'b', '6').ok).toBe(true);
	});

	it('wakes a waiting poller when a signal arrives', async () => {
		const mailbox = new MeshSignalMailbox();
		const waiting = mailbox.wait('b', 5_000);
		mailbox.enqueue('a', 'b', 'hello');
		await waiting;
		expect(mailbox.take('b').map((signal) => signal.payload)).toEqual(['hello']);
	});

	it('resolves a wait after the timeout and immediately when signals are pending', async () => {
		const mailbox = new MeshSignalMailbox();
		const started = Date.now();
		await mailbox.wait('b', 30);
		expect(Date.now() - started).toBeGreaterThanOrEqual(20);
		mailbox.enqueue('a', 'b', 'x');
		const immediate = Date.now();
		await mailbox.wait('b', 5_000);
		expect(Date.now() - immediate).toBeLessThan(1_000);
	});

	it('assigns unique ids', () => {
		const mailbox = new MeshSignalMailbox();
		mailbox.enqueue('a', 'b', '1');
		mailbox.enqueue('c', 'b', '2');
		const ids = mailbox.take('b').map((signal) => signal.id);
		expect(new Set(ids).size).toBe(2);
	});
});
