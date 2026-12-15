import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { AlertTriangle } from "lucide-react";

import { formatDateTime } from "@/components/integrations/meta/meta-format";
import { balanceBanner, estimateNote, formatSms, statusBalanceText } from "@/lib/sms-balance";
import { getSmsBalanceBanner } from "@/lib/sms-balance.functions";
import { smsRoutePanelName } from "@/lib/sms-route-label";

export const SMS_BALANCE_BANNER_KEY = ["sms-balance-banner"] as const;

/**
 * Saldo para quem acompanha (super admin e usuários escolhidos no admin);
 * null para os outros. Barra e header usam a mesma consulta. O painel é lido
 * a cada 15 min pelo cron; a tela pergunta a cada minuto para pegar a leitura
 * nova logo que ela chega. O saldo é o da rota de SMS ativa (Short Brasil ou
 * Infobip).
 */
export function useSmsBalanceBanner() {
  const fetchBanner = useServerFn(getSmsBalanceBanner);
  return useQuery({
    queryKey: SMS_BALANCE_BANNER_KEY,
    queryFn: () => fetchBanner(),
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
}

/**
 * Barra com o saldo da rota de SMS ativa (Short Brasil pelo painel ou Infobip
 * pela API), lido a cada 15 min. Aparece para o super admin e para os usuários escolhidos por ele no
 * admin (Canais); para os outros o servidor devolve null.
 */
export function SmsBalanceBanner() {
  const { data } = useSmsBalanceBanner();
  if (!data) return null;
  const { status, isSuperAdmin } = data;
  const kind = balanceBanner(status);
  if (!kind) return null;

  const route = status.providerLabel;
  const panel = smsRoutePanelName(status.provider);
  const readAt = status.balanceAt ? ` (lido em ${formatDateTime(status.balanceAt)})` : "";
  const balance = statusBalanceText(status);
  const note = estimateNote(status);
  const details = isSuperAdmin ? (
    <>
      {" "}
      <Link to="/admin" hash="canais" className="text-primary hover:underline">
        Ver leituras
      </Link>
    </>
  ) : null;

  if (kind === "unreadable") {
    const since = status.lastReadAt
      ? `A última leitura foi em ${formatDateTime(status.lastReadAt)}`
      : "Nenhuma leitura nas últimas 24 horas";
    const cause = status.lastError
      ? ` (erro na última tentativa: ${status.lastError})`
      : status.lastCheckAt
        ? ""
        : " e a leitura automática não está rodando";
    return (
      <div className="mt-3">
        <div
          role="status"
          className="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-body"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="leading-snug">
            <p className="font-medium text-warning">
              Saldo da {route} sem leitura: o aviso de saldo baixo está parado
            </p>
            <p className="text-meta text-foreground/80">
              {since}
              {cause}. Enquanto não voltar a ler, ninguém é avisado se o saldo acabar. Confira o
              saldo direto no {panel}.{details}
            </p>
          </div>
        </div>
      </div>
    );
  }

  const empty = kind === "empty";
  return (
    <div className="mt-3">
      <div
        role="alert"
        className={
          empty
            ? "flex items-start gap-3 rounded-lg border border-danger/40 bg-danger/10 p-3 text-body"
            : "flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-body"
        }
      >
        <AlertTriangle className={`mt-0.5 h-4 w-4 shrink-0 ${empty ? "text-danger" : "text-warning"}`} />
        <div className="leading-snug">
          <p className={`font-medium ${empty ? "text-danger" : "text-warning"}`}>
            {empty
              ? `${route} sem saldo: nenhum SMS está saindo${status.emptySince ? ` desde ${formatDateTime(status.emptySince)}` : ""}`
              : `Saldo de SMS acabando: restam ${balance} na ${route}`}
          </p>
          <p className="text-meta text-foreground/80">
            {empty
              ? `Saldo da conta: ${balance}${readAt}. Os SMS das casas que usam a conta padrão ficam guardados e saem quando o saldo voltar. Recarregue a conta na ${route}.`
              : `O aviso aparece com ${formatSms(status.threshold)} ou menos${readAt}. Quando zerar, nenhuma casa que usa a conta padrão envia SMS. Recarregue a conta na ${route}.`}
            {note ? ` ${note}` : ""}
            {details}
          </p>
        </div>
      </div>
    </div>
  );
}
