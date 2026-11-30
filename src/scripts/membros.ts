/**
 * /membros in the browser: the page is cached for everyone, so a signed-in member is recognised here. Their plan says so
 * and points to Minha conta; the other plans point to the plan change there. A member waiting for the first payment
 * gets the account link too.
 */
type Session = { membro: { nivel: number; status: 'PENDENTE' | 'ATIVA' | 'CANCELADA' } | null };

const root = document.querySelector<HTMLElement>('.membros');
if (root) {
	fetch('/api/membros/sessao', { headers: { accept: 'application/json' } })
		.then((response) => (response.ok ? (response.json() as Promise<Session>) : null))
		.then((data) => {
			const member = data?.membro;
			if (!member || member.status === 'CANCELADA') return;
			const cards = [...root.querySelectorAll<HTMLElement>('[data-plan-level]')];
			const own = cards.find((card) => Number(card.dataset.planLevel) === member.nivel);
			const banner = root.querySelector<HTMLElement>('[data-role="member-current"]');
			const text = root.querySelector<HTMLElement>('[data-role="member-current-text"]');
			if (banner && text) {
				text.textContent =
					member.status === 'PENDENTE'
						? 'Sua assinatura está aguardando pagamento.'
						: `Você já assina o ${own?.dataset.planName ?? 'seu plano'}.`;
				banner.hidden = false;
				root.querySelector<HTMLElement>('[data-role="member-access"]')?.setAttribute('hidden', '');
			}
			if (member.status !== 'ATIVA') return;
			for (const card of cards) {
				const action = card.querySelector<HTMLAnchorElement>('[data-role="plan-action"]');
				if (!action) continue;
				if (card === own) {
					card.classList.add('is-current');
					action.textContent = 'Seu plano · Ver minha conta';
					action.href = '/membros/conta';
				} else {
					action.textContent = `Mudar para ${card.dataset.planName}`;
					action.href = '/membros/conta#troca-titulo';
				}
			}
		})
		.catch(() => {
			/* stays as for any visitor */
		});
}
