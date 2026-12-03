# Analisador de Prompts

Ferramenta do treinamento de IA: a pessoa cola um prompt, o Gemini dá uma nota de 0 a 10, mostra o que faltou e sugere uma versão melhor.

## Estrutura

| Pasta | O que é |
|---|---|
| `public/index.html` | A página (servida como arquivo estático pelo Cloudflare) |
| `src/index.js` | O Worker: recebe `POST /api/avaliar` e chama o Gemini |
| `wrangler.jsonc` | Configuração do Cloudflare (diz onde está o Worker e a pasta do site) |
| `apps-script/` | A versão para Google Apps Script / Google Sites (não é usada no Cloudflare) |

## Publicar no Cloudflare

1. No painel do Cloudflare, abra **Workers & Pages > analisador-de-prompts**.
2. Vá em **Settings > Variables and Secrets > Add**, escolha o tipo **Secret**, nome `GEMINI_API_KEY`, e cole a chave do Google AI Studio. Salve.
3. Cada push na branch `main` faz o deploy sozinho. O link fica em **Settings > Domains & Routes** (algo como `analisador-de-prompts.<sua-conta>.workers.dev`).

Opcional: uma variável `GEMINI_MODEL` com o nome de um modelo para tentar primeiro.

## Ver o que aconteceu

Em **Workers & Pages > analisador-de-prompts > Logs** aparecem a ordem dos modelos e o tempo de cada chamada (ex.: `gemini-3.1-flash-lite -> 200 em 2100 ms`).

## Atenção

O link é público: quem tiver o endereço consegue usar a ferramenta, e o uso conta na cota da sua chave do Gemini. Compartilhe só com a equipe. Se precisar restringir, dá para colocar o **Cloudflare Access** na frente.
