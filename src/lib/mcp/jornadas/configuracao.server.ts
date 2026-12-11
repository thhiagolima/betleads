// MCP de jornadas §6.1.1: a journey's configuration in pt-BR (the words the
// editor uses), and the field-by-field / step-by-step differences between an
// open revision and its original. Pure formatting plus one loader for the
// names the steps reference (e-mail templates and senders, voice audios,
// short domains), always filtered by the house.
import { endStepMaxLoops } from "@/lib/journeys.shared";
import { smsVariants } from "@/lib/journey-policy";
import { smsHasLink } from "@/lib/link-tracking-preview";

import { chunks, opsDb } from "../ops/campanhas-data.server";
import type { JourneyRow } from "./common.server";

type Row = Record<string, unknown>;

export type StepRow = {
  id?: string;
  position: number;
  step_type: string;
  is_enabled?: boolean | null;
  label?: string | null;
  config: Row | null;
};

const TIPO_ETAPA: Record<string, string> = {
  sms: "sms",
  email: "email",
  voice: "voz",
  wait: "espera",
  end: "fim",
};

export const tipoEtapa = (stepType: string) => TIPO_ETAPA[stepType] ?? stepType;

/** coexist (and the legacy exclusive) → sem_trava; pause_lower_priority → com_prioridade. */
export function travaDe(policy: string | null | undefined): "sem_trava" | "com_prioridade" {
  return policy === "pause_lower_priority" ? "com_prioridade" : "sem_trava";
}

export type Refs = {
  templates: Map<string, { nome: string; assunto: string | null; ativo: boolean }>;
  remetentes: Map<string, { nome: string; endereco: string | null }>;
  audios: Map<string, { nome: string; arquivado: boolean }>;
  dominios: Map<string, { endereco: string; status: string | null }>;
};

const str = (value: unknown) => (typeof value === "string" && value ? value : null);

async function byIds(table: string, columns: string, tenantId: string, ids: string[]) {
  const rows: Row[] = [];
  for (const part of chunks(Array.from(new Set(ids)))) {
    const { data, error } = await opsDb()
      .from(table)
      .select(columns)
      .eq("tenant_id", tenantId)
      .in("id", part);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as Row[]));
  }
  return rows;
}

/** Names of everything the steps reference, read only from the house's own rows. */
export async function carregarRefs(tenantId: string, steps: StepRow[]): Promise<Refs> {
  const templateIds: string[] = [];
  const senderIds: string[] = [];
  const assetIds: string[] = [];
  const domainIds: string[] = [];
  for (const step of steps) {
    const config = step.config ?? {};
    if (step.step_type === "email") {
      if (str(config.template_id)) templateIds.push(String(config.template_id));
      if (str(config.sender_id)) senderIds.push(String(config.sender_id));
    }
    if (step.step_type === "voice" && str(config.asset_id)) assetIds.push(String(config.asset_id));
    if (str(config.short_domain_id)) domainIds.push(String(config.short_domain_id));
  }
  const [templates, senders, assets, domains] = await Promise.all([
    templateIds.length
      ? byIds("email_templates", "id,name,subject,is_active", tenantId, templateIds)
      : [],
    senderIds.length ? byIds("email_senders", "id,name,from_email", tenantId, senderIds) : [],
    assetIds.length ? byIds("journey_voice_assets", "id,name,is_archived", tenantId, assetIds) : [],
    domainIds.length ? byIds("tenant_domains", "id,hostname,status", tenantId, domainIds) : [],
  ]);
  return {
    templates: new Map(
      templates.map((row) => [
        String(row.id),
        { nome: String(row.name ?? ""), assunto: str(row.subject), ativo: row.is_active !== false },
      ]),
    ),
    remetentes: new Map(
      senders.map((row) => [
        String(row.id),
        { nome: String(row.name ?? ""), endereco: str(row.from_email) },
      ]),
    ),
    audios: new Map(
      assets.map((row) => [
        String(row.id),
        { nome: String(row.name ?? ""), arquivado: row.is_archived === true },
      ]),
    ),
    dominios: new Map(
      domains.map((row) => [
        String(row.id),
        { endereco: String(row.hostname ?? ""), status: str(row.status) },
      ]),
    ),
  };
}

const emptyRefs = (): Refs => ({
  templates: new Map(),
  remetentes: new Map(),
  audios: new Map(),
  dominios: new Map(),
});

function dominio(config: Row, refs: Refs) {
  const id = str(config.short_domain_id);
  if (!id) return null;
  return { id, endereco: refs.dominios.get(id)?.endereco ?? null };
}

export type EtapaPt = Record<string, unknown> & {
  posicao: number;
  tipo: string;
  ligada: boolean;
};

/** One step in pt-BR (§6.1.1), with the referenced names. */
export function formatarEtapa(step: StepRow, refs: Refs = emptyRefs()): EtapaPt {
  const config = step.config ?? {};
  const base: EtapaPt = {
    posicao: Number(step.position),
    tipo: tipoEtapa(step.step_type),
    ligada: step.is_enabled !== false,
    ...(step.label ? { rotulo: step.label } : {}),
  };
  switch (step.step_type) {
    case "sms": {
      const variantes = Array.isArray(config.variants)
        ? config.variants.filter((v): v is string => typeof v === "string")
        : [];
      return {
        ...base,
        texto: String(config.content ?? ""),
        variantes,
        encurtar_links: config.track_links !== false,
        remetente: str(config.sender),
        dominio_curto: dominio(config, refs),
        tem_link: smsVariants(config).every((text) => smsHasLink(text)),
      };
    }
    case "email": {
      const templateId = str(config.template_id);
      const senderId = str(config.sender_id);
      const template = templateId ? refs.templates.get(templateId) : undefined;
      const sender = senderId ? refs.remetentes.get(senderId) : undefined;
      return {
        ...base,
        template: templateId
          ? {
              id: templateId,
              nome: template?.nome ?? null,
              assunto: template?.assunto ?? null,
              ativo: template ? template.ativo : null,
            }
          : null,
        remetente: senderId
          ? { id: senderId, nome: sender?.nome ?? null, endereco: sender?.endereco ?? null }
          : null,
        dominio_curto: dominio(config, refs),
      };
    }
    case "voice": {
      const assetId = str(config.asset_id);
      const audio = assetId ? refs.audios.get(assetId) : undefined;
      return {
        ...base,
        audio: assetId
          ? { id: assetId, nome: audio?.nome ?? null, arquivado: audio ? audio.arquivado : null }
          : null,
        bina: str(config.caller_id),
        tentativas: config.max_attempts == null ? 1 : Number(config.max_attempts),
        intervalo_tentativa_s:
          config.retry_delay_seconds == null ? 86400 : Number(config.retry_delay_seconds),
      };
    }
    case "wait":
      return {
        ...base,
        segundos: Number(config.delay_seconds ?? 0),
        ate_horario: str(config.until_time),
      };
    case "end": {
      const loop = config.loop_to_position == null ? null : Number(config.loop_to_position);
      return {
        ...base,
        voltar_para_etapa: loop,
        max_voltas: loop == null ? null : endStepMaxLoops(config),
      };
    }
    default:
      return { ...base, config };
  }
}

export type ConfiguracaoJornada = {
  id: string;
  nome: string;
  descricao: string | null;
  status: string;
  versao: number | null;
  revisao_de: string | null;
  gatilho: { tipo: string | null; config: Row };
  regras_entrada: Row;
  regras_saida: Row;
  limite_diario: number | null;
  intervalo_horas: number | null;
  prioridade: number | null;
  familia_conflito: string | null;
  trava: "sem_trava" | "com_prioridade";
  termina_em: string | null;
  holdout_percent: number;
  objetivo: string | null;
  express: boolean;
  ativada_em: string | null;
  atualizada_em: string | null;
  etapas: EtapaPt[];
};

const numOrNull = (value: unknown) => (value == null ? null : Number(value));

/** The whole journey in pt-BR (§6.1.1); steps ordered by position. */
export function formatarJornada(
  journey: JourneyRow,
  steps: StepRow[],
  refs: Refs = emptyRefs(),
): ConfiguracaoJornada {
  return {
    id: journey.id,
    nome: String(journey.name ?? "").trim(),
    descricao: journey.description ?? null,
    status: journey.status,
    versao: numOrNull(journey.version),
    revisao_de: journey.revision_of ?? null,
    gatilho: { tipo: journey.trigger_type ?? null, config: journey.trigger_config ?? {} },
    regras_entrada: journey.entry_rules ?? {},
    regras_saida: journey.exit_rules ?? {},
    limite_diario: numOrNull(journey.daily_limit),
    intervalo_horas: numOrNull(journey.cooldown_hours),
    prioridade: numOrNull(journey.journey_priority),
    familia_conflito: journey.conflict_family ?? null,
    trava: travaDe(journey.conflict_policy),
    termina_em: journey.ends_at ?? null,
    holdout_percent: Number(journey.holdout_percent ?? 0),
    objetivo: journey.conversion_objective ?? null,
    express: journey.express === true,
    ativada_em: journey.activated_at ?? null,
    atualizada_em: journey.updated_at ?? null,
    etapas: [...steps]
      .sort((a, b) => Number(a.position) - Number(b.position))
      .map((step) => formatarEtapa(step, refs)),
  };
}

// ─── Differences ────────────────────────────────────────────────────────────

/** Fields that describe the revision itself, not a change to apply. */
const IGNORADOS = new Set([
  "id",
  "status",
  "versao",
  "revisao_de",
  "ativada_em",
  "atualizada_em",
  "etapas",
]);

export type Diferenca =
  | { campo: string; antes: unknown; depois: unknown }
  | { etapa: number; mudanca: "adicionada" | "removida"; antes?: EtapaPt; depois?: EtapaPt }
  | { etapa: number; mudanca: "alterada"; campo: string; antes: unknown; depois: unknown };

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * What applying `revisao` would change in `original`: general fields one by
 * one, then steps by position (added, removed, or each changed field).
 */
export function diferencas(
  original: ConfiguracaoJornada,
  revisao: ConfiguracaoJornada,
): Diferenca[] {
  const out: Diferenca[] = [];
  for (const key of Object.keys(original) as Array<keyof ConfiguracaoJornada>) {
    if (IGNORADOS.has(key)) continue;
    if (!same(original[key], revisao[key])) {
      out.push({ campo: key, antes: original[key] ?? null, depois: revisao[key] ?? null });
    }
  }
  const before = new Map(original.etapas.map((etapa) => [etapa.posicao, etapa]));
  const after = new Map(revisao.etapas.map((etapa) => [etapa.posicao, etapa]));
  const positions = Array.from(new Set([...before.keys(), ...after.keys()])).sort((a, b) => a - b);
  for (const position of positions) {
    const a = before.get(position);
    const b = after.get(position);
    if (!a && b) out.push({ etapa: position, mudanca: "adicionada", depois: b });
    else if (a && !b) out.push({ etapa: position, mudanca: "removida", antes: a });
    else if (a && b) {
      const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)]));
      for (const key of keys) {
        if (key === "posicao") continue;
        if (!same(a[key], b[key])) {
          out.push({
            etapa: position,
            mudanca: "alterada",
            campo: key,
            antes: a[key] ?? null,
            depois: b[key] ?? null,
          });
        }
      }
    }
  }
  return out;
}
