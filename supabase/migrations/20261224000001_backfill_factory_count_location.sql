-- Physical stock counts saved while no factory was picked got location_id = null. Every screen that reads a factory's
-- stock filters counts by that factory, so those counts were silently ignored (jerrycans showed 13.9 instead of the
-- counted 57 + 11, seed remaining 1,916 instead of the counted 4,100 − fed since). The count writer now resolves the
-- owner's one factory (app/api/pos/factory/stock-count); this attaches the earlier ones, only where the owner has exactly one factory.
update public.pos_stock_adjustments a
   set location_id = f.id
  from (
    select owner_id, min(id::text)::uuid as id
      from public.pos_locations
     where kind = 'factory' and is_active
     group by owner_id
    having count(*) = 1
  ) f
 where a.owner_id = f.owner_id
   and a.location_id is null
   and a.reason = 'factory_stock_count';
