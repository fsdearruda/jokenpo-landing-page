import { getSecret } from 'astro:env/server';

/** Para onde vão os avisos do site (sincronização com a loja, pagamentos). Membros recebem no e-mail deles. */
export const EMAIL_ALERTAS = 'contato@jokenpo.cards';

/**
 * Envia e-mail pelo Resend (integração da Vercel: `RESEND_API_KEY` e `RESEND_EMAIL_DOMAIN`).
 * O domínio precisa estar verificado no Resend (registros DNS) para entregar.
 */
export async function enviarEmail({ assunto, texto, para = EMAIL_ALERTAS, de = 'Site Jokenpo', responderPara }: {
	assunto: string;
	texto: string;
	para?: string;
	/** Nome do remetente (o endereço é sempre do domínio verificado no Resend). */
	de?: string;
	responderPara?: string;
}) {
	// Local sandbox only (`pnpm sandbox`): print the e-mail instead of sending it (stripped from the build)
	if (import.meta.env.DEV && process.env.SANDBOX_MAIL === '1') {
		console.log(`[sandbox mail] to ${para} | ${assunto}\n${texto}\n`);
		return;
	}
	const chave = getSecret('RESEND_API_KEY');
	const dominio = getSecret('RESEND_EMAIL_DOMAIN');
	if (!chave || !dominio) throw new Error('Resend não configurado (RESEND_API_KEY / RESEND_EMAIL_DOMAIN)');
	const resposta = await fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: { Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			from: `${de} <${de === 'Site Jokenpo' ? 'alertas' : 'ola'}@${dominio}>`,
			to: [para],
			subject: assunto,
			text: texto,
			...(responderPara ? { reply_to: responderPara } : {}),
		}),
		signal: AbortSignal.timeout(10_000),
	});
	if (!resposta.ok) throw new Error(`Resend respondeu ${resposta.status}: ${(await resposta.text()).slice(0, 300)}`);
}
