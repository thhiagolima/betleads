import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import {
  Megaphone,
  Loader2,
  PhoneOutgoing,
  Plus,
  Search,
  Trash2,
  Users,
  AlertTriangle,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  appendVoiceCampaignTargets,
  bulkDispatchCalls,
  cancelVoiceCampaign,
  listCallScripts,
  listPlayersForCalls,
} from "@/lib/calls.functions";
import { dispatchVoiceInParts } from "@/lib/voice-dispatch-parts";
import { listJourneyVoiceAssets } from "@/lib/journey-voice-assets.functions";
import { requestConfirmation } from "@/components/system-dialog-host";
import { num } from "@/lib/format";
import { tourAnchor } from "@/help/anchor";

interface Target {
  key: string;
  lead_id: string | null;
  nome: string;
  phone: string | null;
}

interface DispatchResult {
  ok: boolean;
  lead_id: string | null;
  phone: string | null;
  error?: string;
}

interface ParsedError {
  message: string;
  hint?: "allowlist";
}

function parseProviderError(raw?: string): ParsedError {
  if (!raw) return { message: "Erro desconhecido" };
  return {
    message: "Não foi possível concluir esta chamada. Tente novamente ou contate o suporte.",
    hint: /allowlist/i.test(raw) ? "allowlist" : undefined,
  };
}

export function BulkCallTab() {
  const listScripts = useServerFn(listCallScripts);
  const listPlayers = useServerFn(listPlayersForCalls);
  const listAssets = useServerFn(listJourneyVoiceAssets);
  const bulkFn = useServerFn(bulkDispatchCalls);
  const appendFn = useServerFn(appendVoiceCampaignTargets);
  const cancelFn = useServerFn(cancelVoiceCampaign);

  const [scriptId, setScriptId] = useState<string>("");
  const [assetId, setAssetId] = useState<string>("");
  const [audioMode, setAudioMode] = useState<"tts" | "fixed">("tts");
  const [campaignName, setCampaignName] = useState("");
  const [search, setSearch] = useState("");
  const [targets, setTargets] = useState<Target[]>([]);
  const [rawPhones, setRawPhones] = useState("");
  const [lastResult, setLastResult] = useState<{
    total: number;
    queued: number;
    pending: number;
    failed: number;
    results: DispatchResult[];
  } | null>(null);

  const { data: scriptsData } = useQuery({
    queryKey: ["call-scripts"],
    queryFn: () => listScripts(),
  });
  const scripts = scriptsData?.scripts ?? [];
  const assetsQuery = useQuery({
    queryKey: ["journey-voice-assets", "bulk-call"],
    queryFn: () => listAssets(),
  });
  const assets = (assetsQuery.data?.assets ?? []).filter((asset: any) => !asset.is_archived);

  const { data: playersData, isFetching } = useQuery({
    queryKey: ["players-for-calls", search],
    queryFn: () => listPlayers({ data: { search, limit: 20 } }),
  });
  const players = playersData?.players ?? [];

  const phoneTargets = useMemo<Target[]>(() => {
    const list = Array.from(
      new Set(
        rawPhones
          .split(/[\s,;\n]+/)
          .map((p) => p.trim())
          .filter((p) => p.replace(/\D/g, "").length >= 10),
      ),
    );
    return list.map((p) => ({
      key: `raw:${p}`,
      lead_id: null,
      nome: p,
      phone: p,
    }));
  }, [rawPhones]);

  const allTargets = useMemo(() => {
    const seen = new Set<string>();
    const out: Target[] = [];
    for (const t of [...targets, ...phoneTargets]) {
      const sig = t.lead_id ?? t.phone ?? t.key;
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(t);
    }
    return out;
  }, [targets, phoneTargets]);

  function addLead(p: any) {
    setTargets((prev) => {
      if (prev.some((t) => t.lead_id === p.id)) return prev;
      return [
        ...prev,
        {
          key: `lead:${p.id}`,
          lead_id: p.id,
          nome: p.nome,
          phone: p.telefone ?? null,
        },
      ];
    });
  }

  function removeTarget(key: string) {
    setTargets((prev) => prev.filter((t) => t.key !== key));
  }

  const bulkMut = useMutation({
    mutationFn: async () => {
      // In parts: a whole list in one request is refused (413) past ~12k numbers.
      return dispatchVoiceInParts(
        {
          script_id: audioMode === "tts" ? scriptId : undefined,
          asset_id: audioMode === "fixed" ? assetId : undefined,
          campaign_name: campaignName || undefined,
          targets: allTargets.map((t) => ({
            lead_id: t.lead_id,
            phone_number: t.phone,
          })),
        },
        {
          create: (data) => bulkFn({ data }),
          append: (data) => appendFn({ data }),
          cancel: (id) => cancelFn({ data: { id } }),
        },
      );
    },
    onSuccess: (res: any) => {
      setLastResult({
        total: res.total,
        queued: res.queued,
        pending: res.pending ?? 0,
        failed: res.failed,
        results: (res.results ?? []) as DispatchResult[],
      });
      // PG3: the run stops at the first "Saldo insuficiente"; the rest is
      // reported apart (it was never queued nor dialed).
      const notAttempted = Number(res.notAttempted ?? 0);
      const notAttemptedNote =
        notAttempted > 0 ? `, ${notAttempted} não tentadas por saldo insuficiente` : "";
      // The campaign was cancelled during the run: the rest was never dialed.
      const campaignCancelled = Number(res.campaignCancelled ?? 0);
      if (campaignCancelled > 0) {
        toast.info(
          `Campanha cancelada: ${res.queued} disparadas, ${campaignCancelled} não tentadas`,
        );
      } else if (res.enfileirado) {
        toast.success(
          res.scheduled
            ? `${res.pending} ligações agendadas`
            : `${res.pending} ligações na fila; o disparo começa em até 1 minuto`,
        );
      } else if (res.failed === 0 && (res.pending ?? 0) === 0) {
        toast.success(`${res.queued} ligações disparadas`);
      } else if (res.failed === 0) {
        toast.info(`${res.pending} ligação(ões) ficaram pendentes para retentativa`);
      } else if (res.queued === 0) {
        const firstErr = (res.results ?? []).find((r: DispatchResult) => !r.ok);
        const parsed = parseProviderError(firstErr?.error);
        toast.error(`Falha em todas (${res.failed})${notAttemptedNote}`, {
          description: parsed.message,
        });
      } else {
        toast.warning(`${res.queued} disparadas, ${res.failed} falharam${notAttemptedNote}`);
      }
    },
    onError: (e: any) => toast.error(e?.message ?? "Falha no disparo em massa"),
  });

  const canSend =
    Boolean(audioMode === "tts" ? scriptId : assetId) &&
    allTargets.length > 0 &&
    !bulkMut.isPending;

  // UX-04: o disparo em massa sai na hora e não pode ser desfeito.
  async function confirmDispatch() {
    const count = allTargets.length;
    const source =
      audioMode === "tts"
        ? `roteiro "${scripts.find((s: { id: string }) => s.id === scriptId)?.name ?? "selecionado"}"`
        : `áudio "${assets.find((asset: { id: string }) => asset.id === assetId)?.name ?? "selecionado"}"`;
    const plural = count === 1 ? "ligação" : "ligações";
    const confirmed = await requestConfirmation({
      title: `Disparar ${num(count)} ${plural}?`,
      description: `${num(count)} ${plural} com o ${source} começam a ser disparadas agora e não podem ser canceladas. O custo depende da duração de cada chamada e do contrato do provedor de voz.`,
      confirmLabel: `Disparar ${num(count)} ${plural}`,
      destructive: true,
    });
    if (confirmed) bulkMut.mutate();
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <div className="space-y-4 lg:col-span-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Megaphone className="h-5 w-5 text-primary" />
              Envio em massa de ligações
            </CardTitle>
            <CardDescription>
              Escolha um roteiro e selecione vários jogadores: geramos o áudio de cada um e
              preparamos as ligações.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Fonte do áudio</Label>
                <Select
                  value={audioMode}
                  onValueChange={(value: "tts" | "fixed") => setAudioMode(value)}
                >
                  <SelectTrigger {...tourAnchor("ligacoes.massa.fonte")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="tts">Roteiro com voz gerada</SelectItem>
                    <SelectItem value="fixed">Áudio fixo da biblioteca</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>{audioMode === "tts" ? "Roteiro" : "Áudio reutilizável"}</Label>
                {audioMode === "tts" ? (
                  <Select value={scriptId} onValueChange={setScriptId}>
                    <SelectTrigger {...tourAnchor("ligacoes.massa.selecao")}>
                      <SelectValue placeholder="Selecione um roteiro..." />
                    </SelectTrigger>
                    <SelectContent>
                      {scripts.length === 0 && (
                        <div className="px-3 py-2 text-xs text-muted-foreground">
                          Nenhum roteiro: crie um na aba Áudios e roteiros.
                        </div>
                      )}
                      {scripts.map((s: any) => (
                        <SelectItem key={s.id} value={s.id}>
                          {s.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Select value={assetId} onValueChange={setAssetId}>
                    <SelectTrigger {...tourAnchor("ligacoes.massa.selecao")}>
                      <SelectValue placeholder="Selecione um áudio..." />
                    </SelectTrigger>
                    <SelectContent>
                      {assets.length === 0 ? (
                        <div className="px-3 py-2 text-xs text-muted-foreground">
                          Nenhum áudio ativo na biblioteca.
                        </div>
                      ) : (
                        assets.map((asset: any) => (
                          <SelectItem key={asset.id} value={asset.id}>
                            {asset.name}
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                )}
              </div>
              <div className="space-y-1.5">
                <Label>Nome da campanha (opcional)</Label>
                <Input
                  value={campaignName}
                  onChange={(e) => setCampaignName(e.target.value)}
                  placeholder="Ex: Recuperação VIP — semana 22"
                />
              </div>
            </div>

            <Separator />

            <div className="space-y-2" {...tourAnchor("ligacoes.massa.busca")}>
              <Label className="flex items-center gap-2">
                <Search className="h-4 w-4" /> Buscar jogadores
              </Label>
              <Input
                placeholder="Nome ou telefone..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <div className="max-h-64 overflow-y-auto rounded-lg border border-border bg-card/50">
                {isFetching && (
                  <p className="px-3 py-4 text-center text-xs text-muted-foreground">Buscando...</p>
                )}
                {!isFetching && players.length === 0 && (
                  <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                    Nenhum jogador encontrado
                  </p>
                )}
                {players.map((p: any) => {
                  const added = targets.some((t) => t.lead_id === p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => addLead(p)}
                      disabled={added}
                      className="flex w-full items-center justify-between gap-2 border-b border-border/40 px-3 py-2 text-left text-sm last:border-0 hover:bg-muted disabled:opacity-50"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">{p.nome}</p>
                        <p className="truncate text-xs text-muted-foreground">
                          {p.telefone ?? "sem telefone"} · {p.vip ? "VIP" : (p.status ?? "ativo")}
                        </p>
                      </div>
                      {added ? (
                        <Badge variant="secondary" className="gap-1">
                          adicionado
                        </Badge>
                      ) : (
                        <Plus className="h-4 w-4 text-primary" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5" {...tourAnchor("ligacoes.massa.avulsos")}>
              <Label>Ou cole números avulsos</Label>
              <Textarea
                rows={3}
                placeholder="+5511999990000, +5521980194445..."
                value={rawPhones}
                onChange={(e) => setRawPhones(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                {phoneTargets.length} número(s) avulso(s) detectado(s). Sem jogador vinculado, as
                variáveis do roteiro ficam com o texto padrão.
              </p>
            </div>
          </CardContent>
        </Card>

        <Card {...tourAnchor("ligacoes.massa.destinatarios")}>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2">
              <Users className="h-4 w-4" /> Destinatários ({allTargets.length})
            </CardTitle>
          </CardHeader>
          <CardContent>
            {allTargets.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                Nenhum destinatário adicionado ainda.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {allTargets.map((t) => (
                  <li key={t.key} className="flex items-center justify-between gap-2 py-2 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{t.nome}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {t.phone ?? "sem telefone"} {t.lead_id ? "· jogador" : "· avulso"}
                      </p>
                    </div>
                    {t.lead_id && (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-9 w-9"
                        aria-label={`Remover ${t.nome} dos destinatários`}
                        onClick={() => removeTarget(t.key)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="space-y-4">
        <Card {...tourAnchor("ligacoes.massa.resumo")}>
          <CardHeader className="pb-3">
            <CardTitle>Resumo do disparo</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <Row label="Roteiro" value={scripts.find((s: any) => s.id === scriptId)?.name ?? "—"} />
            <Row label="Destinatários" value={String(allTargets.length)} />
            <Row label="Canal" value="Voz" />
            <Separator />
            <Button
              className="w-full gap-2"
              onClick={() => void confirmDispatch()}
              disabled={!canSend}
              {...tourAnchor("ligacoes.massa.disparar")}
            >
              {bulkMut.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <PhoneOutgoing className="h-4 w-4" />
              )}
              Disparar {allTargets.length || ""} ligaç{allTargets.length === 1 ? "ão" : "ões"}
            </Button>
            {lastResult && (
              <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs">
                <p className="mb-1 font-medium">Último disparo</p>
                <p>Total: {lastResult.total}</p>
                <p className="text-success">Disparadas: {lastResult.queued}</p>
                <p className="text-warning">Pendentes: {lastResult.pending}</p>
                <p className="text-danger">Falhas: {lastResult.failed}</p>
              </div>
            )}
            {lastResult && lastResult.failed > 0 && (
              <FailureDetails results={lastResult.results} targets={allTargets} />
            )}
            <p className="text-xs text-muted-foreground">
              Cada destinatário gera (ou reutiliza do cache) o áudio e é disparado individualmente.
              Acompanhe o resultado em Histórico.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  );
}

function FailureDetails({ results, targets }: { results: DispatchResult[]; targets: Target[] }) {
  const failures = results.filter((r) => !r.ok);
  if (failures.length === 0) return null;
  const parsed = failures.map((f) => ({ ...f, parsed: parseProviderError(f.error) }));
  const allAllowlist = parsed.every((p) => p.parsed.hint === "allowlist");

  function nameFor(f: DispatchResult): string {
    if (f.lead_id) {
      const t = targets.find((x) => x.lead_id === f.lead_id);
      if (t) return t.nome;
    }
    return f.phone ?? "destinatário";
  }

  return (
    <div className="space-y-2">
      {allAllowlist && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle className="text-xs">Áudio temporariamente indisponível</AlertTitle>
          <AlertDescription className="text-xs leading-relaxed">
            O serviço de voz não conseguiu acessar o áudio. Tente novamente mais tarde ou contate o
            suporte; os dados preparados foram preservados.
          </AlertDescription>
        </Alert>
      )}
      <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
        <p className="mb-2 text-xs font-medium text-danger">
          Falhas detalhadas ({failures.length})
        </p>
        <ul className="max-h-48 space-y-2 overflow-y-auto pr-1">
          {parsed.map((f, i) => (
            <li key={i} className="text-xs">
              <p className="font-medium">{nameFor(f)}</p>
              <p className="text-danger/90 break-words">{f.parsed.message}</p>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
