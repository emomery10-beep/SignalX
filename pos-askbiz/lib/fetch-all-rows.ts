// Supabase/PostgREST silently caps every response at 1,000 rows (.limit(5000) does NOT lift it), so a plain
// `await query` on a big table returns an arbitrary-looking partial list and every total built from it is wrong.
// Stock ledgers must see EVERY approved capture, so read them page by page.
//
// Usage: fetchAllRows((from, to) => service.from('t').select('...').eq('x', y).order('created_at').order('id').range(from, to))
// The query MUST have a stable order (created_at, then id) or pages can overlap or skip rows.
//
// NOTE: identical copy lives in pos-askbiz/lib/fetch-all-rows.ts. Change both together.
export async function fetchAllRows<T = any>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>,
  pageSize = 1000,
  maxRows = 200_000,
): Promise<{ data: T[]; error: any; capped: boolean }> {
  const out: T[] = []
  for (let from = 0; from < maxRows; from += pageSize) {
    const { data, error } = await page(from, from + pageSize - 1)
    if (error) return { data: out, error, capped: false }
    const rows = data || []
    out.push(...rows)
    if (rows.length < pageSize) return { data: out, error: null, capped: false }
  }
  return { data: out, error: null, capped: true }
}
