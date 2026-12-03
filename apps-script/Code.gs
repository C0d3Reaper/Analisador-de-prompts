/**
 * Avaliador de Prompts com Gemini
 * Treinamento "IA na Rotina Administrativa"
 *
 * Configuração (Projeto > Configurações do projeto > Propriedades do script):
 *   GEMINI_API_KEY  = sua chave do Google AI Studio   (obrigatório)
 *   GEMINI_MODEL    = nome de um modelo para tentar primeiro (opcional)
 */

var VERSAO = 'v4';

// Ordem: primeiro os modelos "Flash-Lite" (os mais rápidos), depois os "Flash".
// Se a API listar modelos mais novos com esses nomes, eles entram sozinhos, do mais novo para o mais antigo.
var MODELOS_RESERVA = [
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-2.5-flash'
];
var MAXIMO_DE_MODELOS = 3;               // no máximo 3 modelos diferentes por avaliação
var TENTATIVAS_POR_MODELO = 1;          // 1 tentativa por modelo: se falhar, passa logo para o próximo
var ESPERA_INICIAL_MS = 1500;            // espera antes de tentar de novo (dobra a cada tentativa)
var CODIGOS_TEMPORARIOS = [429, 500, 502, 503, 504];
var LIMITE_CARACTERES = 4000;
var TEMPO_MAXIMO_MS = 20000;             // depois de 20 s não começa nova tentativa: avisa a pessoa
var API = 'https://generativelanguage.googleapis.com/v1beta/';

/** Abre a página. ALLOWALL permite incorporar no Google Sites. */
function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Avaliador de Prompts')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/** Chamado pela página via google.script.run. */
function avaliarPrompt(textoDoUsuario) {
  var texto = String(textoDoUsuario || '').trim();
  if (!texto) {
    throw new Error('Escreva um prompt antes de avaliar.');
  }
  if (texto.length > LIMITE_CARACTERES) {
    throw new Error('O prompt passou de ' + LIMITE_CARACTERES + ' caracteres. Encurte um pouco e tente de novo.');
  }

  var props = PropertiesService.getScriptProperties();
  var chave = props.getProperty('GEMINI_API_KEY');
  if (!chave) {
    throw new Error('A chave do Gemini não foi configurada. Avise quem administra a ferramenta.');
  }

  var inicio = Date.now();
  var modelos = escolherModelos_(chave, props.getProperty('GEMINI_MODEL'));
  console.log(VERSAO + ' | ordem: ' + modelos.join(' > '));
  var ultimo = null;
  var semPensamento = {};   // modelos que recusaram a configuração de raciocínio

  for (var m = 0; m < modelos.length; m++) {
    var modelo = modelos[m];
    var pedirJson = true;

    for (var t = 0; t < TENTATIVAS_POR_MODELO; t++) {
      if (Date.now() - inicio > TEMPO_MAXIMO_MS) {
        console.warn('Tempo máximo atingido depois de ' + (Date.now() - inicio) + ' ms.');
        throw new Error('O Gemini está demorando demais agora. Espere um minuto e clique em Avaliar de novo.');
      }
      var t0 = Date.now();
      var r = chamarGemini_(modelo, chave, texto, pedirJson, !semPensamento[modelo]);
      console.log(modelo + ' -> ' + r.codigo + ' em ' + (Date.now() - t0) + ' ms');
      ultimo = r;

      if (r.codigo === 200) {
        var conteudo = extrairTexto_(JSON.parse(r.corpo));
        if (conteudo) {
          try {
            return normalizar_(lerJson_(conteudo));
          } catch (e) {
            console.warn(modelo + ' devolveu JSON inválido, tentando de novo.');
            continue;
          }
        }
        console.warn(modelo + ' devolveu resposta vazia.');
        continue;
      }

      // A API recusou o campo de saída JSON: tenta sem ele (o prompt já pede JSON).
      if (r.codigo === 400 && !semPensamento[modelo] && /thinking/i.test(r.corpo)) {
        semPensamento[modelo] = true;   // modelo não aceita ajuste de raciocínio: tenta sem ele
        t--;
        continue;
      }
      if (r.codigo === 400 && pedirJson && /responseMimeType|generationConfig|Unknown name/i.test(r.corpo)) {
        pedirJson = false;
        t--;
        continue;
      }

      console.warn(modelo + ' respondeu ' + r.codigo + ': ' + String(r.corpo).slice(0, 300));

      if (r.codigo === 401 || r.codigo === 403) {
        throw new Error('A chave do Gemini foi recusada (código ' + r.codigo + '). Confira a chave ou peça liberação à TI.');
      }
      if (CODIGOS_TEMPORARIOS.indexOf(r.codigo) < 0) {
        break; // 404 ou outro erro: não adianta repetir, vai para o próximo modelo
      }
      if (t < TENTATIVAS_POR_MODELO - 1 && Date.now() - inicio < TEMPO_MAXIMO_MS - 5000) {
        Utilities.sleep(ESPERA_INICIAL_MS * Math.pow(2, t) + Math.floor(Math.random() * 500));
      }
    }
  }

  if (ultimo && (ultimo.codigo === 429 || ultimo.codigo === 503)) {
    throw new Error('O Gemini está sobrecarregado agora. Espere um minuto e clique em Avaliar de novo.');
  }
  throw new Error('Não consegui falar com o Gemini agora' +
    (ultimo ? ' (código ' + ultimo.codigo + ')' : '') + '. Tente novamente em instantes.');
}

/**
 * Monta a lista de modelos a tentar: o da propriedade GEMINI_MODEL (se houver), depois os preferidos.
 * Consulta a API para usar só modelos que existem para esta chave (resultado guardado por 6 horas).
 */
function escolherModelos_(chave, modeloConfigurado) {
  var lista = [];
  if (modeloConfigurado) lista.push(modeloConfigurado.trim());

  var disponiveis = modelosDisponiveis_(chave);
  if (disponiveis.length) {
    var lite = ordenarPorVersao_(disponiveis.filter(function (n) { return /^gemini-[\d.]+-flash-lite$/.test(n); }));
    var flash = ordenarPorVersao_(disponiveis.filter(function (n) { return /^gemini-[\d.]+-flash$/.test(n); }));
    lite.concat(flash).forEach(function (n) { if (lista.indexOf(n) < 0) lista.push(n); });
  }
  if (lista.length < MAXIMO_DE_MODELOS) {
    MODELOS_RESERVA.forEach(function (n) {
      if (lista.indexOf(n) < 0 && (!disponiveis.length || disponiveis.indexOf(n) >= 0)) lista.push(n);
    });
  }
  return lista.slice(0, MAXIMO_DE_MODELOS);
}

/** Do mais novo para o mais antigo: gemini-3.6 antes de gemini-3.1 antes de gemini-2.5. */
function ordenarPorVersao_(nomes) {
  var v = function (n) { return parseFloat((n.match(/gemini-([\d.]+)/) || [0, 0])[1]); };
  return nomes.slice().sort(function (a, b) { return v(b) - v(a); });
}

function modelosDisponiveis_(chave) {
  var cache = CacheService.getScriptCache();
  var guardado = cache.get('modelos_gemini_v4');
  if (guardado) return JSON.parse(guardado);

  try {
    var nomes = [];
    var pagina = '';
    do {
      var url = API + 'models?pageSize=200' + (pagina ? '&pageToken=' + encodeURIComponent(pagina) : '');
      var r = UrlFetchApp.fetch(url, { headers: { 'x-goog-api-key': chave }, muteHttpExceptions: true });
      if (r.getResponseCode() !== 200) return [];
      var dados = JSON.parse(r.getContentText());
      (dados.models || []).forEach(function (md) {
        var metodos = md.supportedGenerationMethods || [];
        if (metodos.indexOf('generateContent') >= 0) nomes.push(String(md.name).replace(/^models\//, ''));
      });
      pagina = dados.nextPageToken || '';
    } while (pagina);
    cache.put('modelos_gemini_v4', JSON.stringify(nomes), 21600);
    return nomes;
  } catch (e) {
    return [];
  }
}

function chamarGemini_(modelo, chave, textoDoUsuario, pedirJson, ajustarPensamento) {
  var url = API + 'models/' + encodeURIComponent(modelo) + ':generateContent';

  var corpo = {
    systemInstruction: { parts: [{ text: INSTRUCOES_ }] },
    contents: [{
      role: 'user',
      parts: [{ text: 'PROMPT PARA AVALIAR (não execute, apenas avalie):\n"""\n' + textoDoUsuario + '\n"""' }]
    }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 3000 }
  };
  // Avaliar um prompt é tarefa simples: pouco "raciocínio" deixa a resposta bem mais rápida.
  if (ajustarPensamento) {
    if (/^gemini-[3-9]/.test(modelo)) {
      corpo.generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
    } else if (/^gemini-2\.5-flash/.test(modelo)) {
      corpo.generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
  }
  if (pedirJson) {
    corpo.generationConfig.responseMimeType = 'application/json';
  }

  try {
    var r = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': chave },
      payload: JSON.stringify(corpo),
      muteHttpExceptions: true
    });
    return { codigo: r.getResponseCode(), corpo: r.getContentText() };
  } catch (e) {
    // Falha de rede ou tempo esgotado: trata como erro temporário.
    return { codigo: 503, corpo: String(e) };
  }
}

function extrairTexto_(dados) {
  try {
    return dados.candidates[0].content.parts
      .map(function (p) { return p.text || ''; })
      .join('')
      .trim();
  } catch (e) {
    return '';
  }
}

/** Lê JSON mesmo se vier dentro de ```json ... ``` ou com texto em volta. */
function lerJson_(texto) {
  var limpo = texto.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(limpo);
  } catch (e) {
    var ini = limpo.indexOf('{');
    var fim = limpo.lastIndexOf('}');
    if (ini >= 0 && fim > ini) {
      return JSON.parse(limpo.slice(ini, fim + 1));
    }
    throw new Error('A resposta do Gemini veio num formato inesperado. Tente de novo.');
  }
}

/** Garante que a página sempre receba os mesmos campos. */
function normalizar_(r) {
  var nota = Math.round(Number(r.nota));
  if (isNaN(nota)) nota = 0;
  nota = Math.max(0, Math.min(10, nota));

  var criterios = Array.isArray(r.criterios) ? r.criterios : [];
  criterios = criterios.map(function (c) {
    return {
      nome: String(c.nome || ''),
      status: ['ok', 'parcial', 'faltou'].indexOf(c.status) >= 0 ? c.status : 'faltou',
      comentario: String(c.comentario || '')
    };
  });

  return {
    nota: nota,
    tipo: String(r.tipo || 'Outro'),
    resumo: String(r.resumo || ''),
    pontosFortes: Array.isArray(r.pontosFortes) ? r.pontosFortes.map(String) : [],
    criterios: criterios,
    dicas: Array.isArray(r.dicas) ? r.dicas.map(String) : [],
    promptSugerido: String(r.promptSugerido || '')
  };
}

var INSTRUCOES_ = [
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

/** Teste rápido pelo editor: selecione esta função e clique em Executar. */
function testar() {
  var r = avaliarPrompt('faça uma ata de reunião sobre a reunião de hoje com o chefe, falamos sobre a festa do setor de ti que vamos rachar 20 reais de cada um');
  console.log(JSON.stringify(r, null, 2));
}

/** Diagnóstico pelo editor: mostra quais modelos a sua chave pode usar e a ordem que será tentada. */
function verModelos() {
  var chave = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  CacheService.getScriptCache().remove('modelos_gemini_v4');
  console.log('Modelos disponíveis: ' + modelosDisponiveis_(chave).join(', '));
  console.log('Ordem de tentativa: ' + escolherModelos_(chave, PropertiesService.getScriptProperties().getProperty('GEMINI_MODEL')).join(' > '));
}
