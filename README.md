![Jokenpo Landing Page](docs/images/readme-banner.png)

# Jokenpo Landing Page

Código da landing page oficial da [Jokenpo](https://jokenpo.cards), loja de card games, jogos de tabuleiro e torneios semanais no Shopping New Way Center (Pajuçara, Natal/RN). O projeto é construído com Astro 7, TypeScript estrito, CSS nativo, Decap CMS, integração com chatbot da Blip e deploy na Vercel.

## Prévia do site

![Tela inicial da Jokenpo no desktop com título em destaque, colagem de cartas e botão do Blip Chat no canto inferior direito](docs/images/site-hero.png)

| Estante de jogos com filtros por categoria | Agenda semanal em formato de ingressos |
|---|---|
| ![Estante de jogos da Jokenpo com filtros Todos, Leves, Médios e Grandes](docs/images/site-estante.png) | ![Agenda semanal de torneios e eventos da Jokenpo](docs/images/site-agenda.png) |

<details>
<summary>Prévia mobile (390px)</summary>

<img src="docs/images/site-mobile.png" alt="Versão mobile da página inicial da Jokenpo em largura de 390px" width="300" />

</details>

## Chatbot com Blip

O atendimento automatizado no site usa o widget flutuante da plataforma Blip implementado em [src/components/BlipChatWidget.astro](src/components/BlipChatWidget.astro) e carregado pelo layout base em [src/layouts/BaseLayout.astro](src/layouts/BaseLayout.astro). O componente importa o pacote `blip-chat-widget` localmente, sem depender de CDN externa, e só inicializa após o evento `load` quando `PUBLIC_BLIP_APP_KEY` está preenchida. Sem a chave configurada, nenhum código do chat roda e o botão permanece oculto.

Visualmente, o lançador no canto inferior direito segue o estilo Arcade 2.0, com fundo amarelo (`#ffd400`), ícone e contorno em `#0e0e10`, sombra sólida deslocada e contador de notificações em rosa (`#ff3ea5`). Como o botão padrão da biblioteca usa uma `<div>`, o componente adiciona `role="button"`, `tabindex="0"`, abertura por `Enter` e `Space`, `aria-expanded` e `aria-label` atualizados pelos eventos `OnEnter` e `OnLeave`, além de suporte a `:focus-visible`, `prefers-reduced-motion` e `forced-colors: active`.

Para ativar o bot em desenvolvimento ou produção, preencha `PUBLIC_BLIP_APP_KEY` (obtida em `Canais > Blip Chat > Instalação` no portal da Blip), informe `PUBLIC_BLIP_COMMON_URL` se o contrato usar domínio dedicado e inclua `localhost` e `jokenpo.cards` na lista de domínios autorizados em `Canais > Blip Chat > Configurações`.

## Analytics com Umami

Visitas e cliques vão para o [Umami Cloud](https://umami.is) (plano gratuito), sem cookie e sem dado pessoal, pelo
componente [src/components/Analytics.astro](src/components/Analytics.astro), incluído no `BaseLayout` e na página 404.
Ele só carrega com `PUBLIC_UMAMI_WEBSITE_ID` preenchida (variável de build: mudar exige novo deploy), só conta em
`jokenpo.cards` (preview e `localhost` ficam de fora) e entra depois do `load`, num momento ocioso, para não pesar no
Lighthouse. Da URL saem só o caminho e os parâmetros `utm_*`; o `#hash` não é enviado. Com `data-performance`, o
Umami também mede LCP, INP e CLS de quem visita.

| Evento | Quando | Dados |
|---|---|---|
| `whatsapp` | Link para o número da loja | `local`: `reserva-mesa`, `torneios`, `duvidas`, `sacola` (pedido pelo WhatsApp), `pedido` (combinar pagamento), `loja-vazia`, `produto-offline` |
| `comunidade` | Link para o grupo da comunidade | `local`: `hero`, `agenda`, `duvidas`, `rodape` |
| `rota` / `instagram` / `email` | Google Maps, Instagram, e-mail | `local` |
| `banner` | Clique num banner ou no botão do destaque | `banner` (título) |
| `chat-abrir` | Botão do chat do Blip | — |
| `jogos-ver-todos` | Expandir a estante de jogos | — |
| `duvida-abrir` | Abrir uma pergunta do FAQ | `pergunta` |
| `loja-filtro` | Filtro da `/loja` | `tipo` (`categoria`, `jogo`, …), `valor` |
| `sacola-adicionar` | Primeiro item de um produto na sacola | `origem` (`vitrine` ou `produto`), `produto`, `categoria` |
| `sacola-abrir` | Gaveta da sacola no celular | — |
| `pedido-iniciar` | Primeiro foco no formulário do pedido | — |
| `pedido-erro` | Pedido não enviado | `codigo` (`NOME`, `TELEFONE`, códigos da API como `ESTOQUE_INSUFICIENTE`, `SEM_CONEXAO`) |
| `pedido-criado` | Pedido aceito pelo site | `itens`, `revenue` (preço no cartão), `currency` |

Para um evento novo: atributo `data-umami-event="nome"` (com `data-umami-event-<campo>`) em links, ou
`registrar('nome', { … })` de `src/scripts/analytics.ts` no script. Nunca envie nome, telefone, id do pedido ou o
texto do WhatsApp. O que acontece depois do pedido (confirmação, Pix, retirada) é medido no banco e no PDV.

## Loja e integração com o PDV

O PDV da loja (repositório `jokenpo-pdv`) é o único lugar onde se edita a loja do site: quais produtos aparecem
(Cadastros → Site), nome de vitrine, descrição, destaque, fotos, preço, estoque, promoções e o desconto no Pix (o preço do PDV é o do cartão).
O site só mostra e recebe pedidos.

- **`/loja`**: uma seção por grupo de categoria do PDV, com sacola fixa no desktop e gaveta no celular (guardada no
  `localStorage`). Cartas avulsas aparecem como cartão de texto, com filtros por jogo, coleção, condição e idioma.
  Gerada sob demanda com cache de 60 s na CDN.
- **`/loja/<produto>`**: página de cada produto (fotos, preço no cartão e no Pix com desconto, estoque, descrição, JSON-LD
  `Product`), listada no `/sitemap.xml`.
- **Pedido**: a sacola pede nome e WhatsApp e cria o pedido, que fica **aguardando confirmação** até o PC da loja
  conferir o estoque (mesmo com o PC desligado na hora: ele aplica quando liga). Com estoque, a loja separa e o
  cliente tem 48 h para pagar: no **Pix pelo próprio site** (Mercado Pago; a loja recebe sozinha) ou no WhatsApp; sem
  estoque, o pedido é recusado. O cliente acompanha na sacola.
  Se o PC passar de 6 h sem mandar estoque (ou 30 min conectado com o estoque recusado), ou com `PEDIDOS_NO_SITE=false`, a sacola manda o pedido pelo WhatsApp.

- **`/membros`**: assinatura mensal (planos vindos do PDV) no cartão recorrente ou Pix todo mês, e `/membros/conta`
  (link por e-mail) para pagar o Pix do mês ou cancelar. Inscrições, consumação e desconto são usados no PDV.

O PC da loja só faz chamadas de saída (rotas `/api/pdv-sync/*`, assinadas com HMAC); o site guarda uma cópia do
catálogo e a fila de pedidos num Postgres (Neon) e as fotos no Vercel Blob. Operação do site:
[docs/plano-api-pdv.md](docs/plano-api-pdv.md). Protocolo completo: `docs/API-SITE.md` do `jokenpo-pdv`.

| Rota | Uso |
|---|---|
| `GET /api/pdv/estoque` | Disponível e preço por produto |
| `POST /api/pdv/pedidos` | Cria o pedido (`{ itens: [{ produtoId, quantidade }], nomeContato, telefoneContato }`) |
| `GET /api/pdv/pedidos/:id` | Status do pedido |
| `GET /api/pdv-sync/eventos`, `POST /api/pdv-sync/eventos/ack`, `POST /api/pdv-sync/estoque`, `POST /api/pdv-sync/foto` | Usadas pelo PC da loja (assinatura HMAC) |

## Decisões de projeto

### Acessibilidade

A página segue os critérios da WCAG 2.2 AA e funciona com navegação por teclado, leitor de tela e modo de alto contraste (`forced-colors: active`). O foco visível usa anel em `box-shadow` que acompanha o contorno dos botões, com `scroll-padding-top` no documento para o cabeçalho fixo não cobrir a seção de destino, além de link de salto para o conteúdo principal e fechamento do menu mobile por `Escape` ou clique externo.

Animações respeitam `prefers-reduced-motion: reduce`, e a faixa contínua de categorias em `src/components/Marquee.astro` oferece um botão para pausar ou retomar o movimento, pausando também ao receber foco ou ponteiro. Os accordions do FAQ usam `<details>` e `<summary>` nativos, os cartões de jogos são `<article>` não interativos fora da ordem de tabulação, e números decorativos de fundo ficam em pseudoelementos CSS (`::after`) para não interferir na árvore de acessibilidade.

### Identidade visual

O visual segue o guia da marca em [docs/style-guide.md](docs/style-guide.md) e as especificações registradas em [DESIGN.md](DESIGN.md). O layout usa propriedades CSS customizadas em `src/styles/global.css` e estilos com escopo por componente, sem bibliotecas externas de UI, combinando fundo escuro (`#0e0e10`), acentos em amarelo, ciano e rosa, bordas sólidas e sombras secas deslocadas.

### Ícones

Os ícones usam `astro-icon` com coleções Iconify instaladas como dependências de desenvolvimento: Lucide para setas e controles (mesma geometria de traço arredondado das peças da marca) e Simple Icons para logos de terceiros, como o WhatsApp. Tudo é resolvido em build e sai como SVG inline, sem JavaScript, fonte de ícones ou requisição extra. O modo sprite emite um `<symbol>` no primeiro uso de cada glifo e reutiliza com `<use>` nos demais.

Use sempre o componente `src/components/Icon.astro`. Ele marca o ícone como decorativo (`aria-hidden`) por padrão, aceita `label` quando o ícone for o único nome acessível do controle e `weight` para ajustar a espessura do traço (padrão `3.5`, via `--icon-stroke`). Para adicionar um glifo novo, inclua o nome em `include` no `astro.config.mjs`, o que mantém o bundle do servidor restrito aos ícones usados.

### Desempenho e descoberta por agentes

As rotas públicas (`/`, `/404`, `/admin` e `/llms.txt`) são pré-renderizadas em HTML estático; `/loja` é gerada sob demanda com cache curto na CDN, para mostrar o estoque de agora, enquanto o adaptador da Vercel mantém as rotas de autenticação e da API do PDV (`/api/pdv/*`, `/api/pdv-sync/*`) sob demanda. As capas dos jogos passam pelo pipeline de imagens do Astro (`astro:assets`), e as fontes `Archivo Black` e `Poppins` são empacotadas localmente via Fontsource com preload no `<head>`.

Os metadados incluem Open Graph, Twitter Cards, grafo JSON-LD (`WebSite`, `WebPage`, `GameStore`, `Event` e `FAQPage`), `/sitemap.xml` gerado (com a página de cada produto) e endpoint `/llms.txt` no formato do `llmstxt.org`. Cabeçalhos de cache e segurança ficam em `vercel.json`. Conforme registrado em [DESIGN.md](DESIGN.md), a página atingiu 100 em Acessibilidade, Boas Práticas, SEO e Agentic Browsing, e 98 em Performance no Lighthouse.

### Conteúdo e CMS

Horários, agenda semanal, passes de boardgame, catálogo de jogos, perguntas frequentes, textos da página `/loja` e
banners ficam em `src/data/site.json`, editados pelo Decap CMS em `/admin` (OAuth do GitHub, `astro-decap-cms-oauth`).
Os banners (coleção 6) giram em carrossel na página inicial e na `/loja`, com datas de início e fim conferidas também
no navegador. Produtos, fotos, preços e promoções não passam pelo CMS: são editados no PDV.

O CMS commita direto no `main`. O conteúdo passa pelo schema de `src/lib/content.ts` no build: um campo apagado ou
fora das opções falha o deploy, e o site no ar continua o anterior. Os componentes leem de `content.ts`, nunca do JSON
direto. Campo novo no CMS precisa entrar também no schema (`src/lib/content.test.ts` confere os dois).

## Stack

- Astro 7 (`output: 'server'` com `@astrojs/vercel`) e TypeScript em modo estrito
- HTML e CSS nativos com tokens próprios e `@fontsource/archivo-black` e `@fontsource/poppins`
- `astro-icon` com Iconify (`@iconify-json/lucide` para UI e `@iconify-json/simple-icons` para marcas), resolvido em build via `src/components/Icon.astro`
- `blip-chat-widget` empacotado localmente para o chatbot flutuante da Blip
- Decap CMS (`/admin`) com `astro-decap-cms-oauth`

## Como rodar localmente

O projeto usa Node 24 (definido em `.nvmrc`) e `pnpm`.

```bash
nvm use
pnpm install
cp .env.example .env
vercel env pull .env.local   # banco e Blob de preview, para a /loja ter dados
pnpm dev
```

O servidor local abre por padrão em `http://localhost:4321`. Para rodar em background durante o desenvolvimento:

```bash
pnpm exec astro dev --background
pnpm exec astro dev status
pnpm exec astro dev logs
pnpm exec astro dev stop
```

### Sandbox: loja, Pix e assinatura sem dinheiro de verdade

```bash
pnpm sandbox
```

Sobe tudo nesta máquina: banco Postgres em memória (PGlite), migrações, um Mercado Pago de mentira, o
servidor de dev e um "PC da loja" de mentira que manda o catálogo e os 3 planos e confirma os pedidos sozinho.
Não usa o banco de preview, o Mercado Pago nem o Resend (os valores do sandbox passam por cima do `.env`) e abre
a loja mesmo com `shop.enabled` desligado no CMS. Ctrl+C para tudo e nada fica salvo.

- Loja: `http://localhost:4321/loja`. Peça, espere uns segundos o "Separado!", gere o Pix e pague em
  `http://127.0.0.1:55433/_pay` (botão "Pay this Pix"). A tela do pedido vira "Pagamento recebido" sozinha.
- Assinatura: `http://localhost:4321/membros` (CPF de teste válido: `529.982.247-25`). Para entrar depois pelo link do e-mail, o e-mail aparece no terminal do sandbox como `[sandbox mail]` e fica salvo em `sandbox.log` (`grep -A20 "sandbox mail" sandbox.log`). No cartão, o checkout
  falso tem um botão "Approve card (test)" que volta para a página do membro. No Pix, pague em `/_pay`.

Código em `scripts/sandbox/`.

Com o PDV de verdade (cópia local, `SANDBOX_PDV_DIR` em `.env.sandbox.local`): `pnpm sandbox:pdv`. O site usa um
Postgres local que guarda os dados (`SANDBOX_DATABASE_URL`) e o PDV roda junto em `http://localhost:3000`. Com
`SANDBOX_MP_ACCESS_TOKEN` e `SANDBOX_MP_PUBLIC_KEY` (credenciais **de teste** da aplicação) no `.env.sandbox.local`,
usa o ambiente de teste do Mercado Pago no lugar do falso (o script confere que o token é de usuário de teste); os
pagamentos chegam pela consulta do site, porque o aviso do Mercado Pago não alcança o localhost.

**Mercado Pago de teste no preview do `develop`.** As credenciais de teste da aplicação ficam só em Preview
(develop) na Vercel, com `PREVIEW_SHOP=1`, que abre a loja no preview mesmo com `shop.enabled` desligado (em
produção é ignorado). Para fechar os pedidos, rode `pnpm sandbox:preview`: sobe o PDV local (porta 3001, banco
próprio) contra o preview, com as configurações do `.env.preview` do PDV (`DATABASE_URL` local, `SITE_SYNC_URL` do
preview, `SITE_SYNC_TOKEN` igual ao `PDV_SYNC_TOKEN` do Preview (develop) e `SITE_SYNC_BYPASS`). Pague com uma conta
e os cartões de teste do Mercado Pago.

Para validar tipos, testes e build de produção:

```bash
pnpm check             # inclui a conferência da cópia do contrato do PDV
pnpm test              # regras puras: contrato, estoque, Pix, saúde, conteúdo, sacola
pnpm test:integracao   # com banco: Postgres em memória (PGlite), sem Docker nem rede
pnpm build
```

O contrato da sincronização com o PDV (`src/lib/pdv/sync.ts` e `contract-fixtures/`) é copiado do repositório `jokenpo-pdv` com `pnpm sync:contract` e não deve ser editado aqui.

## Variáveis de ambiente

Consulte [.env.example](.env.example). Nunca versione chaves ou segredos reais no repositório.

| Variável | Uso | Obrigatória |
|---|---|---|
| `PUBLIC_SITE_URL` | URL canônica para SEO, Open Graph e JSON-LD | Não (padrão `https://jokenpo.cards`) |
| `OAUTH_GITHUB_CLIENT_ID` | Client ID do app OAuth para o Decap CMS | Apenas para usar `/admin` |
| `OAUTH_GITHUB_CLIENT_SECRET` | Secret do app OAuth para o Decap CMS | Apenas para usar `/admin` |
| `PUBLIC_BLIP_APP_KEY` | App Key do canal Blip Chat | Apenas para exibir o chat |
| `PUBLIC_BLIP_COMMON_URL` | URL dedicada do contrato no Blip, se houver | Não |
| `PEDIDOS_NO_SITE` | `false` manda o pedido só pelo WhatsApp (o catálogo continua); vale no próximo deploy | Não (padrão `true`) |
| `DATABASE_URL` | Postgres da ponte site ↔ PDV | Sim, para a `/loja` |
| `PDV_SYNC_TOKEN` | Segredo compartilhado com o PC da loja (`SITE_SYNC_TOKEN` no PDV) | Sim, para a sincronização |
| `CRON_SECRET` | Autoriza as rotas do Vercel Schedules (`vercel.json`): `saude-pdv` (alerta) e `manutencao-pdv` (faxina diária) | Sim, para alertas e faxina (só Production) |
| `IP_HASH_SECRET` | Sal do hash de IP do limite de pedidos (sem ele, usa `PDV_SYNC_TOKEN`) | Recomendado |
| `RESEND_API_KEY`, `RESEND_EMAIL_DOMAIN` | E-mail de alerta para contato@jokenpo.cards e e-mails aos membros (integração Resend da Vercel; domínio verificado no DNS) | Sim, para os alertas e a assinatura |
| `MP_ACCESS_TOKEN` | Access Token de produção do Mercado Pago (mesma conta da maquininha do PDV): Pix dos pedidos e assinaturas | Para o pagamento online (sem ele, pedido é pago no WhatsApp e assinatura só no balcão) |
| `MP_API_URL` | Local testing only: points the Mercado Pago client at a fake server on `http://localhost` (ignored in production and for any other host) | No |
| `MP_PUBLIC_KEY` | Public Key da mesma aplicação do Mercado Pago: carrega o formulário de pagamento (Payment Brick) do checkout | Para o checkout |
| `MP_WEBHOOK_SECRET` | Assinatura secreta dos avisos do Mercado Pago (Webhooks); com ela, aviso sem assinatura válida é recusado | Recomendado |
| `PREVIEW_SHOP` | `1` abre a loja nos previews da Vercel mesmo com `shop.enabled` desligado no CMS (ignorado em produção) | Só no Preview |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob das fotos de produto enviadas pelo PDV | Sim (criada pela integração) |
| `DATABASE_URL_UNPOOLED` | Conexão direta do Neon, usada só pelas migrações (`scripts/db-migrate.mjs`) | Não (criada pela integração; sem ela usa `DATABASE_URL`) |
| `PDV_REPO_DIR` | Pasta local do repositório do PDV para `pnpm sync:contract` | Não (padrão `../jokenpo-pdv`) |

Segredos do GitHub Actions: `PDV_CONTRACT_TOKEN` (leitura do repositório do PDV, para o CI comparar a cópia do
contrato) e `VERCEL_AUTOMATION_BYPASS_SECRET` (Protection Bypass for Automation da Vercel, para o Lighthouse medir o
preview protegido).

Sem `OAUTH_GITHUB_CLIENT_ID` e `OAUTH_GITHUB_CLIENT_SECRET`, o OAuth fica desativado localmente. Enquanto `PUBLIC_BLIP_APP_KEY` estiver vazia, o botão do Blip Chat não é renderizado. Ao configurar o Blip, libere os domínios do site (`localhost` e `jokenpo.cards`) em `Canais > Blip Chat > Configurações` no portal da Blip.

## Estrutura do repositório

| Caminho | Responsabilidade |
|---|---|
| `src/pages/index.astro` | Composição das seções da landing page |
| `src/pages/loja.astro`, `src/scripts/loja.ts` | Vitrine de produtos (markup e estilos) e o comportamento no navegador: sacola, filtros, pedido e status |
| `src/pages/loja/[slug].astro` | Página de cada produto da vitrine (fotos, preço, estoque, descrição, dados da carta avulsa, JSON-LD `Product`) |
| `src/pages/sitemap.xml.ts` | Sitemap gerado com as páginas de produto do PDV |
| `src/components/PromoBanners.astro`, `src/lib/banners.ts` | Banners de eventos e promoções em carrossel |
| `src/pages/api/pdv/`, `src/pages/api/pdv-sync/` | API pública do PDV e rotas de sincronização do PC da loja |
| `src/lib/catalog.ts`, `src/lib/vitrine.ts`, `src/lib/pdv/` | Tipos e preços da vitrine, seções a partir do PDV, contrato `PdvClient` e ponte com o PDV (Postgres e Vercel Blob) |
| `db/migrations/` | Tabelas da ponte site ↔ PDV (aplicadas no build da Vercel; à mão: `pnpm db:migrate`). Só acrescente: editar uma migração aplicada falha o build |
| `src/lib/content.ts` | Schema do `site.json`: conteúdo do CMS conferido no build |
| `src/components/loja/`, `src/scripts/sacola.ts` | Card de produto e sacola da `/loja`; sacola e pedido guardados no navegador |
| `scripts/` | `db-migrate.mjs` (migrações) e `sync-contract.mjs` (cópia do contrato do PDV) |
| `contract-fixtures/` | Exemplos de mensagens do contrato, copiados do PDV e lidos pelos testes dos dois lados |
| `test/` | Infraestrutura dos testes de integração (PGlite e substituto do `astro:env`) |
| `src/pages/admin.astro` | Painel do Decap CMS em `/admin` |
| `src/pages/llms.txt.ts` | Geração do arquivo `/llms.txt` a partir de `site.json` |
| `src/pages/404.astro` | Página de erro 404 |
| `src/layouts/BaseLayout.astro` | Metadados, SEO, JSON-LD, estrutura base e inclusão do chat |
| `src/components/` | Seções da página e componentes reutilizáveis (`Header`, `Hero`, `GamesSection`, `AgendaSection`, `BlipChatWidget` e demais seções) |
| `src/styles/` | Declarações `@font-face` (`fonts.css`) e tokens/estilos globais (`global.css`) |
| `src/data/site.json` | Fonte de dados pública exibida no site |
| `src/assets/games/` | Capas locais dos jogos otimizadas no build |
| `public/` | Vetores SVG da marca, `og-image.png`, `site.webmanifest`, `robots.txt` e configuração do CMS em `admin/` |
| `docs/` | Documentação da marca (`style-guide.md`, `brand-content.md`, `ui-ux-guidelines.md`) e capturas do site em `images/` |
| `vercel.json` | Cabeçalhos HTTP de segurança, cache e descoberta; Vercel Schedules (`saude-pdv`, `manutencao-pdv`) |
| `.github/workflows/` | CI (tipos, testes, integração, contrato, build) e Lighthouse no deploy da Vercel |

## Agentes

Para fluxos automatizados e regras de contribuição por agentes neste repositório, consulte [AGENTS.md](AGENTS.md).
