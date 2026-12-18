import { useState } from "react";
import { LogOut } from "lucide-react";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/clipboard";
import { maskEmail, mfaErrorMessage } from "@/lib/mfa-policy";
import { AuthShell } from "./auth-shell";
import { MfaCodeInput } from "./mfa-code-input";
import { TotpEnrollFlow } from "./totp-enroll-flow";

function SignOutButton({ label = "Sair" }: { label?: string }) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="w-full gap-2"
      onClick={() => void supabase.auth.signOut()}
    >
      <LogOut className="size-4" /> {label}
    </Button>
  );
}

/** Login de quem já cadastrou o app: pede o código de 6 números. */
export function MfaChallengeScreen({
  session,
  factorId,
  onVerified,
}: {
  session: Session;
  factorId: string;
  onVerified: () => void | Promise<void>;
}) {
  const [code, setCode] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [failures, setFailures] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [lostPhone, setLostPhone] = useState(false);
  const [copied, setCopied] = useState(false);
  const email = session.user.email ?? null;

  const verify = async (value: string) => {
    if (verifying || value.length !== 6) return;
    setVerifying(true);
    setError(null);
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: value });
    if (error) {
      const next = failures + 1;
      setFailures(next);
      setError(mfaErrorMessage(error, next));
      setCode("");
      setVerifying(false);
      return;
    }
    try {
      await onVerified();
    } finally {
      setVerifying(false);
    }
  };

  if (lostPhone) {
    return (
      <AuthShell>
        <h1 className="text-title">Sem acesso ao app?</h1>
        <div className="mt-3 space-y-4 text-body">
          <p className="text-muted-foreground">
            Por segurança, não dá para pular este passo. Peça ao suporte BETLEADS para{" "}
            <strong>redefinir sua verificação em duas etapas</strong>. Depois disso, entre com sua
            senha e configure o app de novo.
          </p>
          <p className="text-muted-foreground">
            Trocou de celular mas ainda tem o antigo? Use o código do aparelho antigo e depois
            adicione o novo em <strong>Minha conta e segurança</strong>.
          </p>
          {email && (
            <Button
              variant="outline"
              className="w-full"
              onClick={async () => {
                if (await copyToClipboard(email)) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                }
              }}
            >
              <span aria-live="polite">
                {copied ? "E-mail copiado" : "Copiar meu e-mail para enviar ao suporte"}
              </span>
            </Button>
          )}
          <Button className="w-full" onClick={() => setLostPhone(false)}>
            Voltar
          </Button>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <h1 className="text-title">Código de verificação</h1>
      <p className="mt-1 text-body text-muted-foreground">
        Abra o Google Authenticator no seu celular e digite o código de 6 números do BETLEADS.
      </p>
      {email && (
        <p className="mt-2 text-meta text-muted-foreground">Entrando como {maskEmail(email)}</p>
      )}
      <form
        className="mt-5 space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void verify(code);
        }}
      >
        <MfaCodeInput
          value={code}
          onChange={setCode}
          onComplete={(value) => void verify(value)}
          disabled={verifying}
          errorId={error ? "mfa-error" : undefined}
        />
        {error && (
          <p id="mfa-error" role="alert" className="text-label text-danger">
            {error}
          </p>
        )}
        <Button type="submit" className="h-11 w-full" disabled={verifying || code.length !== 6}>
          {verifying ? "Verificando…" : "Confirmar"}
        </Button>
      </form>
      <div className="mt-4 space-y-1">
        <Button variant="link" className="w-full" onClick={() => setLostPhone(true)}>
          Perdi meu celular / não tenho acesso ao app
        </Button>
        <SignOutButton label="Entrar com outra conta" />
      </div>
    </AuthShell>
  );
}

/** Cadastro obrigatório (quem ainda não tem o app). */
export function MfaEnrollScreen({ onEnrolled }: { onEnrolled: () => void | Promise<void> }) {
  return (
    <AuthShell wide>
      <h1 className="text-title">Proteja sua conta</h1>
      <p className="mt-1 text-body text-muted-foreground">
        A partir de agora, o BETLEADS exige a verificação em duas etapas em todos os acessos.
        Configure em 2 minutos para continuar.
      </p>
      <div className="mt-5">
        <TotpEnrollFlow onEnrolled={onEnrolled} footer={<SignOutButton />} />
      </div>
    </AuthShell>
  );
}
