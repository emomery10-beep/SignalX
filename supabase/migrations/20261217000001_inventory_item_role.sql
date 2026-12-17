-- What an inventory item IS to the business: a raw material, a bulk/in-production
-- intermediate, a finished product, a by-product, or other (packaging etc.).
-- Additive and nullable: existing rows keep NULL, and the POS then guesses the
-- role from the item name (lib/inventory-role.ts), so nothing changes until an
-- owner sets it explicitly. No default, no backfill, no new policies (the
-- column inherits the table's existing RLS).
alter table public.inventory
  add column if not exists item_role text
  check (item_role is null or item_role in ('raw', 'bulk', 'finished', 'byproduct', 'other'));
