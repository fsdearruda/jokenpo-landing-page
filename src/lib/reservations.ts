/**
 * Table and boardgame reservations requested from the customer account page and synced to the store PDV.
 */
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { sql } from './db';
import { PdvError } from './pdv/types';
import { validateReservationInput } from './reservation-rules';
import type { Sessao } from './sessao-membro';

export { validateReservationInput, type ReservationInput } from './reservation-rules';

const MAX_ACTIVE_RESERVATIONS = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TableOption = { id: string; name: string; capacity: number };
export type BoardgameOption = {
	id: string;
	name: string;
	category: 'leves' | 'medios' | 'grandes';
	status: 'DISPONIVEL' | 'EM_USO' | 'RESERVADO' | 'MANUTENCAO';
};

export type CustomerReservation = {
	id: string;
	tableName: string | null;
	boardgameName: string | null;
	status: 'PENDENTE' | 'CONFIRMADA' | 'EM_USO' | 'CONCLUIDA' | 'CANCELADA' | 'RECUSADA';
	startsAt: string;
	endsAt: string;
	people: number;
	notes: string | null;
	reason: string | null;
};

/** Tables, visible boardgames with live store status, and whether the synced PDV supports reservations. */
export async function reservationOptions(): Promise<{
	tables: TableOption[];
	boardgames: BoardgameOption[];
	reservationsEnabled: boolean;
}> {
	const db = sql();
	const [tables, boardgames, [sync]] = await Promise.all([
		db<TableOption[]>`SELECT id, name, capacity FROM pdv_table WHERE active ORDER BY name ASC`,
		db<BoardgameOption[]>`
			SELECT id, name, category, status FROM pdv_boardgame
			WHERE visible_on_site ORDER BY sort_order ASC, name ASC`,
		db<{ versao_pdv: number | null }[]>`SELECT versao_pdv FROM pdv_sync WHERE id = 1`,
	]);
	return {
		tables,
		boardgames,
		reservationsEnabled: (sync?.versao_pdv ?? 0) >= 4,
	};
}

/** Recent and upcoming reservations for a verified email session. */
export async function listCustomerReservations(session: Sessao): Promise<CustomerReservation[]> {
	if (session.membroId) return [];
	const rows = await sql()<{
		id: string;
		table_name: string | null;
		boardgame_name: string | null;
		status: CustomerReservation['status'];
		starts_at: Date;
		ends_at: Date;
		people: number;
		notes: string | null;
		reason: string | null;
	}[]>`
		SELECT id, table_name, boardgame_name, status, starts_at, ends_at, people, notes, reason
		FROM site_reservation
		WHERE lower(email) = ${session.email}
		ORDER BY starts_at DESC
		LIMIT 20`;
	return rows.map((r) => ({
		id: r.id,
		tableName: r.table_name,
		boardgameName: r.boardgame_name,
		status: r.status,
		startsAt: r.starts_at.toISOString(),
		endsAt: r.ends_at.toISOString(),
		people: r.people,
		notes: r.notes,
		reason: r.reason,
	}));
}

/** Create a table/boardgame reservation and enqueue `RESERVA_CRIADA` for the store PDV. */
export async function createReservation(session: Sessao, raw: unknown, now = new Date()): Promise<CustomerReservation> {
	if (session.membroId) {
		throw new PdvError('NAO_AUTORIZADO', 'Entre pelo link enviado ao seu e-mail para fazer reservas.', 403);
	}
	const validated = validateReservationInput(raw, now);
	if (!validated.ok) throw new PdvError('DADOS_INVALIDOS', validated.message, 400);
	const input = validated.data;

	const db = sql();
	const [[sync], [activeCount]] = await Promise.all([
		db<{ versao_pdv: number | null }[]>`SELECT versao_pdv FROM pdv_sync WHERE id = 1`,
		db<{ total: number }[]>`
			SELECT count(*)::int AS total FROM site_reservation
			WHERE lower(email) = ${session.email}
				AND status IN ('PENDENTE', 'CONFIRMADA', 'EM_USO')
				AND ends_at > now()`,
	]);
	if ((sync?.versao_pdv ?? 0) < 4) {
		throw new PdvError('STATUS_INVALIDO', 'As reservas pelo site estão temporariamente pausadas. Fale com a loja no WhatsApp.', 503);
	}
	if (activeCount.total >= MAX_ACTIVE_RESERVATIONS) {
		throw new PdvError('STATUS_INVALIDO', 'Você já tem 3 reservas ativas. Cancele uma delas antes de solicitar outra.', 409);
	}

	let tableName: string | null = null;
	if (input.tableId) {
		const [table] = await db<{ id: string; name: string }[]>`
			SELECT id, name FROM pdv_table WHERE id = ${input.tableId} AND active LIMIT 1`;
		if (!table) throw new PdvError('DADOS_INVALIDOS', 'Mesa selecionada não está disponível.', 400);
		tableName = table.name;
	}

	let boardgameName: string | null = null;
	if (input.boardgameId) {
		const [game] = await db<{ id: string; name: string; status: string }[]>`
			SELECT id, name, status FROM pdv_boardgame WHERE id = ${input.boardgameId} AND visible_on_site LIMIT 1`;
		if (!game) throw new PdvError('DADOS_INVALIDOS', 'Boardgame selecionado não está disponível.', 400);
		if (game.status === 'MANUTENCAO') {
			throw new PdvError('STATUS_INVALIDO', 'Este boardgame está em manutenção no momento. Escolha outro jogo.', 409);
		}
		boardgameName = game.name;
	}

	const reservationId = randomUUID();
	const row = await db.begin(async (tx) => {
		const json = (v: unknown) => tx.json(v as postgres.JSONValue) as unknown as string;
		const [ev] = await tx<{ id: string }[]>`
			INSERT INTO pdv_evento (tipo, payload)
			VALUES ('RESERVA_CRIADA', ${json({
				reservationId,
				customerEmail: session.email,
				tableId: input.tableId,
				boardgameId: input.boardgameId,
				startsAt: input.startsAt.toISOString(),
				endsAt: input.endsAt.toISOString(),
				people: input.people,
				notes: input.notes,
			})})
			RETURNING id`;
		const [created] = await tx<{
			id: string; table_name: string | null; boardgame_name: string | null; status: CustomerReservation['status'];
			starts_at: Date; ends_at: Date; people: number; notes: string | null; reason: string | null;
		}[]>`
			INSERT INTO site_reservation (id, email, table_id, table_name, boardgame_id, boardgame_name, status, starts_at, ends_at, people, notes, evento_id)
			VALUES (${reservationId}::uuid, ${session.email}, ${input.tableId}, ${tableName}, ${input.boardgameId}, ${boardgameName}, 'PENDENTE', ${input.startsAt}, ${input.endsAt}, ${input.people}, ${input.notes}, ${ev.id})
			RETURNING id, table_name, boardgame_name, status, starts_at, ends_at, people, notes, reason`;
		return created;
	});

	return {
		id: row.id,
		tableName: row.table_name,
		boardgameName: row.boardgame_name,
		status: row.status,
		startsAt: row.starts_at.toISOString(),
		endsAt: row.ends_at.toISOString(),
		people: row.people,
		notes: row.notes,
		reason: row.reason,
	};
}

/** Cancel a pending or confirmed reservation owned by the signed-in email and notify the PDV. */
export async function cancelReservation(session: Sessao, reservationIdRaw: unknown): Promise<void> {
	if (session.membroId) {
		throw new PdvError('NAO_AUTORIZADO', 'Entre pelo link enviado ao seu e-mail para cancelar reservas.', 403);
	}
	const reservationId = String(reservationIdRaw ?? '').trim();
	if (!UUID_RE.test(reservationId)) {
		throw new PdvError('DADOS_INVALIDOS', 'Reserva inválida.', 400);
	}

	await sql().begin(async (tx) => {
		const json = (v: unknown) => tx.json(v as postgres.JSONValue) as unknown as string;
		const [existing] = await tx<{ id: string; status: string }[]>`
			SELECT id, status FROM site_reservation
			WHERE id = ${reservationId}::uuid AND lower(email) = ${session.email}
			FOR UPDATE`;
		if (!existing) throw new PdvError('PEDIDO_NAO_ENCONTRADO', 'Reserva não encontrada.', 404);
		if (existing.status !== 'PENDENTE' && existing.status !== 'CONFIRMADA') {
			throw new PdvError('STATUS_INVALIDO', 'Só é possível cancelar reservas pendentes ou confirmadas.', 409);
		}
		const reason = 'Cancelada pelo cliente no site';
		await tx`
			UPDATE site_reservation SET status = 'CANCELADA', reason = ${reason}, updated_at = now()
			WHERE id = ${reservationId}::uuid`;
		await tx`
			INSERT INTO pdv_evento (tipo, payload)
			VALUES ('RESERVA_CANCELADA', ${json({ reservationId, reason })})`;
	});
}
