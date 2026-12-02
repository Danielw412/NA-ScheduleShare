-- Run once on the source in the maintenance window with psql -v ON_ERROR_STOP=1.
-- A single transaction waits for existing table writers and installs the guards together.
begin;
set local lock_timeout = '10s';

create function private.scheduleshare_cutover_write_guard() returns trigger
language plpgsql as $$
begin
  raise exception using errcode = '55000', message = 'ScheduleShare is in maintenance.';
end;
$$;

do $$
declare
  target regclass;
begin
  -- Fail before committing if this is not the expected application database.
  perform 'public.class_enrollments'::regclass, 'public.profiles'::regclass,
          'auth.users'::regclass, 'auth.identities'::regclass, 'auth.sessions'::regclass,
          'auth.refresh_tokens'::regclass, 'storage.objects'::regclass, 'storage.buckets'::regclass;
  for target in
    select c.oid::regclass
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p') and (
      n.nspname in ('public', 'private')
      or (n.nspname = 'auth' and c.relname in ('users', 'identities', 'sessions', 'refresh_tokens'))
      or (n.nspname = 'storage' and c.relname in ('objects', 'buckets'))
    )
    order by n.nspname, c.relname
  loop
    execute format(
      'create trigger scheduleshare_cutover_guard before insert or update or delete or truncate on %s
       for each statement execute function private.scheduleshare_cutover_write_guard()', target
    );
  end loop;
end;
$$;
commit;
