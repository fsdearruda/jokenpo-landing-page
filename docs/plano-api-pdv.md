# Integração com o PDV: operação do site

O protocolo (ciclo do pedido, cálculo do disponível, rotas, assinatura, promoções, conflitos e
segurança) está em **`docs/API-SITE.md` do repositório `jokenpo-pdv`**, que é o dono do contrato.
Aqui fica só o que é do site: arquivos, variáveis, banco e deploy.

## Contrato

`src/lib/pdv/sync.ts` e `contract-fixtures/` são **cópias** do PDV. Nunca edite à mão:

```bash
pnpm sync:contract   # copia do PDV (PDV_REPO_DIR no .env.local) e atualiza contract.lock.json
pnpm check           # falha se a cópia foi editada
```

No CI, `pnpm sync:contract --remote` compara com o `main` do PDV (precisa do segredo
`PDV_CONTRACT_TOKEN`, token de leitura do repositório do PDV) e roda também uma vez por dia.

## Arquivos

| Arquivo | Papel |
|---|---|
| `db/migrations/*.sql`, `scripts/db-migrate.mjs` | Tabelas `pdv_produto`, `pdv_pedido`, `pdv_evento`, `pdv_sync`, `pdv_limite_ip` (e `mp_pagamento`, `membro`: "Pagamento online"). Aplicadas no build da Vercel (`vercel-build`); à mão: `pnpm db:migrate`. Só acrescentar (IF NOT EXISTS), nunca renomear ou apagar |
| `src/lib/db.ts` | Conexão (`postgres`, sem prepared statements, compatível com o pooler do Neon) |
| `src/lib/pdv/cloud.ts` | `CloudPdvClient` (catálogo, estoque, criar e buscar pedido) e as operações da sincronização |
| `src/lib/pdv/estoque.ts` | Regras puras do disponível no site e do selo de promoção (testadas) |
| `src/lib/pdv/sync-auth.ts` | Confere a assinatura do PC da loja |
| `src/lib/pdv/fotos.ts`, `src/pages/api/pdv-sync/foto.ts` | Fotos de produto enviadas pelo PDV, guardadas no Vercel Blob (`jokenpo-fotos`, público, `gru1`, uma pasta por ambiente) |
| `src/lib/pdv/limite.ts` | Limite de pedidos por IP |
| `src/pages/api/pdv-sync/*` | Rotas chamadas pelo PC da loja |
| `src/lib/pdv/index.ts`, `types.ts` | Acesso ao PDV (`getPdv`), `PEDIDOS_NO_SITE` e contrato público das rotas `/api/pdv/*` |
| `src/lib/vitrine.ts` | Seções da vitrine: uma por grupo de categoria do PDV, destaques primeiro, nome/descrição/fotos do PDV |
| `src/pages/loja/[slug].astro`, `src/pages/sitemap.xml.ts` | Página de cada produto (slug criado no PDV) e sitemap com essas páginas |
| `src/pages/loja.astro` | Sempre sob demanda (`prerender = false`), com `s-maxage=60, stale-while-revalidate=600` na CDN |

## Ambientes

| | Production | Preview e Development |
|---|---|---|
| Postgres Neon (plano gratuito, `sa-east-1`) | `jokenpo-pdv-ponte` | `jokenpo-pdv-ponte-preview` |
| `DATABASE_URL` e afins | integração da Vercel | integração da Vercel |
| `PDV_SYNC_TOKEN` | cópia local em `~/.config/jokenpo/site-sync-token` (vai para o PC da loja) | outro valor: `~/.config/jokenpo/site-sync-token-preview` |
| `PEDIDOS_NO_SITE` | não definido (= `true`) | não definido |
| `BLOB_READ_WRITE_TOKEN` | integração do Vercel Blob | integração do Vercel Blob |

`vercel env pull` em desenvolvimento aponta para o banco de preview. Funções da Vercel em `gru1`
(`vercel.json`), ao lado dos bancos. Segredos lidos em tempo de execução via `astro:env` (`getSecret`).

## Produção

Ligado desde 25/11/2026: o PC da loja sincroniza e `/loja` usa o catálogo do PDV (é a única fonte desde a fase 4: sem `products.json`, sem mock e sem conteúdo de produto no CMS). Fotos de produto
otimizadas pelo `/_vercel/image` (`imagesConfig` no `astro.config.mjs`) a partir do Blob.

## Cartas avulsas

Entram no site só marcadas à mão no PDV. Aparecem como cartão de texto (jogo, carta, coleção, número, condição,
idioma) e ganham filtros em `/loja` quando há mais de uma opção. Imagem das APIs de cartas não vai para o site
(licença para software e conteúdo de fã); foto tirada pela loja vai.

## Loja sem conexão

A regra (`lojaOffline` em `src/lib/pdv/estoque.ts`) olha o último envio de estoque **aceito**
(`pdv_sync.ultimo_estoque_em`), não só o último contato. A loja conta como offline quando:

- nenhum estoque foi aceito há mais de 6 h (`LOJA_OFFLINE_HORAS`; PC desligado, internet fora); ou
- o PC segue falando com o site (buscando pedidos), mas nenhum estoque é aceito há mais de 30 min
  (`ESTOQUE_PARADO_MINUTOS`; envio recusado, por exemplo relógio do PC atrasado). O PC manda a foto completa a
  cada 10 min, então esse silêncio é falha, não falta de mudança.

Offline, `/loja` continua mostrando o catálogo, mas a sacola manda o pedido pelo WhatsApp, e
`POST /api/pdv/pedidos` responde `LOJA_OFFLINE` (503) para quem estiver com a página em cache.

## Banco fora do ar

`/loja` e `/loja/<produto>` respondem 503 com `Cache-Control: no-store` quando o Postgres falha. A resposta não
entra no cache, então a CDN segue servindo a última página boa (dentro do `stale-while-revalidate`), e o
buscador não recebe 404 de produto que existe.

## Alertas

O Vercel Schedules `saude-pdv` (`vercel.json`) chama `GET /api/pdv-sync/saude` às :30, das 14h30 às 21h30
de segunda a sábado (America/Fortaleza; fora do horário o PC pode estar desligado), com
`Authorization: Bearer $CRON_SECRET`. A rota aponta três problemas (`src/lib/pdv/saude.ts`), cada um depois de
30 min: PC sem contato, PC conectado com o estoque recusado e pedido esperando o PC. Ela manda e-mail pelo
Resend para contato@jokenpo.cards só quando a lista muda (aparece problema ou volta ao normal), guardando o já
avisado em `pdv_sync.alerta_chave`. Se o envio falhar, nada é gravado e a próxima checagem tenta de novo.

É alvo `path` (e não função privada) porque o Astro junta todas as rotas numa função só. Testar em produção:
`vercel schedules invoke saude-pdv`.

## Faxina diária

O Vercel Schedules `manutencao-pdv` chama `GET /api/pdv-sync/manutencao` às 4h (America/Fortaleza), com o mesmo
`CRON_SECRET`. Ele grava como `EXPIRADO` os pedidos que a loja não confirmou em 72 h, mascara contatos (LGPD)
um dia depois de o pedido encerrar, limpa o limite por IP e apaga do Blob as fotos da pasta do ambiente que
nenhum produto usa há mais de 7 dias. Também tenta de novo as devoluções de Pix que falharam, marca Pix vencidos, manda
os lembretes do Pix mensal da assinatura e apaga cadastro de assinatura que nunca pagou (30 dias). Antes disso rodava só quando o PC mandava dados; as leituras públicas
(`/api/pdv/estoque`, `/api/pdv/pedidos/<id>`, vitrine) não gravam mais nada e já tratam o pedido vencido como
expirado.

Status vindo do PDV só anda para frente (`podeMudarStatus` em `src/lib/pdv/estoque.ts`): um envio atrasado não
volta `PAGO` para `PAGAMENTO_PENDENTE` nem reabre pedido encerrado.

## Banco perdido: como recuperar

O banco do site (Neon) guarda uma cópia do catálogo, que o PDV repõe sozinho, e os **pedidos que o PC da loja ainda
não aplicou**, que só existem aqui. Passos, do mais simples ao último recurso:

1. **Restaurar no Neon** (Console → Branches → Restore) para um instante antes do problema. O plano grátis guarda
   pouco histórico (confira a janela no console); um plano pago aumenta esse prazo.
2. **Banco novo**, se não der para restaurar:
   - `pnpm db:migrate` com a nova `DATABASE_URL` (ou só o próximo deploy, que roda as migrações).
   - **Antes de o PC voltar a buscar pedidos**, ponha a numeração dos eventos acima do cursor do PDV (Cadastros →
     Site mostra a sincronização; o cursor é `SyncSite.cursorEventos` no banco do PDV):
     `SELECT setval('pdv_evento_id_seq', <cursor do PDV>);` Sem isso, o PDV pede eventos "depois do cursor" e
     ignora os pedidos novos, que nasceriam com número menor.
   - Faça o mesmo com o número que o cliente vê, para não repetir números já usados:
     `SELECT setval('pdv_pedido_numero_seq', <maior número de pedido do site no PDV>);`
   - A próxima foto completa (até 10 min) repõe catálogo, fotos e desconto. O contador `pdvSeq` do banco novo começa
     em 0, então o envio do PDV é aceito.
3. **Pedidos não aplicados se perdem** junto com o banco. O e-mail de saúde avisa quando há pedido esperando o PC há
   mais de 30 min. Se o banco cair nessa hora, confira os pedidos recentes no WhatsApp da loja.

## Pagamento online e assinaturas

Mercado Pago, com a **mesma conta da maquininha Point do PDV** (um saldo, um extrato). O PDV continua sem receber
conexão: os avisos (webhooks) chegam ao site, que consulta o Mercado Pago e manda o pagamento aprovado ao PC da loja
como evento. Protocolo e regras do lado do PDV: `docs/API-SITE.md` ("Pagamento no site") e `docs/ASSINATURAS.md` do PDV.

| Arquivo | Papel |
|---|---|
| `db/migrations/010_pagamento_online.sql` | `mp_pagamento` (cada cobrança), `membro` (assinaturas feitas no site), `pdv_pedido.total_pix_centavos`, `pdv_sync.planos` |
| `db/migrations/011_checkout.sql` | Checkout: `pdv_pedido.email_contato`, cartão e débito em `mp_pagamento` (`metodo`, `parcelas`) |
| `src/lib/mp/regras.ts`, `src/lib/mp/cliente.ts` | Regras puras (order, assinatura do aviso, referência externa) e chamadas ao Mercado Pago |
| `src/lib/pagamentos.ts` | Checkout (Pix, cartão, saldo do Mercado Pago), aprovação (aviso ou consulta), assinatura no cartão, cancelamento, devoluções |
| `src/lib/assinaturas.ts`, `src/lib/membros.ts` | Cadastro, conta do membro (assinatura, saldo, pedidos), Pix mensal, lembretes; regras puras (CPF, mensalidade) |
| `src/lib/sessao-membro.ts`, `src/lib/sessao-http.ts`, `db/migrations/012_login_membro.sql` | Login por link no e-mail (`membro_login`), sessão por cookie (`membro_sessao`), saldo do mês e pedidos do membro |
| `src/pages/loja/finalizar.astro`, `src/scripts/checkout.ts` | Checkout: dados do cliente e o Payment Brick do Mercado Pago |
| `src/pages/loja/pedido.astro`, `src/scripts/pedido.ts` | Página do pedido (`?id=`): situação, Pix aberto, retirada |
| `src/pages/api/pdv/pedidos/[id]/pagamento.ts`, `carteira.ts` | Pagar o pedido (dados do Brick) e a preferência do saldo do Mercado Pago |
| `src/pages/api/mercadopago/webhook.ts` | Avisos do Mercado Pago |
| `src/pages/api/membros/*`, `src/pages/membros/*` | Assinatura: cadastro, Pix da mensalidade, cancelamento e as páginas |

**Checkout (paga antes, como qualquer loja on-line).** Sacola (gaveta em qualquer tela) → `/loja/finalizar`: nome,
e-mail (o Mercado Pago exige) e celular criam o pedido `AGUARDANDO_PAGAMENTO`, que segura as unidades na vitrine por 35
min (`MINUTOS_PARA_PAGAR`) sem mandar nada ao PC da loja. Depois, o Payment Brick do Mercado Pago (chave pública
`MP_PUBLIC_KEY`): cartão de crédito com parcelas e débito (Orders API, preço cheio, resposta na hora), Pix (Orders API,
preço do Pix, QR na própria página) e saldo do Mercado Pago (Checkout Pro: preferência com `metadata.canal = carteira`,
o cliente paga lá e volta para `/loja/pedido`; o pagamento chega como aviso `payment`). Sem boleto. Aprovado: o site
enfileira `PEDIDO_CRIADO` e `PAGAMENTO_APROVADO` juntos e o pedido aparece pago. Se o item acabou no balcão, o PDV recusa
o pedido e o pagamento: o ack marca `ESTORNAR` e o site devolve na hora (ou na faxina diária). Pix pago em cima da
hora (pedido já vencido por falta de pagamento) ainda vai para a loja. A página do pedido consulta a cada 4 s e a rota
consulta o Mercado Pago se ninguém consultou há 20 s; a checagem de saúde e a faxina conciliam Pix vencidos
(`conciliarPixVencidos`). Gerar um Pix novo, ou trocar para o cartão, cancela o Pix aberto no Mercado Pago.

**Assinatura.** `/membros` mostra os planos que o PDV manda (`pdv_sync.planos`) e só aceita cadastro com o PC no
contrato 3 e o Mercado Pago configurado; fora disso, manda assinar no balcão. "Assinar" abre `/membros/assinar?plano=N`,
o mesmo checkout da loja (`src/components/checkout/Checkout.astro`): "Seus dados" (com CPF e o aceite das regras,
conferidos em `/api/membros/validar` sem gravar nada) e "Pagamento" com o Payment Brick (só cartão de crédito e Pix).
- Cartão: o site cria a assinatura sem plano já autorizada com o token do Brick (`/preapproval` com `card_token_id`,
  `authorized`); cartão recusado não grava nada. Cada cobrança aprovada (`subscription_authorized_payment`, conferida em
  `/v1/payments`) vira `ASSINATURA_PAGA`.
- Pix mensal: o primeiro Pix aparece no próprio checkout, que espera o pagamento; os seguintes, em `/membros/conta`,
  que deixa pagar o mês seguinte a qualquer momento (no máximo um mês adiantado).
- Trocar de plano (`/membros/conta`, `POST /api/membros/trocar`, migração 015 `nivel_pendente`/`troca_imediata`):
  plano menor vale na próxima renovação (cartão: o valor mensal muda no Mercado Pago na hora; Pix: o próximo Pix sai com
  o preço novo). Plano maior é pago na hora com a mesma forma da assinatura, pelo checkout
  (`/membros/assinar?plano=N&troca=1`): cartão = assinatura nova autorizada com o token (a antiga é cancelada e o aviso
  dela é ignorado), Pix = Pix do plano novo. A troca vale quando chega um pagamento com o preço do plano novo; na troca
  para cima o `ASSINATURA_PAGA` vai com `imediato: true` e o PDV começa o ciclo novo na hora (contrato 5; com o PC em
  versão menor, a troca para cima fica só no balcão). Assinatura cancelada mostra "Assinar de novo". O Mercado Pago não tem Pix Automático na API pública
  (conferido em 28/11/2026), então 5 dias antes de vencer a faxina manda e-mail com o link do Pix seguinte.
- Conta do membro: login só por e-mail. `/membros/entrar` pede o e-mail e manda um link de uso único (15 min; só o hash
  fica no banco). O link abre uma página com o botão "Entrar" (scanners de e-mail não gastam o link) e então abre a sessão
  (cookie HttpOnly, 30 dias, `membro_sessao`). A resposta é a mesma exista ou não conta com o e-mail; no máximo 1 link por
  minuto e 5 por hora por e-mail, e limite por IP. O cadastro pelo site abre uma sessão limitada àquela assinatura (o
  e-mail ainda não foi provado) e o e-mail de boas-vindas e os lembretes do Pix trazem um link de acesso de 7 dias.
  `/membros/conta` mostra plano, situação, saldo do mês, pedidos feitos com o e-mail do membro (`pdv_pedido.membro_id`,
  só para sessão com e-mail provado) e o cancelamento (cartão: cancela no Mercado Pago primeiro). O saldo (inscrições e
  consumação que restam) vem do PDV em `saldosAssinaturas` no envio de estoque; sem ele a página manda consultar no balcão.
  Assinatura cancelada no balcão do PDV
  chega no envio de estoque (`assinaturasCanceladas`) e para de ser cobrada e lembrada aqui. Cadastro novo com o mesmo CPF
  substitui o que não chegou a pagar.
- LGPD: o site guarda nome, CPF, e-mail e WhatsApp de quem assina (para cobrar e avisar). Cadastro que nunca pagou é
  apagado depois de 30 dias.

**Configurar (uma vez, conta do CNPJ):**
1. mercadopago.com.br/developers → Suas integrações → a aplicação da loja (a mesma da maquininha) → Credenciais de
   produção → Access Token em `MP_ACCESS_TOKEN` e Public Key em `MP_PUBLIC_KEY` na Vercel (Production; Preview só
   com credenciais de teste).
2. Webhooks → Configurar notificações → modo produção: URL `https://jokenpo.cards/api/mercadopago/webhook`, eventos
   **Order (Mercado Pago)**, **Pagamentos** e **Planos e assinaturas**. Copie a assinatura secreta para `MP_WEBHOOK_SECRET`.
3. Pix: a conta precisa de chave Pix cadastrada no Mercado Pago.
4. Teste real de R$ 1 antes de divulgar: um pedido no Pix, um no cartão e um com saldo do Mercado Pago (confira as
   comandas fechadas sozinhas no PDV) e uma assinatura no cartão (cancele e estorne pelo app depois).

**Alertas.** O e-mail de saúde inclui pagamento para resolver: Pix que a loja recusou e o site não conseguiu devolver
em 30 min, ou mensalidade que o PDV recusou.

## Robôs

`POST /api/pdv/pedidos` e `POST /api/membros` passam pelo Vercel BotID (nível Basic, grátis): a sacola chama `initBotId`
só quando o pedido no site está ligado (a página `/membros`, quando a assinatura está aberta), e a rota responde
`ACESSO_NEGADO` (403) para robô. Se o serviço falhar, a venda
segue (o limite por IP e por telefone continua). Em dev e fora da Vercel o BotID responde humano.

## Pendências conhecidas

- Sem Content-Security-Policy: o widget do Blip e o Decap CMS precisam de testes. Começar com
  `Content-Security-Policy-Report-Only`.
- `Hero` e `ExtrasSection` usam `set:html` com texto do `site.json`, editado só por quem tem acesso ao repositório.
