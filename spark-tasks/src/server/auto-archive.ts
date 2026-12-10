/**
 * Auto-archive completed tasks so boards don't pile up with finished work.
 *
 * A task sitting in a DONE stage for longer than the window is moved to the
 * Archived folder (archivedAt set). Recent completions stay visible in the Done
 * column; only older ones are tucked away. Reversible (unarchive). The window
 * is AUTO_ARCHIVE_DONE_DAYS (default 7). Runs daily via cron.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "~/server/db";
import { boards, tasks } from "~/server/db/schema";

export function autoArchiveWindowDays(): number {
  const n = Number(process.env.AUTO_ARCHIVE_DONE_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 7;
}

async function scoped<T>(locationId: string, fn: (tx: typeof db) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.location_id', ${locationId}, true)`,
    );
    return fn(tx as unknown as typeof db);
  });
}

/**
 * Archive done-stage tasks older than `windowDays` across every location.
 * Returns how many tasks were archived and how many locations were scanned.
 */
export async function autoArchiveCompleted(
  windowDays = autoArchiveWindowDays(),
): Promise<{ locations: number; archived: number }> {
  const locs = await db
    .selectDistinct({ locationId: boards.locationId })
    .from(boards);

  let archived = 0;
  for (const { locationId } of locs) {
    try {
      const n = await scoped(locationId, async (tx) => {
        const bs = await tx
          .select({ id: boards.id, stages: boards.stages })
          .from(boards)
          .where(eq(boards.locationId, locationId));
        let count = 0;
        for (const b of bs) {
          const doneIds = b.stages.filter((s) => s.isDone).map((s) => s.id);
          const ids = doneIds.length
            ? doneIds
            : b.stages.length
              ? [b.stages[b.stages.length - 1]!.id]
              : [];
          if (!ids.length) continue;
          const rows = await tx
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
          count += rows.length;
        }
        return count;
      });
      archived += n;
    } catch (err) {
      console.warn(
        `[auto-archive] failed for ${locationId}: ${
          err instanceof Error ? err.message : "unknown"
        }`,
      );
    }
  }
  return { locations: locs.length, archived };
}
