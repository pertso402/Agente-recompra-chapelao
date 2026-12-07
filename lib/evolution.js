import axios from 'axios';

// Duas instâncias/números distintos:
// - 'recompra' (padrão): número dedicado só a disparo — campanha, disparo
//   manual, demo de prospecção. É o que este projeto existe pra usar.
// - 'principal': o WhatsApp do agente de atendimento. Usado APENAS por
//   /api/notificar-status, pra notificação de pedido sair do mesmo número
//   onde o cliente já está conversando, não do número de disparo.
// Timeout generoso mas finito: enviar mídia exige que a Evolution baixe o vídeo
// e suba pro WhatsApp (~4s em condição normal), mas quando o servidor engasga
// a requisição fica pendurada e leva a função inteira junto.
const TIMEOUT_MS = 20000;

const clientes = {
  recompra: axios.create({
    baseURL: process.env.EVOLUTION_URL,
    headers: { apikey: process.env.EVOLUTION_KEY },
    timeout: TIMEOUT_MS,
  }),
  principal: axios.create({
    baseURL: process.env.EVOLUTION_URL,
    headers: { apikey: process.env.EVOLUTION_KEY_PRINCIPAL },
    timeout: TIMEOUT_MS,
  }),
};

const instancias = {
  recompra: process.env.EVOLUTION_INSTANCE,
  principal: process.env.EVOLUTION_INSTANCE_PRINCIPAL,
};

// Chips de disparo (07/12): cada cliente tem o SEU chip (clientes.chip_instancia_id)
// e toda oferta pra ele sai de lá. `origem` pode ser o nome de um papel
// ('recompra' | 'principal') ou { instancia: 'nome-na-evolution' }.
//
// Chave de cada chip, em ordem:
//   1. EVOLUTION_GLOBAL_KEY — a chave mestra da Evolution, vale pra todos.
//      Com ela, chip novo não exige variável nova.
//   2. EVOLUTION_KEY_<NOME> — chave só daquele chip (nome em maiúsculas, sem
//      espaço nem hífen: "chip-2" vira EVOLUTION_KEY_CHIP_2).
//   3. EVOLUTION_KEY, se o chip for o EVOLUTION_INSTANCE de sempre.
const clientesPorChave = new Map();
function clientePorChave(chave) {
  if (!clientesPorChave.has(chave)) {
    clientesPorChave.set(chave, axios.create({
      baseURL: process.env.EVOLUTION_URL,
      headers: { apikey: chave },
      timeout: TIMEOUT_MS,
    }));
  }
  return clientesPorChave.get(chave);
}

export function chaveDoChip(instancia, env = process.env) {
  const sufixo = String(instancia).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  return env.EVOLUTION_GLOBAL_KEY
    || env[`EVOLUTION_KEY_${sufixo}`]
    || (instancia === env.EVOLUTION_INSTANCE ? env.EVOLUTION_KEY : null)
    || null;
}

function resolver(origem) {
  if (origem && typeof origem === 'object') {
    const instancia = origem.instancia;
    const chave = instancia && chaveDoChip(instancia);
    if (!chave) {
      throw new Error(`Chip "${instancia}" sem chave da Evolution. Configure EVOLUTION_GLOBAL_KEY (ou EVOLUTION_KEY_${String(instancia).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}) na Vercel.`);
    }
    return { client: clientePorChave(chave), instancia };
  }
  const client = clientes[origem];
  const instancia = instancias[origem];
  if (!client || !instancia) {
    throw new Error(`Instância Evolution "${origem}" não configurada (faltam env vars).`);
  }
  return { client, instancia };
}

// A Evolution exige o número no formato internacional completo. Um número
// digitado como "44 99708-8509" (sem o 55) é aceito pela API e só falha lá na
// frente com 400 "exists: false" — por isso o DDI é reposto aqui, no ponto de
// entrada, em vez de confiar em quem digitou.
export function normalizarTelefone(telefone) {
  const digitos = String(telefone || '').replace(/\D/g, '');
  if (!digitos) return '';
  if (digitos.startsWith('55')) return digitos;
  // 10 dígitos = DDD + fixo/celular antigo; 11 = DDD + celular com o 9
  if (digitos.length === 10 || digitos.length === 11) return `55${digitos}`;
  return digitos; // números de outros países passam intactos
}

// Transforma o erro cru do axios ("Request failed with status code 400") na
// mensagem que a Evolution realmente devolveu, senão fica impossível saber se
// o problema foi número inválido, instância fora do ar ou payload recusado.
function erroEvolution(err, acao, instancia = '?') {
  const status = err.response?.status;
  const resp = err.response?.data;

  let detalhe =
    resp?.response?.message
      ? JSON.stringify(resp.response.message)
      : resp?.message || resp?.error || null;

  // Sem este fallback, um corpo de erro com formato inesperado some por
  // completo e sobra só "Request failed with status code 400" — foi
  // exatamente o que escondeu, por dias, uma instância desconectada.
  if (!detalhe && resp) {
    try {
      detalhe = typeof resp === 'string' ? resp : JSON.stringify(resp).slice(0, 300);
    } catch {
      /* corpo não serializável — cai na mensagem do axios abaixo */
    }
  }
  detalhe = detalhe || err.message;

  // A Evolution devolve 400 em dois casos que não têm nada a ver entre si:
  // sessão caída e número que simplesmente não existe no WhatsApp (o corpo vem
  // com "exists": false). Tratar todo 400 como queda de instância mandava
  // procurar QR code quando o problema era um telefone errado no cadastro.
  const numeroInexistente = /"exists"\s*:\s*false/i.test(detalhe);

  // 428 (Precondition Required) e "Connection Closed" são os sinais de sessão
  // caída de verdade — sessão expirada, celular offline, container reiniciado.
  // Aí a chave e a instância estão certas e o erro cru não sugere em momento
  // nenhum o que de fato resolve: reconectar lendo o QR code.
  const desconectada =
    !numeroInexistente && (status === 428 || /connection closed|connection lost/i.test(detalhe));

  let mensagem;
  if (desconectada) {
    mensagem = `instância "${instancia}" parece desconectada do WhatsApp — reconecte lendo o QR code no painel da Evolution. Detalhe: ${detalhe}`;
  } else if (numeroInexistente) {
    mensagem = `número não existe no WhatsApp (confira o cadastro; a instância "${instancia}" está normal). Detalhe: ${detalhe}`;
  } else {
    mensagem = detalhe;
  }

  const e = new Error(`Evolution (${acao}): ${mensagem}`);
  e.status = status;
  e.instancia = instancia;
  e.desconectada = desconectada;
  e.numeroInexistente = numeroInexistente;
  e.original = err;
  return e;
}

// Pergunta ao WhatsApp se o número existe de fato. Usado ANTES de criar cupom
// ou gerar áudio, pra não gastar API paga nem deixar cupom órfão no banco
// quando o número está errado.
export async function verificarNumeroWhatsapp(telefone, origem = 'recompra') {
  const number = normalizarTelefone(telefone);
  if (!number) return { existe: false, numero: '', motivo: 'Telefone vazio' };

  const { client, instancia } = resolver(origem);
  try {
    const { data } = await client.post(`/chat/whatsappNumbers/${instancia}`, {
      numbers: [number],
    });
    const info = Array.isArray(data) ? data[0] : null;
    return {
      existe: Boolean(info?.exists),
      numero: number,
      nomeWhatsapp: info?.name || null,
    };
  } catch (err) {
    throw erroEvolution(err, 'verificarNumero', instancia);
  }
}

export async function enviarTexto(telefone, texto, origem = 'recompra') {
  const number = normalizarTelefone(telefone);
  const { client, instancia } = resolver(origem);
  try {
    const { data } = await client.post(`/message/sendText/${instancia}`, {
      number,
      text: texto,
    });
    return data;
  } catch (err) {
    throw erroEvolution(err, 'enviarTexto', instancia);
  }
}

export async function enviarMidia(telefone, { url, tipo = 'video', legenda = '' }, origem = 'recompra') {
  const number = normalizarTelefone(telefone);
  const mediatype = tipo === 'video' ? 'video' : 'image';
  const { client, instancia } = resolver(origem);
  try {
    const { data } = await client.post(`/message/sendMedia/${instancia}`, {
      number,
      mediatype,
      media: url,
      caption: legenda,
    });
    return data;
  } catch (err) {
    throw erroEvolution(err, 'enviarMidia', instancia);
  }
}

export async function enviarAudio(telefone, audioBase64, origem = 'recompra') {
  const number = normalizarTelefone(telefone);
  const { client, instancia } = resolver(origem);
  try {
    const { data } = await client.post(`/message/sendWhatsAppAudio/${instancia}`, {
      number,
      audio: audioBase64,
    });
    return data;
  } catch (err) {
    throw erroEvolution(err, 'enviarAudio', instancia);
  }
}

// ─── STATUS DE ENTREGA / LEITURA ─────────────────────────────────────────────

// Ciclo de vida real de uma mensagem no WhatsApp. A Evolution acumula TODOS os
// ACKs recebidos numa lista — fora de ordem, repetidos, e com "EDITED" no meio,
// que não é estágio de entrega nenhum. Por isso o que vale é o estágio mais
// avançado já alcançado, nunca o último item da lista.
const RANK_ACK = { ERROR: 0, PENDING: 1, SERVER_ACK: 2, DELIVERY_ACK: 3, READ: 4, PLAYED: 5 };

const ACK_PARA_STATUS = {
  ERROR: 'falhou',
  PENDING: 'enviada',
  SERVER_ACK: 'enviada',
  DELIVERY_ACK: 'entregue',
  READ: 'lida',
  PLAYED: 'lida', // áudio ouvido implica mensagem aberta
};

export function statusDeAcks(acks) {
  let melhor = null;
  for (const item of acks || []) {
    const ack = item?.status;
    if (RANK_ACK[ack] === undefined) continue;
    if (melhor === null || RANK_ACK[ack] > RANK_ACK[melhor]) melhor = ack;
  }
  return melhor ? { ack: melhor, status: ACK_PARA_STATUS[melhor] } : null;
}

// Consulta o ACK de uma mensagem já enviada. Usa findMessages em vez de webhook
// de propósito: a instância de disparo já tem webhook apontado pro agente de
// atendimento, e redirecioná-lo pra cá arriscaria deixar o número sem quem
// responda as mensagens que chegam.
export async function consultarStatusMensagem(messageId, origem = 'recompra') {
  if (!messageId) return null;
  const { client, instancia } = resolver(origem);
  try {
    const { data } = await client.post(`/chat/findMessages/${instancia}`, {
      where: { key: { id: messageId } },
    });
    const registro = data?.messages?.records?.[0];
    if (!registro) return null;
    return statusDeAcks(registro.MessageUpdate);
  } catch (err) {
    throw erroEvolution(err, 'consultarStatus', instancia);
  }
}
