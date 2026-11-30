/**
 * Pure validation rules for customer table and boardgame reservations.
 */

const FORTALEZA_OFFSET_MS = 3 * 3_600_000;
const MAX_ADVANCE_DAYS = 30;

export type ReservationInput = {
	date: string;
	startTime: string;
	durationHours: number;
	people: number;
	tableId: string | null;
	boardgameId: string | null;
	notes: string | null;
	startsAt: Date;
	endsAt: Date;
};

function todayInFortaleza(now: Date): string {
	return new Date(now.getTime() - FORTALEZA_OFFSET_MS).toISOString().slice(0, 10);
}

function isValidCalendarDate(ymd: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
	const [y, m, d] = ymd.split('-').map(Number);
	const dt = new Date(Date.UTC(y, m - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Pure validation of reservation form fields against store hours (14:00–22:00 America/Fortaleza). */
export function validateReservationInput(
	raw: unknown,
	now = new Date(),
): { ok: true; data: ReservationInput } | { ok: false; field: string; message: string } {
	const body = (typeof raw === 'object' && raw ? raw : {}) as Record<string, unknown>;
	const date = String(body.date ?? '').trim();
	if (!isValidCalendarDate(date)) {
		return { ok: false, field: 'date', message: 'Escolha uma data válida para a reserva.' };
	}
	const today = todayInFortaleza(now);
	const maxDate = new Date(Date.parse(`${today}T00:00:00Z`) + MAX_ADVANCE_DAYS * 86_400_000).toISOString().slice(0, 10);
	if (date < today || date > maxDate) {
		return { ok: false, field: 'date', message: 'A data precisa ser entre hoje e os próximos 30 dias.' };
	}

	const startTime = String(body.startTime ?? '').trim();
	const timeMatch = /^(\d{2}):(\d{2})$/.exec(startTime);
	if (!timeMatch) {
		return { ok: false, field: 'startTime', message: 'Informe um horário válido (ex.: 18:00).' };
	}
	const hours = Number(timeMatch[1]);
	const minutes = Number(timeMatch[2]);
	if (hours < 14 || hours > 21 || minutes > 59) {
		return { ok: false, field: 'startTime', message: 'Escolha um horário de início entre 14h e 21h.' };
	}

	const durationHours = Number(body.durationHours);
	if (!Number.isInteger(durationHours) || durationHours < 1 || durationHours > 4) {
		return { ok: false, field: 'durationHours', message: 'Escolha uma duração entre 1 e 4 horas.' };
	}
	if (hours * 60 + minutes + durationHours * 60 > 22 * 60) {
		return { ok: false, field: 'durationHours', message: 'A reserva precisa terminar até as 22h, quando a loja fecha.' };
	}

	const startsAt = new Date(`${date}T${startTime}:00-03:00`);
	const endsAt = new Date(startsAt.getTime() + durationHours * 3_600_000);
	if (startsAt.getTime() <= now.getTime()) {
		return { ok: false, field: 'startTime', message: 'Escolha um horário no futuro.' };
	}

	const people = Number(body.people);
	if (!Number.isInteger(people) || people < 1 || people > 12) {
		return { ok: false, field: 'people', message: 'Informe entre 1 e 12 pessoas.' };
	}

	const rawTable = String(body.tableId ?? '').trim();
	const tableId = rawTable ? rawTable.slice(0, 64) : null;
	const rawGame = String(body.boardgameId ?? '').trim();
	const boardgameId = rawGame ? rawGame.slice(0, 64) : null;
	const rawNotes = String(body.notes ?? '').trim().replace(/\s+/g, ' ');
	if (rawNotes.length > 200) {
		return { ok: false, field: 'notes', message: 'A observação pode ter no máximo 200 caracteres.' };
	}

	return {
		ok: true,
		data: {
			date,
			startTime,
			durationHours,
			people,
			tableId,
			boardgameId,
			notes: rawNotes || null,
			startsAt,
			endsAt,
		},
	};
}
