import { REGEXP_ONLY_DIGITS } from "input-otp";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";

/**
 * Campo de 6 números do Google Authenticator. Envia sozinho ao completar
 * (o botão "Confirmar" continua para quem prefere clicar e para leitores de tela).
 */
export function MfaCodeInput({
  value,
  onChange,
  onComplete,
  disabled,
  errorId,
}: {
  value: string;
  onChange: (value: string) => void;
  onComplete: (code: string) => void;
  disabled?: boolean;
  errorId?: string;
}) {
  return (
    <InputOTP
      maxLength={6}
      value={value}
      onChange={(next) => onChange(next.replace(/\D/g, ""))}
      onComplete={onComplete}
      // Colar "123 456" também funciona: o espaço é descartado.
      pasteTransformer={(pasted) => pasted.replace(/\D/g, "")}
      pattern={REGEXP_ONLY_DIGITS}
      inputMode="numeric"
      autoComplete="one-time-code"
      autoFocus
      disabled={disabled}
      aria-label="Código de 6 números"
      aria-invalid={errorId ? true : undefined}
      aria-describedby={errorId}
      containerClassName="justify-center"
    >
      <InputOTPGroup>
        {[0, 1, 2, 3, 4, 5].map((index) => (
          <InputOTPSlot key={index} index={index} className="h-12 w-11 font-mono text-xl" />
        ))}
      </InputOTPGroup>
    </InputOTP>
  );
}
