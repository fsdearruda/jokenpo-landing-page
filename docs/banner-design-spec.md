# Especificação de Banners — Carrossel do Topo da Página Inicial

Guia de medidas, zonas seguras e entrega de artes para o carrossel principal exibido no topo da página inicial (`placement: topo`).

## Dimensões recomendadas

| Versão | Dimensão ideal (2× Retina) | Alternativa aceita | Proporção |
| :--- | :--- | :--- | :--- |
| **Desktop** (`src`) | **`1920 × 640 px`** | `1600 × 600 px` (`8:3`) | **`3:1`** |
| **Mobile** (`mobileSrc`, opcional e recomendado) | **`1080 × 1080 px`** | `1080 × 1350 px` (`4:5`) | **`1:1`** *(ou `4:5`)* |
| **Arte única** *(se enviar 1 arquivo só)* | **`1600 × 900 px`** | — | **`16:9`** |

> **Por que enviar Desktop + Mobile separados?** Uma arte larga `3:1` encolhida na tela do celular (`390 px` de largura) fica com apenas `130 px` de altura e dificulta a leitura de títulos. Com a versão mobile (`1:1` ou `4:5`), o site troca automaticamente a imagem abaixo de `720 px` via `<picture>`.

## Zonas seguras (margens livres de texto e logos)

Os controles do carrossel (botões anterior/próximo, pausa e indicadores) ficam sobre a faixa inferior do banner. Mantenha textos principais, selos e CTAs fora dessas áreas:

- **Desktop (`1920 × 640 px`):** reserve **`120 px`** livres nas laterais esquerda/direita e **`80 px`** na borda inferior.
- **Mobile (`1080 × 1080 px` ou `1080 × 1350 px`):** reserve **`80 px`** livres nas laterais esquerda/direita e **`120 px`** na borda inferior.
- **Arte única (`1600 × 900 px`):** centralize os textos importantes com margem mínima de `100 px` nas laterais e `120 px` na base.

## Formato, peso e legibilidade

- **Formato e perfil de cor:** WebP ou JPG em **sRGB** (evitar PNG pesado para fotos/ilustrações).
- **Peso máximo:** até **250 KB** no Desktop e até **180 KB** no Mobile (para preservar a nota **95+ no Lighthouse** em rede móvel).
- **Tipografia na arte:** evite textos abaixo de **24 px** na arte final; contraste alto sobre fundo escuro (`#0e0e10` / `#1c1c21`) ou blocos Arcade (`#ffd400`, `#00c8ff`, `#ff3ea5`).
- **Mesma proporção entre slides:** todas as fotos desktop do mesmo carrossel devem ter a mesma proporção (e todas as mobile também), pois a moldura usa a proporção do 1º slide.

## Ordem dos slides atuais

1. **Loja** — Promoções e novidades da semana (`/loja`, só aparece quando a loja online está ligada).
2. **Eventos** — Torneios semanais de TCG e Dia do Boardgame (`/#agenda`).
3. **Assinaturas** — *"Seja membro"*: JokenPlay, JokenPlus e JokenPro (`/membros`).
4. **Ranking** *(espaço futuro reservado)* — entra quando a página de ranking por season estiver publicada.

## Como subir as artes no CMS (sem mexer em código)

1. Acesse `/admin` e abra **6. Banners de Eventos e Promoções → Banners**.
2. Abra o item **Destaques da Jokenpo** (já configurado com `placement: topo`).
3. Em cada item de **Fotos (carrossel)**:
   - Envie a arte horizontal em **Foto (Desktop / padrão)** (`src`).
   - Envie a arte vertical/quadrada em **Foto para celular (opcional)** (`mobileSrc`).
   - Preencha **Texto da Foto (acessibilidade)** (`alt`) descrevendo o texto da arte.
   - Enquanto um slide estiver sem `src`, o site mostra automaticamente o cartão editorial da Jokenpo com título, descrição e botão.
