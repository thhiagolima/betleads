-- Tenant da plataforma Axio que cada casa aceita. O painel da Axio de uma casa
-- pode apontar para as URLs de outra (Sorte Alta → PixReals em 2026-12-14):
-- eventos de outro tenant Axio são ignorados em vez de criar players falsos.
alter table public.tenants add column if not exists axio_tenant_id text;

update public.tenants set axio_tenant_id = '01a26a84-9e57-7d5f-9777-aec0ca90d87d' where slug = 'pixpgf';
update public.tenants set axio_tenant_id = '01a271a6-d129-77fa-a01f-c1642f5504c1' where slug = 'pixreals';
