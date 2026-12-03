-- 0050_activity_log.sql
-- One summary line per finished action in the app (an import, a posted
-- purchase, a saved count, ...). Written by src/lib/activityLog.js.
-- A daily Claude run reads the day's lines and suggests a ticket for the
-- Daily Ticket Desk. Nothing in the app reads this table, so a missing or
-- failed row never affects inventory.

create table if not exists activity_log (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  module text not null,          -- 'Sales', 'Purchases', 'Adjustments', ...
  action text not null,          -- 'sales_imported', 'purchase_posted', ...
  summary text not null,         -- one readable line
  ref_date date,                 -- the business date the action is about, if any
  details jsonb
);

create index if not exists idx_activity_log_created_at on activity_log (created_at);

alter table activity_log enable row level security;

-- Same open access as the rest of the app (see 0008_security.sql), except
-- that log lines can only be added and read, never edited or deleted.
drop policy if exists activity_log_insert on activity_log;
create policy activity_log_insert on activity_log for insert with check (true);

drop policy if exists activity_log_select on activity_log;
create policy activity_log_select on activity_log for select using (true);
