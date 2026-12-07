/**
 * Gated, read-only diagnostic: recent tasks for a location, to spot sync churn
 * (e.g. updatedAt moving on its own = inbound GHL sync overwriting user edits).
 * Gated by MIGRATE_SECRET. GET ?loc=<id>&limit=30.
 */
import { NextResponse, type NextRequest } from "next/server";
import { and, desc, eq, sql } from "drizzle-orm";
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

export async function GET(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const loc = req.nextUrl.searchParams.get("loc");
  if (!loc) return NextResponse.json({ error: "missing_loc" }, { status: 400 });
  const limit = Math.min(Number(req.nextUrl.searchParams.get("limit")) || 30, 100);

  const out = await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.location_id', ${loc}, true)`);

    const boardRows = await tx
      .select({ id: boards.id, name: boards.name, stages: boards.stages })
      .from(boards)
      .where(eq(boards.locationId, loc));

    const rows = await tx
      .select({
        id: tasks.id,
        title: tasks.title,
        status: tasks.status,
        source: tasks.source,
        externalId: tasks.externalId,
        boardId: tasks.boardId,
        archivedAt: tasks.archivedAt,
        createdAt: tasks.createdAt,
        updatedAt: tasks.updatedAt,
      })
      .from(tasks)
      .where(eq(tasks.locationId, loc))
      .orderBy(desc(tasks.updatedAt))
      .limit(limit);

    const [{ total }] = (await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(tasks)
      .where(eq(tasks.locationId, loc))) as [{ total: number }];

    const [{ ghl }] = (await tx
      .select({ ghl: sql<number>`count(*)::int` })
      .from(tasks)
      .where(and(eq(tasks.locationId, loc), eq(tasks.source, "ghl")))) as [
      { ghl: number },
    ];

    return {
      boards: boardRows.map((b) => ({
        id: b.id,
        name: b.name,
        stages: b.stages.map((s) => `${s.id}:${s.name}${s.isDone ? "*" : ""}`),
      })),
      totals: { total, ghl, native: total - ghl },
      recent: rows.map((r) => ({
        id: r.id,
        title: r.title.slice(0, 50),
        status: r.status,
        source: r.source,
        ext: r.externalId,
        board: r.boardId,
        archived: !!r.archivedAt,
        created: r.createdAt,
        updated: r.updatedAt,
      })),
    };
  });

  return NextResponse.json({ ok: true, loc, ...out });
}
