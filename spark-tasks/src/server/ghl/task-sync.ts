/**
 * GHL native task <-> Spark Tasks sync.
 *
 *  - Inbound (webhook): TaskCreate / TaskComplete / TaskDelete mirror into the
 *    location's DEFAULT board as a card with source='ghl' (badged in the UI),
 *    idempotent on (location_id, external_id).
 *  - Outbound (user actions only): completing/reopening or editing a mirrored
 *    card pushes back to the GHL task. Outbound runs ONLY from tRPC mutations,
 *    never from the webhook handler, so there is no echo loop (GHL has no
 *    "task updated" webhook, and re-applying identical state is a no-op).
 *
 * All DB work runs in an RLS-scoped transaction (SET LOCAL role +
 * app.location_id), same backstop as the rest of the app.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { after } from "next/server";
import { db } from "~/server/db";
import { sendPushToUser } from "~/server/push";
import {
  boards,
  tasks,
  taskAssignees,
  notifications,
  locationSettings,
  DEFAULT_STAGES,
  type Stage,
} from "~/server/db/schema";
import { completeGhlTask, updateGhlTask, getContactTasks } from "./api";
import { routedBoard } from "./routing";
import { ghlContactUrl, ghlDashboardUrl } from "~/lib/ghl-app";

export type GhlTaskEvent = {
  type: string;
  locationId: string;
  id: string;
  title?: string;
  body?: string;
  dueDate?: string;
  assignedTo?: string;
  contactId?: string;
  dateAdded?: string;
  // Possible recurrence indicators (GHL field name TBD — we check several).
  isRecurring?: boolean;
  recurring?: unknown;
  recurringTask?: unknown;
  rrule?: string;
  repeat?: unknown;
  repeatInterval?: unknown;
};

/** GHL sends the description as HTML — flatten to plain text. */
function htmlToText(html?: string | null): string | null {
  if (html == null) return null;
  let s = String(html)
    // block/line boundaries -> newlines
    .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, "\n")
    // strip all remaining tags
    .replace(/<[^>]+>/g, "")
    // decode the common entities
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s.length ? s : null;
}

/** Best-effort recurrence detection across possible payload shapes. */
function isRecurring(evt: GhlTaskEvent): boolean {
  return !!(
    evt.isRecurring ||
    evt.recurring ||
    evt.recurringTask ||
    evt.rrule ||
    evt.repeat ||
    evt.repeatInterval
  );
}

const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [1_000, 4_000, 10_000];

function parseDue(s?: string): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

async function scoped<T>(locationId: string, fn: (tx: typeof db) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.location_id', ${locationId}, true)`,
    );
    return fn(tx as unknown as typeof db);
  });
}

function openStageId(stages: Stage[]): string {
  return stages[0]?.id ?? "todo";
}
function doneStageId(stages: Stage[]): string {
  return (stages.find((s) => s.isDone) ?? stages[stages.length - 1])?.id ?? "done";
}

/** Resolve (or lazily create) the location's default board. */
async function defaultBoard(tx: typeof db, locationId: string) {
  const [b] = await tx
    .select({ id: boards.id, stages: boards.stages })
    .from(boards)
    .where(eq(boards.locationId, locationId))
    .orderBy(boards.createdAt)
    .limit(1);
  if (b) return b;
  const [created] = await tx
    .insert(boards)
    .values({ locationId, stages: DEFAULT_STAGES })
    .returning({ id: boards.id, stages: boards.stages });
  return created!;
}

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

export async function ingestTaskEvent(evt: GhlTaskEvent): Promise<void> {
  if (!evt.locationId || !evt.id) return;
  const kind = evt.type;

  await scoped(evt.locationId, async (tx) => {
    // Respect the per-location toggle: if GHL sync is off, do nothing — GHL
    // tasks stay entirely out of the app.
    const [setRow] = await tx
      .select({ e: locationSettings.ghlSyncEnabled })
      .from(locationSettings)
      .where(eq(locationSettings.locationId, evt.locationId))
      .limit(1);
    if (setRow && !setRow.e) return;

    const [existing] = await tx
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.locationId, evt.locationId),
          eq(tasks.externalId, evt.id),
        ),
      )
      .limit(1);

    if (kind === "TaskDelete") {
      if (existing) {
        await tx
          .update(tasks)
          .set({ archivedAt: sql`now()`, updatedAt: sql`now()` })
          .where(eq(tasks.id, existing.id));
      }
      return;
    }

    const board =
      (await routedBoard(tx, evt.locationId, evt.assignedTo)) ??
      (await defaultBoard(tx, evt.locationId));
    const stages = board.stages;

    if (!existing) {
      // New mirror card.
      const status =
        kind === "TaskComplete" ? doneStageId(stages) : openStageId(stages);
      const [{ count }] = (await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(tasks)
        .where(and(eq(tasks.boardId, board.id), eq(tasks.status, status)))) as [
        { count: number },
      ];
      const [created] = await tx
        .insert(tasks)
        .values({
          locationId: evt.locationId,
          boardId: board.id,
          title: evt.title?.trim() || "(untitled task)",
          note: htmlToText(evt.body),
          status,
          color: "blue",
          dueDate: parseDue(evt.dueDate),
          contactId: evt.contactId ?? null,
          position: count,
          createdBy: evt.assignedTo || "ghl",
          source: "ghl",
          externalId: evt.id,
          recurring: isRecurring(evt),
        })
        .onConflictDoNothing()
        .returning({ id: tasks.id });
      if (created && evt.assignedTo) {
        await tx
          .insert(taskAssignees)
          .values({
            taskId: created.id,
            userId: evt.assignedTo,
            locationId: evt.locationId,
          })
          .onConflictDoNothing();
        await tx.insert(notifications).values({
          locationId: evt.locationId,
          userId: evt.assignedTo,
          type: "assigned",
          taskId: created.id,
          title: "New task assigned to you",
          body: evt.title ?? null,
          actorId: null,
        });
        // Desktop alert even with the module closed (no-op until VAPID set).
        const url = evt.contactId
          ? ghlContactUrl(evt.locationId, evt.contactId)
          : ghlDashboardUrl(evt.locationId);
        const { locationId } = evt;
        const userId = evt.assignedTo;
        const title = evt.title ?? "Task";
        after(() =>
          sendPushToUser(locationId, userId, {
            title: "New task assigned to you",
            body: title,
            url,
            tag: `task-${created.id}`,
          }),
        );
      }
      return;
    }

    // Existing mirror — update mapped fields; completion moves the stage.
    const set: Record<string, unknown> = {
      title: evt.title?.trim() || existing.title,
      note: htmlToText(evt.body) ?? existing.note,
      dueDate: parseDue(evt.dueDate) ?? existing.dueDate,
      contactId: evt.contactId ?? existing.contactId,
      recurring: isRecurring(evt) || existing.recurring,
      updatedAt: sql`now()`,
    };
    if (kind === "TaskComplete") set.status = doneStageId(stages);
    await tx.update(tasks).set(set).where(eq(tasks.id, existing.id));

    if (evt.assignedTo) {
      await tx
        .insert(taskAssignees)
        .values({
          taskId: existing.id,
          userId: evt.assignedTo,
          locationId: evt.locationId,
        })
        .onConflictDoNothing();
    }
  });
}

// ---------------------------------------------------------------------------
// Outbound (called from tRPC mutations via after())
// ---------------------------------------------------------------------------

async function withRetry(label: string, fn: () => Promise<void>) {
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    try {
      await fn();
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "unknown";
      console.warn(`[task-sync] ${label} attempt ${i + 1} failed: ${msg}`);
      if (i < MAX_ATTEMPTS - 1) await new Promise((r) => setTimeout(r, BACKOFF_MS[i]));
    }
  }
  console.error(`[task-sync] ${label} exhausted retries`);
}

/** Push completion/reopen of a mirrored card back to its GHL task. */
export async function pushTaskCompletion(
  taskId: string,
  locationId: string,
  completed: boolean,
) {
  const task = await scoped(locationId, (tx) =>
    tx
      .select({
        externalId: tasks.externalId,
        contactId: tasks.contactId,
        source: tasks.source,
      })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1)
      .then((r) => r[0] ?? null),
  );
  if (!task || task.source !== "ghl" || !task.externalId || !task.contactId) return;
  await withRetry(`complete ${taskId}`, () =>
    completeGhlTask(locationId, task.contactId!, task.externalId!, completed),
  );
}

/** Push field/assignee edits of a mirrored card back to its GHL task. */
export async function pushTaskFields(taskId: string, locationId: string) {
  const data = await scoped(locationId, async (tx) => {
    const [t] = await tx
      .select({
        externalId: tasks.externalId,
        contactId: tasks.contactId,
        source: tasks.source,
        title: tasks.title,
        note: tasks.note,
        dueDate: tasks.dueDate,
      })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    if (!t) return null;
    const [a] = await tx
      .select({ userId: taskAssignees.userId })
      .from(taskAssignees)
      .where(eq(taskAssignees.taskId, taskId))
      .limit(1);
    return { ...t, assignedTo: a?.userId ?? null };
  });
  if (!data || data.source !== "ghl" || !data.externalId || !data.contactId) return;
  await withRetry(`update ${taskId}`, () =>
    updateGhlTask(locationId, data.contactId!, data.externalId!, {
      title: data.title,
      body: data.note,
      dueDate: data.dueDate ? data.dueDate.toISOString() : null,
      assignedTo: data.assignedTo,
    }),
  );
}

// ---------------------------------------------------------------------------
// On-demand re-sync (fixes stale mirrors — GHL has no task-updated webhook)
// ---------------------------------------------------------------------------

/**
 * Re-pull the live state of GHL-mirrored tasks and fix drift: a reschedule in
 * GHL isn't pushed to us (no task-updated webhook), so a mirror can show a stale
 * (overdue) due date while the real task was moved forward. We read each task's
 * contact tasks from GHL and update dueDate / title / note, mark completion, or
 * archive a mirror whose GHL task no longer exists. Grouped by contact to make
 * one GHL call per contact. Bounded by the caller.
 */
export async function resyncGhlTasks(
  locationId: string,
  taskIds: string[],
): Promise<{ updated: number; archived: number }> {
  if (!taskIds.length) return { updated: 0, archived: 0 };
  return scoped(locationId, async (tx) => {
    const rows = await tx
      .select({
        id: tasks.id,
        externalId: tasks.externalId,
        contactId: tasks.contactId,
        source: tasks.source,
        boardId: tasks.boardId,
        status: tasks.status,
        title: tasks.title,
        dueDate: tasks.dueDate,
      })
      .from(tasks)
      .where(and(eq(tasks.locationId, locationId), inArray(tasks.id, taskIds)));

    const ghlRows = rows.filter(
      (r) => r.source === "ghl" && r.contactId && r.externalId,
    );
    const byContact = new Map<string, typeof ghlRows>();
    for (const r of ghlRows) {
      const list = byContact.get(r.contactId!) ?? [];
      list.push(r);
      byContact.set(r.contactId!, list);
    }

    const stagesCache = new Map<string, Stage[]>();
    async function doneIdFor(boardId: string): Promise<string> {
      let stages = stagesCache.get(boardId);
      if (!stages) {
        const [b] = await tx
          .select({ stages: boards.stages })
          .from(boards)
          .where(eq(boards.id, boardId))
          .limit(1);
        stages = b?.stages ?? [];
        stagesCache.set(boardId, stages);
      }
      return doneStageId(stages);
    }

    // Fetch every contact's tasks in parallel (reschedules are rare, so this
    // runs seldom; parallel keeps one slow board from serializing dozens of
    // GHL round-trips inside the transaction).
    const fetched = await Promise.all(
      [...byContact.keys()].map(async (cid) => {
        try {
          return [cid, await getContactTasks(locationId, cid)] as const;
        } catch {
          return [cid, null] as const;
        }
      }),
    );
    const ghlByContact = new Map(fetched);

    let updated = 0;
    let archived = 0;
    for (const [contactId, list] of byContact) {
      const ghlTasks = ghlByContact.get(contactId);
      if (!ghlTasks) continue; // leave these as-is on a GHL read failure
      const map = new Map(ghlTasks.map((t) => [t.id, t]));
      for (const r of list) {
        const gt = map.get(r.externalId!);
        if (!gt) {
          // Task no longer exists in GHL — archive the mirror.
          await tx
            .update(tasks)
            .set({ archivedAt: sql`now()`, updatedAt: sql`now()` })
            .where(eq(tasks.id, r.id));
          archived++;
          continue;
        }
        const set: Record<string, unknown> = {};
        const due = parseDue(gt.dueDate);
        const curMs = r.dueDate ? r.dueDate.getTime() : null;
        const newMs = due ? due.getTime() : null;
        if (newMs !== curMs) set.dueDate = due;
        const title = gt.title?.trim();
        if (title && title !== r.title) set.title = title;
        const note = htmlToText(gt.body);
        if (note != null) set.note = note;
        if (gt.completed) {
          const doneId = await doneIdFor(r.boardId);
          if (r.status !== doneId) set.status = doneId;
        }
        if (Object.keys(set).length) {
          set.updatedAt = sql`now()`;
          await tx.update(tasks).set(set).where(eq(tasks.id, r.id));
          updated++;
        }
      }
    }
    return { updated, archived };
  });
}
