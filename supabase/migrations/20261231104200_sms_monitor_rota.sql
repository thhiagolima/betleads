-- Monitor da rota de SMS (saldo e teste da rota) segue a rota ativa: a conta
-- padrão do canal 'sms' (platform_channel_defaults), Short Brasil ou Infobip.
--
-- O QUE ESTA MIGRAÇÃO FAZ (aditiva; pode ser aplicada antes do deploy — o app
-- novo também roda sem ela, gravando só leituras da Short Brasil como antes)
--   * sms_balance_checks: cada leitura grava a rota lida (provider), a conta
--     (provider_account_id) e, na Infobip, o saldo em dinheiro
--     (balance_amount + currency) e o custo por SMS usado na estimativa
--     (unit_cost). shortcode_sms passa a ser "saldo em SMS": lido na Short
--     Brasil, estimado (dinheiro ÷ custo) na Infobip em reais.
--     Linhas antigas ficam com provider NULL = Short Brasil.
--   * sms_route_probes: provider de cada SMS de controle (a conta já era
--     gravada em provider_account_id). Linhas antigas = Short Brasil.
--
-- ROLLBACK (manual):
--   alter table public.sms_balance_checks
--     drop column provider, drop column provider_account_id,
--     drop column balance_amount, drop column currency, drop column unit_cost;
--   alter table public.sms_route_probes drop column provider;

SET lock_timeout = '5s';

ALTER TABLE public.sms_balance_checks
  ADD COLUMN IF NOT EXISTS provider text NULL
    CHECK (provider IS NULL OR provider IN ('short_brasil', 'infobip')),
  ADD COLUMN IF NOT EXISTS provider_account_id text NULL,
  ADD COLUMN IF NOT EXISTS balance_amount numeric(14, 4) NULL,
  ADD COLUMN IF NOT EXISTS currency text NULL,
  ADD COLUMN IF NOT EXISTS unit_cost numeric(12, 6) NULL;

COMMENT ON COLUMN public.sms_balance_checks.provider IS
  'Rota lida: short_brasil (painel, saldo em SMS) ou infobip (API, saldo em dinheiro). NULL = leitura antiga da Short Brasil.';
COMMENT ON COLUMN public.sms_balance_checks.shortcode_sms IS
  'Saldo em SMS: lido no painel (Short Brasil) ou estimado = balance_amount / unit_cost (Infobip em BRL). NULL na Infobip em outra moeda.';
COMMENT ON COLUMN public.sms_balance_checks.balance_amount IS
  'Saldo em dinheiro devolvido pela Infobip (GET /account/1/balance), na moeda de currency.';

CREATE INDEX IF NOT EXISTS sms_balance_checks_account_checked_at_idx
  ON public.sms_balance_checks (provider_account_id, checked_at DESC);

ALTER TABLE public.sms_route_probes
  ADD COLUMN IF NOT EXISTS provider text NULL
    CHECK (provider IS NULL OR provider IN ('short_brasil', 'infobip'));

COMMENT ON COLUMN public.sms_route_probes.provider IS
  'Rota pela qual o SMS de controle saiu. NULL = sonda antiga (Short Brasil).';

CREATE INDEX IF NOT EXISTS sms_route_probes_account_sent_at_idx
  ON public.sms_route_probes (provider_account_id, sent_at DESC);

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
