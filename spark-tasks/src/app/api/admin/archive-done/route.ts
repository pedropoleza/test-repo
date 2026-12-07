/**
 * Gated maintenance: archive all COMPLETED (done-stage) tasks for a location,
 * so the board isn't polluted by finished tasks — they move to the Archived
 * folder (reversible; nothing is deleted). GET ?loc=<id>. Gated by MIGRATE_SECRET.
 */
import { NextResponse, type NextRequest } from "next/server";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "~/server/db";
import { tasks, boards } from "~/server/db/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(req: NextRequest): boolean {
  const secret = process.env.MIGRATE_SECRET;
  if (!secret) return false;
  return (
    req.headers.get("authorization") === `Bearer ${secret}` ||
    req.nextUrl.searchParams.get("key") === secret
  );
}

export async function POST(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const loc = req.nextUrl.searchParams.get("loc");
  if (!loc) return NextResponse.json({ error: "missing_loc" }, { status: 400 });

  const out = await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.location_id', ${loc}, true)`);

    const boardRows = await tx
      .select({ id: boards.id, name: boards.name, stages: boards.stages })
      .from(boards)
      .where(eq(boards.locationId, loc));

    const report: Record<string, number> = {};
    let total = 0;
    for (const b of boardRows) {
      const doneIds = b.stages.filter((s) => s.isDone).map((s) => s.id);
      // Fall back to the last stage if the board marks no explicit done stage.
      const ids = doneIds.length
        ? doneIds
        : b.stages.length
          ? [b.stages[b.stages.length - 1]!.id]
          : [];
      if (!ids.length) continue;
      const archived = await tx
        .update(tasks)
        .set({ archivedAt: sql`now()` })
        .where(
          and(
            eq(tasks.locationId, loc),
            eq(tasks.boardId, b.id),
            inArray(tasks.status, ids),
            isNull(tasks.archivedAt),
          ),
        )
        .returning({ id: tasks.id });
      report[b.name] = archived.length;
      total += archived.length;
    }
    return { total, perBoard: report };
  });

  return NextResponse.json({ ok: true, loc, ...out });
}
