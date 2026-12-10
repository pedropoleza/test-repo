/**
 * Daily job: archive done-stage tasks older than the window (default 7 days),
 * so boards stay clean. Auth: Vercel Cron sends `Authorization: Bearer
 * $CRON_SECRET`; also accepts `?key=`. Also accepts `?days=` to override the
 * window for a manual run.
 */
import { NextResponse, type NextRequest } from "next/server";
import {
  autoArchiveCompleted,
  autoArchiveWindowDays,
} from "~/server/auto-archive";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function authorized(req: NextRequest): boolean {
  // CRON_SECRET for Vercel Cron; MIGRATE_SECRET for manual/admin runs.
  const secrets = [process.env.CRON_SECRET, process.env.MIGRATE_SECRET].filter(
    (s): s is string => !!s,
  );
  if (!secrets.length) return false;
  const auth = req.headers.get("authorization");
  const key = req.nextUrl.searchParams.get("key");
  return secrets.some((s) => auth === `Bearer ${s}` || key === s);
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const daysParam = Number(req.nextUrl.searchParams.get("days"));
  const windowDays =
    Number.isFinite(daysParam) && daysParam > 0
      ? daysParam
      : autoArchiveWindowDays();
  const summary = await autoArchiveCompleted(windowDays);
  return NextResponse.json({ ok: true, windowDays, ...summary });
}
