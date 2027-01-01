// Re-judge recent real matches with the current Haiku prompt and show what would
// change. Run it after editing the prompt or HAIKU_WANT_SCORE, before deploying.
//
//   pnpm --filter @fsf/worker replay:matches [perSearch=40]
//
// Read-only and sends no alerts. Takes up to half of each active search's sample
// from past wants and half from past skips, so rates aren't the live alert rate.
import { and, createDb, desc, eq, isNull, matches, posts, searches } from "@fsf/db";
import { createClassifier, type Verdict } from "@fsf/engine";
import { OpenRouter } from "@openrouter/sdk";

import { loadConfig } from "../src/config";

const perSearch = Number(process.argv[2] ?? 40);
if (!Number.isInteger(perSearch) || perSearch < 2) throw new Error("perSearch must be a whole number, 2 or more");
const config = loadConfig();
const { db, sql: conn } = createDb({ max: 2 });

const sample = (searchId: number, label: "want" | "skip") =>
  db
    .select({ title: posts.title, description: posts.description, imageUrl: posts.imageUrl, before: matches.label })
    .from(matches)
    .innerJoin(posts, eq(posts.id, matches.postId))
    .where(
      and(
        eq(matches.searchId, searchId),
        eq(matches.status, "classified"),
        eq(matches.label, label),
        isNull(matches.errorKind),
      ),
    )
    .orderBy(desc(matches.id))
    .limit(Math.ceil(perSearch / 2));

const active = await db.select().from(searches).where(eq(searches.active, true)).orderBy(searches.id);
const work = [];
for (const s of active) {
  for (const row of [...(await sample(s.id, "want")), ...(await sample(s.id, "skip"))])
    work.push({ ...row, search: s });
}
await conn.end();

const classify = createClassifier({
  client: new OpenRouter({ apiKey: config.OPENROUTER_API_KEY, timeoutMs: 30_000 }),
  model: config.CLASSIFIER_MODEL || undefined,
  wantScore: config.HAIKU_WANT_SCORE,
});

console.error(`re-judging ${work.length} matches…`);
const results: ((typeof work)[number] & { after: Verdict })[] = [];
for (let i = 0; i < work.length; i += 5) {
  const batch = work.slice(i, i + 5);
  results.push(
    ...(await Promise.all(
      batch.map(async (w) => ({ ...w, after: await classify({ ...w, preference: w.search.preferencePrompt }) })),
    )),
  );
}

for (const s of active) {
  const mine = results.filter((r) => r.search.id === s.id);
  const ok = mine.filter((r) => !r.after.error);
  const wants = ok.filter((r) => r.before === "want");
  const skips = ok.filter((r) => r.before === "skip");
  const dropped = wants.filter((r) => r.after.label === "skip");
  const added = skips.filter((r) => r.after.label === "want");
  console.log(`\nsearch ${s.id}: "${s.preferencePrompt.slice(0, 70)}"`);
  console.log(`  past alerts that would stop: ${dropped.length} of ${wants.length}`);
  for (const r of dropped) console.log(`    - ${r.after.score} ${r.title.slice(0, 50)}: ${r.after.reason}`);
  console.log(`  past skips that would now alert: ${added.length} of ${skips.length}`);
  for (const r of added) console.log(`    + ${r.after.score} ${r.title.slice(0, 50)}: ${r.after.reason}`);
  if (ok.length < mine.length) console.log(`  failed calls, not counted: ${mine.length - ok.length}`);
}
