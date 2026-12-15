import { Link } from "@tanstack/react-router";
import { MessageSquare } from "lucide-react";

import { formatDateTime } from "@/components/integrations/meta/meta-format";
import { useSmsBalanceBanner } from "@/components/sms-balance-banner";
import { estimateNote, formatSms, statusBalanceText, type BalanceStatus } from "@/lib/sms-balance";
import { cn } from "@/lib/utils";

/** Texto, cor e explicação do saldo no header (função pura para teste). */
export function balanceChip(status: BalanceStatus): {
  /** "Saldo Infobip" / "Saldo Short Brasil": o nome da rota de SMS ativa. */
  label: string;
  text: string;
  tone: "ok" | "low" | "empty" | "unknown";
  title: string;
} {
  const route = status.providerLabel ?? "Short Brasil";
  const label = `Saldo ${route}`;
  if (status.level === "unknown" || (status.balance == null && status.amount == null)) {
    return {
      label,
      text: "sem leitura",
      tone: "unknown",
      title: status.lastReadAt
        ? `Saldo de SMS da ${route} sem leitura desde ${formatDateTime(status.lastReadAt)}.`
        : `Saldo de SMS da ${route} sem leitura nas últimas 24 horas.`,
    };
  }
  const read = status.balanceAt ? `, lido em ${formatDateTime(status.balanceAt)}` : "";
  const tone = status.level === "empty" ? "empty" : status.level === "low" ? "low" : "ok";
  const limit = `Lido a cada 15 minutos; avisa com ${formatSms(status.threshold)} ou menos.`;
  if (status.provider === "infobip") {
    // Infobip: dinheiro + estimativa em SMS ("R$ 1.180,00 (cerca de 20.000 SMS)").
    const note = estimateNote(status);
    return {
      label,
      text: statusBalanceText(status),
      tone,
      title:
        `Saldo da conta padrão da Infobip: ${statusBalanceText(status)}${read}. ${limit}` +
        (note ? ` ${note}` : ""),
    };
  }
  const value = (status.balance ?? 0).toLocaleString("pt-BR");
  return {
    label,
    text: value,
    tone,
    title: `Saldo de SMS na conta padrão da Short Brasil: ${value} SMS${read}. ${limit}`,
  };
}

const TONE: Record<ReturnType<typeof balanceChip>["tone"], string> = {
  ok: "border-border text-foreground/80",
  low: "border-warning/50 bg-warning/10 text-warning",
  empty: "border-danger/50 bg-danger/10 text-danger",
  unknown: "border-border text-muted-foreground",
};

/**
 * Saldo da rota de SMS ativa (Short Brasil em SMS; Infobip em dinheiro com a
 * estimativa em SMS) no header, para o super admin e os usuários
 * escolhidos no admin (Canais). Some para os outros.
 */
export function SmsBalanceChip() {
  const { data } = useSmsBalanceBanner();
  if (!data) return null;
  const chip = balanceChip(data.status);
  const className = cn(
    "flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs tabular-nums sm:px-3",
    TONE[chip.tone],
  );
  const content = (
    <>
      <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="hidden sm:inline">{chip.label}:</span>
      <span className="font-medium">{chip.text}</span>
    </>
  );
  if (data.isSuperAdmin) {
    return (
      <Link to="/admin" hash="canais" title={chip.title} aria-label={chip.title} className={cn(className, "hover:bg-muted/40")}>
        {content}
      </Link>
    );
  }
  return (
    <span role="status" title={chip.title} aria-label={chip.title} className={className}>
      {content}
    </span>
  );
}
