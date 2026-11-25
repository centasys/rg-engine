export interface Page<T> {
  items: T[];
  /** Continuation token from the service, or undefined when the last page was read. */
  next?: string | undefined;
}

/**
 * Review C5: never assume the first page is everything (the source fetched `top: 50` once).
 * Guards against a service that keeps returning the same token.
 */
export async function collectPages<T>(
  fetchPage: (token: string | undefined) => Promise<Page<T>>,
  maxPages = 1000,
): Promise<T[]> {
  const all: T[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await fetchPage(token);
    all.push(...page.items);
    if (!page.next) return all;
    if (seen.has(page.next)) throw new Error("paging loop: repeated continuation token");
    seen.add(page.next);
    token = page.next;
  }
  throw new Error("paging limit exceeded");
}
