-- Reserva de crédito de SMS em lote (vazão das campanhas).
--
-- Cada wallet_reserve trava a linha da carteira da casa (for update), então as
-- 500 reservas de um lote de campanha ficavam em fila no banco: ~500 idas e
-- voltas pela API, 15–25 s por lote (22/12, Sorte Alta e PixReals a ~380
-- SMS/min). Aqui o lote inteiro vai numa chamada só e cada item passa pelo
-- MESMO wallet_reserve (preço, franquia, conta própria, isenção e
-- idempotência iguais), dentro de uma transação.
--
-- Tudo ou nada: se qualquer item é recusado (saldo insuficiente, preço
-- ausente...), a exceção desfaz o lote inteiro e quem chamou cai no caminho
-- item a item, que já sabe tratar cada recusa. Retorna um jsonb por item, na
-- ordem de _items, exatamente o que wallet_reserve devolveria.

create or replace function public.wallet_reserve_batch(
  _tenant uuid,
  _item text,
  _reference_type text,
  _items jsonb,
  _provider_account_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_entry jsonb;
  v_results jsonb[] := '{}';
begin
  if auth.role() <> 'service_role' and not public.is_super_admin() then
    raise exception 'forbidden';
  end if;

  if _items is null or jsonb_typeof(_items) <> 'array' or jsonb_array_length(_items) > 1000 then
    raise exception 'invalid_wallet_reserve_batch';
  end if;

  for v_entry in
    select e.value from jsonb_array_elements(_items) with ordinality as e(value, n) order by e.n
  loop
    v_results := v_results || public.wallet_reserve(
      _tenant,
      _item,
      (v_entry ->> 'units')::integer,
      _reference_type,
      v_entry ->> 'reference_id',
      v_entry ->> 'idempotency_key',
      _provider_account_id
    );
  end loop;

  return to_jsonb(v_results);
end;
$$;

revoke execute on function public.wallet_reserve_batch(uuid, text, text, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.wallet_reserve_batch(uuid, text, text, jsonb, uuid) to service_role;
