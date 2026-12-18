import { createFileRoute, useLocation, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";
import { BILLING_ITEM_LABEL, type BillingItem, brlUnitPrice, num } from "@/lib/format";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/icon-button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
import { useIsSuperAdmin } from "@/hooks/use-is-super-admin";
import { requestConfirmation } from "@/components/system-dialog-host";
import { Page, PageHeader } from "@/components/ui-premium/page-header";
import { PageTabs } from "@/components/ui-premium/page-tabs";
import { MetricCard } from "@/components/ui-premium/metric-card";
import { ChannelObservabilityPanel } from "@/components/admin/channel-observability-panel";
import { PlatformHealthTab } from "@/components/admin/platform-health/platform-health-tab";
import { GeneralFinanceTab } from "@/components/admin/general-finance/general-finance-tab";
import { ProviderAccountsPanel } from "@/components/admin/provider-accounts-panel";
import { SmsBalancePanel } from "@/components/admin/sms-balance-panel";
import { SmsRouteCard } from "@/components/admin/sms-route-card";
import { SmsRouteProbePanel } from "@/components/admin/sms-route-probe-panel";
import { McpAccessPanel } from "@/components/admin/mcp-access-panel";
import { getMyMcpStatus } from "@/lib/mcp/mcp.functions";
import { MetaHousesPanel } from "@/components/admin/meta-houses-panel";
import {
  adminCreateUser,
  adminDeleteUser,
  adminAssignUserToTenant,
  adminGenerateLoginLink,
  IMPERSONATION_ENABLED,
  adminGetUserAccesses,
  adminListUsers,
  adminRemoveUserFromTenant,
  adminPlatformMetrics,
  adminSetUserActive,
  adminResetUserMfa,
  adminGetSmsProviderConfig,
  getPricing,
  setPricing,
} from "@/lib/admin.functions";
import {
  adminClearTenantPrice,
  adminSetTenantPrice,
  adminSetTenantWebpushBillingMode,
  getTenantEffectivePrice,
  getTenantWebpushBillingMode,
} from "@/lib/billing/billing.functions";
import type { WebpushBillingMode } from "@/lib/billing/webpush-billing-mode";
import { adminAdjustSmsCredits, adminSmsCreditConsole } from "@/lib/sms-credits.functions";
import { BillingDashboardPanel } from "@/components/billing/admin/billing-dashboard-panel";
import { BillingHealthCard } from "@/components/billing/admin/billing-health-card";
import {
  BILLING_DASHBOARD_QUERY_KEY,
  BillingTenantListCard,
} from "@/components/billing/admin/billing-tenant-list";
import { BillingCsvDownloadCard } from "@/components/billing/admin/billing-csv-download";
import { PixFeeFormCard } from "@/components/billing/admin/pix-fee-form";
import { PaymentGatewaysCard } from "@/components/billing/admin/payment-gateways-card";
import {
  Ban,
  CheckCircle2,
  Copy,
  LogIn,
  Plus,
  Receipt,
  Settings2,
  ShieldCheck,
  ShieldOff,
  Trash2,
  Wallet,
  RadioTower,
} from "lucide-react";
import { copyToClipboard } from "@/lib/clipboard";

export const Route = createFileRoute("/admin")({
  component: AdminPage,
});

type UserRow = {
  user_id: string;
  email: string | null;
  created_at: string | null;
  last_sign_in_at: string | null;
  banned_until: string | null;
  mfa_enabled: boolean;
  tenant_id: string | null;
  tenant_nome: string | null;
  role: string | null;
  sms_count: number;
  sms_cost: number;
  call_minutes: number;
  call_cost: number;
  email_count: number;
  email_cost: number;
  total_cost: number;
};

function brl(n: number | string | null | undefined) {
  const v = typeof n === "string" ? Number(n) : (n ?? 0);
  return v.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: 2,
  });
}

function fmtDate(d: string | null) {
  if (!d) return "—";
  return new Date(d).toLocaleString("pt-BR");
}

type AdminView =
  | "health"
  | "general-finance"
  | "metrics"
  | "users"
  | "pricing"
  | "sms-credits"
  | "billing"
  | "channels"
  | "integrations"
  | "mcp";

const ADMIN_VIEWS: ReadonlyArray<{ value: AdminView; label: string; hash: string }> = [
  { value: "health", label: "Saúde", hash: "saude" },
  { value: "general-finance", label: "Financeiro geral", hash: "financeiro-geral" },
  { value: "metrics", label: "Métricas", hash: "metricas" },
  { value: "users", label: "Usuários", hash: "usuarios" },
  { value: "pricing", label: "Preços", hash: "precos" },
  { value: "sms-credits", label: "Saldo", hash: "saldo" },
  { value: "billing", label: "Faturamento", hash: "faturamento" },
  { value: "channels", label: "Canais", hash: "canais" },
  { value: "integrations", label: "Integrações", hash: "integracoes" },
  { value: "mcp", label: "MCP", hash: "mcp" },
];

function viewFromHash(hash: string): AdminView {
  const clean = hash.replace(/^#/, "");
  return ADMIN_VIEWS.find((item) => item.hash === clean)?.value ?? "health";
}

const ROLE_LABEL: Record<string, string> = {
  admin: "Admin",
  gestor: "Gestor",
  member: "Membro",
  expert: "Expert",
};

const ORDER_STATUS_LABEL: Record<string, string> = {
  pending: "pendente",
  paid: "pago",
  canceled: "cancelado",
  expired: "expirado",
  failed: "falhou",
};

const INTEGRATION_CHANNEL_LABEL: Record<string, string> = {
  sms: "SMS",
  email: "E-mail",
  "e-mail": "E-mail",
  voice: "Voz",
  voz: "Voz",
  call: "Voz",
};

function AdminPage() {
  const { loading, isSuperAdmin } = useIsSuperAdmin();
  const navigate = useNavigate();
  // Active tab lives in the URL hash (#metricas, #usuarios…), pushed to the
  // history so Voltar returns to the previous tab.
  const hash = useLocation({ select: (location) => location.hash });
  const view = viewFromHash(hash);
  const setView = (next: AdminView) => {
    void navigate({
      to: "/admin",
      hash: ADMIN_VIEWS.find((item) => item.value === next)?.hash ?? "saude",
    });
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20 text-sm text-muted-foreground">
        Verificando permissões…
      </div>
    );
  }
  if (!isSuperAdmin) {
    return (
      <Card className="max-w-md mx-auto mt-12">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5" /> Acesso restrito
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          Apenas o super admin pode acessar esta página.
        </CardContent>
      </Card>
    );
  }

  return (
    <Page>
      <PageHeader subtitle="Veja gastos, métricas e gerencie usuários da plataforma." />

      <PageTabs
        value={view}
        onValueChange={setView}
        label="Seções da administração"
        items={ADMIN_VIEWS}
      />

      <div role="tabpanel" aria-labelledby={`tab-${view}`} className="space-y-4">
        {view === "health" && <PlatformHealthTab />}
        {view === "general-finance" && <GeneralFinanceTab />}
        {view === "metrics" && <MetricsTab />}
        {view === "users" && <UsersTab />}
        {view === "pricing" && <PricingTab />}
        {view === "sms-credits" && <BalanceAdminTab />}
        {view === "billing" && <BillingTab />}
        {view === "channels" && (
          <>
            <SmsRouteCard />
            <ChannelObservabilityPanel />
            <SmsBalancePanel />
            <SmsRouteProbePanel />
          </>
        )}
        {view === "integrations" && <AdminIntegrationsTab />}
        {view === "mcp" && <McpTab />}
      </div>
    </Page>
  );
}

// ─── Aba Faturamento (Task 9) ───────────────────────────────────────────────
function BillingTab() {
  return (
    <div className="space-y-4">
      <BillingDashboardPanel queryKey={BILLING_DASHBOARD_QUERY_KEY} />
      <BillingHealthCard />
      <BillingTenantListCard />
      <div className="grid gap-4 lg:grid-cols-2">
        <BillingCsvDownloadCard />
        <PixFeeFormCard />
      </div>
      <PaymentGatewaysCard />
    </div>
  );
}

// ─── Aba MCP (Task 9) ───────────────────────────────────────────────────────
function McpTab() {
  const statusFn = useServerFn(getMyMcpStatus);
  const { data, isLoading } = useQuery({
    queryKey: ["mcp", "my-status"],
    queryFn: () => statusFn(),
  });

  if (isLoading) {
    return <p className="text-sm text-muted-foreground">Carregando…</p>;
  }

  return <McpAccessPanel mcpEnabled={data?.enabled === true} />;
}

function AdminIntegrationsTab() {
  const configFn = useServerFn(adminGetSmsProviderConfig);
  const { data, isLoading, refetch } = useQuery({
    queryKey: ["admin", "integrations", "sms"],
    queryFn: () => configFn(),
  });

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <RadioTower className="h-5 w-5 text-primary" /> Provedores de canais
            </CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">
              Contas padrão da plataforma (variáveis de ambiente). Diagnóstico técnico visível
              exclusivamente para o super admin.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isLoading}>
            Atualizar
          </Button>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 xl:grid-cols-3">
            {(data?.channels ?? []).map((item) => (
              <div key={item.channel} className="space-y-3 rounded-lg border border-border/70 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="font-medium">
                      {INTEGRATION_CHANNEL_LABEL[item.channel.toLowerCase()] ?? item.channel}
                    </p>
                    <p className="text-meta text-muted-foreground">{item.provider}</p>
                  </div>
                  <Badge variant={item.configured ? "default" : "destructive"}>
                    {item.configured ? "configurado" : "incompleto"}
                  </Badge>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`integration-endpoint-${item.channel}`}>Endpoint</Label>
                  <Input
                    id={`integration-endpoint-${item.channel}`}
                    readOnly
                    value={item.endpoint}
                    className="font-mono text-meta"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`integration-callback-${item.channel}`}>Callback</Label>
                  <div className="flex gap-2">
                    <Input
                      id={`integration-callback-${item.channel}`}
                      readOnly
                      value={item.callbackUrl}
                      className="font-mono text-meta"
                    />
                    <IconButton
                      variant="outline"
                      label="Copiar callback"
                      icon={<Copy className="h-4 w-4" />}
                      onClick={async () => {
                        if (await copyToClipboard(item.callbackUrl))
                          toast.success("Callback copiado");
                        else toast.error("Não foi possível copiar.");
                      }}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
      <ProviderAccountsPanel />
      <MetaHousesPanel />
    </div>
  );
}

// ─── Aba Usuários ────────────────────────────────────────────────────────────
function UsersTab() {
  const qc = useQueryClient();
  const listFn = useServerFn(adminListUsers);
  const { data, isLoading } = useQuery({
    queryKey: ["admin", "users"],
    queryFn: () => listFn({ data: {} }),
  });

  const users = (data?.users ?? []) as UserRow[];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          {isLoading
            ? "Carregando…"
            : `${users.length} usuário(s) — uso e custo dos últimos 30 dias.`}
        </p>
        <CreateUserDialog onCreated={() => qc.invalidateQueries({ queryKey: ["admin"] })} />
      </div>
      <Card>
        <CardContent className="p-0 overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Usuário</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>2FA</TableHead>
                <TableHead className="text-right">SMS</TableHead>
                <TableHead className="text-right">Ligações (min)</TableHead>
                <TableHead className="text-right">Emails</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="text-right">Ações</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {users.map((u) => {
                const banned = u.banned_until && new Date(u.banned_until) > new Date();
                return (
                  <TableRow key={u.user_id}>
                    <TableCell>
                      <div className="font-medium">{u.email ?? "—"}</div>
                      <div className="text-meta text-muted-foreground">
                        {u.tenant_nome ?? "sem conta"} · cadastrado em {fmtDate(u.created_at)}
                      </div>
                      <div className="text-meta text-muted-foreground">
                        último login: {fmtDate(u.last_sign_in_at)}
                      </div>
                    </TableCell>
                    <TableCell>
                      {banned ? (
                        <Badge variant="destructive">Desativado</Badge>
                      ) : (
                        <Badge variant="secondary">Ativo</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      {u.mfa_enabled ? (
                        <Badge variant="secondary" className="gap-1">
                          <ShieldCheck className="h-3 w-3" /> Ligado
                        </Badge>
                      ) : (
                        <Badge variant="outline">Desligado</Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <div>{num(Number(u.sms_count))}</div>
                      <div className="text-meta text-muted-foreground">{brl(u.sms_cost)}</div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div>
                        {Number(u.call_minutes).toLocaleString("pt-BR", {
                          minimumFractionDigits: 1,
                          maximumFractionDigits: 1,
                        })}
                      </div>
                      <div className="text-meta text-muted-foreground">{brl(u.call_cost)}</div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div>{num(Number(u.email_count))}</div>
                      <div className="text-meta text-muted-foreground">{brl(u.email_cost)}</div>
                    </TableCell>
                    <TableCell className="text-right font-semibold">{brl(u.total_cost)}</TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-1">
                        {IMPERSONATION_ENABLED && (
                          <ImpersonateButton
                            userId={u.user_id}
                            email={u.email ?? ""}
                            mfaEnabled={u.mfa_enabled}
                          />
                        )}
                        <ManageAccessButton userId={u.user_id} email={u.email ?? ""} />
                        <ToggleActiveButton
                          userId={u.user_id}
                          email={u.email ?? ""}
                          banned={!!banned}
                        />
                        <ResetMfaButton
                          userId={u.user_id}
                          email={u.email ?? ""}
                          mfaEnabled={u.mfa_enabled}
                        />
                        <DeleteUserButton userId={u.user_id} email={u.email ?? ""} />
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
              {users.length === 0 && !isLoading && (
                <TableRow>
                  <TableCell colSpan={8} className="text-center text-sm text-muted-foreground py-8">
                    Nenhum usuário cadastrado ainda.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

function ManageAccessButton({ userId, email }: { userId: string; email: string }) {
  const [open, setOpen] = useState(false);
  const [tenantId, setTenantId] = useState("");
  const [role, setRole] = useState<"admin" | "gestor" | "member">("member");
  const qc = useQueryClient();
  const getAccesses = useServerFn(adminGetUserAccesses);
  const assign = useServerFn(adminAssignUserToTenant);
  const remove = useServerFn(adminRemoveUserFromTenant);
  const { data, isLoading } = useQuery({
    queryKey: ["admin-user-accesses", userId],
    queryFn: () => getAccesses({ data: { user_id: userId } }),
    enabled: open,
  });
  const assignMut = useMutation({
    mutationFn: () => assign({ data: { user_id: userId, tenant_id: tenantId, role } }),
    onSuccess: () => {
      toast.success("Acesso atualizado");
      setTenantId("");
      qc.invalidateQueries({ queryKey: ["admin-user-accesses", userId] });
      qc.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  // Changing the role of an existing link is its own mutation: it must not
  // touch the "Adicionar casa" form state (tenantId/role) above.
  const changeRoleMut = useMutation({
    mutationFn: (vars: { tenantId: string; role: typeof role }) =>
      assign({ data: { user_id: userId, tenant_id: vars.tenantId, role: vars.role } }),
    onSuccess: () => {
      toast.success("Papel atualizado");
      qc.invalidateQueries({ queryKey: ["admin-user-accesses", userId] });
      qc.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const removeMut = useMutation({
    mutationFn: (id: string) => remove({ data: { user_id: userId, tenant_id: id } }),
    onSuccess: () => {
      toast.success("Acesso removido");
      qc.invalidateQueries({ queryKey: ["admin-user-accesses", userId] });
      qc.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const linked = new Set((data?.memberships ?? []).map((item) => item.tenant_id));

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <IconButton
          label={`Gerenciar acessos de ${email}`}
          icon={<Settings2 className="h-4 w-4" />}
        />
      </DialogTrigger>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Acessos de {email}</DialogTitle>
          <DialogDescription>Defina as casas e os privilégios desta conta.</DialogDescription>
        </DialogHeader>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Carregando acessos...</p>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2 rounded-lg border border-border/60 p-3">
              <p className="text-sm font-medium">Adicionar casa</p>
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_130px_auto]">
                <Select value={tenantId} onValueChange={setTenantId}>
                  <SelectTrigger aria-label="Casa">
                    <SelectValue placeholder="Selecione uma casa" />
                  </SelectTrigger>
                  <SelectContent>
                    {(data?.tenants ?? [])
                      .filter((tenant) => !linked.has(tenant.id))
                      .map((tenant) => (
                        <SelectItem key={tenant.id} value={tenant.id}>
                          {tenant.nome}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
                <Select value={role} onValueChange={(value) => setRole(value as typeof role)}>
                  <SelectTrigger aria-label="Papel">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="member">Membro</SelectItem>
                    <SelectItem value="gestor">Gestor</SelectItem>
                    <SelectItem value="admin">Admin</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  disabled={!tenantId || assignMut.isPending}
                  onClick={() => assignMut.mutate()}
                >
                  Adicionar
                </Button>
              </div>
            </div>
            <div className="space-y-2">
              {(data?.memberships ?? []).map((membership) => (
                <div
                  key={membership.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border/60 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {membership.tenant?.nome ?? membership.tenant_id}
                    </p>
                    <p className="text-meta text-muted-foreground">
                      {ROLE_LABEL[membership.role ?? ""] ?? membership.role}
                      {(membership.role as string) === "expert" && " · Gerencie em Experts"}
                    </p>
                  </div>
                  <Select
                    value={membership.role}
                    // Expert memberships are managed only in Experts (the
                    // server refuses with EXPERT_MEMBER_GUARD).
                    disabled={
                      (membership.role as string) === "expert" ||
                      (changeRoleMut.isPending &&
                        changeRoleMut.variables?.tenantId === membership.tenant_id)
                    }
                    onValueChange={(value) =>
                      changeRoleMut.mutate({
                        tenantId: membership.tenant_id!,
                        role: value as typeof role,
                      })
                    }
                  >
                    <SelectTrigger
                      className="w-28 shrink-0"
                      aria-label={`Papel em ${membership.tenant?.nome ?? "esta casa"}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="member">Membro</SelectItem>
                      <SelectItem value="gestor">Gestor</SelectItem>
                      <SelectItem value="admin">Admin</SelectItem>
                    </SelectContent>
                  </Select>
                  <IconButton
                    disabled={(membership.role as string) === "expert" || removeMut.isPending}
                    label={`Remover acesso a ${membership.tenant?.nome ?? "esta conta"}`}
                    icon={<Trash2 className="h-4 w-4 text-destructive" />}
                    onClick={async () => {
                      const tenantName = membership.tenant?.nome ?? "esta conta";
                      const confirmed = await requestConfirmation({
                        title: "Remover acesso à conta?",
                        description: `${email} deixa de acessar ${tenantName} imediatamente. Para devolver o acesso, será preciso adicionar o vínculo de novo.`,
                        confirmLabel: "Remover acesso",
                        destructive: true,
                      });
                      if (confirmed) removeMut.mutate(membership.tenant_id!);
                    }}
                  />
                </div>
              ))}
              {!data?.memberships?.length && (
                <p className="text-sm text-muted-foreground">Sem vínculo com nenhuma casa.</p>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CreateUserDialog({ onCreated }: { onCreated: () => void }) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const createFn = useServerFn(adminCreateUser);
  const mut = useMutation({
    mutationFn: () => createFn({ data: { email, password } }),
    onSuccess: () => {
      toast.success("Usuário criado");
      setOpen(false);
      setEmail("");
      setPassword("");
      onCreated();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button className="gap-2">
          <Plus className="h-4 w-4" /> Novo usuário
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Criar novo usuário</DialogTitle>
          <DialogDescription>
            O usuário será criado com uma conta isolada própria e poderá fazer login imediatamente.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label htmlFor="em">Email</Label>
            <Input id="em" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="pw">Senha (mín. 8 caracteres)</Label>
            <Input
              id="pw"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancelar
          </Button>
          <Button
            disabled={mut.isPending || !email || password.length < 8}
            onClick={() => mut.mutate()}
          >
            {mut.isPending ? "Criando…" : "Criar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ImpersonateButton({
  userId,
  email,
  mfaEnabled,
}: {
  userId: string;
  email: string;
  mfaEnabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const fn = useServerFn(adminGenerateLoginLink);
  const mut = useMutation({
    mutationFn: () => fn({ data: { user_id: userId } }),
    onSuccess: (r) => {
      setLink(r.action_link);
      setOpen(true);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <>
      <IconButton
        label={`Entrar como ${email}`}
        icon={<LogIn className="h-4 w-4" />}
        onClick={() => mut.mutate()}
        disabled={mut.isPending}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Entrar como {email}</DialogTitle>
            <DialogDescription>
              Abra este link em uma aba anônima para entrar como o usuário. O link é de uso único e
              expira em pouco tempo. Para voltar à sua conta de super admin, basta fazer logout e
              entrar novamente com sua conta.
            </DialogDescription>
          </DialogHeader>
          {mfaEnabled && (
            <p className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-body">
              Esta pessoa ligou a verificação em duas etapas: o link vai pedir o código do celular
              dela, então não dá para entrar como ela por enquanto.
            </p>
          )}
          {link && (
            <div className="space-y-2">
              <textarea
                readOnly
                value={link}
                className="w-full h-24 text-meta p-2 rounded-md border bg-muted/30 font-mono"
              />
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  className="gap-2"
                  onClick={async () => {
                    if (await copyToClipboard(link)) toast.success("Link copiado");
                    else toast.error("Não foi possível copiar.");
                  }}
                >
                  <Copy className="h-4 w-4" /> Copiar
                </Button>
                <Button
                  className="gap-2"
                  onClick={() => window.open(link, "_blank", "noopener,noreferrer")}
                >
                  <LogIn className="h-4 w-4" /> Abrir em nova aba
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function ToggleActiveButton({
  userId,
  email,
  banned,
}: {
  userId: string;
  email: string;
  banned: boolean;
}) {
  const qc = useQueryClient();
  const fn = useServerFn(adminSetUserActive);
  const mut = useMutation({
    mutationFn: () => fn({ data: { user_id: userId, active: banned } }),
    onSuccess: () => {
      toast.success(banned ? "Usuário reativado" : "Usuário desativado");
      qc.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <IconButton
      label={banned ? `Reativar ${email || "usuário"}` : `Desativar ${email || "usuário"}`}
      icon={
        banned ? <CheckCircle2 className="h-4 w-4 text-success" /> : <Ban className="h-4 w-4" />
      }
      onClick={async () => {
        if (!banned) {
          const confirmed = await requestConfirmation({
            title: `Desativar ${email || "este usuário"}?`,
            description:
              "A pessoa não consegue mais entrar no sistema, em nenhuma conta, até ser reativada. Os dados e os vínculos são mantidos.",
            confirmLabel: "Desativar usuário",
            destructive: true,
          });
          if (!confirmed) return;
        }
        mut.mutate();
      }}
      disabled={mut.isPending}
    />
  );
}

function ResetMfaButton({
  userId,
  email,
  mfaEnabled,
}: {
  userId: string;
  email: string;
  mfaEnabled: boolean;
}) {
  const qc = useQueryClient();
  const fn = useServerFn(adminResetUserMfa);
  const mut = useMutation({
    mutationFn: () => fn({ data: { user_id: userId } }),
    onSuccess: () => {
      toast.success(
        `Verificação redefinida. Avise ${email || "a pessoa"} para entrar e configurar de novo.`,
      );
      qc.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <IconButton
      label={`Redefinir verificação em duas etapas de ${email || "usuário"}`}
      icon={<ShieldOff className="h-4 w-4" />}
      disabled={!mfaEnabled || mut.isPending}
      onClick={async () => {
        const confirmed = await requestConfirmation({
          title: `Redefinir a verificação em duas etapas de ${email || "este usuário"}?`,
          description:
            "A pessoa vai entrar só com a senha e terá que configurar o Google Authenticator de novo no próximo acesso. Faça isso apenas se tiver confirmado que é ela mesma quem está pedindo.",
          confirmLabel: "Redefinir",
          destructive: true,
        });
        if (confirmed) mut.mutate();
      }}
    />
  );
}

function DeleteUserButton({ userId, email }: { userId: string; email: string }) {
  const qc = useQueryClient();
  const fn = useServerFn(adminDeleteUser);
  const mut = useMutation({
    mutationFn: () => fn({ data: { user_id: userId } }),
    onSuccess: () => {
      toast.success("Usuário excluído");
      qc.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <IconButton label={`Excluir ${email}`} icon={<Trash2 className="h-4 w-4 text-danger" />} />
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Excluir {email}?</AlertDialogTitle>
          <AlertDialogDescription>
            Esta ação remove o acesso desta conta permanentemente. Os dados gerados pela conta no
            sistema permanecem no histórico até você apagá-los manualmente.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancelar</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => mut.mutate()}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            Excluir
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// ─── Aba Métricas ────────────────────────────────────────────────────────────
type WalletTenantRow = {
  tenant_id: string;
  tenant_name: string | null;
  balance: number;
  lifetime_purchased: number;
  lifetime_used: number;
  exempt: boolean;
  has_custom_pricing: boolean;
};

type SmsCreditOrderRow = {
  id: string;
  tenant_id: string;
  credits: number;
  amount_cents: number;
  currency: string;
  status: string;
  checkout_provider: string;
  external_reference: string | null;
  created_at: string;
  paid_at: string | null;
  tenants?: { nome?: string | null } | Array<{ nome?: string | null }> | null;
};

function centsAdmin(value: number | string | null | undefined) {
  return brl(Number(value ?? 0) / 100);
}

function orderTenantName(order: SmsCreditOrderRow) {
  const tenants = order.tenants;
  if (Array.isArray(tenants)) return tenants[0]?.nome ?? order.tenant_id.slice(0, 8);
  return tenants?.nome ?? order.tenant_id.slice(0, 8);
}

function BalanceAdminTab() {
  const fn = useServerFn(adminSmsCreditConsole);
  const { data, isLoading, isError } = useQuery({
    queryKey: ["admin", "balance"],
    queryFn: () => fn(),
  });

  const wallets = (data?.wallets ?? []) as WalletTenantRow[];
  const orders = (data?.orders ?? []) as SmsCreditOrderRow[];

  if (isLoading) {
    return <Card className="h-48 animate-pulse" />;
  }
  if (isError) {
    return (
      <Card>
        <CardContent className="py-8 text-center text-sm text-muted-foreground">
          Não foi possível carregar o saldo agora.
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Wallet className="h-5 w-5 text-primary" />
            Saldo por casa
          </CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Casa</TableHead>
                <TableHead className="text-right">Saldo</TableHead>
                <TableHead className="text-right">Usado</TableHead>
                <TableHead className="text-right">Comprado</TableHead>
                <TableHead className="text-right">Ações</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {wallets.map((row) => (
                <TableRow key={row.tenant_id}>
                  <TableCell>
                    <div className="font-medium">{row.tenant_name ?? "Sem nome"}</div>
                    <div className="text-meta text-muted-foreground font-mono">{row.tenant_id}</div>
                    <div className="mt-1 flex gap-1">
                      {row.exempt && <Badge className="bg-success/15 text-success">Isenta</Badge>}
                      {row.has_custom_pricing && (
                        <Badge className="bg-primary/15 text-primary">preço individual</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-right font-semibold">{brl(row.balance)}</TableCell>
                  <TableCell className="text-right">{brl(row.lifetime_used)}</TableCell>
                  <TableCell className="text-right">{brl(row.lifetime_purchased)}</TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-2">
                      <AdjustWalletDialog tenant={row} />
                      <TenantPriceDialog tenant={row} />
                    </div>
                  </TableCell>
                </TableRow>
              ))}
              {wallets.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">
                    Nenhuma casa encontrada.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <SmsCreditOrdersCard orders={orders} />
    </div>
  );
}

function AdjustWalletDialog({ tenant }: { tenant: WalletTenantRow }) {
  const qc = useQueryClient();
  const fn = useServerFn(adminAdjustSmsCredits);
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("50");
  const [reason, setReason] = useState("Ajuste manual pelo superadmin");
  // A fresh key each time the dialog opens: clicking "Ajustar" twice (or
  // retrying after a timeout) credits the house once.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const mut = useMutation({
    mutationFn: () =>
      fn({
        data: {
          tenantId: tenant.tenant_id,
          amount: Number(amount),
          reason,
          idempotencyKey,
        },
      }),
    onSuccess: () => {
      toast.success("Saldo ajustado");
      setOpen(false);
      qc.invalidateQueries({ queryKey: ["admin", "balance"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setIdempotencyKey(crypto.randomUUID());
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Saldo
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Ajustar saldo</DialogTitle>
          <DialogDescription>
            Valor em R$. Use positivo para adicionar saldo e negativo para remover. A movimentação
            fica no extrato.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <p className="text-sm font-medium leading-none">Casa</p>
            <p className="text-sm font-medium">{tenant.tenant_name ?? tenant.tenant_id}</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="adjust-wallet-dialog-valor">Valor (R$)</Label>
            <Input
              id="adjust-wallet-dialog-valor"
              type="number"
              step="0.01"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="adjust-wallet-dialog-motivo">Motivo</Label>
            <Input
              id="adjust-wallet-dialog-motivo"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancelar
          </Button>
          <Button
            disabled={mut.isPending || !Number(amount) || reason.trim().length < 3}
            onClick={() => mut.mutate()}
          >
            Confirmar ajuste
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TenantPriceDialog({ tenant }: { tenant: WalletTenantRow }) {
  const qc = useQueryClient();
  const effectiveFn = useServerFn(getTenantEffectivePrice);
  const setFn = useServerFn(adminSetTenantPrice);
  const clearFn = useServerFn(adminClearTenantPrice);
  const [open, setOpen] = useState(false);
  const [item, setItem] = useState<BillingItem>("sms");
  const [unitPrice, setUnitPrice] = useState("");

  const effective = useQuery({
    queryKey: ["admin", "tenant-price", tenant.tenant_id, item],
    queryFn: () => effectiveFn({ data: { tenantId: tenant.tenant_id, item } }),
    enabled: open,
  });

  // Prefill with the item's CURRENT effective price whenever the dialog
  // opens or the selected item changes — never a literal default (a
  // previous bug always started at "0.08", which silently priced E-mail at
  // R$ 0,08 if saved without editing it first).
  useEffect(() => {
    if (!open) return;
    setUnitPrice(effective.data?.unitPrice != null ? String(effective.data.unitPrice) : "");
  }, [open, item, effective.data?.unitPrice]);

  const save = useMutation({
    mutationFn: () =>
      setFn({ data: { tenantId: tenant.tenant_id, item, unitPrice: Number(unitPrice) } }),
    onSuccess: () => {
      toast.success("Preço individual salvo");
      setOpen(false);
      qc.invalidateQueries({ queryKey: ["admin", "balance"] });
      qc.invalidateQueries({ queryKey: ["admin", "tenant-price"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const clear = useMutation({
    mutationFn: () => clearFn({ data: { tenantId: tenant.tenant_id, item } }),
    onSuccess: () => {
      toast.success("Preço individual removido");
      setOpen(false);
      qc.invalidateQueries({ queryKey: ["admin", "balance"] });
      qc.invalidateQueries({ queryKey: ["admin", "tenant-price"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const unitPriceValue = Number(unitPrice);
  const unitPriceInvalid =
    unitPrice.trim() === "" || !Number.isFinite(unitPriceValue) || unitPriceValue < 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setItem("sms");
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Preço
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Preço individual da casa</DialogTitle>
          <DialogDescription>
            Vale para um item só desta casa. Use &quot;Voltar ao padrão&quot; para remover a exceção
            e voltar ao preço global.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="tenant-price-dialog-item">Item</Label>
            <Select value={item} onValueChange={(value) => setItem(value as typeof item)}>
              <SelectTrigger id="tenant-price-dialog-item">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="sms">SMS</SelectItem>
                <SelectItem value="voice_30s">Voz</SelectItem>
                <SelectItem value="email">E-mail</SelectItem>
                <SelectItem value="webpush">{BILLING_ITEM_LABEL.webpush}</SelectItem>
                <SelectItem value="webpush_lead">{BILLING_ITEM_LABEL.webpush_lead}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="tenant-price-dialog-preco-unitario-r">Preço unitário (R$)</Label>
            <Input
              id="tenant-price-dialog-preco-unitario-r"
              type="number"
              min="0"
              step="0.0001"
              value={unitPrice}
              disabled={effective.isLoading}
              placeholder={effective.isLoading ? "Carregando…" : undefined}
              onChange={(e) => setUnitPrice(e.target.value)}
            />
          </div>
        </div>
        <WebpushBillingModeField tenantId={tenant.tenant_id} enabled={open} />
        <DialogFooter>
          {effective.data?.hasOverride && (
            <Button variant="outline" disabled={clear.isPending} onClick={() => clear.mutate()}>
              Voltar ao padrão
            </Button>
          )}
          <Button
            disabled={save.isPending || effective.isLoading || unitPriceInvalid}
            onClick={() => save.mutate()}
          >
            Salvar preço
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const WEBPUSH_BILLING_MODE_LABEL: Record<WebpushBillingMode, string> = {
  envio: "Por envio",
  lead: "Por lead",
  ambos: "Envio + lead",
};

const WEBPUSH_BILLING_MODE_HELP: Record<WebpushBillingMode, string> = {
  envio: "Cobra o preço de Web Push (envio) a cada push enviado. Novos inscritos não são cobrados.",
  lead: "Cobra o preço de Web Push (lead) a cada novo inscrito no navegador. Os envios não são cobrados.",
  ambos: "Cobra a cada push enviado e também a cada novo inscrito no navegador.",
};

/**
 * "Cobrança Web Push": per send, per lead or both. The mode is the pair of
 * per-tenant prices of `webpush`/`webpush_lead` — an item at R$ 0 is not
 * charged (see `adminSetTenantWebpushBillingMode`).
 */
function WebpushBillingModeField({ tenantId, enabled }: { tenantId: string; enabled: boolean }) {
  const qc = useQueryClient();
  const readFn = useServerFn(getTenantWebpushBillingMode);
  const setFn = useServerFn(adminSetTenantWebpushBillingMode);
  const current = useQuery({
    queryKey: ["admin", "tenant-price", tenantId, "webpush-mode"],
    queryFn: () => readFn({ data: { tenantId } }),
    enabled,
  });
  const save = useMutation({
    mutationFn: (mode: WebpushBillingMode) => setFn({ data: { tenantId, mode } }),
    onSuccess: (result) => {
      if (result.unchargedItems.length > 0) {
        toast.warning(
          `Modo salvo, mas ${result.unchargedItems
            .map((item) => BILLING_ITEM_LABEL[item])
            .join(" e ")} continua a R$ 0 (preço padrão zerado). Defina um preço para cobrar.`,
        );
      } else {
        toast.success("Cobrança Web Push atualizada");
      }
      qc.invalidateQueries({ queryKey: ["admin", "balance"] });
      qc.invalidateQueries({ queryKey: ["admin", "tenant-price"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const mode = current.data?.mode ?? null;
  const prices = current.data?.prices;
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <Label htmlFor="webpush-billing-mode-field-cobranca-web-push">Cobrança Web Push</Label>
      <Select
        value={mode ?? ""}
        disabled={current.isLoading || save.isPending}
        onValueChange={(value) => save.mutate(value as WebpushBillingMode)}
      >
        <SelectTrigger id="webpush-billing-mode-field-cobranca-web-push">
          <SelectValue
            placeholder={current.isLoading ? "Carregando…" : "Nenhuma (envio e lead a R$ 0)"}
          />
        </SelectTrigger>
        <SelectContent>
          {(Object.keys(WEBPUSH_BILLING_MODE_LABEL) as WebpushBillingMode[]).map((value) => (
            <SelectItem key={value} value={value}>
              {WEBPUSH_BILLING_MODE_LABEL[value]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        {mode
          ? WEBPUSH_BILLING_MODE_HELP[mode]
          : "Por envio: R$ por push enviado. Por lead: R$ por novo inscrito no navegador. Envio + lead: os dois."}
        {prices && (
          <>
            {" "}
            Hoje: envio {brlUnitPrice(prices.webpush.unitPrice ?? 0)}, lead{" "}
            {brlUnitPrice(prices.webpush_lead.unitPrice ?? 0)}.
          </>
        )}
      </p>
    </div>
  );
}

function SmsCreditOrdersCard({ orders }: { orders: SmsCreditOrderRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Receipt className="h-5 w-5 text-primary" />
          Pedidos antigos (somente leitura)
        </CardTitle>
      </CardHeader>
      <CardContent className="overflow-x-auto p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Pedido</TableHead>
              <TableHead>Casa</TableHead>
              <TableHead className="text-right">Créditos</TableHead>
              <TableHead className="text-right">Valor</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Criado em</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {orders.map((order) => (
              <TableRow key={order.id}>
                <TableCell className="font-mono text-meta">{order.id.slice(0, 8)}</TableCell>
                <TableCell>{orderTenantName(order)}</TableCell>
                <TableCell className="text-right">{num(Number(order.credits))}</TableCell>
                <TableCell className="text-right">{centsAdmin(order.amount_cents)}</TableCell>
                <TableCell>
                  {order.status === "paid" ? (
                    <Badge className="bg-success/15 text-success">pago</Badge>
                  ) : (
                    <Badge variant="secondary">
                      {ORDER_STATUS_LABEL[order.status] ?? order.status}
                    </Badge>
                  )}
                </TableCell>
                <TableCell>{fmtDate(order.created_at)}</TableCell>
              </TableRow>
            ))}
            {orders.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                  Nenhum pedido criado.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function MetricsTab() {
  const fn = useServerFn(adminPlatformMetrics);
  const { data, isLoading } = useQuery({
    queryKey: ["admin", "metrics"],
    queryFn: () => fn({ data: {} }),
  });
  const m = (data?.metrics ?? {}) as Record<string, number>;
  const items: Array<{ label: string; value: string; hint?: string }> = [
    { label: "Usuários totais", value: num(m.total_users) },
    { label: "Usuários ativos (30d)", value: num(m.active_users_30d) },
    { label: "Tentativas de SMS (30d)", value: num(m.sms_total) },
    // `sms_delivered` counts status in (sent, delivered, ...): accepted by the
    // provider, not confirmed delivery (the provider does not report it).
    {
      label: "SMS aceitos (30d)",
      value: num(m.sms_delivered),
      hint: "Aceitos pelo provedor; a entrega não é confirmada",
    },
    { label: "Ligações (30d)", value: num(m.call_total) },
    { label: "Tentativas de e-mail (30d)", value: num(m.email_total) },
    {
      label: "E-mails aceitos (30d)",
      value: num(m.email_delivered),
      hint: "Aceitos pelo provedor; a entrega não é confirmada",
    },
  ];
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {isLoading
        ? Array.from({ length: 7 }).map((_, i) => (
            <div
              key={i}
              className="h-28 animate-pulse rounded-2xl border border-border bg-card/80"
            />
          ))
        : items.map((it) => (
            <MetricCard key={it.label} label={it.label} value={it.value} hint={it.hint} />
          ))}
    </div>
  );
}

// ─── Aba Preços ──────────────────────────────────────────────────────────────
type PriceBookRow = {
  item: BillingItem;
  unit_price: number;
  provider_unit_cost: number | null;
  free_monthly_units: number;
  charge_unanswered_blocks: number;
};

function PricingTab() {
  const qc = useQueryClient();
  const fn = useServerFn(getPricing);
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["admin", "pricing"],
    queryFn: () => fn(),
  });
  const items = (data?.pricing ?? []) as PriceBookRow[];

  if (isError) {
    return (
      <Card className="max-w-2xl">
        <CardContent className="flex flex-col items-start gap-3 py-8 text-sm text-muted-foreground">
          Não foi possível carregar os preços agora.
          <Button size="sm" variant="outline" onClick={() => refetch()}>
            Tentar de novo
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-3 max-w-2xl">
      <p className="text-sm text-muted-foreground">
        Preço padrão vigente por item. Vale para toda casa sem exceção individual (aba Saldo).
      </p>
      {isLoading && <Card className="h-32 animate-pulse" />}
      {items.map((it) => (
        <PricingRow
          key={it.item}
          row={it}
          onSaved={() => qc.invalidateQueries({ queryKey: ["admin"] })}
        />
      ))}
    </div>
  );
}

const UNANSWERED_BLOCKS_ERROR = "Informe um número inteiro.";

function PricingRow({ row, onSaved }: { row: PriceBookRow; onSaved: () => void }) {
  const [unitPrice, setUnitPrice] = useState(String(row.unit_price));
  const [providerCost, setProviderCost] = useState(
    row.provider_unit_cost == null ? "" : String(row.provider_unit_cost),
  );
  const [freeUnits, setFreeUnits] = useState(String(row.free_monthly_units));
  const isVoice = row.item === "voice_30s";
  const [unansweredBlocks, setUnansweredBlocks] = useState(
    String(row.charge_unanswered_blocks ?? 0),
  );
  // Só inteiros >= 0 (blocos de 30 s). Validado aqui para a mensagem sair em
  // pt-BR em vez do texto em inglês do zod no servidor.
  const unansweredInvalid = isVoice && !/^[0-9]+$/.test(unansweredBlocks.trim());
  const fn = useServerFn(setPricing);
  const mut = useMutation({
    mutationFn: () => {
      if (unansweredInvalid) throw new Error(UNANSWERED_BLOCKS_ERROR);
      return fn({
        data: {
          item: row.item,
          unit_price: Number(unitPrice),
          provider_unit_cost: providerCost.trim() === "" ? null : Number(providerCost),
          free_monthly_units: Number(freeUnits),
          ...(isVoice ? { charge_unanswered_blocks: Number(unansweredBlocks.trim()) } : {}),
        },
      });
    },
    onSuccess: () => {
      toast.success("Preço atualizado");
      onSaved();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Card>
      <CardContent
        className={
          isVoice
            ? "grid gap-3 p-4 sm:grid-cols-[minmax(0,1fr)_repeat(4,minmax(0,0.8fr))_auto] sm:items-end"
            : "grid gap-3 p-4 sm:grid-cols-[minmax(0,1fr)_repeat(3,minmax(0,0.8fr))_auto] sm:items-end"
        }
      >
        <div className="font-medium">{BILLING_ITEM_LABEL[row.item]}</div>
        <div className="space-y-1">
          <Label className="text-meta text-muted-foreground">Preço de venda (R$)</Label>
          <Input
            type="number"
            step="0.0001"
            min="0"
            value={unitPrice}
            onChange={(e) => setUnitPrice(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-meta text-muted-foreground">Custo fornecedor (R$)</Label>
          <Input
            type="number"
            step="0.0001"
            min="0"
            value={providerCost}
            onChange={(e) => setProviderCost(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-meta text-muted-foreground">Franquia mensal</Label>
          <Input
            type="number"
            step="1"
            min="0"
            value={freeUnits}
            onChange={(e) => setFreeUnits(e.target.value)}
          />
        </div>
        {isVoice && (
          <div className="space-y-1">
            <Label
              className="text-meta text-muted-foreground"
              title="Blocos de 30 s cobrados quando a chamada não é atendida (0 = grátis)"
            >
              Blocos se não atender
            </Label>
            <Input
              type="number"
              step="1"
              min="0"
              value={unansweredBlocks}
              onChange={(e) => setUnansweredBlocks(e.target.value)}
              aria-invalid={unansweredInvalid || undefined}
            />
            {unansweredInvalid && unansweredBlocks.trim() !== "" && (
              <p className="text-meta text-destructive">{UNANSWERED_BLOCKS_ERROR}</p>
            )}
          </div>
        )}
        <Button
          onClick={() => mut.mutate()}
          disabled={mut.isPending || unitPrice === "" || unansweredInvalid}
        >
          {mut.isPending ? "Salvando…" : "Salvar"}
        </Button>
      </CardContent>
    </Card>
  );
}
