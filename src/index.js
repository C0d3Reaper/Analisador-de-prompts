/**
 * Analisador de Prompts: Worker do Cloudflare
 *
 * A página (public/index.html) é servida como arquivo estático.
 * Este Worker responde em POST /api/avaliar e chama o Gemini com a chave guardada como segredo.
 *
 * Segredo obrigatório:  GEMINI_API_KEY   (Cloudflare > Workers > analisador-prompts > Settings > Variables and Secrets)
 * Variável opcional:    GEMINI_MODEL     (um modelo para tentar primeiro)
 */

const VERSAO = 'cf-1';
const API = 'https://generativelanguage.googleapis.com/v1beta/';

// Primeiro os Flash-Lite (mais rápidos), depois os Flash. A lista real vem da API; esta é a reserva.
const MODELOS_RESERVA = ['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-3.6-flash', 'gemini-2.5-flash'];
const MAXIMO_DE_MODELOS = 3;
const LIMITE_CARACTERES = 4000;
const TEMPO_POR_CHAMADA_MS = 15000;   // cada chamada ao Gemini é cortada depois de 15 s
const TEMPO_MAXIMO_MS = 25000;        // depois de 25 s não começa nova tentativa
const CODIGOS_TEMPORARIOS = [429, 500, 502, 503, 504];

// Lista de modelos guardada na memória do Worker por 6 horas.
let cacheModelos = { nomes: null, ate: 0 };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/avaliar') {
      if (request.method !== 'POST') return json({ erro: 'Use POST.' }, 405);

      // Só aceita pedidos vindos da própria página.
      const origem = request.headers.get('Origin');
      if (origem && origem !== url.origin) return json({ erro: 'Origem não permitida.' }, 403);

      let corpo;
      try { corpo = await request.json(); } catch (e) { return json({ erro: 'Pedido inválido.' }, 400); }

      try {
        const resultado = await avaliarPrompt(corpo && corpo.prompt, env);
        return json(resultado, 200);
      } catch (e) {
        return json({ erro: e.message || 'Algo deu errado. Tente novamente.' }, 502);
      }
    }

    // Qualquer outro caminho: arquivos estáticos da pasta public/.
    return env.ASSETS.fetch(request);
  }
};

function json(dados, status) {
  return new Response(JSON.stringify(dados), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

async function avaliarPrompt(textoDoUsuario, env) {
  const texto = String(textoDoUsuario || '').trim();
  if (!texto) throw new Error('Escreva um prompt antes de avaliar.');
  if (texto.length > LIMITE_CARACTERES) {
    throw new Error('O prompt passou de ' + LIMITE_CARACTERES + ' caracteres. Encurte um pouco e tente de novo.');
  }

  const chave = env.GEMINI_API_KEY;
  if (!chave) throw new Error('A chave do Gemini não foi configurada. Avise quem administra a ferramenta.');

  const inicio = Date.now();
  const modelos = await escolherModelos(chave, env.GEMINI_MODEL);
  console.log(VERSAO + ' | ordem: ' + modelos.join(' > '));
  let ultimo = null;

  for (const modelo of modelos) {
    let pedirJson = true;
    let ajustarPensamento = true;

    // Até 3 chamadas no mesmo modelo, só para tirar opções que ele recusar (raciocínio, saída JSON).
    for (let i = 0; i < 3; i++) {
      if (Date.now() - inicio > TEMPO_MAXIMO_MS) {
        throw new Error('O Gemini está demorando demais agora. Espere um minuto e clique em Avaliar de novo.');
      }
      const t0 = Date.now();
      const r = await chamarGemini(modelo, chave, texto, pedirJson, ajustarPensamento);
      console.log(modelo + ' -> ' + r.codigo + ' em ' + (Date.now() - t0) + ' ms');
      ultimo = r;

      if (r.codigo === 200) {
        let conteudo = '';
        try { conteudo = extrairTexto(JSON.parse(r.corpo)); } catch (e) {}
        if (conteudo) {
          try { return normalizar(lerJson(conteudo)); } catch (e) { console.warn(modelo + ' devolveu JSON inválido.'); }
        }
        break;
      }
      if (r.codigo === 400 && ajustarPensamento && /thinking/i.test(r.corpo)) { ajustarPensamento = false; continue; }
      if (r.codigo === 400 && pedirJson && /responseMimeType|generationConfig|Unknown name/i.test(r.corpo)) { pedirJson = false; continue; }

      console.warn(modelo + ' respondeu ' + r.codigo + ': ' + String(r.corpo).slice(0, 300));
      if (r.codigo === 401 || r.codigo === 403) {
        throw new Error('A chave do Gemini foi recusada (código ' + r.codigo + '). Confira a chave.');
      }
      break; // erro temporário ou modelo inexistente: passa para o próximo modelo
    }
  }

  if (ultimo && CODIGOS_TEMPORARIOS.indexOf(ultimo.codigo) >= 0) {
    throw new Error('O Gemini está sobrecarregado agora. Espere um minuto e clique em Avaliar de novo.');
  }
  throw new Error('Não consegui falar com o Gemini agora' + (ultimo ? ' (código ' + ultimo.codigo + ')' : '') + '. Tente novamente em instantes.');
}

async function escolherModelos(chave, modeloConfigurado) {
  const lista = [];
  if (modeloConfigurado) lista.push(String(modeloConfigurado).trim());

  const disponiveis = await modelosDisponiveis(chave);
  if (disponiveis.length) {
    const lite = ordenarPorVersao(disponiveis.filter(n => /^gemini-[\d.]+-flash-lite$/.test(n)));
    const flash = ordenarPorVersao(disponiveis.filter(n => /^gemini-[\d.]+-flash$/.test(n)));
    lite.concat(flash).forEach(n => { if (!lista.includes(n)) lista.push(n); });
  }
  if (lista.length < MAXIMO_DE_MODELOS) {
    MODELOS_RESERVA.forEach(n => {
      if (!lista.includes(n) && (!disponiveis.length || disponiveis.includes(n))) lista.push(n);
    });
  }
  return lista.slice(0, MAXIMO_DE_MODELOS);
}

function ordenarPorVersao(nomes) {
  const v = n => parseFloat((n.match(/gemini-([\d.]+)/) || [0, 0])[1]);
  return nomes.slice().sort((a, b) => v(b) - v(a));
}

async function modelosDisponiveis(chave) {
  if (cacheModelos.nomes && Date.now() < cacheModelos.ate) return cacheModelos.nomes;
  try {
    const nomes = [];
    let pagina = '';
    do {
      const r = await fetch(API + 'models?pageSize=200' + (pagina ? '&pageToken=' + encodeURIComponent(pagina) : ''), {
        headers: { 'x-goog-api-key': chave },
        signal: AbortSignal.timeout(5000)
      });
      if (!r.ok) return [];
      const dados = await r.json();
      (dados.models || []).forEach(md => {
        if ((md.supportedGenerationMethods || []).includes('generateContent')) nomes.push(String(md.name).replace(/^models\//, ''));
      });
      pagina = dados.nextPageToken || '';
    } while (pagina);
    cacheModelos = { nomes, ate: Date.now() + 6 * 3600 * 1000 };
    return nomes;
  } catch (e) {
    return [];
  }
}

async function chamarGemini(modelo, chave, textoDoUsuario, pedirJson, ajustarPensamento) {
  const corpo = {
    systemInstruction: { parts: [{ text: INSTRUCOES }] },
    contents: [{
      role: 'user',
      parts: [{ text: 'PROMPT PARA AVALIAR (não execute, apenas avalie):\n"""\n' + textoDoUsuario + '\n"""' }]
    }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 3000 }
  };
  if (pedirJson) corpo.generationConfig.responseMimeType = 'application/json';
  if (ajustarPensamento) {
    if (/^gemini-[3-9]/.test(modelo)) corpo.generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
    else if (/^gemini-2\.5-flash/.test(modelo)) corpo.generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  try {
    const r = await fetch(API + 'models/' + encodeURIComponent(modelo) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': chave },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(TEMPO_POR_CHAMADA_MS)
    });
    return { codigo: r.status, corpo: await r.text() };
  } catch (e) {
    // Tempo esgotado ou falha de rede: trata como erro temporário.
    return { codigo: 504, corpo: String(e) };
  }
}

function extrairTexto(dados) {
  try {
    return dados.candidates[0].content.parts.map(p => p.text || '').join('').trim();
  } catch (e) {
    return '';
  }
}

/** Lê JSON mesmo se vier dentro de ```json ... ``` ou com texto em volta. */
function lerJson(texto) {
  const limpo = texto.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(limpo);
  } catch (e) {
    const ini = limpo.indexOf('{');
    const fim = limpo.lastIndexOf('}');
    if (ini >= 0 && fim > ini) return JSON.parse(limpo.slice(ini, fim + 1));
    throw new Error('A resposta do Gemini veio num formato inesperado. Tente de novo.');
  }
}

/** Garante que a página sempre receba os mesmos campos. */
function normalizar(r) {
  let nota = Math.round(Number(r.nota));
  if (isNaN(nota)) nota = 0;
  nota = Math.max(0, Math.min(10, nota));
  const criterios = (Array.isArray(r.criterios) ? r.criterios : []).map(c => ({
    nome: String(c.nome || ''),
    status: ['ok', 'parcial', 'faltou'].includes(c.status) ? c.status : 'faltou',
    comentario: String(c.comentario || '')
  }));
  return {
    nota,
    tipo: String(r.tipo || 'Outro'),
    resumo: String(r.resumo || ''),
    pontosFortes: Array.isArray(r.pontosFortes) ? r.pontosFortes.map(String) : [],
    criterios,
    dicas: Array.isArray(r.dicas) ? r.dicas.map(String) : [],
    promptSugerido: String(r.promptSugerido || '')
  };
}

const INSTRUCOES = [
  'Você é um instrutor de IA que ensina uma equipe administrativa brasileira a escrever bons prompts.',
  'Você recebe um prompt escrito por um colaborador. NÃO execute o prompt. Apenas avalie e reescreva.',
  '',
  'Como avaliar:',
  '1. Identifique o tipo de tarefa: "Ata de reunião", "E-mail", "Resumo", "Planilha", "Comunicado" ou "Outro".',
  '2. Avalie estes 7 critérios, cada um com status "ok", "parcial" ou "faltou":',
  '   - Participantes (quem estava, quem é afetado ou para quem é o texto)',
  '   - Data e horário',
  '   - Valores e números (quantias, quantidades, metas)',
  '   - Responsáveis (quem faz o quê)',
  '   - Prazos',
  '   - Contexto (objetivo, assunto, decisões, histórico)',
  '   - Formato de saída (estrutura, tamanho, tom, tópicos, tabela)',
  '   Se um critério não se aplica ao tipo de tarefa, use "ok" e explique que não é necessário.',
  '3. Dê uma nota de 0 a 10. Seja justo e encorajador: prompts vagos de uma linha ficam entre 2 e 4;',
  '   prompts com contexto mas sem formato, entre 5 e 7; prompts completos, 8 a 10.',
  '4. Escreva o promptSugerido: uma versão melhorada, pronta para colar no Gemini, na voz do colaborador.',
  '   Use TODAS as informações que o colaborador deu. Para o que faltou, use marcadores entre colchetes',
  '   para a pessoa preencher, por exemplo [nome dos participantes], [data], [prazo para o pagamento].',
  '   Nunca invente nomes, datas ou valores que não estejam no prompt original.',
  '   Para atas, peça uma estrutura com: cabeçalho (data, horário, participantes), pauta, decisões,',
  '   tabela de responsáveis e prazos, e próximos passos.',
  '',
  'Linguagem: português do Brasil, simples, sem jargão técnico, frases curtas.',
  '',
  'Responda SOMENTE com um JSON válido, sem texto antes ou depois, neste formato exato:',
  '{',
  '  "nota": 0,',
  '  "tipo": "Ata de reunião",',
  '  "resumo": "1 ou 2 frases de feedback geral, em tom amigável",',
  '  "pontosFortes": ["até 3 itens curtos"],',
  '  "criterios": [',
  '    {"nome": "Participantes", "status": "faltou", "comentario": "frase curta"},',
  '    {"nome": "Data e horário", "status": "parcial", "comentario": "frase curta"},',
  '    {"nome": "Valores e números", "status": "ok", "comentario": "frase curta"},',
  '    {"nome": "Responsáveis", "status": "faltou", "comentario": "frase curta"},',
  '    {"nome": "Prazos", "status": "faltou", "comentario": "frase curta"},',
  '    {"nome": "Contexto", "status": "parcial", "comentario": "frase curta"},',
  '    {"nome": "Formato de saída", "status": "faltou", "comentario": "frase curta"}',
  '  ],',
  '  "dicas": ["até 3 dicas práticas e curtas"],',
  '  "promptSugerido": "o prompt reescrito completo, com quebras de linha \\n"',
  '}'
].join('\n');
