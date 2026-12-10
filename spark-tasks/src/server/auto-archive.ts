/**
 * Auto-archive completed tasks so boards don't pile up with finished work.
 *
 * A task sitting in a DONE stage for longer than the window is moved to the
 * Archived folder (archivedAt set). Recent completions stay visible in the Done
 * column; only older ones are tucked away. Reversible (unarchive). The window is
 * AUTO_ARCHIVE_DONE_DAYS (default 7).
 *
 * Runs per-location (the board triggers it on load for the viewer's location),
 * which keeps it RLS-scoped — a global sweep can't read boards without an
 * app.location_id context.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "~/server/db";
import { boards, tasks } from "~/server/db/schema";

export function autoArchiveWindowDays(): number {
  const n = Number(process.env.AUTO_ARCHIVE_DONE_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 7;
}

/** Minimal db/tx surface this helper needs (satisfied by ctx.db and txns). */
type DbLike = { select: (typeof db)["select"]; update: (typeof db)["update"] };

/**
 * Archive done-stage tasks older than `windowDays` for one location. Must run in
 * an RLS-scoped transaction (app.location_id set), i.e. from a locationProcedure
 * whose ctx.db already scopes the session.
 */
export async function autoArchiveLocation(
  scopedDb: DbLike,
  locationId: string,
  windowDays = autoArchiveWindowDays(),
): Promise<{ archived: number }> {
  const bs = await scopedDb
    .select({ id: boards.id, stages: boards.stages })
    .from(boards)
    .where(eq(boards.locationId, locationId));
  let archived = 0;
  for (const b of bs) {
    const doneIds = b.stages.filter((s) => s.isDone).map((s) => s.id);
    const ids = doneIds.length
      ? doneIds
      : b.stages.length
        ? [b.stages[b.stages.length - 1]!.id]
        : [];
    if (!ids.length) continue;
    const rows = await scopedDb
      .update(tasks)
      .set({ archivedAt: sql`now()` })
      .where(
        and(
          eq(tasks.locationId, locationId),
          eq(tasks.boardId, b.id),
          inArray(tasks.status, ids),
          isNull(tasks.archivedAt),
          sql`${tasks.updatedAt} < now() - make_interval(days => ${windowDays})`,
        ),
      )
      .returning({ id: tasks.id });
    archived += rows.length;
  }
  return { archived };
}
