// Find one person's searches that differ only in where they look, and fold them
// into the oldest one. Nothing is deleted: the others are paused, so their
// history stays and the merge can be undone from the web app.
import { asc, type Db, eq, inArray, searches, users } from "@fsf/db";
import { normalizeSearchUrl, searchKey } from "@fsf/engine";

export type DuplicateGroup = {
  userId: number;
  userName: string;
  prompt: string;
  keepId: number;
  pauseIds: number[];
  /** The kept search's URLs after the merge. */
  urls: string[];
};

export type DuplicateReport = {
  groups: DuplicateGroup[];
  /** Same request from different people: reported, never merged. */
  shared: { prompt: string; searches: { id: number; userName: string }[] }[];
};

export async function findDuplicateSearches(db: Pick<Db, "select">): Promise<DuplicateReport> {
  const rows = await db
    .select({ search: searches, userName: users.name })
    .from(searches)
    .innerJoin(users, eq(users.id, searches.userId))
    .where(eq(searches.active, true))
    .orderBy(asc(searches.id));

  const byKey = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = searchKey(r.search.preferencePrompt, r.search.excludeFilters);
    byKey.set(key, [...(byKey.get(key) ?? []), r]);
  }

  const report: DuplicateReport = { groups: [], shared: [] };
  for (const same of byKey.values()) {
    const owners = new Set(same.map((r) => r.search.userId));
    if (owners.size > 1) {
      report.shared.push({
        prompt: same[0]?.search.preferencePrompt ?? "",
        searches: same.map((r) => ({ id: r.search.id, userName: r.userName })),
      });
    }
    for (const userId of owners) {
      const [keep, ...rest] = same.filter((r) => r.search.userId === userId);
      if (!keep || !rest.length) continue;
      report.groups.push({
        userId,
        userName: keep.userName,
        prompt: keep.search.preferencePrompt,
        keepId: keep.search.id,
        pauseIds: rest.map((r) => r.search.id),
        urls: unionUrls([keep, ...rest].flatMap((r) => r.search.urls)),
      });
    }
  }
  return report;
}

/**
 * Re-checks and merges in one transaction. URLs new to the kept search get the
 * usual no-alert baseline scrape, so nobody is re-alerted about current posts.
 */
export async function mergeDuplicateSearches(db: Db): Promise<DuplicateReport> {
  return db.transaction(async (tx) => {
    const report = await findDuplicateSearches(tx);
    for (const g of report.groups) {
      await tx.update(searches).set({ urls: g.urls }).where(eq(searches.id, g.keepId));
      await tx.update(searches).set({ active: false }).where(inArray(searches.id, g.pauseIds));
    }
    return report;
  });
}

/** First spelling of each distinct URL, compared the way the worker compares them. */
function unionUrls(urls: string[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of urls) {
    let key = raw;
    try {
      key = normalizeSearchUrl(raw);
    } catch {
      // keep an unparseable URL as is; the worker already warns about it
    }
    if (!seen.has(key)) seen.set(key, raw);
  }
  return [...seen.values()];
}
