type Session = {
	cliente: {
		firstName: string;
		email: string;
		maskedEmail: string;
		contato: { nome: string; telefone: string } | null;
	} | null;
	membro: { nivel: number; status: 'PENDENTE' | 'ATIVA' | 'CANCELADA' } | null;
};

let session: Promise<Session | null> | undefined;

/** Share the verified session across consumers for the lifetime of this page. */
export function currentSession() {
	return (session ??= fetch('/api/membros/sessao', { headers: { accept: 'application/json' } })
		.then((response) => (response.ok ? (response.json() as Promise<Session>) : null))
		.catch(() => null));
}
