import { Info } from "lucide-react";

import { MIN_CONVERSIONS } from "@/lib/crm-results";
import { cn } from "@/lib/utils";
import { crossCurrencyNote, deltaView, isCrossCurrency, perReal, roiPct } from "./format";
import { PERIODS, type PeriodKey } from "./search";

import { Card, CardContent } from "@/components/ui/card";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

/** Small (i) with a short explanation of a metric. */
export function InfoTip({ text }: { text: string }) {
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="-m-1.5 inline-flex size-7 items-center justify-center align-middle text-muted-foreground hover:text-foreground"
            aria-label={text}
          >
            <Info className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs text-meta">{text}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * Variation against the previous period (rules in `deltaView`), followed by
 * what it compares with: "▲ 12% vs sáb 01/11".
 */
export function Delta({ versus, ...input }: Parameters<typeof deltaView>[0] & { versus?: string }) {
  const view = deltaView(input);
  if (!view) return null;
  return (
    <span className="text-xs">
      <span
        className={cn(
          "font-medium",
          view.tone === "success"
            ? "text-success"
            : view.tone === "danger"
              ? "text-danger"
              : "text-muted-foreground",
        )}
      >
        {view.text}
      </span>
      {versus ? (
        <span className="text-muted-foreground"> vs {versus}</span>
      ) : (
        <span className="sr-only"> em relação ao período anterior</span>
      )}
    </span>
  );
}

export function Kpi({
  label,
  value,
  detail,
  info,
  delta,
}: {
  label: React.ReactNode;
  value: string;
  detail?: string;
  info?: string;
  delta?: React.ReactNode;
}) {
  return (
    <Card className="min-w-0">
      <CardContent className="space-y-1 p-4">
        <p className="flex min-w-0 items-center gap-1.5 break-words text-label text-muted-foreground">
          {label}
          {info && <InfoTip text={info} />}
        </p>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <p className="min-w-0 break-words text-xl font-semibold tabular-nums sm:text-2xl lg:text-kpi">
            {value}
          </p>
          {delta}
        </div>
        {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
      </CardContent>
    </Card>
  );
}

/** Marks a card whose numbers do not follow the period filter (A-03). */
export function NotPeriodBadge() {
  return (
    <span className="ml-2 rounded-full border px-2 py-0.5 align-middle text-meta font-normal text-muted-foreground">
      não muda com o período
    </span>
  );
}

/** Return multiple coloured by payback; small samples are dimmed (B-06). */
export function RoiValue({
  roi,
  smallSample,
  currency,
}: {
  roi: number | null;
  smallSample?: boolean;
  /** Moeda da casa: fora de BRL o retorno não é calculado (receita e custo em moedas diferentes). */
  currency: string;
}) {
  if (isCrossCurrency(currency))
    return (
      <span className="text-muted-foreground" title={crossCurrencyNote(currency)}>
        —
      </span>
    );
  if (roi == null || roi === 0) return <span className="text-muted-foreground">—</span>;
  if (smallSample)
    return (
      <span
        className="text-muted-foreground"
        title={`Menos de ${MIN_CONVERSIONS} jogadores voltaram pelo link`}
      >
        {perReal(roi)}
        <span className="block text-meta">amostra pequena</span>
      </span>
    );
  return (
    <span className={`font-medium ${roi >= 1 ? "text-success" : "text-danger"}`}>
      {perReal(roi)}
    </span>
  );
}

/**
 * ROI do SMS em % ao lado do retorno por real. Mesmas regras do RoiValue:
 * some fora de BRL ou sem retorno, e fica cinza com amostra pequena.
 */
export function RoiPercent({
  roi,
  smallSample,
  currency,
}: {
  roi: number | null;
  smallSample?: boolean;
  currency: string;
}) {
  if (isCrossCurrency(currency) || roi == null || roi === 0) return null;
  const tone = smallSample ? "text-muted-foreground" : roi >= 1 ? "text-success" : "text-danger";
  return <span className={`font-medium tabular-nums ${tone}`}>{roiPct(roi)}</span>;
}

export function EmptyCard({ children }: { children: React.ReactNode }) {
  return (
    <Card>
      <CardContent className="p-6 text-sm text-muted-foreground">{children}</CardContent>
    </Card>
  );
}

/** Hoje / Ontem / 7 / 30 / 90 dias, with the Início period picker look. */
export function CentralPeriodPicker<K extends string = PeriodKey>({
  value,
  onChange,
  periods,
  ...rest
}: {
  value: K;
  onChange: (value: K) => void;
  /** Presets; default `PERIODS` da Central (as telas do expert somam meses). */
  periods?: readonly { key: K; label: string }[];
  /** Passthrough for `tourAnchor(...)` (data-tour): anchoring the picker
   * itself instead of a wrapper div keeps it shrinkable (wrapping inside
   * itself) as a flex item on narrow screens. */
  "data-tour"?: string;
}) {
  const items = (periods ?? PERIODS) as readonly { key: K; label: string }[];
  return (
    <div
      {...rest}
      role="group"
      aria-label="Período"
      className="flex w-fit max-w-full flex-wrap gap-0.5 rounded-xl border border-border bg-card p-[3px]"
    >
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          aria-pressed={value === item.key}
          onClick={() => onChange(item.key)}
          className={cn(
            "h-10 shrink-0 whitespace-nowrap rounded-lg px-3 text-body font-medium md:h-9 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
            value === item.key
              ? "bg-secondary text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
