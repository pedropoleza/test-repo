import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { after } from "next/server";
import { createTRPCRouter, locationProcedure } from "../trpc";
import {
  boards,
  tasks,
  taskAssignees,
  taskComments,
  notifications,
  locationSettings,
  TASK_COLORS,
  TASK_PRIORITIES,
  CARD_STYLES,
  DEFAULT_STAGES,
  type Stage,
} from "~/server/db/schema";
import { runContactWriteback } from "~/server/ghl/writeback";
import { locationRequiresOwner } from "~/server/config";
import { ensureCotacaoStage } from "~/server/cotacao-stage";
import { autoArchiveLocation } from "~/server/auto-archive";
import { PROPOSAL_TASK_TYPE } from "~/lib/task-types";
import { waConfiguredFor, sendTaskPdfToConfiguredUser } from "~/server/ghl/pit";
import {
  pushTaskCompletion,
  pushTaskFields,
  resyncGhlTasks,
} from "~/server/ghl/task-sync";
import { sendPushToUser } from "~/server/push";
import { ghlContactUrl, ghlDashboardUrl } from "~/lib/ghl-app";
import {
  mirrorTaskToWorkspace,
  shouldMirror,
} from "~/server/ghl/workspace-mirror";

const statusId = z.string().trim().min(1).max(40);
const colorEnum = z.enum(TASK_COLORS);
const priorityEnum = z.enum(TASK_PRIORITIES);
const cardStyleEnum = z.enum(CARD_STYLES);
const labelsSchema = z.array(z.string().trim().min(1).max(30)).max(10);
const checklistSchema = z
  .array(
    z.object({
      id: z.string().min(1).max(40),
      text: z.string().trim().min(1).max(500),
      done: z.boolean(),
    }),
  )
  .max(50);

type Db = Parameters<Parameters<typeof locationProcedure.query>[0]>[0]["ctx"]["db"];

/**
 * Resolve the target board (id + stages): an explicit id is verified to exist
 * in this location (RLS scopes the read); otherwise the default board is used
 * (lazily created).
 */
async function getBoard(
  db: Db,
  locationId: string,
  boardId?: string,
): Promise<{ id: string; stages: Stage[] }> {
  if (boardId) {
    const [b] = await db
      .select({ id: boards.id, stages: boards.stages })
      .from(boards)
      .where(eq(boards.id, boardId))
      .limit(1);
    if (!b) throw new TRPCError({ code: "NOT_FOUND", message: "board" });
    return b;
  }
  const [b] = await db
    .select({ id: boards.id, stages: boards.stages })
    .from(boards)
    .where(eq(boards.locationId, locationId))
    .orderBy(asc(boards.createdAt))
    .limit(1);
  if (b) return b;
  const [created] = await db
    .insert(boards)
    .values({ locationId, stages: DEFAULT_STAGES })
    .returning({ id: boards.id, stages: boards.stages });
  if (!created) throw new Error("board_create_failed");
  return created;
}

/** Whether a given stage id is a completion stage on the board. */
function stageIsDone(stages: Stage[], id: string): boolean {
  return !!stages.find((s) => s.id === id)?.isDone;
}

/**
 * Insert "assigned" notifications for newly-added users (skips the actor) and
 * schedule a Web Push per recipient (post-response; no-op until VAPID is set),
 * so users are reminded even with the module closed.
 */
async function notifyAssigned(
  db: Db,
  opts: {
    locationId: string;
    actorId: string;
    userIds: string[];
    taskId: string;
    taskTitle: string;
    contactId?: string | null;
  },
) {
  const recipients = [...new Set(opts.userIds)].filter(
    (u) => u && u !== opts.actorId,
  );
  if (!recipients.length) return;
  await db.insert(notifications).values(
    recipients.map((userId) => ({
      locationId: opts.locationId,
      userId,
      type: "assigned",
      taskId: opts.taskId,
      title: "New task assigned to you",
      body: opts.taskTitle,
      actorId: opts.actorId,
    })),
  );
  const url = opts.contactId
    ? ghlContactUrl(opts.locationId, opts.contactId)
    : ghlDashboardUrl(opts.locationId);
  for (const userId of recipients) {
    const { locationId, taskTitle, taskId } = opts;
    after(() =>
      sendPushToUser(locationId, userId, {
        title: "New task assigned to you",
        body: taskTitle,
        url,
        tag: `task-${taskId}`,
      }),
    );
  }
}

/**
 * Renumber a column 0..n-1 (only writes rows whose position changed) in a
 * SINGLE statement. Columns can hold hundreds of tasks; issuing one UPDATE per
 * row made `move` do hundreds of sequential round-trips inside one transaction,
 * which on large boards hit the function timeout and rolled the whole move back
 * (the card appeared to revert). One `UPDATE ... FROM (VALUES ...)` fixes that.
 */
async function renumber(
  db: Db,
  ordered: Array<{ id: string; position: number }>,
) {
  const changed: Array<{ id: string; pos: number }> = [];
  for (let i = 0; i < ordered.length; i++) {
    if (ordered[i]!.position !== i) changed.push({ id: ordered[i]!.id, pos: i });
  }
  if (!changed.length) return;
  const rows = sql.join(
    changed.map((c) => sql`(${c.id}::uuid, ${c.pos}::int)`),
    sql`, `,
  );
  await db.execute(sql`
    update ${tasks} as t
    set position = v.pos
    from (values ${rows}) as v(id, pos)
    where t.id = v.id
  `);
}

export const taskRouter = createTRPCRouter({
  /** Single-task lookup (notification pop-ups resolve contact/note by id). */
  get: locationProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const [task] = await ctx.db
        .select({
          id: tasks.id,
          title: tasks.title,
          note: tasks.note,
          contactId: tasks.contactId,
          boardId: tasks.boardId,
        })
        .from(tasks)
        .where(eq(tasks.id, input.id))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });
      return task;
    }),

  list: locationProcedure
    .input(
      z
        .object({
          boardId: z.string().uuid().optional(),
          status: statusId.optional(),
          assigneeId: z.string().optional(),
          contactId: z.string().optional(),
          includeArchived: z.boolean().optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const filters = [eq(tasks.locationId, ctx.locationId)];
      if (input?.boardId) filters.push(eq(tasks.boardId, input.boardId));
      if (!input?.includeArchived) filters.push(isNull(tasks.archivedAt));
      // When GHL sync is disabled for this location, keep internal tasks fully
      // separate: hide GHL-sourced cards (data is kept; reversible).
      const [setRow] = await ctx.db
        .select({ e: locationSettings.ghlSyncEnabled })
        .from(locationSettings)
        .where(eq(locationSettings.locationId, ctx.locationId))
        .limit(1);
      if (setRow && !setRow.e) filters.push(eq(tasks.source, "native"));
      if (input?.status) filters.push(eq(tasks.status, input.status));
      if (input?.contactId) filters.push(eq(tasks.contactId, input.contactId));

      const rows = await ctx.db
        .select()
        .from(tasks)
        .where(and(...filters))
        .orderBy(asc(tasks.position), asc(tasks.createdAt));

      const ids = rows.map((r) => r.id);
      const assignees = ids.length
        ? await ctx.db
            .select()
            .from(taskAssignees)
            .where(inArray(taskAssignees.taskId, ids))
        : [];
      const byTask = new Map<string, string[]>();
      for (const a of assignees) {
        const list = byTask.get(a.taskId) ?? [];
        list.push(a.userId);
        byTask.set(a.taskId, list);
      }

      let result = rows.map((r) => ({
        ...r,
        assigneeIds: byTask.get(r.id) ?? [],
      }));
      // Assignee is a FILTER, not a visibility boundary (D6).
      if (input?.assigneeId) {
        result = result.filter((t) => t.assigneeIds.includes(input.assigneeId!));
      }
      return result;
    }),

  create: locationProcedure
    .input(
      z.object({
        boardId: z.string().uuid().optional(),
        title: z.string().trim().min(1).max(500),
        note: z.string().max(10_000).nullish(),
        status: statusId.optional(),
        color: colorEnum.default("gray"),
        cardStyle: cardStyleEnum.default("strip"),
        priority: priorityEnum.default("none"),
        labels: labelsSchema.default([]),
        dueDate: z.date().nullish(),
        contactId: z.string().max(100).nullish(),
        assigneeIds: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
        // Transient hint (not persisted): a proposal task is routed to the
        // dedicated "Cotação" stage regardless of the requested status.
        taskType: z.string().trim().max(40).nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Owner (assignee) required on some subaccounts (see server/config).
      if (
        locationRequiresOwner(ctx.locationId) &&
        input.assigneeIds.length === 0
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "owner_required" });
      }
      const board = await getBoard(ctx.db, ctx.locationId, input.boardId);
      // Proposal tasks always land in the dedicated "Cotação" stage (created
      // first on the board if missing). Otherwise use the requested stage, else
      // the first stage.
      let status: string;
      if (input.taskType === PROPOSAL_TASK_TYPE) {
        status = (await ensureCotacaoStage(ctx.db, board)).stageId;
      } else {
        status =
          input.status && board.stages.some((s) => s.id === input.status)
            ? input.status
            : board.stages[0]?.id ?? "todo";
      }
      // Append to the end of the target column.
      const [{ count }] = (await ctx.db
        .select({ count: sql<number>`count(*)::int` })
        .from(tasks)
        .where(and(eq(tasks.boardId, board.id), eq(tasks.status, status)))) as [
        { count: number },
      ];

      const [created] = await ctx.db
        .insert(tasks)
        .values({
          locationId: ctx.locationId, // from session — never client input
          boardId: board.id,
          title: input.title,
          note: input.note ?? null,
          status,
          color: input.color,
          cardStyle: input.cardStyle,
          priority: input.priority,
          labels: input.labels,
          dueDate: input.dueDate ?? null,
          contactId: input.contactId ?? null,
          position: count,
          createdBy: ctx.userId,
        })
        .returning();
      if (!created) throw new Error("task_create_failed");

      if (input.assigneeIds.length) {
        await ctx.db
          .insert(taskAssignees)
          .values(
            input.assigneeIds.map((userId) => ({
              taskId: created.id,
              userId,
              locationId: ctx.locationId,
            })),
          )
          .onConflictDoNothing();
        await notifyAssigned(ctx.db, {
          locationId: ctx.locationId,
          actorId: ctx.userId,
          userIds: input.assigneeIds,
          taskId: created.id,
          taskTitle: created.title,
          contactId: created.contactId,
        });
      }
      // Mirror to the Spark Workspace project (configured locations only).
      if (shouldMirror(ctx.locationId)) {
        const { id } = created;
        const locationId = ctx.locationId;
        after(() => mirrorTaskToWorkspace(locationId, id));
      }
      return created;
    }),

  /**
   * Deliver a task's PDF by WhatsApp to the configured user's own number
   * (Sabrina). The client generates the PDF and sends it here base64-encoded;
   * the server uploads it to GHL and sends it via the sub-account PIT. Only
   * works where WhatsApp delivery is configured for the location.
   */
  sendWhatsappPdf: locationProcedure
    .input(
      z.object({
        pdfBase64: z.string().min(1).max(8_000_000),
        filename: z.string().trim().min(1).max(200).default("cotacao.pdf"),
        message: z.string().max(2000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!waConfiguredFor(ctx.locationId)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "wa_not_configured" });
      }
      const raw = input.pdfBase64.includes(",")
        ? input.pdfBase64.slice(input.pdfBase64.indexOf(",") + 1)
        : input.pdfBase64;
      const bytes = Uint8Array.from(Buffer.from(raw, "base64"));
      if (bytes.length < 100) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "pdf_too_small" });
      }
      const filename = input.filename.toLowerCase().endsWith(".pdf")
        ? input.filename
        : `${input.filename}.pdf`;
      try {
        const messageId = await sendTaskPdfToConfiguredUser({
          locationId: ctx.locationId,
          pdf: bytes,
          filename,
          message: input.message?.trim() || "Cotação em PDF",
        });
        return { ok: true as const, messageId };
      } catch (err) {
        const reason = err instanceof Error ? err.message : "unknown";
        throw new TRPCError({ code: "BAD_REQUEST", message: reason.slice(0, 200) });
      }
    }),

  /**
   * Re-pull live state for GHL-mirrored tasks (fixes stale due dates from a
   * reschedule in GHL — there's no task-updated webhook). The board calls this
   * for its overdue GHL cards so false "overdue" clears automatically.
   */
  resyncGhl: locationProcedure
    .input(z.object({ ids: z.array(z.string().uuid()).min(1).max(40) }))
    .mutation(async ({ ctx, input }) => {
      return resyncGhlTasks(ctx.locationId, input.ids);
    }),

  /**
   * Archive completed tasks that have sat in a done stage longer than the
   * window, so boards don't pile up with finished work. Called by the board on
   * load for the viewer's location (RLS-scoped). Reversible (unarchive).
   */
  autoArchiveOld: locationProcedure.mutation(async ({ ctx }) => {
    return autoArchiveLocation(ctx.db, ctx.locationId);
  }),

  update: locationProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        title: z.string().trim().min(1).max(500).optional(),
        note: z.string().max(10_000).nullable().optional(),
        color: colorEnum.optional(),
        cardStyle: cardStyleEnum.optional(),
        priority: priorityEnum.optional(),
        labels: labelsSchema.optional(),
        checklist: checklistSchema.optional(),
        dueDate: z.date().nullable().optional(),
        contactId: z.string().max(100).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...patch } = input;
      const set: Record<string, unknown> = { updatedAt: sql`now()` };
      if (patch.title !== undefined) set.title = patch.title;
      if (patch.note !== undefined) set.note = patch.note;
      if (patch.color !== undefined) set.color = patch.color;
      if (patch.cardStyle !== undefined) set.cardStyle = patch.cardStyle;
      if (patch.priority !== undefined) set.priority = patch.priority;
      if (patch.labels !== undefined) set.labels = patch.labels;
      if (patch.checklist !== undefined) set.checklist = patch.checklist;
      if (patch.dueDate !== undefined) set.dueDate = patch.dueDate;
      if (patch.contactId !== undefined) set.contactId = patch.contactId;

      const [updated] = await ctx.db
        .update(tasks)
        .set(set)
        .where(eq(tasks.id, id))
        .returning();
      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });

      // Two-way: mirror field edits of a GHL task back to GHL.
      if (
        updated.source === "ghl" &&
        updated.externalId &&
        updated.contactId &&
        (patch.title !== undefined ||
          patch.note !== undefined ||
          patch.dueDate !== undefined)
      ) {
        const uid = updated.id;
        const locationId = ctx.locationId;
        after(() => pushTaskFields(uid, locationId));
      }
      if (shouldMirror(ctx.locationId)) {
        const { id } = updated;
        const locationId = ctx.locationId;
        after(() => mirrorTaskToWorkspace(locationId, id));
      }
      return updated;
    }),

  /**
   * Drag-and-drop persistence: move to (status, index). Idempotent — the same
   * input always converges to the same column ordering. On transition to
   * `done` with a linked contact, enqueue the D7 write-back post-response.
   */
  move: locationProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        status: statusId,
        index: z.number().int().min(0).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, input.id))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });

      const [board] = await ctx.db
        .select({ stages: boards.stages })
        .from(boards)
        .where(eq(boards.id, task.boardId))
        .limit(1);
      const stages = board?.stages ?? [];
      if (stages.length && !stages.some((s) => s.id === input.status)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "unknown_stage" });
      }

      const fromStatus = task.status;
      const toStatus = input.status;

      // Target column, excluding the moved task, in current order.
      const target = await ctx.db
        .select({ id: tasks.id, position: tasks.position })
        .from(tasks)
        .where(
          and(
            eq(tasks.boardId, task.boardId),
            eq(tasks.status, toStatus),
            ne(tasks.id, task.id),
          ),
        )
        .orderBy(asc(tasks.position), asc(tasks.createdAt));

      const idx = Math.min(input.index ?? target.length, target.length);
      target.splice(idx, 0, { id: task.id, position: -1 });
      await ctx.db
        .update(tasks)
        .set({ status: toStatus, updatedAt: sql`now()` })
        .where(eq(tasks.id, task.id));
      await renumber(ctx.db, target);

      // Close the gap in the source column.
      if (fromStatus !== toStatus) {
        const source = await ctx.db
          .select({ id: tasks.id, position: tasks.position })
          .from(tasks)
          .where(
            and(
              eq(tasks.boardId, task.boardId),
              eq(tasks.status, fromStatus),
              ne(tasks.id, task.id),
            ),
          )
          .orderBy(asc(tasks.position), asc(tasks.createdAt));
        await renumber(ctx.db, source);
      }

      // D7: enqueue write-back on the transition into a DONE stage. `after()`
      // runs post-response (never blocks the UI); the job itself is idempotent
      // and re-checks state, so a rolled-back tx or repeat call is harmless.
      if (
        stageIsDone(stages, toStatus) &&
        !stageIsDone(stages, fromStatus) &&
        task.contactId &&
        !task.completedWritebackAt
      ) {
        const { id } = task;
        const locationId = ctx.locationId;
        after(() => runContactWriteback(id, locationId));
      }

      // Two-way: a mirrored GHL task changing done-state pushes back to GHL.
      if (task.source === "ghl" && task.externalId && task.contactId) {
        const toIsDone = stageIsDone(stages, toStatus);
        const fromIsDone = stageIsDone(stages, fromStatus);
        if (toIsDone !== fromIsDone) {
          const id = task.id;
          const locationId = ctx.locationId;
          after(() => pushTaskCompletion(id, locationId, toIsDone));
        }
      }

      if (shouldMirror(ctx.locationId)) {
        const id = task.id;
        const locationId = ctx.locationId;
        after(() => mirrorTaskToWorkspace(locationId, id));
      }
      return { id: task.id, status: toStatus, index: idx };
    }),

  /**
   * Move a task to ANOTHER board (pipeline) and, optionally, a specific stage
   * (column) on that board. Appends to the end of the target column and closes
   * the gap in the source column. The target board is validated to belong to
   * the session's location (RLS scopes the read).
   */
  moveToBoard: locationProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        boardId: z.string().uuid(),
        status: statusId.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, input.id))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });

      const [board] = await ctx.db
        .select({ id: boards.id, stages: boards.stages })
        .from(boards)
        .where(eq(boards.id, input.boardId))
        .limit(1);
      if (!board) throw new TRPCError({ code: "NOT_FOUND", message: "board" });

      const status =
        input.status && board.stages.some((s) => s.id === input.status)
          ? input.status
          : board.stages[0]?.id ?? "todo";

      // No-op if already on that board+stage.
      if (task.boardId === board.id && task.status === status) {
        return { id: task.id, boardId: board.id, status };
      }

      const fromBoardId = task.boardId;
      const fromStatus = task.status;

      // Append to the end of the target column.
      const [{ count }] = (await ctx.db
        .select({ count: sql<number>`count(*)::int` })
        .from(tasks)
        .where(and(eq(tasks.boardId, board.id), eq(tasks.status, status)))) as [
        { count: number },
      ];
      await ctx.db
        .update(tasks)
        .set({
          boardId: board.id,
          status,
          position: count,
          updatedAt: sql`now()`,
        })
        .where(eq(tasks.id, task.id));

      // Close the gap in the source column.
      const source = await ctx.db
        .select({ id: tasks.id, position: tasks.position })
        .from(tasks)
        .where(
          and(
            eq(tasks.boardId, fromBoardId),
            eq(tasks.status, fromStatus),
            ne(tasks.id, task.id),
          ),
        )
        .orderBy(asc(tasks.position), asc(tasks.createdAt));
      await renumber(ctx.db, source);

      if (shouldMirror(ctx.locationId)) {
        const id = task.id;
        const locationId = ctx.locationId;
        after(() => mirrorTaskToWorkspace(locationId, id));
      }
      return { id: task.id, boardId: board.id, status };
    }),

  /** Add/remove assignees (Stage 3). RLS pins everything to the session. */
  assign: locationProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        add: z.array(z.string().min(1).max(100)).default([]),
        remove: z.array(z.string().min(1).max(100)).default([]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const [task] = await ctx.db
        .select({
          id: tasks.id,
          title: tasks.title,
          source: tasks.source,
          externalId: tasks.externalId,
          contactId: tasks.contactId,
        })
        .from(tasks)
        .where(eq(tasks.id, input.id))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });

      if (input.add.length) {
        // Only notify users that were not already assigned.
        const existing = await ctx.db
          .select({ userId: taskAssignees.userId })
          .from(taskAssignees)
          .where(eq(taskAssignees.taskId, input.id));
        const already = new Set(existing.map((e) => e.userId));

        await ctx.db
          .insert(taskAssignees)
          .values(
            input.add.map((userId) => ({
              taskId: input.id,
              userId,
              locationId: ctx.locationId,
            })),
          )
          .onConflictDoNothing();

        await notifyAssigned(ctx.db, {
          locationId: ctx.locationId,
          actorId: ctx.userId,
          userIds: input.add.filter((u) => !already.has(u)),
          taskId: input.id,
          taskTitle: task.title,
          contactId: task.contactId,
        });
      }
      if (input.remove.length) {
        await ctx.db
          .delete(taskAssignees)
          .where(
            and(
              eq(taskAssignees.taskId, input.id),
              inArray(taskAssignees.userId, input.remove),
            ),
          );
      }
      const current = await ctx.db
        .select({ userId: taskAssignees.userId })
        .from(taskAssignees)
        .where(eq(taskAssignees.taskId, input.id));
      // Keep an owner on subaccounts that require one (rolls back the removal).
      if (locationRequiresOwner(ctx.locationId) && current.length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "owner_required" });
      }
      // Two-way: mirror the assignee change back to the GHL task.
      if (task.source === "ghl" && task.externalId && task.contactId) {
        const id = input.id;
        const locationId = ctx.locationId;
        after(() => pushTaskFields(id, locationId));
      }
      return { id: input.id, assigneeIds: current.map((c) => c.userId) };
    }),

  /** Archive (soft delete) / restore. Archived tasks leave the board. */
  setArchived: locationProcedure
    .input(z.object({ id: z.string().uuid(), archived: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const [updated] = await ctx.db
        .update(tasks)
        .set({
          archivedAt: input.archived ? sql`now()` : null,
          updatedAt: sql`now()`,
        })
        .where(eq(tasks.id, input.id))
        .returning({ id: tasks.id, archivedAt: tasks.archivedAt });
      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });
      return updated;
    }),

  /** Hard delete (assignees + comments cascade). */
  delete: locationProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [deleted] = await ctx.db
        .delete(tasks)
        .where(eq(tasks.id, input.id))
        .returning({ id: tasks.id });
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND" });
      return deleted;
    }),

  /** Duplicate a task (fields + assignees; comments stay behind). */
  duplicate: locationProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [src] = await ctx.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, input.id))
        .limit(1);
      if (!src) throw new TRPCError({ code: "NOT_FOUND" });

      const [{ count }] = (await ctx.db
        .select({ count: sql<number>`count(*)::int` })
        .from(tasks)
        .where(and(eq(tasks.boardId, src.boardId), eq(tasks.status, src.status)))) as [
        { count: number },
      ];

      const [copy] = await ctx.db
        .insert(tasks)
        .values({
          locationId: ctx.locationId,
          boardId: src.boardId,
          title: `${src.title} (copy)`,
          note: src.note,
          status: src.status,
          color: src.color,
          cardStyle: src.cardStyle,
          priority: src.priority,
          labels: src.labels,
          // Reset done-state of checklist items on the copy.
          checklist: src.checklist.map((c) => ({ ...c, done: false })),
          dueDate: src.dueDate,
          contactId: src.contactId,
          position: count,
          createdBy: ctx.userId,
        })
        .returning();
      if (!copy) throw new Error("task_duplicate_failed");

      const srcAssignees = await ctx.db
        .select({ userId: taskAssignees.userId })
        .from(taskAssignees)
        .where(eq(taskAssignees.taskId, src.id));
      if (srcAssignees.length) {
        await ctx.db
          .insert(taskAssignees)
          .values(
            srcAssignees.map((a) => ({
              taskId: copy.id,
              userId: a.userId,
              locationId: ctx.locationId,
            })),
          )
          .onConflictDoNothing();
      }
      return copy;
    }),

  /**
   * Bulk actions over selected tasks (kanban multi-select / list view).
   * Everything runs in the same RLS-scoped tx; done-transitions enqueue the
   * D7 write-back per task, same as single move.
   */
  bulkUpdate: locationProcedure
    .input(
      z.object({
        ids: z.array(z.string().uuid()).min(1).max(100),
        status: statusId.optional(),
        priority: priorityEnum.optional(),
        color: colorEnum.optional(),
        archived: z.boolean().optional(),
        addAssigneeIds: z.array(z.string().min(1).max(100)).max(20).optional(),
        removeAssigneeIds: z
          .array(z.string().min(1).max(100))
          .max(20)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(tasks)
        .where(inArray(tasks.id, input.ids));
      if (!rows.length) return { updated: 0 };

      const set: Record<string, unknown> = { updatedAt: sql`now()` };
      if (input.status !== undefined) set.status = input.status;
      if (input.priority !== undefined) set.priority = input.priority;
      if (input.color !== undefined) set.color = input.color;
      if (input.archived !== undefined) {
        set.archivedAt = input.archived ? sql`now()` : null;
      }
      if (Object.keys(set).length > 1) {
        await ctx.db
          .update(tasks)
          .set(set)
          .where(inArray(tasks.id, rows.map((r) => r.id)));
      }

      if (input.addAssigneeIds?.length) {
        await ctx.db
          .insert(taskAssignees)
          .values(
            rows.flatMap((r) =>
              input.addAssigneeIds!.map((userId) => ({
                taskId: r.id,
                userId,
                locationId: ctx.locationId,
              })),
            ),
          )
          .onConflictDoNothing();
        for (const r of rows) {
          await notifyAssigned(ctx.db, {
            locationId: ctx.locationId,
            actorId: ctx.userId,
            userIds: input.addAssigneeIds,
            taskId: r.id,
            taskTitle: r.title,
            contactId: r.contactId,
          });
        }
      }
      if (input.removeAssigneeIds?.length) {
        await ctx.db
          .delete(taskAssignees)
          .where(
            and(
              inArray(taskAssignees.taskId, rows.map((r) => r.id)),
              inArray(taskAssignees.userId, input.removeAssigneeIds),
            ),
          );
      }

      // D7 write-back for tasks that just transitioned into a done stage.
      if (input.status) {
        const boardIds = [...new Set(rows.map((r) => r.boardId))];
        const stageRows = await ctx.db
          .select({ id: boards.id, stages: boards.stages })
          .from(boards)
          .where(inArray(boards.id, boardIds));
        const stagesByBoard = new Map(stageRows.map((b) => [b.id, b.stages]));
        const locationId = ctx.locationId;
        for (const r of rows) {
          const stages = stagesByBoard.get(r.boardId) ?? [];
          if (
            stageIsDone(stages, input.status) &&
            !stageIsDone(stages, r.status) &&
            r.contactId &&
            !r.completedWritebackAt
          ) {
            const id = r.id;
            after(() => runContactWriteback(id, locationId));
          }
        }
      }

      // Mirror each affected task to the Spark Workspace (configured locations
      // only — currently just Daniely Jones's subaccount).
      if (shouldMirror(ctx.locationId)) {
        const locationId = ctx.locationId;
        for (const r of rows) {
          const id = r.id;
          after(() => mirrorTaskToWorkspace(locationId, id));
        }
      }
      return { updated: rows.length };
    }),

  bulkDelete: locationProcedure
    .input(z.object({ ids: z.array(z.string().uuid()).min(1).max(100) }))
    .mutation(async ({ ctx, input }) => {
      const deleted = await ctx.db
        .delete(tasks)
        .where(inArray(tasks.id, input.ids))
        .returning({ id: tasks.id });
      return { deleted: deleted.length };
    }),

  comments: createTRPCRouter({
    list: locationProcedure
      .input(z.object({ taskId: z.string().uuid() }))
      .query(({ ctx, input }) =>
        ctx.db
          .select()
          .from(taskComments)
          .where(eq(taskComments.taskId, input.taskId))
          .orderBy(asc(taskComments.createdAt)),
      ),

    add: locationProcedure
      .input(
        z.object({
          taskId: z.string().uuid(),
          body: z.string().trim().min(1).max(4000),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        // Ensure the task exists in this location (RLS scopes the read).
        const [task] = await ctx.db
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .limit(1);
        if (!task) throw new TRPCError({ code: "NOT_FOUND" });

        const [created] = await ctx.db
          .insert(taskComments)
          .values({
            taskId: input.taskId,
            locationId: ctx.locationId,
            authorId: ctx.userId,
            body: input.body,
          })
          .returning();
        return created!;
      }),

    /** Authors can remove their own comments. */
    remove: locationProcedure
      .input(z.object({ id: z.string().uuid() }))
      .mutation(async ({ ctx, input }) => {
        const [deleted] = await ctx.db
          .delete(taskComments)
          .where(
            and(
              eq(taskComments.id, input.id),
              eq(taskComments.authorId, ctx.userId),
            ),
          )
          .returning({ id: taskComments.id });
        if (!deleted) throw new TRPCError({ code: "NOT_FOUND" });
        return deleted;
      }),
  }),
});
