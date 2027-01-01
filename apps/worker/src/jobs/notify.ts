// Deliver one 'want' match to its owner. Idempotent: a match is sent at most
// once, and one person hears about one item once, even when several of their
// searches match it or the seller posts it again.
import { and, eq, gte, inArray, matches, ne, notifications, or, posts, searches, sql, users } from "@fsf/db";

import type { Ctx } from "../context";
import { type Attempt, isFinalAttempt } from "../queues";
import { RetryableJobError } from "./match";

const REPOST_WINDOW_DAYS = 7;

export async function runNotify(ctx: Ctx, data: { matchId: number }, attempt: Attempt): Promise<string> {
  const { db } = ctx;
  const [row] = await db
    .select({ match: matches, post: posts, user: users, sent: notifications.status })
    .from(matches)
    .innerJoin(posts, eq(posts.id, matches.postId))
    .innerJoin(searches, eq(searches.id, matches.searchId))
    .innerJoin(users, eq(users.id, searches.userId))
    .leftJoin(notifications, eq(notifications.matchId, matches.id))
    .where(eq(matches.id, data.matchId))
    .limit(1);
  if (row?.match.label !== "want") return "nothing to send";
  if (row.sent === "sent" || row.sent === "dry_run" || row.sent === "duplicate") return "already sent";

  const { match, post, user } = row;
  const channel = user.notifyChannel;

  const duplicateOf = await alreadyAlerted(ctx, { matchId: match.id, userId: user.id, post });
  if (duplicateOf) {
    await record(ctx, match.id, channel, { status: "duplicate", error: null, sentAt: null });
    ctx.log.info("notify skipped (duplicate)", { matchId: match.id, duplicateOf, title: post.title });
    return "duplicate";
  }

  if (ctx.settings.notifyDryRun) {
    await record(ctx, match.id, channel, { status: "dry_run", error: null, sentAt: ctx.now() });
    ctx.log.info("notify (dry run)", { matchId: match.id, channel, title: post.title });
    return "dry_run";
  }

  const result = await ctx.notify(
    { channel, target: user.notifyTarget },
    { title: post.title, reason: match.reason ?? "", link: post.link, imageUrl: post.imageUrl },
  );

  if (result.ok) {
    await record(ctx, match.id, channel, { status: "sent", error: null, sentAt: ctx.now() });
    ctx.log.info("notified", { matchId: match.id, channel, title: post.title });
    return "sent";
  }

  await record(ctx, match.id, channel, { status: "failed", error: result.error, sentAt: null });
  ctx.log.warn("notify failed", { matchId: match.id, channel, error: result.error, retryable: result.retryable });
  if (result.retryable && !isFinalAttempt(attempt)) throw new RetryableJobError(`notify ${channel}: ${result.error}`);
  return "failed";
}

/**
 * The match this user was already alerted about for the same item: the same post
 * through another of their searches, or a recent repost (new id, same title and
 * description). Titles alone aren't enough: "Free couch" is many couches.
 * ponytail: check-then-send is safe because the notify queue runs one job at a
 * time; take a per-user advisory lock if it ever runs concurrently.
 */
async function alreadyAlerted(
  ctx: Ctx,
  opts: { matchId: number; userId: number; post: typeof posts.$inferSelect },
): Promise<number | null> {
  const { matchId, userId, post } = opts;
  const since = new Date(ctx.now().getTime() - REPOST_WINDOW_DAYS * 24 * 60 * 60_000);
  const samePost = eq(matches.postId, post.id);
  const repost = post.description
    ? and(eq(posts.title, post.title), eq(posts.description, post.description), gte(notifications.sentAt, since))
    : undefined;
  const [prior] = await ctx.db
    .select({ id: matches.id })
    .from(notifications)
    .innerJoin(matches, eq(matches.id, notifications.matchId))
    .innerJoin(posts, eq(posts.id, matches.postId))
    .innerJoin(searches, eq(searches.id, matches.searchId))
    .where(
      and(
        eq(searches.userId, userId),
        ne(matches.id, matchId),
        // a dry run reached nobody, so it only counts while still in dry run
        inArray(notifications.status, ctx.settings.notifyDryRun ? ["sent", "dry_run"] : ["sent"]),
        or(samePost, repost),
      ),
    )
    .limit(1);
  return prior?.id ?? null;
}

async function record(
  ctx: Ctx,
  matchId: number,
  channel: string,
  fields: { status: string; error: string | null; sentAt: Date | null },
) {
  await ctx.db
    .insert(notifications)
    .values({ matchId, channel, attempts: 1, ...fields })
    .onConflictDoUpdate({
      target: notifications.matchId,
      set: { channel, ...fields, attempts: sql`${notifications.attempts} + 1` },
    });
}
