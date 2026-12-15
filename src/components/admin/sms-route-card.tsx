// Admin › Canais › "Rota de SMS": por qual conta saem os SMS das casas que
// seguem a rota da plataforma, e a troca (Short Brasil <-> Infobip) pelo
// super admin. A troca não retoma SMS pausados: isso é feito só pelo dono.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { ChevronDown, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DataCard } from "@/components/ui-premium/data-card";
import { adminSmsRouteOverview, adminSwitchSmsRoute } from "@/lib/sms-route.functions";
import type {
  SmsRouteAccountView,
  SmsRouteHouse,
  SmsRouteOverview,
  SwitchSmsRouteResult,
} from "@/lib/sms-route.shared";
import { cn } from "@/lib/utils";

export const SMS_ROUTE_QUERY_KEY = ["admin", "sms-route"] as const;

const DAY_TIME = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "America/Sao_Paulo",
});

/** "14/12 18:05" (horário de Brasília); null quando não há data. */
export function dayTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : DAY_TIME.format(date).replace(",", "");
}

const casas = (n: number) => (n === 1 ? "1 casa" : `${n.toLocaleString("pt-BR")} casas`);

const costText = (value: number | null) =>
  value == null
    ? "sem custo cadastrado"
    : `R$ ${value.toLocaleString("pt-BR", { minimumFractionDigits: 3, maximumFractionDigits: 4 })}`;

/** Frase da fila para o card e para a confirmação; null quando não há leitura. */
export function queueSentence(queue: SmsRouteOverview["queue"]): string | null {
  if (!queue) return null;
  const parts: string[] = [];
  parts.push(
    queue.campaignSms === 0
      ? "nenhum SMS de campanha esperando"
      : `${queue.campaignSms.toLocaleString("pt-BR")} SMS de campanhas ainda por enviar`,
  );
  parts.push(
    queue.journeyDue === 0
      ? "nenhuma pessoa de jornada com mensagem na hora"
      : `${queue.journeyDue.toLocaleString("pt-BR")} pessoas de jornada com mensagem já na hora (SMS ou outro canal)`,
  );
  return `Agora: ${parts.join(" e ")}. O que ainda não saiu vai pela rota nova.`;
}

export function pauseSentence(pause: SmsRouteOverview["pause"], followers: number): string | null {
  if (pause.pausedHouses === 0) return null;
  const who = pause.allPaused
    ? "em todas as casas que seguem a rota"
    : `em ${casas(pause.pausedHouses)} de ${followers}`;
  return `SMS pausados ${who} — a retomada é feita só por você.`;
}

export type SwitchOutcome =
  | { kind: "idle" }
  | { kind: "success"; result: SwitchSmsRouteResult; previousLabel: string; previousId: string }
  | { kind: "error"; targetId: string };

export type SmsRouteCardViewProps = {
  overview: SmsRouteOverview | undefined;
  isLoading: boolean;
  /** Conta sendo aplicada agora (spinner no botão dela). */
  pendingId: string | null;
  outcome: SwitchOutcome;
  /** Conta para a qual a confirmação está aberta. */
  confirmId: string | null;
  housesOpen: boolean;
  onAskSwitch: (accountId: string) => void;
  onConfirm: (accountId: string) => void;
  onCancel: () => void;
  onToggleHouses: () => void;
};

function HouseList({ title, houses }: { title: string; houses: SmsRouteHouse[] }) {
  if (!houses.length) return null;
  return (
    <div className="min-w-0">
      <p className="text-label font-medium">
        {title} ({houses.length})
      </p>
      <ul className="mt-1 space-y-0.5 text-label text-muted-foreground">
        {houses.map((house) => (
          <li key={house.id} className="break-words">
            {house.nome}
            {house.accountLabel ? ` — ${house.accountLabel}` : ""}
          </li>
        ))}
      </ul>
    </div>
  );
}

function AccountBlock({
  account,
  pending,
  disabled,
  onAskSwitch,
}: {
  account: SmsRouteAccountView;
  pending: boolean;
  disabled: boolean;
  onAskSwitch: (accountId: string) => void;
}) {
  const balanceAt = dayTime(account.balance?.at);
  const probeAt = dayTime(account.probe?.at);
  return (
    <div
      className={cn(
        "min-w-0 rounded-xl border p-4",
        account.current ? "border-primary/60 bg-primary/5" : "border-border",
      )}
      data-account={account.id}
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium">{account.providerLabel}</p>
        {account.current && <Badge>Em uso</Badge>}
      </div>
      <p className="text-meta text-muted-foreground break-words">{account.label}</p>
      <dl className="mt-3 space-y-1.5 text-label">
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt className="text-muted-foreground">Custo por SMS</dt>
          <dd>{costText(account.costPerSms)}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt className="text-muted-foreground">Saldo</dt>
          <dd className="text-right">
            {account.balance
              ? `${account.balance.text}${balanceAt ? ` (lido ${balanceAt})` : ""}`
              : "sem leitura"}
          </dd>
        </div>
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt className="text-muted-foreground">Último teste da rota</dt>
          <dd className="text-right">
            {account.probe ? `${account.probe.text}${probeAt ? ` (${probeAt})` : ""}` : "sem teste"}
          </dd>
        </div>
      </dl>
      {!account.current && (
        <div className="mt-4">
          <Button
            className="w-full sm:w-auto"
            size="sm"
            disabled={disabled || pending || Boolean(account.blockedReason)}
            onClick={() => onAskSwitch(account.id)}
          >
            {pending && <Loader2 className="h-4 w-4 animate-spin" />}
            {pending ? "Trocando…" : "Usar esta rota"}
          </Button>
          {account.blockedReason && (
            <p className="mt-2 text-meta text-warning">{account.blockedReason}</p>
          )}
        </div>
      )}
    </div>
  );
}

/** Corpo do card (sem consultas): testável com props. */
export function SmsRouteCardView(props: SmsRouteCardViewProps) {
  const { overview, isLoading, pendingId, outcome, confirmId, housesOpen } = props;
  if (!overview) {
    return (
      <DataCard title="Rota de SMS">
        <p className="text-label text-muted-foreground">
          {isLoading ? "Carregando a rota de SMS…" : "Não foi possível ler a rota de SMS agora."}
        </p>
      </DataCard>
    );
  }
  const { current, accounts, followers, otherAccount, ownAccount, queue, pause } = overview;
  const notMoving = otherAccount.length + ownAccount.length;
  const since = dayTime(current.since);
  const sinceText = [since ? `desde ${since}` : null, current.changedBy].filter(Boolean).join(", ");
  const target = accounts.find((a) => a.id === confirmId) ?? null;
  const queueText = queueSentence(queue);
  const pauseText = pauseSentence(pause, followers.length);
  const back =
    outcome.kind === "success" ? accounts.find((a) => a.id === outcome.previousId) : undefined;
  const errorTarget =
    outcome.kind === "error" ? accounts.find((a) => a.id === outcome.targetId) : undefined;

  return (
    <DataCard
      title="Rota de SMS"
      description="Por qual fornecedor saem os SMS das casas que usam a rota da BetLeads."
    >
      <div className="space-y-4">
        <p className="text-sm">
          Hoje os SMS saem pela: <strong>{current.providerLabel}</strong>
          {sinceText && <span className="text-muted-foreground"> ({sinceText})</span>}
        </p>

        {pauseText && (
          <p className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-label">
            {pauseText}
          </p>
        )}

        {outcome.kind === "success" && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-success/40 bg-success/10 p-3 text-label">
            <span className="min-w-0 flex-1 basis-48">
              Rota de SMS agora é {outcome.result.providerLabel}.
            </span>
            {back && back.id !== outcome.result.accountId && (
              <Button
                size="sm"
                variant="outline"
                className="w-full sm:w-auto"
                disabled={pendingId !== null}
                onClick={() => props.onAskSwitch(back.id)}
              >
                Voltar para {back.providerLabel}
              </Button>
            )}
          </div>
        )}

        {outcome.kind === "error" && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-danger/40 bg-danger/10 p-3 text-label">
            <span className="min-w-0 flex-1 basis-48">
              Não foi possível trocar. Nada mudou: os SMS seguem pela {current.providerLabel}.
            </span>
            {errorTarget && (
              <Button
                size="sm"
                variant="outline"
                className="w-full sm:w-auto"
                disabled={pendingId !== null}
                onClick={() => props.onConfirm(errorTarget.id)}
              >
                Tentar de novo
              </Button>
            )}
          </div>
        )}

        <div className="grid gap-3 md:grid-cols-2">
          {accounts.map((account) => (
            <AccountBlock
              key={account.id}
              account={account}
              pending={pendingId === account.id}
              disabled={pendingId !== null}
              onAskSwitch={props.onAskSwitch}
            />
          ))}
        </div>

        <div className="space-y-2 border-t border-border pt-3 text-label">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>{casas(followers.length)} seguem a rota</span>
            <span aria-hidden>·</span>
            <span>{notMoving === 0 ? "nenhuma fica de fora" : `${notMoving} não mudam`}</span>
            {notMoving > 0 && (
              <Button
                variant="link"
                size="sm"
                className="h-auto p-0"
                aria-expanded={housesOpen}
                onClick={props.onToggleHouses}
              >
                {housesOpen ? "esconder" : "ver"}
                <ChevronDown className={cn("h-3.5 w-3.5", housesOpen && "rotate-180")} />
              </Button>
            )}
          </div>
          {housesOpen && notMoving > 0 && (
            <div className="grid gap-3 sm:grid-cols-2">
              <HouseList title="Escolheram outra conta" houses={otherAccount} />
              <HouseList title="Conta própria" houses={ownAccount} />
            </div>
          )}
          <p className="text-muted-foreground">
            {queueText ?? "Fila: não foi possível contar agora."}
          </p>
        </div>
      </div>

      <Dialog open={target !== null} onOpenChange={(open) => !open && props.onCancel()}>
        <DialogContent>
          {target && (
            <>
              <DialogHeader>
                <DialogTitle>Trocar a rota de SMS para {target.providerLabel}?</DialogTitle>
                <DialogDescription>
                  {casas(followers.length)} passam a enviar SMS pela {target.providerLabel} em até
                  30 segundos.
                  {notMoving > 0 &&
                    ` ${casas(notMoving)} não ${notMoving === 1 ? "muda" : "mudam"} porque ${notMoving === 1 ? "usa" : "usam"} outra conta.`}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2 text-label">
                {queueText && <p>{queueText}</p>}
                {pause.pausedHouses > 0 && (
                  <p className="font-medium">
                    Os SMS continuam pausados; nada sai até você retomar.
                  </p>
                )}
              </div>
              <DialogFooter className="gap-2">
                <Button variant="outline" onClick={props.onCancel}>
                  Cancelar
                </Button>
                <Button onClick={() => props.onConfirm(target.id)}>
                  Trocar para {target.providerLabel}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </DataCard>
  );
}

export function SmsRouteCard() {
  const queryClient = useQueryClient();
  const overviewFn = useServerFn(adminSmsRouteOverview);
  const switchFn = useServerFn(adminSwitchSmsRoute);
  const { data, isLoading } = useQuery({
    queryKey: SMS_ROUTE_QUERY_KEY,
    queryFn: () => overviewFn(),
    refetchInterval: 60_000,
  });
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<SwitchOutcome>({ kind: "idle" });
  const [housesOpen, setHousesOpen] = useState(false);

  const switchRoute = useMutation({
    mutationFn: (accountId: string) => switchFn({ data: { accountId } }),
    onSuccess: (result) => {
      const previous = data?.accounts.find((a) => a.id === result.previousAccountId);
      setOutcome({
        kind: "success",
        result,
        previousId: result.previousAccountId,
        previousLabel: previous?.providerLabel ?? "a rota anterior",
      });
      toast.success(`Rota de SMS agora é ${result.providerLabel}`);
      void queryClient.invalidateQueries({ queryKey: SMS_ROUTE_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ["admin", "provider-accounts"] });
    },
    onError: (error, accountId) => {
      setOutcome({ kind: "error", targetId: accountId });
      toast.error(error instanceof Error ? error.message : "Não foi possível trocar a rota.");
      void queryClient.invalidateQueries({ queryKey: SMS_ROUTE_QUERY_KEY });
    },
  });

  return (
    <SmsRouteCardView
      overview={data}
      isLoading={isLoading}
      pendingId={switchRoute.isPending ? (switchRoute.variables ?? null) : null}
      outcome={outcome}
      confirmId={confirmId}
      housesOpen={housesOpen}
      onAskSwitch={(id) => setConfirmId(id)}
      onCancel={() => setConfirmId(null)}
      onConfirm={(id) => {
        setConfirmId(null);
        switchRoute.mutate(id);
      }}
      onToggleHouses={() => setHousesOpen((open) => !open)}
    />
  );
}
