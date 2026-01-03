"use server";

import { requireRoles } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import { redirect } from "next/navigation";
import { auditLog } from "@/lib/audit";

export async function updateSettingsAction(formData: FormData) {
  const actor = await requireRoles(["Admin"]);

  const parsePositiveInt = (raw: unknown, fallback: number) => {
    const n = typeof raw === "string" ? Number(raw) : Number(raw);
    if (!Number.isFinite(n)) return fallback;
    const i = Math.floor(n);
    if (i < 1) return 1;
    return i;
  };

  const approvalSlaHours = parsePositiveInt(formData.get("approvalSlaHours"), 24);
  const approvalEscalationHours = parsePositiveInt(formData.get("approvalEscalationHours"), 48);
  const approvalReminderHours = parsePositiveInt(formData.get("approvalReminderHours"), 24);
  const approvalReminderRepeatHours = parsePositiveInt(formData.get("approvalReminderRepeatHours"), 24);
  const approvalMinMargin = String(formData.get("approvalMinMargin") ?? "0");
  const aiKillSwitch = String(formData.get("aiKillSwitch") ?? "") === "on";
  const featureGmailInboxSync = String(formData.get("featureGmailInboxSync") ?? "") === "on";
  const featureRfqClassification = String(formData.get("featureRfqClassification") ?? "") === "on";

  // propagate toggles into process env for runtime use
  process.env.DISABLE_AI = aiKillSwitch ? "1" : "0";
  process.env.FEATURE_GMAIL_INBOX_SYNC = featureGmailInboxSync ? "1" : "0";
  process.env.FEATURE_RFQ_CLASSIFICATION = featureRfqClassification ? "1" : "0";
  (globalThis as any).__aiKillSwitch = aiKillSwitch;
  (globalThis as any).__featureOverrides = {
    ...(globalThis as any).__featureOverrides,
    GMAIL_INBOX_SYNC: featureGmailInboxSync,
    RFQ_CLASSIFICATION: featureRfqClassification,
  };

  await prisma.settings.upsert({
    where: { id: "default" },
    update: {
      companyName: String(formData.get("companyName") ?? "Alrouf LED"),
      companyEmail: String(formData.get("companyEmail") ?? "") || null,
      companyPhone: String(formData.get("companyPhone") ?? "") || null,
      companyAddress: String(formData.get("companyAddress") ?? "") || null,
      vatPercent: String(formData.get("vatPercent") ?? "0"),
      termsTemplate: String(formData.get("termsTemplate") ?? ""),
      approvalDiscount: String(formData.get("approvalDiscount") ?? "0"),
      approvalMinMargin,
      approvalSlaHours,
      approvalEscalationHours,
      approvalReminderHours,
      approvalReminderRepeatHours,
      aiKillSwitch,
      featureGmailInboxSync,
      featureRfqClassification,
      quotationNumberPrefix: String(formData.get("quotationNumberPrefix") ?? "Q"),
      quotationNumberNext: Number(formData.get("quotationNumberNext") ?? 1),
      quotationNumberPadding: Number(formData.get("quotationNumberPadding") ?? 5),
      documentNumberPrefix: String(formData.get("documentNumberPrefix") ?? "DOC"),
      documentNumberNext: Number(formData.get("documentNumberNext") ?? 1),
      documentNumberPadding: Number(formData.get("documentNumberPadding") ?? 5),
    },
    create: {
      id: "default",
      companyName: String(formData.get("companyName") ?? "Alrouf LED"),
      companyEmail: String(formData.get("companyEmail") ?? "") || null,
      companyPhone: String(formData.get("companyPhone") ?? "") || null,
      companyAddress: String(formData.get("companyAddress") ?? "") || null,
      vatPercent: String(formData.get("vatPercent") ?? "0"),
      termsTemplate: String(formData.get("termsTemplate") ?? ""),
      approvalDiscount: String(formData.get("approvalDiscount") ?? "0"),
      approvalMinMargin,
      approvalSlaHours,
      approvalEscalationHours,
      approvalReminderHours,
      approvalReminderRepeatHours,
      aiKillSwitch,
      featureGmailInboxSync,
      featureRfqClassification,
      quotationNumberPrefix: String(formData.get("quotationNumberPrefix") ?? "Q"),
      quotationNumberNext: Number(formData.get("quotationNumberNext") ?? 1),
      quotationNumberPadding: Number(formData.get("quotationNumberPadding") ?? 5),
      documentNumberPrefix: String(formData.get("documentNumberPrefix") ?? "DOC"),
      documentNumberNext: Number(formData.get("documentNumberNext") ?? 1),
      documentNumberPadding: Number(formData.get("documentNumberPadding") ?? 5),
    },
  });

  await auditLog({
    actorUserId: actor.id,
    entityType: "Settings",
    entityId: "default",
    action: "UPDATED",
    metadata: {
      companyName: String(formData.get("companyName") ?? "Alrouf LED"),
      vatPercent: String(formData.get("vatPercent") ?? "0"),
      approvalDiscount: String(formData.get("approvalDiscount") ?? "0"),
      approvalMinMargin,
      aiKillSwitch,
      featureGmailInboxSync,
      featureRfqClassification,
      approvalSlaHours,
      approvalEscalationHours,
      approvalReminderHours,
      approvalReminderRepeatHours,
      quotationNumberPrefix: String(formData.get("quotationNumberPrefix") ?? "Q"),
      quotationNumberNext: Number(formData.get("quotationNumberNext") ?? 1),
      quotationNumberPadding: Number(formData.get("quotationNumberPadding") ?? 5),
      documentNumberPrefix: String(formData.get("documentNumberPrefix") ?? "DOC"),
      documentNumberNext: Number(formData.get("documentNumberNext") ?? 1),
      documentNumberPadding: Number(formData.get("documentNumberPadding") ?? 5),
    },
  });

  redirect("/admin/settings");
}
