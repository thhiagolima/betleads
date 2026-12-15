import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined, isLoading: true }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/sms-route.functions", () => ({
  adminSmsRouteOverview: vi.fn(),
  adminSwitchSmsRoute: vi.fn(),
}));
// Dialog content is portaled: render it inline only while open.
vi.mock("@/components/ui/dialog", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      open ? <div role="dialog">{children}</div> : null,
    DialogContent: Pass,
    DialogDescription: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
  };
});

import { SmsRouteCardView, type SmsRouteCardViewProps } from "./sms-route-card";
import type { SmsRouteAccountView, SmsRouteOverview } from "@/lib/sms-route.shared";

const SHORT = "00000000-0000-4000-a000-00000000a001";
const INFOBIP = "00000000-0000-4000-a000-00000000a002";

function acct(over: Partial<SmsRouteAccountView>): SmsRouteAccountView {
  return {
    id: SHORT,
    provider: "short_brasil",
    providerLabel: "Short Brasil",
    label: "Short Brasil (padrão)",
    active: true,
    configured: true,
    current: false,
    costPerSms: 0.059,
    blockedReason: null,
    balance: null,
    probe: null,
    ...over,
  };
}

function overview(over: Partial<SmsRouteOverview> = {}): SmsRouteOverview {
  return {
    current: {
      accountId: SHORT,
      label: "Short Brasil (padrão)",
      providerLabel: "Short Brasil",
      since: "2026-12-10T15:00:00Z",
      changedBy: "Thiago",
    },
    accounts: [
      acct({ current: true }),
      acct({
        id: INFOBIP,
        provider: "infobip",
        providerLabel: "Infobip",
        label: "Infobip (padrão)",
      }),
    ],
    followers: [
      { id: "t1", nome: "Casa Um" },
      { id: "t2", nome: "Casa Dois" },
    ],
    otherAccount: [{ id: "t3", nome: "Casa Três", accountLabel: "Short Brasil (padrão)" }],
    ownAccount: [{ id: "t4", nome: "Casa Quatro", accountLabel: "Short da Casa Quatro" }],
    queue: { campaignSms: 1200, journeyDue: 30 },
    pause: { pausedHouses: 0, allPaused: false },
    generatedAt: "2026-12-14T12:00:00Z",
    ...over,
  };
}

function render(props: Partial<SmsRouteCardViewProps> = {}) {
  return renderToStaticMarkup(
    <SmsRouteCardView
      overview={overview()}
      isLoading={false}
      pendingId={null}
      outcome={{ kind: "idle" }}
      confirmId={null}
      housesOpen={false}
      onAskSwitch={vi.fn()}
      onConfirm={vi.fn()}
      onCancel={vi.fn()}
      onToggleHouses={vi.fn()}
      {...props}
    />,
  );
}

describe("SmsRouteCardView", () => {
  it("mostra a rota de hoje, desde quando e por quem, as contas e o rodapé", () => {
    const html = render();
    expect(html).toContain("Rota de SMS");
    expect(html).toContain("Hoje os SMS saem pela: <strong>Short Brasil</strong>");
    expect(html).toContain("desde 10/12 12:00, Thiago");
    expect(html).toContain("Em uso");
    expect(html).toContain("Usar esta rota");
    expect(html).toContain("R$ 0,059");
    expect(html).toContain("2 casas seguem a rota");
    expect(html).toContain("2 não mudam");
    expect(html).toContain("1.200 SMS de campanhas ainda por enviar");
    // A rota ativa vem primeiro.
    expect(html.indexOf(`data-account="${SHORT}"`)).toBeLessThan(
      html.indexOf(`data-account="${INFOBIP}"`),
    );
    // Lista de casas fechada.
    expect(html).not.toContain("Casa Quatro");
  });

  it("lista as casas que não mudam, agrupadas", () => {
    const html = render({ housesOpen: true });
    expect(html).toContain("Escolheram outra conta (1)");
    expect(html).toContain("Casa Três — Short Brasil (padrão)");
    expect(html).toContain("Conta própria (1)");
    expect(html).toContain("Casa Quatro");
  });

  it("bloqueia a troca com o motivo quando a conta não está pronta", () => {
    const html = render({
      overview: overview({
        accounts: [
          acct({ current: true }),
          acct({
            id: INFOBIP,
            providerLabel: "Infobip",
            configured: false,
            blockedReason: "Esta conta ainda não tem as credenciais de envio.",
          }),
        ],
      }),
    });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Usar esta rota/);
    expect(html).toContain("Esta conta ainda não tem as credenciais de envio.");
  });

  it("confirmação: casas que mudam, que não mudam, fila e pausa", () => {
    const html = render({
      confirmId: INFOBIP,
      overview: overview({ pause: { pausedHouses: 2, allPaused: true } }),
    });
    expect(html).toContain("Trocar a rota de SMS para Infobip?");
    expect(html).toContain("2 casas passam a enviar SMS pela Infobip em até 30 segundos.");
    expect(html).toContain("2 casas não mudam porque usam outra conta.");
    expect(html).toContain("Os SMS continuam pausados; nada sai até você retomar.");
    expect(html).toContain("a retomada é feita só por você");
    expect(html).toContain("Cancelar");
    expect(html).toContain("Trocar para Infobip");
  });

  it("trocando: spinner no botão da conta", () => {
    const html = render({ pendingId: INFOBIP });
    expect(html).toContain("Trocando…");
    expect(html).toContain("animate-spin");
  });

  it("sucesso: aviso e botão de voltar para a rota anterior", () => {
    const html = render({
      overview: overview({
        current: { ...overview().current, accountId: INFOBIP, providerLabel: "Infobip" },
        accounts: [acct({ id: INFOBIP, providerLabel: "Infobip", current: true }), acct({})],
      }),
      outcome: {
        kind: "success",
        previousId: SHORT,
        previousLabel: "Short Brasil",
        result: {
          changed: true,
          accountId: INFOBIP,
          label: "Infobip (padrão)",
          providerLabel: "Infobip",
          previousAccountId: SHORT,
        },
      },
    });
    expect(html).toContain("Rota de SMS agora é Infobip.");
    expect(html).toContain("Voltar para Short Brasil");
  });

  it("erro: nada mudou e tentar de novo", () => {
    const html = render({ outcome: { kind: "error", targetId: INFOBIP } });
    expect(html).toContain("Não foi possível trocar. Nada mudou: os SMS seguem pela Short Brasil.");
    expect(html).toContain("Tentar de novo");
  });

  it("sem dados: carregando", () => {
    expect(render({ overview: undefined, isLoading: true })).toContain("Carregando a rota de SMS");
  });
});
