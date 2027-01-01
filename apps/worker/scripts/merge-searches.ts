// Merge each person's duplicate searches (same request, different areas).
//
//   pnpm --filter @fsf/worker searches:merge            report only
//   pnpm --filter @fsf/worker searches:merge --apply    merge them
import { createDb } from "@fsf/db";

import { findDuplicateSearches, mergeDuplicateSearches } from "../src/merge-searches";

const apply = process.argv.includes("--apply");
const { db, sql } = createDb({ max: 1 });
const { groups, shared } = apply ? await mergeDuplicateSearches(db) : await findDuplicateSearches(db);
await sql.end();

for (const g of groups) {
  console.log(`${g.userName} (user ${g.userId}): "${g.prompt}"`);
  console.log(`  ${apply ? "kept" : "would keep"} search ${g.keepId} with ${g.urls.length} URL(s):`);
  for (const u of g.urls) console.log(`    ${u}`);
  console.log(`  ${apply ? "paused" : "would pause"} search ${g.pauseIds.join(", ")}`);
}
for (const s of shared) {
  const who = s.searches.map((x) => `${x.id} (${x.userName})`).join(", ");
  console.log(`different people, left alone: "${s.prompt}": searches ${who}`);
}
if (!groups.length) console.log("no duplicate searches to merge");
else if (!apply) console.log("\nnothing changed; run again with --apply to merge");
