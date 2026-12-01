-- Google Drive connection for expense exports ("Save to Google Drive").
-- One row per AskBiz user. Uses the narrow drive.file scope: AskBiz can only
-- see files and folders it created itself, never the rest of the user's Drive.
-- Tokens are encrypted at the application layer (lib/crypto) and the table is
-- reachable only through the service-role client: RLS on, no policies, and no
-- grants for anon/authenticated.
create table if not exists google_drive_connections (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  email        text,
  credentials  jsonb not null,
  folder_id    text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

alter table google_drive_connections enable row level security;
revoke all on google_drive_connections from anon, authenticated;
