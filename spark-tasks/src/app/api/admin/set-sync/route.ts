/**
 * Gated: turn GHL task sync on/off for a location (same as the Settings toggle).
 * Off stops auto-creating/mirroring GHL tasks AND hides existing GHL cards from
 * the board. GET ?loc=<id>&enabled=false. Gated by MIGRATE_SECRET.
 */
import { NextResponse, type NextRequest } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "~/server/db";
import { locationSettings } from "~/server/db/schema";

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
  const enabled = req.nextUrl.searchParams.get("enabled") !== "false";

  // RLS-scoped (location_settings is location-scoped), same as the tRPC toggle.
  await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.location_id', ${loc}, true)`);
    await tx
      .insert(locationSettings)
      .values({ locationId: loc, ghlSyncEnabled: enabled })
      .onConflictDoUpdate({
        target: locationSettings.locationId,
        set: { ghlSyncEnabled: enabled, updatedAt: sql`now()` },
      });
  });

  return NextResponse.json({ ok: true, loc, ghlSyncEnabled: enabled });
}
