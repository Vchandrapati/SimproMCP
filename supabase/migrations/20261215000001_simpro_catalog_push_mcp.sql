-- Catalogue pushes from the Simpro MCP server are logged in simpro_catalog_push,
-- next to the website's Items page pushes. The server authenticates people by token
-- name, not a Supabase user, so pushed_by stays null and the name goes here.
--
-- The server writes its row with outcome 'started' before sending anything to Simpro
-- and updates it when it finishes, so a push that was cut off still shows as 'started'.
alter table public.simpro_catalog_push add column if not exists pushed_by_name text;

comment on column public.simpro_catalog_push.pushed_by_name is
  'Who asked for the push when it came from the Simpro MCP server (pushed_by is null for those).';
