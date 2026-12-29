import "server-only";
/**
 * Procedure authoring. The explicit draft operations remain available to integrations; the
 * household editor uses `saveProcedure` to save and make each new immutable version current in
 * one transaction.
 *
 * Immutability of a published version is a service-layer invariant (`src/db/schema/procedures.ts`),
 * and this is the service layer. Every write here refuses to touch a version whose status is not
 * `draft`; saving from the household editor writes into a draft or creates a new version before
 * publishing it. Historical occurrence references are never changed.
 */
import { z } from "zod";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { writeTx, type Db } from "@/db/client";
import { newId } from "@/db/ids";
import { asset } from "@/db/schema/assets";
import { attachment } from "@/db/schema/attachments";
import {
  CHECKLIST_VALUE_KINDS,
  PROCEDURE_REFERENCE_KINDS,
  procedure,
  procedureChecklistItem,
  procedureEquipmentNote,
  procedureMaterial,
  procedureReference,
  procedureStep,
  procedureTool,
  procedureVersion,
} from "@/db/schema/procedures";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { writeAuditLog } from "@/domain/occurrence";
import { defineOperation as action, revalidatePath } from "@/server/operations/core";
import { maintenanceContext } from "@/server/queries/maintenance/context";
import { equipmentWithFiledDocuments } from "@/server/queries/assets/fileInstructions";
import {
  domainCall,
  id,
  idempotencyKey,
  optionalNote,
  positiveQtyMilli,
  revalidateMaintenance,
} from "@/server/operations/maintenance/shared";
import { expectedMaterialUnits, prepareMaterials, sameMaterials } from "./authoringMaterials";

const checklistItem = z.object({
  text: z.string().trim().min(1).max(300),
  requiresValue: z.enum(CHECKLIST_VALUE_KINDS).nullish(),
  unit: z.string().trim().max(30).nullish(),
});

const step = z.object({
  title: z.string().trim().min(1).max(200),
  bodyMd: optionalNote.nullish(),
  expectedMinutes: z.number().int().min(1).max(100_000).nullish(),
  isOptional: z.boolean(),
  warning: z.string().trim().max(1000).nullish(),
  checklist: z.array(checklistItem).max(40),
});

const draftContent = z.object({
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(1000).nullish(),
  defaultEffortMinutes: z.number().int().min(1).max(100_000).nullish(),
  prerequisites: optionalNote.nullish(),
  safetyNotes: optionalNote.nullish(),
  steps: z.array(step).max(60),
  /** Checklist items that belong to the whole procedure rather than to one step. */
  looseChecklist: z.array(checklistItem).max(40),
  tools: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        isRequired: z.boolean(),
        notes: z.string().trim().max(300).nullish(),
      }),
    )
    .max(40),
  materials: z
    .array(
      z.object({
        partId: id,
        qtyMilli: positiveQtyMilli,
        isRequired: z.boolean(),
        notes: z.string().trim().max(300).nullish(),
      }),
    )
    .max(40),
  references: z
    .array(
      z.object({
        kind: z.enum(PROCEDURE_REFERENCE_KINDS),
        label: z.string().trim().min(1).max(200),
        url: z.string().trim().max(1000).nullish(),
        manualName: z.string().trim().max(200).nullish(),
        pageFrom: z.number().int().min(1).max(10_000).nullish(),
        pageTo: z.number().int().min(1).max(10_000).nullish(),
        attachmentId: id.nullish(),
      }),
    )
    .max(40),
  equipmentNotes: z
    .array(
      z.object({
        assetId: id.nullish(),
        assetModelName: z.string().trim().max(200).nullish(),
        note: z.string().trim().min(1).max(2000),
      }),
    )
    .max(40),
});

/** `Replace the ventilation filters` → `replace-the-ventilation-filters`, made unique. */
function slugFor(tx: Db, title: string): string {
  const base =
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "procedure";
  const taken = new Set(
    tx
      .select({ slug: procedure.slug })
      .from(procedure)
      .all()
      .map((row) => row.slug),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; i < 200; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${newId().slice(0, 8)}`;
}

function nextVersionNumber(tx: Db, procedureId: string): number {
  const latest = tx
    .select({ version: procedureVersion.version })
    .from(procedureVersion)
    .where(eq(procedureVersion.procedureId, procedureId))
    .orderBy(desc(procedureVersion.version))
    .get();
  return (latest?.version ?? 0) + 1;
}

function draftOf(tx: Db, procedureId: string): typeof procedureVersion.$inferSelect | null {
  return (
    tx
      .select()
      .from(procedureVersion)
      .where(
        and(eq(procedureVersion.procedureId, procedureId), eq(procedureVersion.status, "draft")),
      )
      .get() ?? null
  );
}

/** A retired unit may keep its existing links, but cannot acquire additional ones. */
function checkEquipmentNotes(tx: Db, notes: z.infer<typeof draftContent>["equipmentNotes"], sourceVersionId: string | null) {
  const ids = new Set<string>();
  for (const note of notes) {
    if (note.assetId) ids.add(note.assetId);
    else if (!note.assetModelName) {
      throw new ValidationError("equipment_note_target", "Choose a specific unit or enter a model name.");
    }
  }
  if (!ids.size) return;

  const units = tx.select({ id: asset.id, status: asset.status, replacedBy: asset.replacedByAssetId })
    .from(asset).where(inArray(asset.id, [...ids])).all();
  const unavailable = units.filter(unit => unit.replacedBy !== null ||
    (unit.status !== "installed" && unit.status !== "planned"));
  const previous = sourceVersionId && unavailable.length
    ? tx.select({ id: procedureEquipmentNote.assetId }).from(procedureEquipmentNote)
      .where(eq(procedureEquipmentNote.versionId, sourceVersionId)).all() : [];
  if (units.length !== ids.size || unavailable.some(unit =>
    notes.filter(note => note.assetId === unit.id).length > previous.filter(note => note.id === unit.id).length
  )) {
    throw new ConflictError("procedure_equipment_unavailable", "Choose an available unit or enter a model name.");
  }
}

/** Replace every child row of a draft version with the submitted content. */
function writeDraftChildren(
  tx: Db,
  versionId: string,
  content: z.infer<typeof draftContent>,
  sourceVersionId: string | null,
  expectedUnits: z.infer<typeof expectedMaterialUnits>,
  expectedMaterials: z.infer<typeof draftContent>["materials"] | undefined,
): void {
  // When the draft was just forked, compare with the version the editor actually read.
  const saved = sourceVersionId && (content.materials.length || expectedMaterials)
    ? tx.select().from(procedureMaterial).where(eq(procedureMaterial.versionId, sourceVersionId)).all() : [];
  if (expectedMaterials && !sameMaterials(saved, expectedMaterials)) {
    throw new ConflictError("plan_materials_changed", "The saved supply list changed. Review it before editing again.");
  }
  const materials = prepareMaterials(tx, content.materials, saved, expectedUnits);
  checkEquipmentNotes(tx, content.equipmentNotes, sourceVersionId);

  // Children first: `procedure_checklist_item.step_id` cascades from the step, so deleting steps
  // before checklist items would take step-level items with them and leave the loose ones behind.
  tx.delete(procedureChecklistItem).where(eq(procedureChecklistItem.versionId, versionId)).run();
  tx.delete(procedureStep).where(eq(procedureStep.versionId, versionId)).run();
  tx.delete(procedureTool).where(eq(procedureTool.versionId, versionId)).run();
  tx.delete(procedureMaterial).where(eq(procedureMaterial.versionId, versionId)).run();
  tx.delete(procedureReference).where(eq(procedureReference.versionId, versionId)).run();
  tx.delete(procedureEquipmentNote).where(eq(procedureEquipmentNote.versionId, versionId)).run();

  content.steps.forEach((row, index) => {
    const stepId = newId();
    tx.insert(procedureStep)
      .values({
        id: stepId,
        versionId,
        seq: index,
        title: row.title,
        bodyMd: row.bodyMd ?? null,
        expectedMinutes: row.expectedMinutes ?? null,
        isOptional: row.isOptional,
        warning: row.warning ?? null,
      })
      .run();
    row.checklist.forEach((item, itemIndex) => {
      tx.insert(procedureChecklistItem)
        .values({
          id: newId(),
          versionId,
          stepId,
          seq: itemIndex,
          text: item.text,
          requiresValue: item.requiresValue ?? null,
          unit: item.unit ?? null,
        })
        .run();
    });
  });

  content.looseChecklist.forEach((item, index) => {
    tx.insert(procedureChecklistItem)
      .values({
        id: newId(),
        versionId,
        stepId: null,
        seq: index,
        text: item.text,
        requiresValue: item.requiresValue ?? null,
        unit: item.unit ?? null,
      })
      .run();
  });

  for (const tool of content.tools) {
    tx.insert(procedureTool)
      .values({
        id: newId(),
        versionId,
        name: tool.name,
        isRequired: tool.isRequired,
        notes: tool.notes ?? null,
      })
      .run();
  }

  if (materials.length) tx.insert(procedureMaterial).values(materials.map(line => ({
    id: newId(), versionId, ...line,
  }))).run();

  for (const ref of content.references) {
    if (ref.attachmentId && !tx.select({ id: attachment.id }).from(attachment).where(eq(attachment.id, ref.attachmentId)).get()) {
      throw new ValidationError("reference_file_unavailable", "Choose another saved file or remove the file from this reference.");
    }
    if (ref.pageTo != null && (ref.pageFrom == null || ref.pageTo < ref.pageFrom)) {
      throw new ValidationError("page_range", "Enter a first page and a last page at or after it.");
    }
    tx.insert(procedureReference)
      .values({
        id: newId(),
        versionId,
        kind: ref.kind,
        label: ref.label,
        url: ref.url ?? null,
        manualName: ref.manualName ?? null,
        pageFrom: ref.pageFrom ?? null,
        pageTo: ref.pageTo ?? null,
        attachmentId: ref.attachmentId ?? null,
      })
      .run();
  }

  for (const note of content.equipmentNotes) {
    tx.insert(procedureEquipmentNote)
      .values({
        id: newId(),
        versionId,
        assetId: note.assetId ?? null,
        assetModelName: note.assetModelName || null,
        note: note.note,
      })
      .run();
  }
}

/** Title-only creation opens a draft. Explicitly supplied steps create a usable first version atomically. */
export const createProcedure = action(
  z.object({
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().max(1000).nullish(),
    defaultEffortMinutes: z.number().int().min(1).max(100_000).nullish(),
    writtenSteps: z.array(step.pick({ title: true, bodyMd: true })).min(1).max(60).optional(),
    sourceFile: z.object({ id, page: z.number().int().min(1).max(10_000).nullable() }).optional(),
    sourceAssetId: id.optional(),
    expectedAccountId: id.optional(),
    idempotencyKey: idempotencyKey.optional(),
  }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    const result = domainCall("create_procedure", () =>
      writeTx(handle.db, (tx) => {
        if (input.expectedAccountId && input.expectedAccountId !== session.user.id) {
          throw new ConflictError("procedure_account_changed", "Sign back into the account that started these instructions.");
        }
        if (input.sourceAssetId) {
          const unit = tx.select({ status: asset.status }).from(asset).where(eq(asset.id, input.sourceAssetId)).get();
          if (!unit || (unit.status !== "installed" && unit.status !== "planned")) {
            throw new ConflictError("procedure_equipment_unavailable", "This equipment is no longer available for new instructions.");
          }
        }
        const now = ctx.clock.now();
        const procedureId = newId();
        const versionId = newId();
        tx.insert(procedure)
          .values({
            id: procedureId,
            title: input.title,
            slug: slugFor(tx, input.title),
            sourceAssetId: input.sourceAssetId ?? null,
            summary: input.summary ?? null,
            defaultEffortMinutes: input.defaultEffortMinutes ?? null,
            createdAtMs: now,
            updatedAtMs: now,
            createdBy: ctx.actorUserId,
            updatedBy: ctx.actorUserId,
          })
          .run();
        tx.insert(procedureVersion)
          .values({
            id: versionId,
            procedureId,
            version: 1,
            status: input.writtenSteps ? "published" : "draft",
            publishedAtMs: input.writtenSteps ? now : null,
            publishedBy: input.writtenSteps ? ctx.actorUserId : null,
            createdAtMs: now,
            updatedAtMs: now,
            createdBy: ctx.actorUserId,
            updatedBy: ctx.actorUserId,
          })
          .run();
        if (input.writtenSteps) {
          tx.insert(procedureStep).values(input.writtenSteps.map((step, seq) => ({
            id: newId(), versionId, seq, title: step.title, bodyMd: step.bodyMd ?? null,
          }))).run();
          tx.update(procedure).set({ currentVersionId: versionId }).where(eq(procedure.id, procedureId)).run();
        }
        if (input.sourceFile) {
          const file = tx.select({ caption: attachment.caption, filename: attachment.originalFilename, mime: attachment.mime })
            .from(attachment).where(eq(attachment.id, input.sourceFile.id)).get();
          if (!file) throw new ValidationError("reference_file_unavailable", "This source file is no longer available.");
          if (input.sourceFile.page !== null && file.mime !== "application/pdf") {
            throw new ValidationError("reference_page_unavailable", "Only a PDF can supply a page number.");
          }
          tx.insert(procedureReference).values({
            id: newId(), versionId, kind: "manual", attachmentId: input.sourceFile.id,
            label: (file.caption?.trim() || file.filename).slice(0, 200), pageFrom: input.sourceFile.page,
          }).run();
        }
        writeAuditLog(tx, ctx, {
          entityTable: "procedure",
          entityId: procedureId,
          action: "created",
          summary: `Created procedure "${input.title}" (${input.writtenSteps ? "published" : "draft"} v1)`,
        });
        if (input.writtenSteps) {
          writeAuditLog(tx, ctx, {
            entityTable: "procedure_version", entityId: versionId, action: "published",
            summary: `Published "${input.title}" v1`,
          });
        }
        return { procedureId, versionId };
      }),
    );
    if (input.writtenSteps && input.sourceFile) {
      refreshFileViews(handle.db, [input.sourceFile.id], !input.sourceAssetId);
    }
    if (input.sourceAssetId) revalidatePath(`/equipment/${input.sourceAssetId}`);
    revalidatePath("/procedures");
    revalidateMaintenance();
    return result;
  },
);

/**
 * Save the draft. Creates the draft first when the procedure only has published versions, so
 * "edit" from a published procedure is one click rather than two concepts.
 */
export const saveProcedureDraft = action(
  z.object({
    procedureId: id,
    content: draftContent,
    expectedAccountId: id.optional(),
    expectedMaterialUnits,
    expectedMaterials: draftContent.shape.materials.optional(),
    idempotencyKey: idempotencyKey.optional(),
  }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    const versionId = domainCall("save_draft", () =>
      writeTx(handle.db, (tx) => {
        if (input.expectedAccountId && input.expectedAccountId !== session.user.id) {
          throw new ConflictError("plan_material_account_changed", "Use the account that selected these supplies.");
        }
        const row = tx.select().from(procedure).where(eq(procedure.id, input.procedureId)).get();
        if (!row) throw new NotFoundError("procedure", input.procedureId);
        const now = ctx.clock.now();

        let draft = draftOf(tx, input.procedureId);
        const sourceVersionId = draft?.id ?? row.currentVersionId;
        if (draft === null) {
          const draftId = newId();
          tx.insert(procedureVersion)
            .values({
              id: draftId,
              procedureId: input.procedureId,
              version: nextVersionNumber(tx, input.procedureId),
              status: "draft",
              createdAtMs: now,
              updatedAtMs: now,
              createdBy: ctx.actorUserId,
              updatedBy: ctx.actorUserId,
            })
            .run();
          draft = tx.select().from(procedureVersion).where(eq(procedureVersion.id, draftId)).get()!;
        }

        tx.update(procedure)
          .set({
            title: input.content.title,
            summary: input.content.summary ?? null,
            defaultEffortMinutes: input.content.defaultEffortMinutes ?? null,
            updatedAtMs: now,
            updatedBy: ctx.actorUserId,
          })
          .where(eq(procedure.id, input.procedureId))
          .run();

        tx.update(procedureVersion)
          .set({
            prerequisites: input.content.prerequisites ?? null,
            safetyNotes: input.content.safetyNotes ?? null,
            updatedAtMs: now,
            updatedBy: ctx.actorUserId,
          })
          .where(eq(procedureVersion.id, draft.id))
          .run();

        writeDraftChildren(tx, draft.id, input.content, sourceVersionId, input.expectedMaterialUnits, input.expectedMaterials);
        writeAuditLog(tx, ctx, {
          entityTable: "procedure_version",
          entityId: draft.id,
          action: "updated",
          summary: `Saved draft v${draft.version} of "${input.content.title}"`,
        });
        if (row.sourceAssetId) revalidatePath(`/equipment/${row.sourceAssetId}`);
        return draft.id;
      }),
    );
    revalidateMaintenance();
    return { versionId };
  },
);

/** A publication may add or remove a document's link back to its current instructions. */
function refreshFileViews(db: Db, fileIds: string[], sharedInstructions: boolean) {
  for (const id of fileIds) revalidatePath(`/documents/${id}`);
  if (sharedInstructions) {
    for (const unit of equipmentWithFiledDocuments(db, fileIds)) revalidatePath(`/equipment/${unit.id}`);
  }
}

function refreshReferencedFiles(db: Db, previousVersionId: string | null, versionId: string, sharedInstructions: boolean) {
  const versions = previousVersionId ? [previousVersionId, versionId] : [versionId];
  const files = db.selectDistinct({ id: procedureReference.attachmentId }).from(procedureReference)
    .where(inArray(procedureReference.versionId, versions)).all();
  refreshFileViews(db, files.flatMap(file => file.id ? [file.id] : []), sharedInstructions);
}

/** Save the current procedure as one immutable version and put it in force atomically. */
export const saveProcedure = action(
  z.object({
    procedureId: id,
    expectedVersionId: id,
    content: draftContent,
    expectedAccountId: id.optional(),
    expectedMaterialUnits,
    expectedMaterials: draftContent.shape.materials.optional(),
    idempotencyKey: idempotencyKey.optional(),
  }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    const result = domainCall("save_procedure", () =>
      writeTx(handle.db, (tx) => {
        if (input.expectedAccountId && input.expectedAccountId !== session.user.id) {
          throw new ConflictError("plan_material_account_changed", "Use the account that selected these supplies.");
        }
        const row = tx.select().from(procedure).where(eq(procedure.id, input.procedureId)).get();
        if (!row) throw new NotFoundError("procedure", input.procedureId);
        if (input.content.steps.length === 0) {
          throw new ValidationError("no_steps", "add at least one step before saving");
        }
        const now = ctx.clock.now();
        let version = draftOf(tx, input.procedureId);
        if (
          version === null
            ? row.currentVersionId !== input.expectedVersionId
            : version.id !== input.expectedVersionId
        ) {
          throw new ConflictError(
            "version_changed",
            "this procedure changed after it was opened; reload it before saving again",
          );
        }
        if (version === null) {
          const versionId = newId();
          tx.insert(procedureVersion)
            .values({
              id: versionId,
              procedureId: input.procedureId,
              version: nextVersionNumber(tx, input.procedureId),
              status: "draft",
              createdAtMs: now,
              updatedAtMs: now,
              createdBy: ctx.actorUserId,
              updatedBy: ctx.actorUserId,
            })
            .run();
          version = tx.select().from(procedureVersion).where(eq(procedureVersion.id, versionId)).get()!;
        }

        tx.update(procedure)
          .set({
            title: input.content.title,
            summary: input.content.summary ?? null,
            defaultEffortMinutes: input.content.defaultEffortMinutes ?? null,
            updatedAtMs: now,
            updatedBy: ctx.actorUserId,
          })
          .where(eq(procedure.id, input.procedureId))
          .run();
        tx.update(procedureVersion)
          .set({
            prerequisites: input.content.prerequisites ?? null,
            safetyNotes: input.content.safetyNotes ?? null,
            updatedAtMs: now,
            updatedBy: ctx.actorUserId,
          })
          .where(eq(procedureVersion.id, version.id))
          .run();
        writeDraftChildren(tx, version.id, input.content, input.expectedVersionId, input.expectedMaterialUnits, input.expectedMaterials);

        tx.update(procedureVersion)
          .set({ status: "superseded", updatedAtMs: now, updatedBy: ctx.actorUserId })
          .where(
            and(
              eq(procedureVersion.procedureId, input.procedureId),
              eq(procedureVersion.status, "published"),
              ne(procedureVersion.id, version.id),
            ),
          )
          .run();
        tx.update(procedureVersion)
          .set({
            status: "published",
            publishedAtMs: now,
            publishedBy: ctx.actorUserId,
            changeNote: null,
            updatedAtMs: now,
            updatedBy: ctx.actorUserId,
          })
          .where(eq(procedureVersion.id, version.id))
          .run();
        tx.update(procedure)
          .set({ currentVersionId: version.id, updatedAtMs: now, updatedBy: ctx.actorUserId })
          .where(eq(procedure.id, input.procedureId))
          .run();
        writeAuditLog(tx, ctx, {
          entityTable: "procedure_version",
          entityId: version.id,
          action: "published",
          summary: `Saved "${input.content.title}" v${version.version}`,
        });
        if (row.sourceAssetId) revalidatePath(`/equipment/${row.sourceAssetId}`);
        refreshReferencedFiles(tx, row.currentVersionId, version.id, !row.sourceAssetId);
        return { versionId: version.id, version: version.version };
      }),
    );
    revalidateMaintenance();
    return result;
  },
);

/**
 * Publish the draft: it becomes the version in force and freezes. Existing occurrences keep
 * whichever version they were generated with — publishing never rewrites open work.
 */
export const publishProcedureDraft = action(
  z.object({
    procedureId: id,
    changeNote: z.string().trim().max(1000).nullish(),
    idempotencyKey: idempotencyKey.optional(),
  }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    const result = domainCall("publish", () =>
      writeTx(handle.db, (tx) => {
        const row = tx.select().from(procedure).where(eq(procedure.id, input.procedureId)).get();
        if (!row) throw new NotFoundError("procedure", input.procedureId);
        const draft = draftOf(tx, input.procedureId);
        if (draft === null) {
          throw new ConflictError("no_draft", "there is no draft to publish");
        }
        const steps = tx
          .select({ id: procedureStep.id })
          .from(procedureStep)
          .where(eq(procedureStep.versionId, draft.id))
          .all();
        if (steps.length === 0) {
          throw new ValidationError(
            "no_steps",
            "a published procedure needs at least one step — otherwise a task shows empty instructions",
          );
        }
        const now = ctx.clock.now();

        // Whatever was in force becomes `superseded`; nothing is deleted, so an occurrence that
        // froze it still resolves.
        tx.update(procedureVersion)
          .set({ status: "superseded", updatedAtMs: now, updatedBy: ctx.actorUserId })
          .where(
            and(
              eq(procedureVersion.procedureId, input.procedureId),
              eq(procedureVersion.status, "published"),
              ne(procedureVersion.id, draft.id),
            ),
          )
          .run();

        tx.update(procedureVersion)
          .set({
            status: "published",
            publishedAtMs: now,
            publishedBy: ctx.actorUserId,
            changeNote: input.changeNote ?? null,
            updatedAtMs: now,
            updatedBy: ctx.actorUserId,
          })
          .where(eq(procedureVersion.id, draft.id))
          .run();

        tx.update(procedure)
          .set({ currentVersionId: draft.id, updatedAtMs: now, updatedBy: ctx.actorUserId })
          .where(eq(procedure.id, input.procedureId))
          .run();

        writeAuditLog(tx, ctx, {
          entityTable: "procedure_version",
          entityId: draft.id,
          action: "published",
          summary: `Published "${row.title}" v${draft.version}${input.changeNote ? ` — ${input.changeNote}` : ""}`,
        });
        if (row.sourceAssetId) revalidatePath(`/equipment/${row.sourceAssetId}`);
        refreshReferencedFiles(tx, row.currentVersionId, draft.id, !row.sourceAssetId);
        return { versionId: draft.id, version: draft.version };
      }),
    );
    revalidateMaintenance();
    return result;
  },
);

/**
 * Fork the version in force into a new editable draft, copying every child row. The published
 * version is left exactly as it is — that is what "frozen" means.
 */
export const startProcedureDraft = action(
  z.object({ procedureId: id, idempotencyKey: idempotencyKey.optional() }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    const result = domainCall("start_draft", () =>
      writeTx(handle.db, (tx) => {
        const row = tx.select().from(procedure).where(eq(procedure.id, input.procedureId)).get();
        if (!row) throw new NotFoundError("procedure", input.procedureId);
        const existing = draftOf(tx, input.procedureId);
        if (existing !== null) return { versionId: existing.id, created: false };
        if (row.currentVersionId === null) {
          throw new ConflictError("nothing_to_copy", "this procedure has no published version yet");
        }

        const source = tx
          .select()
          .from(procedureVersion)
          .where(eq(procedureVersion.id, row.currentVersionId))
          .get();
        if (!source) throw new NotFoundError("procedure_version", row.currentVersionId);

        const now = ctx.clock.now();
        const draftId = newId();
        tx.insert(procedureVersion)
          .values({
            id: draftId,
            procedureId: input.procedureId,
            version: nextVersionNumber(tx, input.procedureId),
            status: "draft",
            prerequisites: source.prerequisites,
            safetyNotes: source.safetyNotes,
            createdAtMs: now,
            updatedAtMs: now,
            createdBy: ctx.actorUserId,
            updatedBy: ctx.actorUserId,
          })
          .run();

        copyVersionChildren(tx, source.id, draftId);
        writeAuditLog(tx, ctx, {
          entityTable: "procedure_version",
          entityId: draftId,
          action: "created",
          summary: `Started a draft from "${row.title}" v${source.version}`,
        });
        return { versionId: draftId, created: true };
      }),
    );
    revalidateMaintenance();
    return result;
  },
);

function copyVersionChildren(tx: Db, fromVersionId: string, toVersionId: string): void {
  const stepIdMap = new Map<string, string>();
  for (const row of tx
    .select()
    .from(procedureStep)
    .where(eq(procedureStep.versionId, fromVersionId))
    .orderBy(asc(procedureStep.seq))
    .all()) {
    const newStepId = newId();
    stepIdMap.set(row.id, newStepId);
    tx.insert(procedureStep)
      .values({ ...row, id: newStepId, versionId: toVersionId })
      .run();
  }
  for (const row of tx
    .select()
    .from(procedureChecklistItem)
    .where(eq(procedureChecklistItem.versionId, fromVersionId))
    .orderBy(asc(procedureChecklistItem.seq))
    .all()) {
    tx.insert(procedureChecklistItem)
      .values({
        ...row,
        id: newId(),
        versionId: toVersionId,
        stepId: row.stepId === null ? null : (stepIdMap.get(row.stepId) ?? null),
      })
      .run();
  }
  for (const row of tx
    .select()
    .from(procedureTool)
    .where(eq(procedureTool.versionId, fromVersionId))
    .all()) {
    tx.insert(procedureTool).values({ ...row, id: newId(), versionId: toVersionId }).run();
  }
  for (const row of tx
    .select()
    .from(procedureMaterial)
    .where(eq(procedureMaterial.versionId, fromVersionId))
    .all()) {
    tx.insert(procedureMaterial).values({ ...row, id: newId(), versionId: toVersionId }).run();
  }
  for (const row of tx
    .select()
    .from(procedureReference)
    .where(eq(procedureReference.versionId, fromVersionId))
    .all()) {
    tx.insert(procedureReference).values({ ...row, id: newId(), versionId: toVersionId }).run();
  }
  for (const row of tx
    .select()
    .from(procedureEquipmentNote)
    .where(eq(procedureEquipmentNote.versionId, fromVersionId))
    .all()) {
    tx.insert(procedureEquipmentNote).values({ ...row, id: newId(), versionId: toVersionId }).run();
  }
}

/** Discard the draft, keeping the published version in force. */
export const discardProcedureDraft = action(
  z.object({ procedureId: id, idempotencyKey: idempotencyKey.optional() }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    domainCall("discard_draft", () =>
      writeTx(handle.db, (tx) => {
        const draft = draftOf(tx, input.procedureId);
        if (draft === null) throw new ConflictError("no_draft", "there is no draft to discard");
        if (draft.version === 1) {
          // A v1 draft is the whole procedure; discarding it would leave a procedure with no
          // versions at all, which nothing else in the app expects.
          throw new ConflictError(
            "first_draft",
            "the first draft cannot be discarded — publish it or archive the procedure",
          );
        }
        tx.delete(procedureVersion).where(eq(procedureVersion.id, draft.id)).run();
        writeAuditLog(tx, ctx, {
          entityTable: "procedure_version",
          entityId: draft.id,
          action: "deleted",
          summary: `Discarded draft v${draft.version}`,
        });
      }),
    );
    revalidateMaintenance();
    return { procedureId: input.procedureId };
  },
);
