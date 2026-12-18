# Escopo — Google Authenticator (2FA TOTP) no login do CRM

Data: 18/12/2026 · Levantamento só de leitura (nada executado em prod)
Papéis: Designer UI/UX · Dev sênior · Eng. de app · Eng. de front · DBA · QA · Red team

---

## 1. Resumo

- **Hoje não existe nada de 2FA.** O login é só e-mail + senha (`signInWithPassword`), validado no navegador em [auth-gate.tsx](../src/components/auth-gate.tsx). O servidor (`requireSupabaseAuth`) confere a assinatura do token, mas **não olha o `aal`**. Nenhuma policy RLS olha o `aal`.
- **Decisão técnica (todos concordam): usar o MFA nativo do Supabase** (`supabase.auth.mfa.*`), não uma biblioteca TOTP própria. Só no nativo o JWT sai com `aal: "aal2"` assinado pelo Supabase. Com TOTP próprio, quem tem a senha pega um token aal1 direto do Supabase e passa por cima do 2FA. O TOTP já vem ligado no projeto hospedado (conferir em Auth > MFA).
- **O ponto mais importante (red team + dev): a tela sozinha não protege nada.** Um token aal1 (só senha) chama PostgREST/RPC direto. O 2FA só é real se:
  1. as server functions recusarem aal1;
  2. as tabelas e RPCs sensíveis recusarem aal1;
  3. API keys e conexões MCP não puderem ser criadas com aal1.
- **Esforço estimado:** ~13–17 dias de dev, em 3 fases.

---

## 2. Arquitetura proposta

### 2.1 Fluxo no navegador (AuthGate)

A nova ordem das telas é: login → troca de senha inicial (já existe) → **cadastro do 2FA** ou **código do 2FA** → app.

- A troca de senha vem **antes** do 2FA, por dois motivos:
  - ela revoga as sessões e faz um novo login, que volta em aal1;
  - se o 2FA viesse antes, a pessoa digitaria o código duas vezes.
- Depois de cada login, chamar `mfa.getAuthenticatorAssuranceLevel()` (lê o JWT localmente, sem rede):
  - `currentLevel=aal1` e `nextLevel=aal2` → a pessoa tem fator → **tela do código**;
  - sem fator, papel obrigatório e prazo vencido → **tela de cadastro**, que bloqueia o acesso;
  - sem fator e ainda no prazo → entra no app e vê a **faixa de aviso**.
- Ficam isentos: usuário demo (`is_demo_user`) e sessão de impersonação.
- Passar a decisão de estado para uma **função pura** `decideAuthState()`, testável sem DOM.
- `onAuthStateChange`:
  - `MFA_CHALLENGE_VERIFIED`, `SIGNED_IN` e `USER_UPDATED` reavaliam o estado;
  - `TOKEN_REFRESHED` só troca a sessão e **nunca promove** para o app sem aal2.
- Trocar a chave do cache de `userId:access_token` para `userId:aal`. Hoje o react-query é limpo a cada refresh de token, o que é um efeito colateral.
- Fatores "não verificados" que sobram (a pessoa fechou a tela do QR) quebram o próximo cadastro. Antes de `enroll`, rodar `listFactors()` e `unenroll` dos `unverified`.

### 2.2 Servidor

- [auth-middleware.ts](../src/integrations/supabase/auth-middleware.ts) é **gerado pelo Lovable ("Do not edit")**. Não mexer nele.
- Criar `requireAal` em `src/lib/auth/mfa-guard.server.ts` e encadear `[requireSupabaseAuth, requireAal]` nas server functions.
  - São ~562 usos em ~93 arquivos `*.functions.ts`, trocados por um codemod.
  - Um teste de lint garante que nenhuma server function nova fique sem o guard.
  - Só 3 funções ficam fora, todas públicas de propósito: `getMcpEnabled`, `lookupUnsubscribe` e `confirmUnsubscribe`.
- Regra do `requireAal`:
  - recusa (erro `MFA_REQUIRED`) se a pessoa tem fator verificado ou é obrigada (fora da carência), e o token não é `aal2`;
  - aceita aal1 numa sessão de impersonação válida.
- O cliente, ao receber `MFA_REQUIRED`, volta para a tela do código.
- `diagnostic-auth.server.ts` faz `getClaims` por conta própria e precisa da mesma checagem.
- **"aal2 recente"** (código digitado há menos de 10 min, via `claims.amr`) vale para ações que geram acesso duradouro ou mexem em conta:
  - criar API key ([keys.functions.ts:99](../src/lib/api/keys.functions.ts#L99));
  - aprovar conexão MCP ([oauth.functions.ts:44](../src/lib/mcp/oauth.functions.ts#L44));
  - gerar link de "Entrar como";
  - resetar 2FA;
  - banir ou excluir usuário;
  - `requirePasswordReauth` ([own-provider.server.ts:72](../src/lib/own-provider.server.ts#L72)).

### 2.3 Banco (DBA)

Migrations sugeridas. A última hoje é `20261231102800`; conferir antes de criar.

| Migration | Conteúdo |
|---|---|
| `…102900_mfa_core` | `mfa_policies` (papel × casa ou plataforma, obrigatório, `required_since`, `grace_days`); `mfa_user_state` (carência individual, último reset, bloqueio); `mfa_recovery_codes` (só hash HMAC, uso único, sem acesso para clientes); `mfa_audit_events` (enrolled, verified, verify_failed, reset_by_admin, …) |
| `…103000_mfa_audit_retention_cron` | `purge_mfa_audit_events` (falhas 90 d, resto 400 d) + cron às 05:55 |
| `…103100_mfa_rls_aal2` (só na F3) | `is_aal2()`, `mfa_requirement()`, `mfa_satisfied()` + policies **RESTRICTIVE** `TO authenticated` nas tabelas sensíveis + guard dentro das RPCs SECURITY DEFINER sensíveis |

- **Regra da política:** vale a mais restritiva. A casa pode endurecer a regra da plataforma, mas não afrouxar.
- **`mfa_satisfied()` em vez de `is_aal2()` puro.** Assim quem ainda está na carência não fica travado.
- **Service role e cron não são afetados:** têm BYPASSRLS e as policies valem só `TO authenticated`.
- **Limitação:** RLS não cobre RPCs SECURITY DEFINER. São ~126 `grant execute … to authenticated`, e as sensíveis precisam do guard por dentro.
- **Onde a RLS não adianta:** `api_keys`, `mcp_tokens`, `mcp_access`, `provider_accounts`, `tenant_channel_providers` e `payment_gateway_settings` já estão fechadas para `authenticated`. Nelas a proteção é o `requireAal`.
- **Tentativas erradas:** o `mfa.verify` vai direto do navegador ao Supabase, então o nosso servidor não vê as falhas.
  - Para registrar e bloquear depois de N erros, usar o **Auth Hook "MFA Verification Attempt"** (conferir se o plano tem).
  - Códigos de recuperação passam pelo nosso endpoint, então o limite é nosso: 5 a cada 15 min, por usuário e por IP.

### 2.4 Celular / PWA (eng. de app)

- O aal2 **se mantém nos refresh tokens**: o código é pedido uma vez por aparelho, não a cada hora.
- "Lembrar este aparelho" já sai de graça. Para limitar a 30 dias, configurar no painel "Time-box user sessions". Não fazer token de aparelho próprio.
- **Sessões que já existem continuam aal1.** O gate precisa pegar quem já está logado, não só quem faz login novo.
- Cadastro no mesmo celular: botão `otpauth://` "Abrir no Google Authenticator", chave para copiar, e o QR como opção secundária.
  - O `otpauth://` não funciona no Authy. Nesse caso, usar a chave manual.
  - No PWA do iPhone, sair para o app e voltar pode recarregar a página. O fator pendente precisa ser reaproveitado.
- Campo do código: `inputMode="numeric"`, `autoComplete="one-time-code"`, envio automático ao completar 6 dígitos, aceita colar com espaço.
- Push não serve como 2º fator. O futuro é **passkeys/WebAuthn**: resistem a phishing, o que o TOTP não faz.

---

## 3. Telas e textos (designer)

- **Cadastro em 3 passos** (mesma casca do login: logo + card):
  1. *Proteja sua conta*: instale o app (links Play Store e App Store).
  2. *Conecte o app*: QR no computador; no celular, botão "Abrir no Google Authenticator" + "Copiar chave".
  3. *Digite o código do app*: 6 casas.
- **Tela do código:** "Abra o Google Authenticator no seu celular e digite o código de 6 números do BETLEADS." Mostra o e-mail mascarado e os links "Perdi meu celular" e "Entrar com outra conta".
- **Erros:**

| Situação | Texto |
|---|---|
| Código errado | "Código incorreto. Confira se está olhando o código do BETLEADS e digite o número que está aparecendo agora." |
| 3ª falha seguida | "Ainda não funcionou? O horário do seu celular pode estar errado. Vá em Ajustes › Data e hora e ative Horário automático." |
| Desafio expirou | "O tempo para digitar acabou. Digite o código que está aparecendo agora." (cria um novo desafio sem avisar) |
| Muitas tentativas | "Muitas tentativas. Aguarde alguns minutos e tente de novo." |

- **"Perdi meu celular":** "Por segurança, não dá para pular este passo. Peça ao suporte BETLEADS para redefinir sua verificação em duas etapas." Botão "Copiar meu e-mail" e link de WhatsApp com o texto pronto.
- **Nova página "Minha conta e segurança"** (`/conta`) no menu da conta, visível para todos os papéis:
  - status Ligada ou Desligada;
  - lista de aparelhos;
  - "Adicionar outro aparelho" (plano B contra perder o celular);
  - "Remover", bloqueado se for o último aparelho e o papel exigir 2FA.
- **Super admin** ([admin.tsx](../src/routes/admin.tsx)):
  - coluna "2FA" (Ligado / Desligado / Pendente – X dias / Bloqueado);
  - filtro;
  - botão **Redefinir 2FA**, com confirmação: "Faça isso apenas se tiver confirmado que é ela mesma quem está pedindo."
- **Faixa de carência** (ao lado da `DemoBanner`): "Ative a verificação em duas etapas até {data}. Leva 2 minutos."
  - Nos últimos 3 dias fica vermelha e não pode ser escondida.
  - Depois do prazo, o acesso só é liberado com o cadastro feito.

---

## 4. Riscos encontrados (red team), por severidade

### Críticos, que derrubam o 2FA se não forem tratados antes do go-live

1. **Token aal1 chamando PostgREST/RPC direto.** Correção: `requireAal` + RESTRICTIVE/guards (F2/F3). Prioridade:
   - **Tier 0, tabelas:** `user_roles` (escrita), `meta_connections`, `webhook_configs`.
   - **Tier 0, RPCs:** `admin_adjust_sms_credits`, `admin_mark_sms_credit_order_paid`, `admin_set_*sms*`, `apply_sms_credit_mutation`, `get_my_webhook_token`, `get_tenant_webhook_token`, `get_webhook_config_secret`, `admin_list_users_with_usage`, `admin_platform_metrics`.
   - **Tier 1:** créditos/carteira, logs de auditoria, `sms_send_logs`.
   - **Tier 2:** players, campanhas, jornadas.
2. **"Entrar como" (magic link).**
   - Hoje não tem auditoria, nem 2º fator do super admin, nem TTL curto.
   - Se o alvo ainda não tem 2FA, a sessão impersonada pode **cadastrar um autenticador na conta da vítima**.
   - Correção:
     - exigir aal2 recente do super admin;
     - tabela `impersonation_grants` (nonce, 15 min para usar, ~2 h de sessão);
     - na sessão impersonada, bloquear cadastro de 2FA, troca de senha/e-mail, API key e MCP;
     - auditar.
3. **API keys (sem expiração) e MCP (refresh de 30 dias) criadas com aal1 viram porta dos fundos permanente.**
   - Correção:
     - aal2 recente para criar;
     - `expires_at` nas keys;
     - **revogar ou reconfirmar as keys e conexões MCP existentes no dia do rollout**;
     - e-mail de aviso a cada key ou conexão nova.

### Altos

4. **Corrida na carência:** quem tem a senha cadastra o próprio autenticador antes do dono da conta.
   - Correção:
     - super admin e admins obrigatórios logo no dia 1;
     - e-mail "novo autenticador adicionado";
     - pedir a senha de novo antes do cadastro.
5. **Reset de 2FA é o elo mais fraco.** Correção: só super admin com aal2 recente, com auditoria e e-mail para a pessoa. Admin de casa **não** reseta colega.
6. **`changeInitialPassword` troca a senha de qualquer sessão logada**, sem conferir se `force_password_change` está ligado e sem pedir a senha atual ([auth.functions.ts:59](../src/lib/auth.functions.ts#L59)). **Isso já é um problema hoje, independente do 2FA.**
   - Correção:
     - recusar se a flag não estiver ligada;
     - ativar "Secure password/email change" no Auth.
7. **XSS rouba sessão aal2 do localStorage.** Correção: CSP com nonce, iframes com sandbox nos previews de HTML de e-mail/popup, sessão curta para admins.
8. **Engenharia social no suporte** ("perdi o celular"). Correção:
   - roteiro escrito: confirmação por outro canal + espera de 24 h para admins;
   - 2 aparelhos obrigatórios para o super admin.

### Médios

9. Força bruta do código: limites do Supabase + Auth Hook. `requirePasswordReauth` faz login a partir do IP do servidor, então divide o limite de todos e vira oráculo de senha. Precisa de limite próprio por usuário.
10. **Phishing com proxy reverso:** TOTP não resiste. O caminho é passkeys para os admins (fase futura).
11. **Ban e exclusão não derrubam o token ativo** (até 1 h). Correção: `auth.admin.signOut(userId,'global')` + revogar keys e MCP.
12. **Links de convite** usam o fluxo implicit (token no `#` da URL). Correção: PKCE, expiração curta, cadastro do 2FA junto com a senha inicial.
13. **Logout não desinscreve o push do CRM:** o aparelho continua recebendo avisos de depósito/saque depois de "Sair".
    - Correção: um logout central que, nesta ordem:
      - desregistra o push;
      - remove `betleads:active-tenant`;
      - faz `signOut`.
    - No reset de 2FA, apagar também `crm_push_devices` do usuário.

---

## 5. Plano por fases

| Fase | Entrega | Dias |
|---|---|---|
| **F1 — 2FA opcional** | Telas de cadastro e código no AuthGate, página `/conta`, coluna e "Redefinir 2FA" no admin, migration `mfa_core` + retenção, auditoria, logout central (push) | 4–5 |
| **F2 — Obrigatório no servidor** | `requireAal` + codemod + teste de lint, aal2 recente em key/MCP/impersonação/reset, `impersonation_grants`, política por papel + faixa de carência, revogação de keys/MCP antigas, fix do `changeInitialPassword` | 5–6 |
| **F3 — Endurecimento** | `mfa_satisfied()` + RESTRICTIVE Tier 0/1 + guards nas RPCs, Auth Hook de tentativas, e-mails de alerta, códigos de recuperação (se o volume de resets justificar), PKCE | 4–6 |

**Ondas de obrigatoriedade** (sugestão; os prazos variaram entre o designer e o dev):

| Papel | Regra |
|---|---|
| super admin | obrigatório no dia 1, sem carência, com 2 aparelhos |
| admin / gestor | 7–14 dias de carência |
| membro | 30 dias de carência |
| expert | opcional, com aviso |
| demo | isento |

---

## 6. Testes (QA)

- **Infra:** só Vitest. Testes de componente usam `renderToStaticMarkup`. Não há Playwright nem jsdom.
  - A decisão de estado do AuthGate vira função pura testada sem DOM.
  - E2E (código reusado, relógio ±30 s, várias abas, refresh mantém aal2, rate limit) é manual em staging, ou fica para quando entrar Playwright.
- **Automatizáveis já:**
  - ordem senha → 2FA;
  - demo isento;
  - aal1 não promove;
  - limpeza de fatores pendentes;
  - `requireAal` com claims falsos aal1/aal2;
  - `adminResetUserMfaFor` (exige super admin, apaga fatores, audita);
  - criar key e aprovar MCP com aal1 recusados;
  - mensagens pt-BR em `loginErrorMessage`;
  - RLS `mfa_satisfied` em PGlite (`*.db.test.ts`).
- **Manuais:** iPhone Safari, PWA iOS, Android Chrome, e-mail real de convite, revisão da impersonação.
- **Smoke em prod:**
  1. Super admin cadastra e vê `aal2` no JWT.
  2. Logout/login pede o código.
  3. `curl` numa server function de admin com token aal1 recebe 401/403.
  4. `/api/v1` com key antiga responde conforme a decisão de revogação.
  5. Demo entra sem código.
  6. Redefinir 2FA de um usuário de teste funciona.
  7. Sentry sem pico de "Unauthorized" em 30 min.
- **Rollback:**
  - Uma flag desliga a exigência no `requireAal` e no AuthGate, sem redeploy.
  - Os fatores cadastrados **não** são apagados.
  - A migration RESTRICTIVE tem um "down" pronto, testado em PGlite.
  - Acionar o rollback se: erro de login acima de 5% em 15 min, admin sem acesso, ou API/MCP quebrados.

---

## 7. Contagem de usuários afetados (rodar antes de definir prazos)

```sql
with f as (select user_id, count(*) filter (where status='verified') as ok from auth.mfa_factors group by user_id)
select ur.role, count(distinct ur.user_id) usuarios,
       count(distinct ur.user_id) filter (where coalesce(f.ok,0)=0 and u.last_sign_in_at > now()-interval '30 days') afetados_ativos_30d
  from public.user_roles ur join auth.users u on u.id=ur.user_id and u.deleted_at is null
  left join f on f.user_id=ur.user_id
 group by 1 order by 1;
```

---

## 8. Decisões pendentes

1. **Quem é obrigado e com qual prazo** (tabela da seção 5)?
2. **Recuperação de quem perde o celular:** só reset pelo super admin + "adicionar outro aparelho" (recomendado na v1), ou códigos de recuperação já na F1?
3. **"Entrar como" em usuário com 2FA:** criar a sessão de impersonação própria (`impersonation_grants`, recomendado) ou aceitar que o super admin não entre em contas com 2FA?
4. **API keys e conexões MCP existentes no rollout:** revogar todas, ou só exigir reconfirmação?
5. **Admin de casa pode redefinir o 2FA da equipe?** Recomendação: não; só o suporte (super admin).
6. **Correção já do `changeInitialPassword`** (problema atual, independente do 2FA)?

---

## 9. Decisões tomadas (18/12/2026)

- **2FA obrigatório para todos os acessos, já**, sem carência. Logins de demonstração ficam de fora.
- **No lançamento caem todas as sessões**, inclusive as de login, além das chaves da API e das conexões MCP. Script: `scripts/ops/2fa-revogar-sessoes.sql`, rodado logo depois do deploy.
- **Recuperação:** reset pelo super admin + 2º aparelho. Admin da casa não reseta.
- **"Entrar como" desligado** até existir a sessão de suporte própria (`impersonation_grants`).
- **Servidor:** middleware global em `src/start.ts` (`src/lib/mfa-guard.ts`). Recusa toda server function com token aal1. Exceções: `changeInitialPassword` e as públicas (`getMcpEnabled`, `lookupUnsubscribe`, `confirmUnsubscribe`).
- **Ainda aberto (F3):** acesso direto ao banco (PostgREST/RPC) com token aal1 → policies RESTRICTIVE + guards nas RPCs SECURITY DEFINER.
- **F3 aplicada (18/12/2026):** migration `20261231104400_mfa_banco_aal2`.
  - `pgrst.db_pre_request = public.mfa_pre_request` faz o PostgREST recusar token aal1 ou de sessão apagada em tabelas, views e RPCs (inclusive SECURITY DEFINER).
  - Policy RESTRICTIVE `mfa_aal2_guard` nas 11 tabelas do realtime.
  - Desfazer: `alter role authenticator reset pgrst.db_pre_request; notify pgrst, 'reload config';`
