-- New student/teacher accounts can use the site immediately after signup.
-- Admin accounts remain separate and existing admin profiles are unchanged.

create or replace function public.create_active_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (user_id, email, display_name, role, is_active)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(new.raw_user_meta_data ->> 'name', split_part(coalesce(new.email, ''), '@', 1)),
    'teacher',
    true
  )
  on conflict (user_id) do nothing;
  return new;
end;
$$;

revoke all on function public.create_active_profile() from public;

drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile
  after insert on auth.users
  for each row execute procedure public.create_active_profile();

-- Activate existing non-admin signup requests so they are not left pending.
update public.profiles
set is_active = true
where role = 'teacher' and is_active = false;
