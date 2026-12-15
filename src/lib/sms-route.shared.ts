// Rota de SMS da plataforma (Admin › Canais › Rota de SMS): tipos e entrada
// das server functions. Client-safe: nada de *.server aqui.
import { z } from "zod";
import { dbUuid } from "@/lib/zod-helpers";

export const switchSmsRouteInput = z.object({ accountId: dbUuid() });

export type SmsRouteProviderName = "short_brasil" | "infobip";

export type SmsRouteHouse = {
  id: string;
  nome: string;
  /** Conta em que a casa ficou (só para quem não segue a rota). */
  accountLabel?: string;
};

export type SmsRouteAccountView = {
  id: string;
  provider: SmsRouteProviderName;
  /** "Short Brasil" / "Infobip". */
  providerLabel: string;
  /** Nome da conta como cadastrada ("Infobip (padrão)"). */
  label: string;
  active: boolean;
  /** Credenciais presentes (env ou banco). */
  configured: boolean;
  /** É a rota de hoje. */
  current: boolean;
  /** Custo do provedor por SMS (R$), do preço vigente; null sem preço cadastrado. */
  costPerSms: number | null;
  /** Motivo de não poder virar a rota (null = pode). */
  blockedReason: string | null;
  /** Saldo da conta (outro módulo); null = sem leitura disponível aqui. */
  balance: { text: string; at: string | null } | null;
  /** Último teste da rota (outro módulo); null = sem teste disponível aqui. */
  probe: { text: string; at: string | null } | null;
};

export type SmsRouteOverview = {
  current: {
    accountId: string;
    label: string;
    providerLabel: string;
    /** Desde quando é a rota (última troca, ou a data da linha quando não há histórico). */
    since: string | null;
    /** Quem trocou (nome ou e-mail); null quando não se sabe. */
    changedBy: string | null;
  };
  /** Contas da plataforma que enviam SMS; a rota de hoje primeiro. */
  accounts: SmsRouteAccountView[];
  /** Casas que seguem a rota (sem conta escolhida no SMS e com SMS ligado). */
  followers: SmsRouteHouse[];
  /** Casas que escolheram outra conta da plataforma: não mudam. */
  otherAccount: SmsRouteHouse[];
  /** Casas com conta própria de SMS: não mudam. */
  ownAccount: SmsRouteHouse[];
  queue: {
    /** SMS de campanhas agendadas ou enviando ainda não enviados (casas que seguem a rota). */
    campaignSms: number;
    /** Pessoas em jornada com a próxima mensagem já na hora (qualquer canal). */
    journeyDue: number;
  } | null;
  pause: {
    /** Casas que seguem a rota com SMS pausado agora. */
    pausedHouses: number;
    /** Todas as casas que seguem a rota estão pausadas. */
    allPaused: boolean;
  };
  generatedAt: string;
};

export type SwitchSmsRouteResult = {
  changed: boolean;
  accountId: string;
  label: string;
  providerLabel: string;
  previousAccountId: string;
};

export const SMS_ROUTE_PROVIDER_LABEL: Record<SmsRouteProviderName, string> = {
  short_brasil: "Short Brasil",
  infobip: "Infobip",
};
