import type { ReactNode } from "react";

/** Casca das telas de entrada (login, código do app, cadastro do app). */
export function AuthShell({ children, wide }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-4">
      <main className={wide ? "w-full max-w-md" : "w-full max-w-sm"}>
        <div className="mb-8 flex items-center justify-center gap-2.5" aria-label="BETLEADS">
          <span className="flex size-9 items-center justify-center rounded-lg bg-primary text-base font-bold text-primary-foreground">
            B
          </span>
          <span>
            <span className="block text-section font-semibold leading-none">BETLEADS</span>
            <span className="mt-1 block text-[10px] uppercase leading-none tracking-[0.15em] text-muted-foreground">
              Player Intelligence
            </span>
          </span>
        </div>
        <section className="rounded-2xl border border-border bg-card/80 p-6">{children}</section>
      </main>
    </div>
  );
}
