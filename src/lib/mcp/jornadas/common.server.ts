// MCP de jornadas (docs/superpowers/specs/2026-12-11-mcp-jornadas-design.md
// §5.2): the shared pieces of the jornadas tools — inputs, the house gate and
// the journey lookup.
//
// The gate is the operação one: every tool with `casa` calls `casaDaJornada`,
// which runs `resolverEscopoOps(userId, {tipo: "casa", id})` (super admin,
// admin of the house, manager of the house's group) BEFORE reading anything,
// and then only reads rows of that house. A journey of another house, a
// deleted one or an unknown id is "Jornada não encontrada.".
import { dbUuid } from "@/lib/zod-helpers";

import type { McpIdentity } from "../access.server";
import { opsDb } from "../ops/campanhas-data.server";
import { resolverEscopoOps, type CasaOps } from "../ops/scope.server";

export const JORNADA_NAO_ENCONTRADA = "Jornada não encontrada.";

export const casaInput = dbUuid().describe("Id da casa (de listar_escopos, área jornadas).");
export const jornadaInput = dbUuid().describe("Id da jornada (de listar_jornadas).");

/** Columns of `journeys` the tools read (no `select *`: columns precede the generated types). */
export const JOURNEY_COLUMNS =
  "id,tenant_id,name,description,status,version,revision_of,deleted_at,trigger_type,trigger_config,entry_rules,exit_rules,daily_limit,cooldown_hours,journey_priority,conflict_family,conflict_policy,ends_at,holdout_percent,conversion_objective,express,activated_at,updated_at";

export type JourneyRow = {
  id: string;
  tenant_id: string;
  name: string | null;
  description: string | null;
  status: string;
  version: number | null;
  revision_of: string | null;
  deleted_at: string | null;
  trigger_type: string | null;
  trigger_config: Record<string, unknown> | null;
  entry_rules: Record<string, unknown> | null;
  exit_rules: Record<string, unknown> | null;
  daily_limit: number | null;
  cooldown_hours: number | null;
  journey_priority: number | null;
  conflict_family: string | null;
  conflict_policy: string | null;
  ends_at: string | null;
  holdout_percent: number | null;
  conversion_objective: string | null;
  express: boolean | null;
  activated_at: string | null;
  updated_at: string | null;
};

/** The house, if the user may see it (the only permission gate of these tools). */
export async function resolverCasa(identity: McpIdentity, casaId: string): Promise<CasaOps> {
  const { casas } = await resolverEscopoOps(identity.userId, { tipo: "casa", id: casaId });
  return casas[0];
}

/**
 * The journey `id` of the house, not deleted. An applied revision (archived
 * with revision_of) is refused: its content now lives in the original.
 */
export async function carregarJornada(casaId: string, id: string): Promise<JourneyRow> {
  const { data, error } = await opsDb()
    .from("journeys")
    .select(JOURNEY_COLUMNS)
    .eq("id", id)
    .eq("tenant_id", casaId)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error(JORNADA_NAO_ENCONTRADA);
  const row = data as JourneyRow;
  if (row.revision_of && row.status === "archived") {
    throw new Error(
      `Esta revisão já foi aplicada; o conteúdo dela está na jornada original (${row.revision_of}).`,
    );
  }
  return row;
}

/** House gate + journey lookup, in this order. */
export async function casaDaJornada(
  identity: McpIdentity,
  casaId: string,
  jornadaId: string,
): Promise<{ casa: CasaOps; jornada: JourneyRow }> {
  const casa = await resolverCasa(identity, casaId);
  const jornada = await carregarJornada(casa.id, jornadaId);
  return { casa, jornada };
}

export type RevisaoAberta = { id: string; versao: number | null; atualizada_em: string | null };

/**
 * Open revisions (draft with revision_of, not deleted) of the given
 * originals, newest first per original. Several open revisions can exist when
 * made on the screen; callers use the newest and may warn.
 */
export async function revisoesAbertas(
  casaIds: string[],
  originalIds?: string[],
): Promise<Map<string, RevisaoAberta[]>> {
  const out = new Map<string, RevisaoAberta[]>();
  if (!casaIds.length || (originalIds && !originalIds.length)) return out;
  let query = opsDb()
    .from("journeys")
    .select("id,tenant_id,revision_of,version,updated_at")
    .in("tenant_id", casaIds)
    .eq("status", "draft")
    .is("deleted_at", null)
    .not("revision_of", "is", null);
  if (originalIds) query = query.in("revision_of", originalIds);
  const { data, error } = await query.order("updated_at", { ascending: false });
  if (error) throw new Error(error.message);
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const original = String(row.revision_of);
    const list = out.get(original) ?? [];
    list.push({
      id: String(row.id),
      versao: row.version == null ? null : Number(row.version),
      atualizada_em: row.updated_at ? String(row.updated_at) : null,
    });
    out.set(original, list);
  }
  return out;
}

/** `{id, nome, moeda}` of a house, as every jornadas result carries it. */
export const casaResumo = (casa: CasaOps) => ({ id: casa.id, nome: casa.nome, moeda: casa.moeda });
