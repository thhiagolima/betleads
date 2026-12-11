// MCP de jornadas (docs/superpowers/specs/2026-12-11-mcp-jornadas-design.md
// §6.1): the read tools of the `jornadas` area.
//
// CONTRACT (same shape as ../ops/registry.server OpsToolDef): the server
// registers each entry only when the identity has the `jornadas` area, with
// `readOnlyHint: true`, and on each call runs rate limit → assertArea
// ("jornadas") → `run` → mcp_call_log row → result. Unlike operação, results
// are NOT passed through assertSemDadosPessoais: lead name and phone are
// allowed in this area (decision 5). A tool's `run` parses its own args and
// goes through ./common.server (resolverCasa / casaDaJornada) before reading.
import type { z } from "zod";

import type { McpIdentity } from "../access.server";
import { jornadasInput } from "../ops/jornadas.server";
import {
  jornadaFila,
  jornadaFilaInput,
  jornadaLeads,
  jornadaLeadsInput,
  LEADS_MAX,
  LEADS_PADRAO,
  leadJornadas,
  leadJornadasInput,
} from "./tools-fila.server";
import {
  estimativaAtivacao,
  estimativaAtivacaoInput,
  jornadaDetalhe,
  jornadaDetalheInput,
  jornadaEtapasInput,
  jornadaEtapasResultados,
  limitesContato,
  limitesContatoInput,
  listarJornadas,
} from "./tools-jornada.server";

export type JornadasToolDef = {
  /** Tool name, snake_case pt-BR. */
  name: string;
  title: string;
  /** What Claude reads to pick the tool (pt-BR). */
  description: string;
  inputSchema: z.ZodObject;
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any -- each tool narrows its own args via inputSchema */
  run(identity: McpIdentity, args: any): Promise<unknown>;
};

const CASA_JORNADA = "casa: id da casa; jornada: id da jornada (de listar_jornadas).";

export const JORNADAS_TOOLS: JornadasToolDef[] = [
  {
    name: "listar_jornadas",
    title: "Listar jornadas",
    description:
      "Jornadas de uma casa, de um grupo ou de todas as casas que você vê, com status, gatilho, limite diário, inscritos e envios desde o início e a receita recuperada. Cada jornada traz revisao_aberta ({id, versao} da revisão em rascunho, ou null) e revisao_de (quando a linha é ela mesma uma revisão). " +
      "escopo: {tipo: casa|grupo, id} ou {tipo: todas}. status: draft|active|paused|archived. periodo (opcional): acrescenta os números da Central de Resultados do período. Comece por aqui e depois use jornada_detalhe.",
    inputSchema: jornadasInput,
    run: (identity, args) => listarJornadas(identity, args),
  },
  {
    name: "jornada_detalhe",
    title: "Detalhe da jornada",
    description: `Configuração completa de uma jornada em português (gatilho, regras de entrada e saída, limite diário, intervalo, prioridade, trava, término, holdout, express e cada etapa: texto do SMS e variantes, se tem link, template de e-mail, áudio, esperas e fim com volta), métricas desde o início (inscritos por status, saídas por motivo, inscritos por etapa, enviados por canal, custo em BRL, receita recuperada, ROI), o horário de envio e a revisão aberta com as diferenças para a original. ${CASA_JORNADA}`,
    inputSchema: jornadaDetalheInput,
    run: (identity, args) => jornadaDetalhe(identity, args),
  },
  {
    name: "jornada_etapas_resultados",
    title: "Resultados por etapa",
    description: `Resultados de cada etapa da jornada no período (Central de Resultados, recalculada a cada 15 min): enviados, falhas, custo em BRL, destinatários, cliques humanos, conversões diretas e receita direta. Posição -1 = sem etapa. Use para achar a etapa que rende pior. ${CASA_JORNADA} periodo: {preset: today|yesterday|7d|month} ou {inicio, fim} (AAAA-MM-DD).`,
    inputSchema: jornadaEtapasInput,
    run: (identity, args) => jornadaEtapasResultados(identity, args),
  },
  {
    name: "jornada_fila",
    title: "Fila da jornada",
    description: `Onde os leads estão agora: inscritos ativos, esperando, segurados por prioridade (com a jornada que venceu) e falhas, por etapa; segurados por falta de saldo na carteira; e os próximos envios das próximas 24 h por hora (Brasília). ${CASA_JORNADA}`,
    inputSchema: jornadaFilaInput,
    run: (identity, args) => jornadaFila(identity, args),
  },
  {
    name: "jornada_leads",
    title: "Leads da jornada",
    description: `Inscrições da jornada, das mais novas para as mais antigas, com nome, telefone, id externo, status, etapa, entrada, próximo envio, motivo de saída, volta (loop) e holdout. Filtros: status, etapa (posição). limite: padrão ${LEADS_PADRAO}, máximo ${LEADS_MAX}; truncado diz se havia mais. ${CASA_JORNADA}`,
    inputSchema: jornadaLeadsInput,
    run: (identity, args) => jornadaLeads(identity, args),
  },
  {
    name: "lead_jornadas",
    title: "Jornadas de um lead",
    description:
      "O que a ficha do jogador mostra: as jornadas do lead (até 40, em andamento primeiro, com etapa, próximo envio e motivo de saída), os SMS recebidos nas últimas 24 h e 7 dias contra os limites da casa e o último SMS. casa: id da casa; telefone (com DDD) ou id_externo. Se o telefone for de mais de um jogador, devolve os candidatos para escolher pelo id_externo.",
    inputSchema: leadJornadasInput,
    run: (identity, args) => leadJornadas(identity, args),
  },
  {
    name: "limites_contato",
    title: "Limites de contato",
    description:
      "Limites de mensagens por lead da casa, valendo para todas as jornadas: máximo em 24 h, máximo em 7 dias e a regra de lead morto (ligada e quantas mensagens sem resposta). casa: id da casa.",
    inputSchema: limitesContatoInput,
    run: (identity, args) => limitesContato(identity, args),
  },
  {
    name: "estimativa_ativacao",
    title: "Estimativa de ativação",
    description: `Quanto custaria ativar a jornada agora: leads da base que cumprem a entrada, preço do SMS, custo do primeiro envio e custo por lead que passa o fluxo inteiro (BRL). entrada: so_novos (ninguém da base entra agora) ou incluir_base (padrão). ${CASA_JORNADA}`,
    inputSchema: estimativaAtivacaoInput,
    run: (identity, args) => estimativaAtivacao(identity, args),
  },
];
