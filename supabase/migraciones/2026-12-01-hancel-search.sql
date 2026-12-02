-- Proveedor de busqueda por cuenta: 'serper' o 'hancel_search'.
--
-- Permite elegir en Configuracion -> Conexiones si la empresa usa el servicio
-- propio Hancel Search (sin clave por cuenta) o su propia clave de Serper.
-- La cuenta de agro queda configurada en 'hancel_search'.
--
-- Es idempotente: se puede correr dos veces sin efecto secundario.

alter table public.account_secrets
  add column if not exists search_provider text not null default 'serper';

alter table public.account_secrets
  drop constraint if exists account_secrets_search_provider_check;

alter table public.account_secrets
  add constraint account_secrets_search_provider_check
  check (search_provider in ('serper', 'hancel_search'));

insert into public.account_secrets (account_id, search_provider)
select id, 'hancel_search'
from public.accounts
where slug = 'agro'
on conflict (account_id) do update
  set search_provider = 'hancel_search',
      updated_at = now();
