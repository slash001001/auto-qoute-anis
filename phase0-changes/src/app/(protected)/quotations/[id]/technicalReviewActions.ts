"use server";

import { requireRoles } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import { auditLog } from "@/lib/audit";
import { revalidatePath } from "next/cache";

function clean(value: unknown, max = 2000) {
  return String(value ?? "").trim().slice(0, max);
}

export async function completeTechnicalReviewAction(formData: FormData) {
  const user = await requireRoles(["Admin", "Manager"]);
  const quotationId = clean(formData.get("quotationId"), 200);
  if (!quotationId) throw new Error("Missing quotationId.");

  const notes = clean(formData.get("notes"), 2000) || null;

  await prisma.$transaction(async (tx) => {
    const q = await tx.quotation.findUnique({ where: { id: quotationId }, select: { id: true, technicalReviewStatus: true } });
    if (!q) throw new Error("Quotation not found.");

    await tx.quotation.update({
      where: { id: quotationId },
      data: {
        technicalReviewStatus: "COMPLETED",
        technicalReviewedByUserId: user.id,
        technicalReviewedAt: new Date(),
        technicalReviewNotes: notes,
      },
    });

    await auditLog({
      tx,
      actorUserId: user.id,
      entityType: "Quotation",
      entityId: quotationId,
      action: "TECHNICAL_REVIEW_COMPLETED",
      metadata: { fromStatus: q.technicalReviewStatus, notes },
    });
  });

  revalidatePath(`/quotations/${quotationId}`);
}

export async function resetTechnicalReviewAction(formData: FormData) {
  const user = await requireRoles(["Admin", "Manager"]);
  const quotationId = clean(formData.get("quotationId"), 200);
  if (!quotationId) throw new Error("Missing quotationId.");

  await prisma.$transaction(async (tx) => {
    const q = await tx.quotation.findUnique({ where: { id: quotationId }, select: { id: true, technicalReviewStatus: true } });
    if (!q) throw new Error("Quotation not found.");

    await tx.quotation.update({
      where: { id: quotationId },
      data: {
        technicalReviewStatus: "PENDING",
        technicalReviewedByUserId: null,
        technicalReviewedAt: null,
        technicalReviewNotes: null,
      },
    });

    await auditLog({
      tx,
      actorUserId: user.id,
      entityType: "Quotation",
      entityId: quotationId,
      action: "TECHNICAL_REVIEW_RESET",
      metadata: { fromStatus: q.technicalReviewStatus },
    });
  });

  revalidatePath(`/quotations/${quotationId}`);
}
