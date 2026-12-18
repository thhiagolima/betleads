import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ShieldCheck, Smartphone, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuthSession } from "@/components/auth-gate";
import { TotpEnrollFlow } from "@/components/auth/totp-enroll-flow";
import { Page, PageHeader } from "@/components/ui-premium/page-header";
import { DataCard } from "@/components/ui-premium/data-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { requestConfirmation } from "@/components/system-dialog-host";
import { useIsSuperAdmin } from "@/hooks/use-is-super-admin";
import { mfaErrorMessage, mfaRequiredForRoles } from "@/lib/mfa-policy";

export const Route = createFileRoute("/conta")({
  component: AccountPage,
});

const FACTORS_KEY = ["mfa", "factors"] as const;

function fmtDay(iso: string) {
  return new Date(iso).toLocaleDateString("pt-BR");
}

function AccountPage() {
  const session = useAuthSession();
  return (
    <Page className="max-w-3xl">
      <PageHeader subtitle="Seus dados de acesso e a proteção da sua conta." />
      <DataCard title="Acesso" description="E-mail usado para entrar no BETLEADS.">
        <p className="text-body">{session?.user.email ?? "—"}</p>
      </DataCard>
      <TwoFactorCard />
    </Page>
  );
}

function TwoFactorCard() {
  const qc = useQueryClient();
  const { isSuperAdmin } = useIsSuperAdmin();
  const required = mfaRequiredForRoles(isSuperAdmin ? ["super_admin"] : []);
  const [enrollOpen, setEnrollOpen] = useState(false);

  const { data: factors = [], isLoading } = useQuery({
    queryKey: FACTORS_KEY,
    queryFn: async () => {
      const { data, error } = await supabase.auth.mfa.listFactors();
      if (error) throw error;
      return data.totp.filter((f) => f.status === "verified");
    },
  });

  const remove = useMutation({
    mutationFn: async (factorId: string) => {
      const { error } = await supabase.auth.mfa.unenroll({ factorId });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Aparelho removido.");
      void qc.invalidateQueries({ queryKey: FACTORS_KEY });
    },
    onError: (e) => toast.error(mfaErrorMessage(e)),
  });

  const enabled = factors.length > 0;

  return (
    <DataCard
      title={
        <span className="flex items-center gap-2">
          Verificação em duas etapas
          {!isLoading &&
            (enabled ? (
              <Badge variant="secondary" className="gap-1">
                <ShieldCheck className="h-3 w-3" /> Ligada
              </Badge>
            ) : (
              <Badge variant="outline" className="border-warning/50 text-warning">
                Desligada
              </Badge>
            ))}
        </span>
      }
      description={
        enabled
          ? "Ao entrar, além da senha, pedimos o código de 6 números do Google Authenticator."
          : "Proteja sua conta pedindo um código do celular além da senha."
      }
      actions={
        <Button size="sm" onClick={() => setEnrollOpen(true)} disabled={isLoading}>
          {enabled ? "Adicionar outro aparelho" : "Ativar"}
        </Button>
      }
    >
      {isLoading ? (
        <p className="text-body text-muted-foreground">Carregando…</p>
      ) : enabled ? (
        <ul className="divide-y divide-border">
          {factors.map((factor) => (
            <li key={factor.id} className="flex items-center justify-between gap-3 py-2.5">
              <span className="flex items-center gap-2 text-body">
                <Smartphone className="size-4 text-muted-foreground" aria-hidden="true" />
                Google Authenticator · adicionado em {fmtDay(factor.created_at)}
              </span>
              <IconButton
                label="Remover este aparelho"
                icon={<Trash2 className="h-4 w-4" />}
                disabled={remove.isPending}
                onClick={async () => {
                  if (required && factors.length === 1) {
                    toast.error(
                      "Seu tipo de acesso exige a verificação em duas etapas. Adicione outro aparelho antes de remover este.",
                    );
                    return;
                  }
                  const confirmed = await requestConfirmation({
                    title: "Remover este aparelho?",
                    description:
                      factors.length === 1
                        ? "Você não vai mais receber códigos nele e a verificação em duas etapas será desligada."
                        : "Você não vai mais receber códigos nele.",
                    confirmLabel: "Remover",
                    destructive: true,
                  });
                  if (confirmed) remove.mutate(factor.id);
                }}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-body text-muted-foreground">
          Leva 2 minutos: instale o Google Authenticator no celular e leia o QR Code.
        </p>
      )}
      {enabled && (
        <p className="mt-3 text-meta text-muted-foreground">
          Dica: adicione um segundo aparelho como reserva. Se perder o celular, você ainda entra
          pelo outro.
        </p>
      )}

      <Dialog open={enrollOpen} onOpenChange={setEnrollOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{enabled ? "Adicionar outro aparelho" : "Ativar verificação"}</DialogTitle>
            <DialogDescription>Google Authenticator no seu celular.</DialogDescription>
          </DialogHeader>
          {enrollOpen && (
            <TotpEnrollFlow
              onEnrolled={async () => {
                setEnrollOpen(false);
                toast.success("Pronto! Seu acesso agora está protegido.");
                await qc.invalidateQueries({ queryKey: FACTORS_KEY });
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </DataCard>
  );
}
