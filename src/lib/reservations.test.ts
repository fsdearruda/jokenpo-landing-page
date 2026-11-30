import { describe, expect, it } from 'vitest';
import { validateReservationInput } from './reservation-rules';

describe('reservation validation', () => {
	const now = new Date('2026-11-29T15:00:00-03:00'); // 15:00 in America/Fortaleza

	it('accepts valid future store hours and optional fields', () => {
		const res = validateReservationInput(
			{
				date: '2026-11-30',
				startTime: '18:00',
				durationHours: 3,
				people: 4,
				tableId: 'mesa-1',
				boardgameId: 'bg-catan',
				notes: 'Mesa perto da entrada',
			},
			now,
		);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data.startsAt.toISOString()).toBe('2026-11-30T21:00:00.000Z');
			expect(res.data.endsAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
			expect(res.data.people).toBe(4);
		}
	});

	it('rejects start times outside 14:00-21:00 and durations ending past 22:00 closing', () => {
		expect(validateReservationInput({ date: '2026-11-30', startTime: '13:30', durationHours: 2, people: 2 }, now)).toMatchObject({
			ok: false,
			field: 'startTime',
		});
		expect(validateReservationInput({ date: '2026-11-30', startTime: '20:00', durationHours: 3, people: 2 }, now)).toMatchObject({
			ok: false,
			field: 'durationHours',
		});
	});

	it('rejects past slots, dates over 30 days ahead, and invalid calendar dates', () => {
		expect(validateReservationInput({ date: '2026-11-29', startTime: '14:00', durationHours: 2, people: 2 }, now)).toMatchObject({
			ok: false,
			field: 'startTime',
		});
		expect(validateReservationInput({ date: '2027-01-10', startTime: '18:00', durationHours: 2, people: 2 }, now)).toMatchObject({
			ok: false,
			field: 'date',
		});
		expect(validateReservationInput({ date: '2026-02-31', startTime: '18:00', durationHours: 2, people: 2 }, now)).toMatchObject({
			ok: false,
			field: 'date',
		});
	});

	it('rejects out-of-range people counts and overly long notes', () => {
		expect(validateReservationInput({ date: '2026-11-30', startTime: '18:00', durationHours: 2, people: 0 }, now)).toMatchObject({
			ok: false,
			field: 'people',
		});
		expect(
			validateReservationInput({ date: '2026-11-30', startTime: '18:00', durationHours: 2, people: 2, notes: 'a'.repeat(201) }, now),
		).toMatchObject({
			ok: false,
			field: 'notes',
		});
	});
});
