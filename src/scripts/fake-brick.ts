/**
 * Local sandbox only (`pnpm sandbox`): a stand-in for Mercado Pago's Payment Brick, which needs a real public key.
 * Same contract as the real one: calls `onSubmit({ selectedPaymentMethod, formData })` with the shapes the Brick
 * sends. Test cards: "approved", "refused" and "in review". Imported only in dev (`import.meta.env.DEV`).
 */
type Settings = {
	initialization: { amount: number; preferenceId?: string };
	customization?: { paymentMethods?: { creditCard?: string; debitCard?: string; bankTransfer?: string; maxInstallments?: number } };
	callbacks: { onReady: () => void; onSubmit: (data: { selectedPaymentMethod: string; formData: Record<string, unknown> }) => Promise<void> };
};

export function mountFakeBrick(container: HTMLElement, settings: Settings, mpUrl: string) {
	const methods = settings.customization?.paymentMethods;
	const options: [string, string][] = [
		...(methods?.creditCard
			? ([
					['credit_card:tok-ok', 'Cartão de crédito (teste: aprovado)'],
					['credit_card:tok-recusa', 'Cartão de crédito (teste: recusado)'],
					['credit_card:tok-analise', 'Cartão de crédito (teste: em análise)'],
				] as [string, string][])
			: []),
		...(methods?.debitCard ? [['debit_card:tok-ok', 'Cartão de débito (teste: aprovado)'] as [string, string]] : []),
		...(methods?.bankTransfer ? [['bank_transfer:pix', 'Pix'] as [string, string]] : []),
		...(settings.initialization.preferenceId ? [['wallet_purchase:', 'Mercado Pago (saldo)'] as [string, string]] : []),
	];
	const form = document.createElement('form');
	form.className = 'form-grid';
	form.innerHTML = `<fieldset class="form-choices"><legend class="form-legend">Forma de pagamento (sandbox)</legend>${options
		.map(([value, label], i) => `<label class="form-choice"><input type="radio" name="meio" value="${value}" ${i === 0 ? 'checked' : ''}/> <span>${label}</span></label>`)
		.join('')}</fieldset>
		<div class="form-field"${(settings.customization?.paymentMethods?.maxInstallments ?? 12) > 1 ? '' : ' hidden'}><label for="fake-parcelas">Parcelas</label><select class="form-input" id="fake-parcelas"><option>1</option><option>3</option><option>6</option></select></div>
		<button class="button button-yellow form-submit" type="submit">Pagar R$ ${settings.initialization.amount.toFixed(2).replace('.', ',')}</button>`;
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		const [method, token] = (new FormData(form).get('meio') as string).split(':');
		const button = form.querySelector('button')!;
		button.disabled = true;
		if (method === 'wallet_purchase') {
			await settings.callbacks.onSubmit({ selectedPaymentMethod: method, formData: {} });
			location.assign(`${mpUrl}/_preference/${settings.initialization.preferenceId}`);
			return;
		}
		const formData =
			method === 'bank_transfer'
				? { payment_method_id: 'pix', transaction_amount: settings.initialization.amount, payer: { email: 'sandbox@example.com' } }
				: {
						token,
						payment_method_id: method === 'debit_card' ? 'debmaster' : 'master',
						installments: Number((form.querySelector('#fake-parcelas') as HTMLSelectElement).value),
						issuer_id: '24',
						transaction_amount: settings.initialization.amount,
						payer: { email: 'sandbox@example.com', identification: { type: 'CPF', number: '52998224725' } },
					};
		try {
			await settings.callbacks.onSubmit({ selectedPaymentMethod: method, formData });
		} finally {
			button.disabled = false;
		}
	});
	container.replaceChildren(form);
	settings.callbacks.onReady();
	return { unmount: () => container.replaceChildren() };
}
