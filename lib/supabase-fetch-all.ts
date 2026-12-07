// Supabase/PostgREST caps every response at `max-rows` (default 1000), and
// `.limit()` cannot exceed it. Page through with `.range()` so large tables
// (e.g. transactions) are never silently truncated.
// The factory must build a fresh query with a deterministic `.order()` each call.
const PAGE_SIZE = 1000;

export async function fetchAll<T = any>(
  build: () => { range: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }> }
): Promise<{ data: T[]; error: any }> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build().range(from, from + PAGE_SIZE - 1);
    if (error) return { data: all, error };
    const rows = data || [];
    all.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return { data: all, error: null };
}
