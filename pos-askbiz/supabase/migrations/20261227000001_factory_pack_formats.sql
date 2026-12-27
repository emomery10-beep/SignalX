-- Per-factory PACK FORMATS: the sellable packaged sizes a factory makes (250 ml bottle, 1 L bottle, 20 L jerrycan,
-- 500 g bar, 12-pack carton…). Until now the pack was one hardcoded size per factory type (20 L for every oil
-- factory), so a factory making several sizes, or a multi-pack, could not be costed or stocked correctly.
--
-- Model (after SAP alternative units / GS1 trade-item hierarchy):
--   * A LEAF format holds `content_qty` of `content_unit` of the bulk product (0.5 L, 250 g, 1 piece).
--   * A MULTIPACK format instead says "contains N × another format" (carton = 12 × bottle). Its content is derived
--     by walking the chain, so it can never disagree with the bottle it holds.
--   * Cost and stock are always worked out in the base unit (litres / kg); formats only change how they are shown.
--   * Packaging materials (bottle, cap, label, carton) are a list on the format with a unit cost each.
--   * VERSIONING: a format that has history is never edited in place — a change creates a new row with version+1
--     and the old row gets `superseded_at`, so past stock and cost keep the meaning they had (GS1 rule: a change in
--     contents is a new item).
--
-- Additive only: nothing reads this table until the app code that uses it ships, so applying it changes no
-- behaviour. Seeding per factory type is done by the app on first read (idempotent), not here.
CREATE TABLE IF NOT EXISTS public.pos_factory_pack_formats (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id           uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  location_id        uuid        NOT NULL REFERENCES public.pos_locations(id) ON DELETE CASCADE,
  -- Stable identity across versions, e.g. 'bottle-0-5l'. Unique among a factory's CURRENT formats.
  key                text        NOT NULL CHECK (char_length(key) BETWEEN 1 AND 60),
  version            integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  name               text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  -- Leaf formats: how much bulk product one unit holds. Multipacks leave these NULL and set contains_* instead.
  content_qty        numeric     CHECK (content_qty IS NULL OR content_qty > 0),
  content_unit       text        CHECK (content_unit IS NULL OR content_unit IN ('L', 'ml', 'kg', 'g', 'pcs')),
  contains_format_id uuid        REFERENCES public.pos_factory_pack_formats(id) ON DELETE RESTRICT,
  contains_qty       integer     CHECK (contains_qty IS NULL OR contains_qty >= 2),
  -- [{ "name": "500ml bottle", "qty": 1, "unit_cost": 12.5 }, …] — validated by the API.
  materials          jsonb       NOT NULL DEFAULT '[]'::jsonb,
  sale_price         numeric     CHECK (sale_price IS NULL OR sale_price >= 0),
  -- Other names captures were logged under ("Mtungi 20 L") so history maps onto this format.
  aliases            text[]      NOT NULL DEFAULT '{}',
  is_default         boolean     NOT NULL DEFAULT false,
  active             boolean     NOT NULL DEFAULT true,
  sort_order         integer     NOT NULL DEFAULT 0,
  superseded_at      timestamptz,
  changed_by         uuid        REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (location_id, key, version),
  -- Exactly one of: a leaf (content) or a multipack (contains). Never both, never neither.
  CONSTRAINT pos_factory_pack_formats_shape CHECK (
    (content_qty IS NOT NULL AND content_unit IS NOT NULL AND contains_format_id IS NULL AND contains_qty IS NULL)
    OR
    (content_qty IS NULL AND content_unit IS NULL AND contains_format_id IS NOT NULL AND contains_qty IS NOT NULL)
  ),
  CONSTRAINT pos_factory_pack_formats_no_self CHECK (contains_format_id IS NULL OR contains_format_id <> id),
  CONSTRAINT pos_factory_pack_formats_materials_array CHECK (jsonb_typeof(materials) = 'array')
);

-- One CURRENT format per key per factory; superseded versions are history.
CREATE UNIQUE INDEX IF NOT EXISTS pos_factory_pack_formats_current_key
  ON public.pos_factory_pack_formats (location_id, key) WHERE superseded_at IS NULL;
-- At most one default format per factory.
CREATE UNIQUE INDEX IF NOT EXISTS pos_factory_pack_formats_one_default
  ON public.pos_factory_pack_formats (location_id) WHERE is_default AND superseded_at IS NULL;
CREATE INDEX IF NOT EXISTS pos_factory_pack_formats_owner_idx
  ON public.pos_factory_pack_formats (owner_id, location_id);

ALTER TABLE public.pos_factory_pack_formats ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "owner_all_factory_pack_formats" ON public.pos_factory_pack_formats;
CREATE POLICY "owner_all_factory_pack_formats" ON public.pos_factory_pack_formats
  FOR ALL USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
REVOKE ALL ON public.pos_factory_pack_formats FROM anon;
