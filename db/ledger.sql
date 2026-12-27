-- FairShare's ledgers in Postgres. Safe to run again.
-- Its own schema, because some hosts publish everything in "public" through a web API.
create schema if not exists fairshare;
revoke all on schema fairshare from public;

-- Limits for the whole app, so the free plans always cover it.
create table if not exists fairshare.settings (
  only_row boolean primary key default true check (only_row),
  max_accounts integer not null default 10,
  max_spaces integer not null default 10,
  max_spaces_each integer not null default 2,
  -- Nobody can start a space until this is turned on.
  new_spaces_open boolean not null default false,
  -- Email addresses, in lower case, that may start one before then.
  early_emails text[] not null default '{}'
);
alter table fairshare.settings add column if not exists early_emails text[] not null default '{}';
insert into fairshare.settings default values on conflict do nothing;

-- One private ledger each, as gzipped JSON in base64: about a seventh of the size,
-- so opening the app uses little of what a free database may send in a month.
-- The ledger from before there were spaces is the one called "first".
create table if not exists fairshare.spaces (
  id text primary key check (id = 'first' or id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  name text not null check (char_length(name) between 1 and 60),
  created_at timestamptz not null default now(),
  revision integer not null,
  packed text not null,
  -- Before packing. The limit below goes by this.
  ledger_bytes integer not null,
  history_bytes bigint not null default 0,
  max_ledger_bytes integer not null default 2000000,
  max_history_bytes bigint not null default 10000000,
  max_photo_bytes bigint not null default 30000000,
  max_saves_day integer not null default 300,
  max_saves_month integer not null default 3000
);

-- Who can open which space. Written only by fairshare.save, from the ledger it saves.
create table if not exists fairshare.members (
  space_id text not null references fairshare.spaces (id) on delete cascade,
  account_id text not null,
  person_id text not null,
  role text not null check (role in ('owner', 'member')),
  status text not null check (status in ('active', 'disabled')),
  linked_at bigint not null,
  primary key (space_id, account_id)
);
create unique index if not exists one_account_each on fairshare.members (space_id, person_id) where status = 'active';
create unique index if not exists one_owner_each on fairshare.members (space_id) where status = 'active' and role = 'owner';
create index if not exists members_by_account on fairshare.members (account_id) where status = 'active';

-- Every change ever saved in a space, in order. Starting from a "start" row and
-- applying the commands after it gives the ledger again.
create table if not exists fairshare.changes (
  space_id text not null references fairshare.spaces (id) on delete cascade,
  revision integer not null,
  change_id text,
  kind text not null,
  person_id text,
  saved_at bigint not null,
  -- The command that was applied; for "start", the whole ledger.
  detail json not null,
  -- The database's own clock, which the limits go by.
  at timestamptz not null default now(),
  primary key (space_id, revision)
);
create index if not exists changes_by_time on fairshare.changes (space_id, at);

-- Links that let someone take a person's place in a space. One each: a new one
-- replaces the last, and using one removes it. Only a fingerprint is kept, so
-- nobody can read a working link here.
create table if not exists fairshare.invitations (
  space_id text not null references fairshare.spaces (id) on delete cascade,
  person_id text not null,
  fingerprint text not null unique check (fingerprint ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  primary key (space_id, person_id)
);

-- Spaces whose photos and chat may still need clearing away.
create table if not exists fairshare.deleted_spaces (
  id text primary key,
  deleted_at timestamptz not null default now(),
  cleared_at timestamptz
);

-- Nothing here is ever read through a host's web API, whatever else it publishes.
alter table fairshare.settings enable row level security;
alter table fairshare.spaces enable row level security;
alter table fairshare.members enable row level security;
alter table fairshare.changes enable row level security;
alter table fairshare.invitations enable row level security;
alter table fairshare.deleted_spaces enable row level security;

-- History is never edited, and goes only when its whole space does.
create or replace function fairshare.keep_history() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' and old.space_id = current_setting('fairshare.deleting', true) then return old; end if;
  raise exception 'The history of changes is never edited.';
end $$;
create or replace trigger keep_history before update or delete on fairshare.changes
  for each row execute function fairshare.keep_history();
create or replace trigger keep_all_history before truncate on fairshare.changes
  for each statement execute function fairshare.keep_history();

-- The only way a ledger is written: the ledger, its members and its history
-- change together or not at all, and nobody is exempt from the limits.
-- False when someone else saved first. `previous` is null for a new space.
create or replace function fairshare.save(
  space text, previous integer, next integer, ledger text, ledger_size integer, links json, photo_bytes bigint,
  change text, change_kind text, person text, change_time bigint, change_detail json, space_name text default null,
  -- For someone joining: the fingerprint of the invitation they accepted.
  invitation text default null,
  -- For a new space: the server found this person's email address in early_emails.
  is_early boolean default false
) returns boolean language plpgsql set search_path = '' as $$
declare
  was fairshare.spaces;
  added integer := octet_length(change_detail::text);
  newcomers boolean;
  allowed fairshare.settings;
begin
  if previous is null then
    insert into fairshare.spaces (id, name, revision, packed, ledger_bytes) values (space, space_name, next, ledger, ledger_size) on conflict do nothing;
    if not found then return false; end if;
    if space = 'first' then
      update fairshare.spaces set max_ledger_bytes = 4000000, max_history_bytes = 50000000, max_photo_bytes = 512000000, max_saves_day = 1000, max_saves_month = 10000 where id = space;
    end if;
    select * into was from fairshare.spaces where id = space;
  else
    select * into was from fairshare.spaces where id = space and revision = previous for update;
    if not found then return false; end if;
    if ledger_size > was.max_ledger_bytes and ledger_size > was.ledger_bytes then
      raise exception 'This ledger is full, so nothing more can be added. Remove something first.' using errcode = 'FS413';
    end if;
    if (select count(*) >= was.max_saves_day from fairshare.changes c where c.space_id = space and c.at > now() - interval '1 day')
      or (select count(*) >= was.max_saves_month from fairshare.changes c where c.space_id = space and c.at > now() - interval '30 days') then
      raise exception 'A lot was saved here in a short time, so this will be sent later. It is safe on this device.' using errcode = 'FS503';
    end if;
    update fairshare.spaces s set revision = next, packed = ledger, ledger_bytes = ledger_size where s.id = space;
  end if;
  if invitation is not null then
    delete from fairshare.invitations i where i.space_id = space and i.fingerprint = invitation and i.expires_at > now();
    if not found then
      raise exception 'This invitation was used or cancelled, or it has expired. Ask for a new one.' using errcode = 'FS409';
    end if;
  end if;
  if previous is null and ledger_size > was.max_ledger_bytes then
    raise exception 'This ledger is too large.' using errcode = 'FS413';
  end if;
  if was.history_bytes + added > was.max_history_bytes then
    raise exception 'The history of this ledger is full, so nothing more can be saved.' using errcode = 'FS413';
  end if;
  if photo_bytes > was.max_photo_bytes then
    raise exception 'The space for photos is used up. The cost can still be saved without one.' using errcode = 'FS413';
  end if;
  update fairshare.spaces s set history_bytes = s.history_bytes + added where s.id = space;

  -- One at a time, so that two newcomers cannot both take the last place.
  newcomers := exists (
    select 1 from json_to_recordset(links) as l ("accountId" text, status text)
    where l.status = 'active' and not exists (select 1 from fairshare.members m where m.account_id = l."accountId" and m.status = 'active')
  );
  if newcomers or previous is null then select * into allowed from fairshare.settings for update; end if;
  delete from fairshare.members m where m.space_id = space
    and not exists (select 1 from json_to_recordset(links) as l ("accountId" text) where l."accountId" = m.account_id);
  -- Those who lost access first, so that their place is free for someone else.
  update fairshare.members m set status = 'disabled' from json_to_recordset(links) as l ("accountId" text, status text)
    where m.space_id = space and m.account_id = l."accountId" and l.status = 'disabled' and m.status <> 'disabled';
  insert into fairshare.members as m (space_id, account_id, person_id, role, status, linked_at)
    select space, l."accountId", l."personId", l.role, l.status, l."linkedAt"
    from json_to_recordset(links) as l ("accountId" text, "personId" text, role text, status text, "linkedAt" bigint)
    on conflict (space_id, account_id) do update set person_id = excluded.person_id, role = excluded.role, status = excluded.status, linked_at = excluded.linked_at
    where (m.person_id, m.role, m.status, m.linked_at) is distinct from (excluded.person_id, excluded.role, excluded.status, excluded.linked_at);
  if newcomers and (select count(distinct account_id) from fairshare.members where status = 'active') > allowed.max_accounts then
    raise exception 'FairShare has no room for more people right now.' using errcode = 'FS409';
  end if;
  if previous is null and space <> 'first' then
    -- Clearing a deleted space uses the shared storage allowance, so they can't be made and deleted without end.
    if not (allowed.new_spaces_open or is_early) or (select count(*) from fairshare.spaces) > allowed.max_spaces
      or (select count(*) from fairshare.deleted_spaces d where d.deleted_at > now() - interval '30 days') >= 2 * allowed.max_spaces then
      raise exception 'New spaces are not open right now.' using errcode = 'FS409';
    end if;
    if exists (select 1 from fairshare.members mine join fairshare.members m on m.account_id = mine.account_id and m.role = 'owner' and m.status = 'active'
      where mine.space_id = space and mine.role = 'owner' group by mine.account_id having count(*) > allowed.max_spaces_each) then
      raise exception 'You already have as many spaces as one person can.' using errcode = 'FS409';
    end if;
  end if;

  insert into fairshare.changes (space_id, revision, change_id, kind, person_id, saved_at, detail)
    values (space, next, change, change_kind, person, change_time, change_detail);
  return true;
end $$;

-- The only way history goes. Only the space's own owner can ask for it.
create or replace function fairshare.delete_space(space text, account text) returns boolean language plpgsql set search_path = '' as $$
begin
  perform 1 from fairshare.members m where m.space_id = space and m.account_id = account and m.role = 'owner' and m.status = 'active';
  if not found or space = 'first' then return false; end if;
  perform set_config('fairshare.deleting', space, true);
  delete from fairshare.spaces where id = space;
  perform set_config('fairshare.deleting', '', true);
  insert into fairshare.deleted_spaces (id) values (space);
  return true;
end $$;
revoke all on all functions in schema fairshare from public;
