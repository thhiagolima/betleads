import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Smartphone } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/clipboard";
import { formatTotpSecret, mfaErrorMessage } from "@/lib/mfa-policy";
import { MfaCodeInput } from "./mfa-code-input";

const PLAY_STORE =
  "https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2";
const APP_STORE = "https://apps.apple.com/app/google-authenticator/id388497605";

type Enrollment = { factorId: string; qrCode: string; secret: string; uri: string };

/** Celular/tablet: o app autenticador está no mesmo aparelho, então o QR fica em segundo plano. */
function useIsTouchDevice() {
  const [touch, setTouch] = useState(false);
  useEffect(() => {
    setTouch(window.matchMedia?.("(pointer: coarse)").matches ?? false);
  }, []);
  return touch;
}

/** Apaga cadastros abandonados (QR gerado e nunca confirmado): eles travam um novo cadastro. */
async function removeUnverifiedTotpFactors() {
  const { data } = await supabase.auth.mfa.listFactors();
  for (const factor of data?.all ?? []) {
    if (factor.factor_type === "totp" && factor.status === "unverified") {
      await supabase.auth.mfa.unenroll({ factorId: factor.id }).catch(() => {});
    }
  }
}

/**
 * Cadastro do Google Authenticator em 3 passos: instalar o app, conectar
 * (QR no computador, botão/chave no celular) e confirmar com o código.
 * Usado no login (cadastro obrigatório) e em Minha conta.
 */
export function TotpEnrollFlow({
  onEnrolled,
  footer,
}: {
  onEnrolled: () => void | Promise<void>;
  footer?: ReactNode;
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [starting, setStarting] = useState(false);
  const [code, setCode] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [failures, setFailures] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const touch = useIsTouchDevice();
  const pendingFactor = useRef<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Saiu da tela sem confirmar: não deixa o cadastro pela metade.
  useEffect(
    () => () => {
      const factorId = pendingFactor.current;
      if (factorId) void supabase.auth.mfa.unenroll({ factorId }).catch(() => {});
    },
    [],
  );

  useEffect(() => {
    headingRef.current?.focus();
  }, [step]);

  const start = async () => {
    if (enrollment) {
      setStep(2);
      return;
    }
    setStarting(true);
    setError(null);
    try {
      await removeUnverifiedTotpFactors();
      const stamp = new Intl.DateTimeFormat("pt-BR", {
        dateStyle: "short",
        timeStyle: "medium",
      }).format(new Date());
      const { data, error } = await supabase.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: `Google Authenticator ${stamp}`,
        issuer: "BETLEADS",
      });
      if (error) throw error;
      pendingFactor.current = data.id;
      setEnrollment({
        factorId: data.id,
        qrCode: data.totp.qr_code,
        secret: data.totp.secret,
        uri: data.totp.uri,
      });
      setStep(2);
    } catch (err) {
      setError(mfaErrorMessage(err));
    } finally {
      setStarting(false);
    }
  };

  const verify = async (value: string) => {
    if (!enrollment || verifying || value.length !== 6) return;
    setVerifying(true);
    setError(null);
    const { error } = await supabase.auth.mfa.challengeAndVerify({
      factorId: enrollment.factorId,
      code: value,
    });
    if (error) {
      const next = failures + 1;
      setFailures(next);
      setError(mfaErrorMessage(error, next));
      setCode("");
      setVerifying(false);
      return;
    }
    pendingFactor.current = null;
    try {
      await onEnrolled();
    } finally {
      setVerifying(false);
    }
  };

  const copySecret = async () => {
    if (!enrollment) return;
    if (await copyToClipboard(enrollment.secret)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const progress = (
    <div className="mb-3">
      <p className="text-meta text-muted-foreground" aria-live="polite">
        Passo {step} de 3
      </p>
      <div className="mt-1.5 grid grid-cols-3 gap-1" aria-hidden="true">
        {[1, 2, 3].map((n) => (
          <span key={n} className={`h-1 rounded-full ${n <= step ? "bg-primary" : "bg-muted"}`} />
        ))}
      </div>
    </div>
  );

  const errorLine = error && (
    <p id="mfa-enroll-error" role="alert" className="text-label text-danger">
      {error}
    </p>
  );

  if (step === 1) {
    return (
      <div className="space-y-4">
        {progress}
        <h2 ref={headingRef} tabIndex={-1} className="text-section font-semibold outline-none">
          Instale o app no celular
        </h2>
        <p className="text-body text-muted-foreground">
          Além da senha, vamos pedir um código de 6 números que muda a cada 30 segundos. Ele aparece
          no aplicativo Google Authenticator do seu celular.
        </p>
        <ol className="list-decimal space-y-1 pl-5 text-body">
          <li>Instale o Google Authenticator no seu celular (é grátis).</li>
          <li>Conecte o app ao BETLEADS no próximo passo.</li>
          <li>Digite o código que aparecer.</li>
        </ol>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" size="sm">
            <a href={PLAY_STORE} target="_blank" rel="noreferrer">
              Baixar para Android
            </a>
          </Button>
          <Button asChild variant="outline" size="sm">
            <a href={APP_STORE} target="_blank" rel="noreferrer">
              Baixar para iPhone
            </a>
          </Button>
        </div>
        {errorLine}
        <Button className="h-11 w-full" onClick={() => void start()} disabled={starting}>
          {starting ? "Preparando…" : "Já instalei, continuar"}
        </Button>
        {footer}
      </div>
    );
  }

  if (step === 2 && enrollment) {
    const manualKey = (
      <div className="space-y-2 rounded-lg border border-border p-3">
        <p className="text-body">
          No app, toque em <strong>+</strong> › <strong>Inserir chave de configuração</strong>. No
          nome, coloque BETLEADS e escolha <strong>Baseado no horário</strong>.
        </p>
        <p className="select-all break-all rounded bg-muted px-2 py-1.5 text-center font-mono text-sm">
          {formatTotpSecret(enrollment.secret)}
        </p>
        <Button variant="outline" size="sm" className="w-full gap-2" onClick={copySecret}>
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          <span aria-live="polite">{copied ? "Chave copiada" : "Copiar chave"}</span>
        </Button>
      </div>
    );
    const qr = (
      <div className="flex justify-center">
        <img
          src={enrollment.qrCode}
          alt="QR Code para adicionar o BETLEADS no Google Authenticator"
          className="size-48 rounded-lg bg-white p-2"
        />
      </div>
    );
    return (
      <div className="space-y-4">
        {progress}
        <h2 ref={headingRef} tabIndex={-1} className="text-section font-semibold outline-none">
          Conecte o app
        </h2>
        {touch ? (
          <>
            <p className="text-body text-muted-foreground">
              Você está no celular. Toque no botão para adicionar o BETLEADS direto no app.
            </p>
            <Button asChild className="h-11 w-full gap-2">
              <a href={enrollment.uri}>
                <Smartphone className="size-4" /> Abrir no Google Authenticator
              </a>
            </Button>
            <p className="text-meta text-muted-foreground">Nada aconteceu? Use a chave abaixo.</p>
            {manualKey}
            <details className="text-body">
              <summary className="cursor-pointer text-muted-foreground">
                Estou usando outro aparelho (QR Code)
              </summary>
              <div className="mt-3">{qr}</div>
            </details>
          </>
        ) : (
          <>
            <p className="text-body text-muted-foreground">
              No Google Authenticator, toque em <strong>+</strong> e depois em{" "}
              <strong>Ler código QR</strong>. Aponte a câmera para o quadrado abaixo.
            </p>
            {qr}
            <button
              type="button"
              className="text-label text-primary underline-offset-4 hover:underline"
              onClick={() => setShowManual((v) => !v)}
              aria-expanded={showManual}
            >
              Não consegue ler o QR Code?
            </button>
            {showManual && manualKey}
          </>
        )}
        <Button className="h-11 w-full" onClick={() => setStep(3)}>
          Já adicionei, continuar
        </Button>
        {footer}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {progress}
      <h2 ref={headingRef} tabIndex={-1} className="text-section font-semibold outline-none">
        Digite o código do app
      </h2>
      <p className="text-body text-muted-foreground">
        Abra o Google Authenticator e digite os 6 números que aparecem embaixo de BETLEADS.
      </p>
      <MfaCodeInput
        value={code}
        onChange={setCode}
        onComplete={(value) => void verify(value)}
        disabled={verifying}
        errorId={error ? "mfa-enroll-error" : undefined}
      />
      {errorLine}
      <Button
        className="h-11 w-full"
        onClick={() => void verify(code)}
        disabled={verifying || code.length !== 6}
      >
        {verifying ? "Verificando…" : "Confirmar"}
      </Button>
      <Button variant="ghost" className="w-full" onClick={() => setStep(2)} disabled={verifying}>
        Voltar
      </Button>
      {footer}
    </div>
  );
}
