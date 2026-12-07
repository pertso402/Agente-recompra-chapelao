import {
  buscarCliente,
  buscarUltimoPedidoComItens,
  criarCupom,
  registrarOfertaEnviada,
  diasSemComprar,
  origemDoCliente,
  marcarDisparoIniciado,
} from '../../../lib/supabase';
import { enviarMidia, enviarTexto, enviarAudio, verificarNumeroWhatsapp } from '../../../lib/evolution';
import { gerarMensagemRecompra } from '../../../lib/openai';
import { gerarAudioBase64 } from '../../../lib/elevenlabs';

export async function POST(request) {
  try {
    const { clienteId, descontoPercentual = 15 } = await request.json();
    if (!clienteId) {
      return Response.json({ error: 'clienteId é obrigatório' }, { status: 400 });
    }

    const cliente = await buscarCliente(clienteId);
    if (!cliente) {
      return Response.json({ error: 'Cliente não encontrado' }, { status: 404 });
    }

    const ultimo = await buscarUltimoPedidoComItens(clienteId);
    if (!ultimo) {
      return Response.json({ error: 'Cliente não tem pedidos anteriores' }, { status: 400 });
    }

    // Valida o WhatsApp antes de criar cupom e gastar OpenAI/ElevenLabs —
    // número inativo deixaria cupom órfão no banco e a oferta contabilizada
    // como enviada sem nunca ter chegado no cliente.
    // Chip fixo do cliente: o disparo manual sai do mesmo número das ofertas
    // automáticas, pra pessoa nunca receber de dois números.
    let chipOrigem;
    try {
      chipOrigem = await origemDoCliente(clienteId);
    } catch (err) {
      return Response.json({ error: err.message }, { status: 409 });
    }
    const { chip, origem } = chipOrigem;
    const check = await verificarNumeroWhatsapp(cliente.telefone, origem);
    if (!check.existe) {
      return Response.json(
        { error: `O WhatsApp ${check.numero || cliente.telefone} não está ativo. Confira o cadastro do cliente.` },
        { status: 400 }
      );
    }

    const dias = diasSemComprar(cliente.ultimo_pedido);
    const cupom = await criarCupom({ clienteId, descontoPercentual });

    const { audio: textoAudio, cta: textoCta } = await gerarMensagemRecompra({
      cliente,
      ultimoPedido: ultimo.pedido,
      itens: ultimo.itens,
      diasSemComprar: dias,
      cupom,
    });

    await marcarDisparoIniciado(clienteId);
    let audioEnviado = false;
    const audioBase64 = await gerarAudioBase64(textoAudio);
    if (audioBase64) {
      await enviarAudio(cliente.telefone, audioBase64, origem);
      audioEnviado = true;
    }

    const midiaUrl = ultimo.produtoDestaque?.video_url || ultimo.produtoDestaque?.imagem_url || null;
    if (midiaUrl) {
      await enviarMidia(cliente.telefone, {
        url: midiaUrl,
        tipo: ultimo.produtoDestaque?.video_url ? 'video' : 'image',
        legenda: textoCta,
      }, origem);
    } else {
      await enviarTexto(cliente.telefone, textoCta, origem);
    }

    const oferta = await registrarOfertaEnviada({
      clienteId,
      diasSemComprar: dias,
      tipoOferta: 'reconexao',
      descontoPercentual,
      cupomId: cupom.id,
      cupomCodigo: cupom.codigo,
      mensagemVideo: midiaUrl,
      mensagemAudio: audioEnviado ? textoAudio : null,
      mensagemCta: textoCta,
      instanciaId: chip.id,
    });

    return Response.json({ sucesso: true, oferta, cupom, mensagemCta: textoCta, mensagemAudio: textoAudio });
  } catch (err) {
    console.error('Erro ao disparar recompra:', err);
    return Response.json({ error: err.message || 'Erro interno' }, { status: 500 });
  }
}
