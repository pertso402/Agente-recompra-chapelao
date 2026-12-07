import { createClient } from '@supabase/supabase-js';

const supabase = createClient(process.env.SUPA_URL, process.env.SUPA_SERVICE_KEY);

export async function buscarOuCriarClienteDemo({ nome, telefone }) {
  const { data: existente, error: errBusca } = await supabase
    .from('clientes')
    .select('*')
    .eq('telefone', telefone)
    .maybeSingle();
  if (errBusca) throw errBusca;
  if (existente) return existente;

  const { data: criado, error: errCriar } = await supabase
    .from('clientes')
    .insert({ nome, telefone, status_cadencia: 'ativo' })
    .select()
    .single();
  if (errCriar) throw errCriar;
  return criado;
}

export function diasSemComprar(ultimoPedido) {
  if (!ultimoPedido) return null;
  const ms = Date.now() - new Date(ultimoPedido).getTime();
  return Math.floor(ms / (1000 * 60 * 60 * 24));
}

export async function listarClientesElegiveis({ diasMinimo = 7 } = {}) {
  const { data, error } = await supabase
    .from('clientes')
    .select('id, nome, telefone, endereco, total_pedidos, total_gasto, ultimo_pedido, status_cadencia, ultima_oferta_enviada_em, cadencia_pausada_ate')
    .neq('status_cadencia', 'bloqueado')
    .not('ultimo_pedido', 'is', null)
    .order('ultimo_pedido', { ascending: true });

  if (error) throw error;

  const agora = Date.now();
  return (data || [])
    .map((c) => ({ ...c, dias_sem_comprar: diasSemComprar(c.ultimo_pedido) }))
    .filter((c) => c.dias_sem_comprar >= diasMinimo)
    .filter((c) => !c.cadencia_pausada_ate || new Date(c.cadencia_pausada_ate).getTime() < agora);
}

export async function buscarCliente(clienteId) {
  const { data, error } = await supabase
    .from('clientes')
    .select('*')
    .eq('id', clienteId)
    .single();
  if (error) throw error;
  return data;
}

export async function pausarCliente(clienteId, ate = null) {
  const { error } = await supabase
    .from('clientes')
    .update({
      status_cadencia: ate ? 'pausado' : 'pausado',
      cadencia_pausada_ate: ate,
    })
    .eq('id', clienteId);
  if (error) throw error;
}

export async function reativarCliente(clienteId) {
  const { error } = await supabase
    .from('clientes')
    .update({ status_cadencia: 'ativo', cadencia_pausada_ate: null })
    .eq('id', clienteId);
  if (error) throw error;
}

export async function buscarUltimoPedidoComItens(clienteId) {
  const { data: pedido, error } = await supabase
    .from('pedidos')
    .select('*')
    .eq('cliente_id', clienteId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!pedido) return null;

  const { data: itens, error: errItens } = await supabase
    .from('itens_pedido')
    .select('id, produto_id, nome_produto, quantidade, preco_unitario, total')
    .eq('pedido_id', pedido.id);
  if (errItens) throw errItens;

  let produtoDestaque = null;
  const primeiroComProduto = (itens || []).find((i) => i.produto_id);
  if (primeiroComProduto) {
    const { data: produto } = await supabase
      .from('produtos')
      .select('id, nome, categoria, imagem_url, video_url')
      .eq('id', primeiroComProduto.produto_id)
      .maybeSingle();
    produtoDestaque = produto || null;
  }

  return { pedido, itens: itens || [], produtoDestaque };
}

const PALAVRAS_CUPOM = ['FOME', 'BORA', 'QUERO', 'SIM', 'TOPA', 'VEM', 'MASSA', 'BOA'];

function gerarCodigoCupom() {
  const palavra = PALAVRAS_CUPOM[Math.floor(Math.random() * PALAVRAS_CUPOM.length)];
  const numero = Math.floor(Math.random() * 90 + 10); // 2 dígitos, evita colisão
  return `${palavra}${numero}`;
}

export async function criarCupom({
  clienteId,
  descontoPercentual = 0,
  validoAteDias = 7,
  tipo = 'desconto_percentual',
  descricao = null,
  itensPermitidos = null,
}) {
  const validoAte = new Date(Date.now() + validoAteDias * 86400000).toISOString().slice(0, 10);

  for (let tentativa = 0; tentativa < 5; tentativa++) {
    const codigo = gerarCodigoCupom();
    const { data, error } = await supabase
      .from('cupons')
      .insert({
        cliente_id: clienteId,
        codigo,
        desconto_percentual: descontoPercentual,
        valido_ate: validoAte,
        tipo,
        descricao,
        itens_permitidos: itensPermitidos,
      })
      .select()
      .single();

    if (!error) return data;
    if (error.code !== '23505') throw error; // não é colisão de código único, propaga o erro
  }

  throw new Error('Não foi possível gerar um código de cupom único após várias tentativas');
}

// Apaga um cupom que nunca chegou a virar mensagem. O código do cupom entra no
// texto da copy, então ele precisa existir ANTES do envio — e quando a geração
// ou o envio falham ele fica no banco sem oferta nenhuma. Como a seleção de
// leads exclui quem tem cupom válido e não usado, cada falha tirava um lead da
// fila por 7 dias sem ter mandado nada pra ele.
export async function removerCupom(cupomId) {
  if (!cupomId) return;
  const { error } = await supabase
    .from('cupons')
    .delete()
    .eq('id', cupomId)
    .eq('usado', false); // nunca apagar cupom que já foi resgatado
  if (error) throw error;
}

// ─── MÍDIA DO BUFFET DO DIA ───────────────────────────────────────────────────

function hojeSaoPaulo() {
  // pt-BR/São Paulo em vez de UTC: às 21h de Brasília o UTC já virou o dia
  // seguinte, e a campanha buscaria a mídia de um dia que ainda não existe.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

export async function buscarMidiaDoDia(data = null) {
  const dia = data || hojeSaoPaulo();
  const { data: midia, error } = await supabase
    .from('midia_do_dia')
    .select('*')
    .eq('data', dia)
    .eq('ativo', true)
    .maybeSingle();
  if (error) throw error;

  // Devolve SÓ a mídia do dia, sem fallback. Quem dispara usa
  // buscarMidiaParaCampanha(), que decide o que fazer quando ela falta.
  return midia || null;
}

// A campanha prefere o vídeo do dia, mas NÃO para quando ele falta: cai no
// vídeo de produto (a marmita sendo montada na cozinha).
//
// A regra anterior era o contrário — sem vídeo do dia, a campanha parava, com o
// argumento de que vídeo genérico entrega disparo automático. O custo real
// disso ficou medido: a última mídia subiu em 19/09 e a campanha passou DOZE
// DIAS sem disparar nada, sem ninguém perceber. Zero mensagem é pior que
// mensagem com o vídeo de produto.
//
// E o vídeo padrão não destoa da copy: o prompt já descreve "o VÍDEO REAL da
// marmita sendo montada na cozinha" e proíbe a palavra "buffet" — é exatamente
// este vídeo que ele tem em mente.
export async function buscarMidiaParaCampanha() {
  return (await buscarMidiaDoDia()) || (await buscarMidiaPadrao());
}

export async function buscarMidiaPadrao() {
  const { data: midia, error } = await supabase
    .from('midia_padrao_campanha')
    .select('*')
    .eq('chave', 'padrao')
    .eq('ativo', true)
    .maybeSingle();
  if (error) throw error;
  return midia || null;
}

export async function salvarMidiaDoDia({ videoUrl, tipo = 'video', data = null }) {
  const dia = data || hojeSaoPaulo();
  const { data: midia, error } = await supabase
    .from('midia_do_dia')
    .upsert({ data: dia, video_url: videoUrl, tipo, ativo: true }, { onConflict: 'data' })
    .select()
    .single();
  if (error) throw error;
  return midia;
}

export async function uploadMidiaBuffet({ buffer, contentType, extensao }) {
  const dia = hojeSaoPaulo();
  const caminho = `${dia}/buffet-${Date.now()}.${extensao}`;

  const { error } = await supabase.storage
    .from('buffet-videos')
    .upload(caminho, buffer, { contentType, upsert: true });
  if (error) throw error;

  const { data } = supabase.storage.from('buffet-videos').getPublicUrl(caminho);
  return data.publicUrl;
}

// ─── CAMPANHA ─────────────────────────────────────────────────────────────────

export async function listarLeadsCampanha({ limite = 20, tipoOferta = 'brinde', tags = null } = {}) {
  const { data, error } = await supabase.rpc('campanha_selecionar_leads', {
    p_limite: limite,
    p_tipo_oferta: tipoOferta,
    p_tipo_cupom: 'brinde',
    p_tags: tags,
  });
  if (error) throw error;
  return data || [];
}

// Tira de circulação um contato cujo número não existe no WhatsApp. Sem isso
// ele seria sorteado de novo a cada tick do cron e a janela do almoço se
// esgotaria tentando entregar pra um número morto.
export async function marcarWhatsappInvalido(clienteId) {
  const { data: atual } = await supabase.from('clientes').select('tags').eq('id', clienteId).maybeSingle();
  const tags = new Set([...(atual?.tags || []), 'whatsapp_invalido']);

  const { error } = await supabase
    .from('clientes')
    .update({ status_cadencia: 'inativo', tags: Array.from(tags) })
    .eq('id', clienteId);
  if (error) throw error;
}

export async function contarEnviadosHoje(tipoOferta = 'brinde') {
  const { data, error } = await supabase.rpc('campanha_enviados_hoje', { p_tipo_oferta: tipoOferta });
  if (error) throw error;
  return Number(data) || 0;
}

// Minutos desde o último disparo de campanha (qualquer status), pra impor um
// intervalo mínimo real entre mensagens — a lógica de ritmo (deveDispararAgora)
// é probabilística e na reta final da janela ignora o jitter de propósito pra
// garantir a meta, então sozinha ela não GARANTE espaçamento; isso aqui garante.
export async function minutosDesdeUltimoEnvio(tipoOferta = 'brinde') {
  const { data, error } = await supabase
    .from('ofertas_enviadas')
    .select('enviado_em')
    .eq('tipo_oferta', tipoOferta)
    .order('enviado_em', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!data) return Infinity;
  return (Date.now() - new Date(data.enviado_em).getTime()) / 60000;
}

// Incentivo (brinde) da campanha — editável pelo painel, sem precisar de
// deploy de código pra trocar o que é oferecido.
export async function buscarConfigIncentivo() {
  const { data, error } = await supabase
    .from('campanha_config')
    .select('descricao, itens_permitidos, updated_at')
    .eq('chave', 'incentivo_padrao')
    .maybeSingle();
  if (error) throw error;
  return data;
}

// Catálogo pra escolher o incentivo — mostra o cardápio inteiro, não só
// bebida/sobremesa, porque o incentivo pode virar qualquer coisa no futuro.
// Precisa bater EXATAMENTE com produtos.nome: é por nome que o agente de
// atendimento e o painel de pedido manual conferem o que pode sair como
// cortesia, então um seletor evita erro de digitação que um campo livre teria.
export async function listarProdutosParaBrinde() {
  const { data, error } = await supabase
    .from('produtos')
    .select('id, nome, categoria')
    .eq('disponivel', true)
    .order('categoria')
    .order('nome');
  if (error) throw error;
  return data || [];
}

export async function salvarConfigIncentivo({ descricao, itensPermitidos }) {
  const { data, error } = await supabase
    .from('campanha_config')
    .update({ descricao, itens_permitidos: itensPermitidos, updated_at: new Date().toISOString() })
    .eq('chave', 'incentivo_padrao')
    .select()
    .single();
  if (error) throw error;
  return data;
}


// Modo da campanha: 'roleta' (convite em texto -> resposta -> link) ou 'video'
// (o disparo antigo). Fica no banco e não em env var porque trocar de modo é
// decisão de operação — no meio de um teste, voltar atrás não pode depender de
// deploy.
export async function buscarModoCampanha() {
  const { data, error } = await supabase
    .from('campanha_config')
    .select('descricao')
    .eq('chave', 'modo_campanha')
    .maybeSingle();
  if (error) throw error;
  // O padrão é VÍDEO. Antes era roleta, e isso era uma armadilha: apagar ou
  // esvaziar a linha de config devolvia a campanha pro formato que converte
  // menos, sem ninguém pedir. Medido em 30 dias: vídeo + legenda converteu
  // 7,0% em agosto e 3,9% em setembro; a roleta, 2,1% contando os prêmios que
  // de fato viraram venda. A roleta agora só roda se alguém escrever 'roleta'
  // ali de propósito.
  return data?.descricao === 'roleta' ? 'roleta' : 'video';
}

// Contexto do dia em texto livre — clima, feriado, dia de pagamento, o que for.
// Fica no banco e não no código porque muda todo dia: hardcodar "está frio"
// significaria mandar isso numa quinta de 32 graus. Vazio é o normal, e aí a
// copy simplesmente não menciona nada.
export async function buscarContextoDoDia() {
  const { data, error } = await supabase
    .from('campanha_config')
    .select('descricao, updated_at')
    .eq('chave', 'contexto_do_dia')
    .maybeSingle();
  if (error) throw error;

  const texto = (data?.descricao || '').trim();
  if (!texto) return null;

  // Contexto tem validade curta: o clima de ontem numa mensagem de hoje é pior
  // do que não citar clima nenhum. Se ninguém atualizou hoje, ignora.
  const atualizado = data.updated_at ? new Date(data.updated_at) : null;
  if (!atualizado) return null;
  const mesmoDia =
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(atualizado) ===
    hojeSaoPaulo();

  return mesmoDia ? texto : null;
}

// Reivindica a resposta do lead ao convite e marca o link como enviado, numa
// operação atômica no banco. É atômico de propósito: duas mensagens seguidas do
// mesmo cliente (ou um retry do Evolution) chegariam quase juntas, e sem isso a
// pessoa receberia o link duas vezes.
export async function reivindicarRespostaRoleta(telefone, resposta) {
  const { data, error } = await supabase.rpc('roleta_reivindicar_resposta', {
    p_telefone: telefone,
    p_resposta: resposta || null,
  });
  if (error) throw error;
  return (data && data[0]) || null;
}

// Desfaz a reivindicação quando o envio do link falha. Sem isso o lead ficaria
// marcado como "link enviado" tendo recebido só a pergunta, e nunca mais
// entraria no fluxo — um silêncio que ninguém notaria.
export async function devolverRespostaRoleta(ofertaId) {
  const { error } = await supabase
    .from('ofertas_enviadas')
    .update({ link_enviado_em: null })
    .eq('id', ofertaId);
  if (error) throw error;
}

export async function buscarFunilRoleta() {
  const [resumo, linhas] = await Promise.all([
    supabase.from('campanha_roleta_resumo').select('*').maybeSingle(),
    supabase.from('campanha_roleta_funil').select('*').order('enviado_em', { ascending: false }).limit(200),
  ]);
  if (resumo.error) throw resumo.error;
  if (linhas.error) throw linhas.error;
  return { resumo: resumo.data, linhas: linhas.data || [] };
}


// Candidatos ao gatilho pós-primeira-compra (ver selecionar_pos_primeira_compra).
export async function listarPosPrimeiraCompra({ limite = 5, dias = 4 } = {}) {
  const { data, error } = await supabase.rpc('selecionar_pos_primeira_compra', {
    p_limite: limite,
    p_dias: dias,
  });
  if (error) throw error;
  return data || [];
}

// Incentivo próprio, separado do da campanha: são públicos diferentes e o dono
// precisa poder calibrar um sem mexer no outro.
export async function buscarIncentivoPosCompra() {
  const { data, error } = await supabase
    .from('campanha_config')
    .select('descricao, itens_permitidos')
    .eq('chave', 'incentivo_pos_primeira_compra')
    .maybeSingle();
  if (error) throw error;
  return data;
}


// Candidatos ao lembrete de prêmio (ver selecionar_lembrete_premio).
export async function listarLembretesPremio({ limite = 5, minutos = 25 } = {}) {
  const { data, error } = await supabase.rpc('selecionar_lembrete_premio', {
    p_limite: limite,
    p_minutos: minutos,
  });
  if (error) throw error;
  return data || [];
}

// Marca o lembrete como enviado ANTES do envio, de forma atômica. Perder a
// corrida significa que outro tick já pegou essa pessoa — some sem mandar nada,
// que é melhor que mandar dois lembretes.
export async function reivindicarLembretePremio(resgateId) {
  const { data, error } = await supabase.rpc('reivindicar_lembrete_premio', {
    p_resgate_id: resgateId,
  });
  if (error) throw error;
  return data === true;
}

// Devolve a reivindicação quando o envio falha, senão a pessoa nunca mais
// receberia o lembrete — e é uma vez por resgate.
export async function devolverLembretePremio(resgateId) {
  const { error } = await supabase
    .from('roleta_resgates')
    .update({ lembrete_enviado_em: null })
    .eq('id', resgateId);
  if (error) throw error;
}

// Vídeo pro lembrete: prefere o do dia, cai no padrão se ninguém subiu. Aqui o
// fallback FAZ sentido, ao contrário da campanha: a mensagem não promete "olha
// a comida de hoje", ela lembra de um prêmio que já está na mão. Vídeo genérico
// é melhor que lembrete nenhum.
export async function buscarVideoParaLembrete() {
  return (await buscarMidiaDoDia()) || (await buscarMidiaPadrao());
}

export { hojeSaoPaulo };

export async function marcarCupomUsado(codigo, pedidoId = null) {
  const { data, error } = await supabase
    .from('cupons')
    .update({ usado: true, pedido_id: pedidoId })
    .eq('codigo', codigo)
    .eq('usado', false)
    .select()
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function buscarCupomPorCodigo(codigo) {
  const { data, error } = await supabase
    .from('cupons')
    .select('*')
    .eq('codigo', codigo)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function registrarOfertaEnviada({
  clienteId,
  diasSemComprar,
  tipoOferta = 'reconexao',
  descontoPercentual = 0,
  cupomId = null,
  cupomCodigo = null,
  mensagemVideo = null,
  mensagemAudio = null,
  mensagemCta,
  etapaSequencia = 0,
  whatsappMessageId = null,
  instanciaId = null,
}) {
  const { data, error } = await supabase
    .from('ofertas_enviadas')
    .insert({
      cliente_id: clienteId,
      instancia_id: instanciaId,
      faixa_cadencia: diasSemComprar,
      dias_sem_comprar: diasSemComprar,
      tipo_oferta: tipoOferta,
      desconto_percentual: descontoPercentual,
      cupom_id: cupomId,
      cupom_codigo: cupomCodigo,
      mensagem_video: mensagemVideo,
      mensagem_audio: mensagemAudio,
      mensagem_cta: mensagemCta,
      etapa_sequencia: etapaSequencia,
      whatsapp_message_id: whatsappMessageId,
      // O envio só confirma que a Evolution aceitou; entrega e leitura chegam
      // depois, por consulta de ACK (ver /api/status-mensagens).
      status_entrega: whatsappMessageId ? 'enviada' : null,
    })
    .select()
    .single();
  if (error) throw error;

  await supabase
    .from('clientes')
    .update({ ultima_oferta_enviada_em: new Date().toISOString(), ultima_faixa_enviada: diasSemComprar })
    .eq('id', clienteId);

  return data;
}

// ─── STATUS DE ENTREGA / LEITURA ─────────────────────────────────────────────

// Só ofertas que ainda podem mudar de estado: 'lida' e 'falhou' são finais.
// A janela de dias existe porque o ACK de leitura não chega semanas depois — e
// sem o corte a consulta cresceria para sempre junto com a tabela.
export async function listarOfertasSemStatusFinal({ dias = 5, limite = 60 } = {}) {
  const desde = new Date(Date.now() - dias * 86400000).toISOString();
  const { data, error } = await supabase
    .from('ofertas_enviadas')
    .select('id, whatsapp_message_id, status_entrega, enviado_em, chip:cw_instances(provider_name)')
    .not('whatsapp_message_id', 'is', null)
    .gte('enviado_em', desde)
    .or('status_entrega.is.null,status_entrega.in.(enviada,entregue)')
    .order('enviado_em', { ascending: false })
    .limit(limite);
  if (error) throw error;
  return data || [];
}

export async function atualizarStatusEntrega(ofertaId, status) {
  const agora = new Date().toISOString();
  const campos = { status_entrega: status, status_checado_em: agora };

  // Carimba o momento em que o estágio foi observado. Não é o instante exato do
  // ACK (a consulta é em lote), mas dá a ordem de grandeza do tempo até abrir.
  if (status === 'entregue') campos.entregue_em = agora;
  if (status === 'lida') {
    campos.lida_em = agora;
    campos.entregue_em = agora; // lida implica entregue, mesmo sem ver o ACK intermediário
  }

  const { error } = await supabase
    .from('ofertas_enviadas')
    .update(campos)
    .eq('id', ofertaId);
  if (error) throw error;
}

// Só marca o "checado_em" — usado quando a Evolution ainda não tem ACK nenhum
// pra mensagem, pra não reconsultar as mesmas em sequência.
export async function marcarStatusChecado(ofertaId) {
  const { error } = await supabase
    .from('ofertas_enviadas')
    .update({ status_checado_em: new Date().toISOString() })
    .eq('id', ofertaId);
  if (error) throw error;
}

export default supabase;

// ─── CHIP FIXO DO CLIENTE ────────────────────────────────────────────────────
// Toda oferta pra uma pessoa sai do MESMO chip, pra ela não receber oferta de
// vários números (pedido do dono em 07/12). Na primeira oferta o banco atribui
// o chip de campanha conectado que menos enviou hoje; depois disso ele é fixo.
//
// Volta null quando não há chip de campanha conectado. `disponivel: false`
// quando o cliente já tem chip mas ele está fora do ar ou saiu da campanha:
// aí NÃO se manda de outro número — o cliente espera o chip voltar.
export async function chipDoCliente(clienteId) {
  const { data, error } = await supabase.rpc('campanha_chip_do_cliente', { p_cliente_id: clienteId });
  if (error) throw error;
  const linha = Array.isArray(data) ? data[0] : data;
  if (!linha?.instancia) return null;
  return {
    id: linha.instancia_id,
    instancia: linha.instancia,
    disponivel: Boolean(linha.disponivel),
    novo: Boolean(linha.novo),
  };
}

// Mesma regra, pra quem só quer saber "por onde mandar": devolve a origem pronta
// pro lib/evolution, ou estoura com o motivo (sem chip conectado, ou o chip
// fixo deste cliente fora do ar — nesse caso NÃO se troca de número).
export async function origemDoCliente(clienteId) {
  const chip = await chipDoCliente(clienteId);
  if (!chip) throw new Error('Nenhum chip de campanha conectado (cw_instances.campanha).');
  if (!chip.disponivel) {
    const e = new Error(`O chip deste cliente ("${chip.instancia}") está fora do ar ou fora da campanha. A mensagem não sai de outro número.`);
    e.chipForaDoAr = true;
    throw e;
  }
  return { chip, origem: { instancia: chip.instancia } };
}

// Marca LOGO ANTES de enviar. A central do atendimento vê a mensagem saindo
// pelo chip e, sem isso, acha que é a equipe respondendo pelo celular — e
// pausa a IA justo na conversa em que o cliente vai responder a oferta.
export async function marcarDisparoIniciado(clienteId) {
  if (!clienteId) return;
  const { error } = await supabase
    .from('clientes')
    .update({ disparo_iniciado_em: new Date().toISOString() })
    .eq('id', clienteId);
  if (error) throw error;
}
