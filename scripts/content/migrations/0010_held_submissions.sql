-- Forward only. The migration runner wraps this CHECK replacement in a transaction.
alter table content.submissions add column if not exists release_at timestamptz;
alter table content.submissions add column if not exists prepared_at timestamptz;
alter table content.submissions add column if not exists held_binding jsonb;
alter table content.submissions add column if not exists prepared_identity jsonb;
alter table content.submissions add column if not exists held_closure jsonb;
alter table content.submissions add column if not exists held_release_receipt jsonb;
alter table content.submissions drop constraint if exists submissions_state_check;
alter table content.submissions add constraint submissions_state_check
  check (state in ('open','gating','published','rejected','blocked','error','compensated','preparing','prepared'));
alter table content.submissions drop constraint if exists submissions_held_check;
alter table content.submissions add constraint submissions_held_check check (
  (state not in ('preparing','prepared') or
    (kind='blog' and release_at is not null and held_binding is not null)) and
  (state <> 'prepared' or (prepared_at is not null and prepared_identity is not null)));

create or replace function content.immutable_hold() returns trigger language plpgsql as $$
begin
  if (new.release_at,new.held_binding) is distinct from (old.release_at,old.held_binding)
    or (old.prepared_at is not null and
      (new.prepared_at,new.prepared_identity) is distinct from (old.prepared_at,old.prepared_identity))
    or (old.held_closure is not null and new.held_closure is distinct from old.held_closure)
    or (old.held_release_receipt is not null and new.held_release_receipt is distinct from old.held_release_receipt)
    or (old.held_binding is not null and new.state in ('open','gating'))
    then raise exception 'held-immutable'; end if;
  return new;
end $$;
drop trigger if exists submissions_immutable_hold on content.submissions;
create trigger submissions_immutable_hold before update on content.submissions
  for each row execute function content.immutable_hold();
