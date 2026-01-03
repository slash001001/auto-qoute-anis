import { prisma } from "@/lib/db";
import { getEmailProvider, getFromAddress, getSmtpTransport } from "@/lib/email";
import { auditLog } from "@/lib/audit";
import { generateAndStoreQuotationPdf, getQuotationPdfForEmail } from "@/lib/services/documents";
import { resolveUploadPath } from "@/lib/uploads";
import { canSendQuotation } from "@/lib/services/quotations";
import fs from "node:fs/promises";
import { sendGmailMessage } from "@/lib/email/gmail";
import type { Actor } from "@/lib/auth/scoping";
import { assertCanAccessQuotation } from "@/lib/auth/scoping";
import { logger } from "@/lib/observability/logger";
import { captureException } from "@/lib/observability/errors";
import { bumpQuotationSent } from "@/lib/analytics/quotationAnalytics";
import crypto from "node:crypto";

function normalizeEmail(s: string) {
  return s.trim().toLowerCase();
}

function normalizeText(s: string) {
  return s.trim().replace(/\r\n/g, "\n");
}

function safeKey(s: string) {
  // Used for deterministic RFC Message-IDs (only [a-z0-9._-]).
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function rfcMessageIdFromIdempotencyKey(idempotencyKey: string) {
  const messageIdDomain = (process.env.EMAIL_MESSAGE_ID_DOMAIN || "alrouf.local").trim() || "alrouf.local";
  const digest = crypto.createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 24);
  return `<aq.${safeKey(digest)}@${messageIdDomain}>`;
}

export async function reserveQuotationEmailOutbox(args: {
  quotationId: string;
  actor: Actor;
  to?: string;
  cc?: string;
  subject?: string;
  message?: string;
  idempotencyKey: string;
  db?: typeof prisma;
}) {
  const db = args.db ?? prisma;
  await assertCanAccessQuotation(args.quotationId, args.actor);

  const quotation = await db.quotation.findUnique({
    where: { id: args.quotationId },
    include: { customer: true },
  });
  if (!quotation) throw new Error("Quotation not found.");

  const gating = canSendQuotation({ status: quotation.status, technicalReviewStatus: quotation.technicalReviewStatus as any });
  if (!gating.ok) throw new Error(gating.reason ?? "Cannot send quotation.");
  const snap = quotation.totalsSnapshot as any;
  if (snap?.lines && Array.isArray(snap.lines)) {
    const invalid = snap.lines.some((l: any) => Number(l?.lineTotal ?? l?.unitPrice ?? 0) <= 0);
    if (invalid) throw new Error("Cannot send: one or more line totals are zero or negative.");
  }

  const to = (args.to?.trim() || quotation.customer.email?.trim()) ?? "";
  if (!to) throw new Error("Customer email is missing (or provide 'to').");

  const from = getFromAddress();
  const subject = args.subject?.trim() || `Quotation ${quotation.quotationNumber} - ${quotation.customer.name}`;
  const messageText =
    args.message?.trim() ||
    `Dear ${quotation.customer.name},\n\nPlease find attached quotation ${quotation.quotationNumber}.\n\nRegards,\n${from}`;

  const provider = getEmailProvider();
  const providerLabel = provider.toUpperCase();
  const idempotencyKey = args.idempotencyKey.trim();
  if (!idempotencyKey) throw new Error("Missing idempotencyKey.");
  if (idempotencyKey.length > 128) throw new Error("idempotencyKey too long.");

  const rfcMessageId = rfcMessageIdFromIdempotencyKey(idempotencyKey);

  try {
    return await db.quotationEmail.create({
      data: {
        quotationId: quotation.id,
        idempotencyKey,
        to: normalizeEmail(to),
        cc: args.cc?.trim() ? normalizeText(args.cc) : null,
        subject: normalizeText(subject),
        bodyText: normalizeText(messageText),
        status: "QUEUED",
        provider: providerLabel,
        messageId: null,
        threadId: null,
        rfcMessageId,
        error: null,
        actorUserId: args.actor.id,
        deliveredAt: null,
        sendingAt: null,
        sendingBy: null,
      },
    });
  } catch (e: any) {
    // Idempotent create: return existing outbox row for the same idempotency key.
    if (e?.code === "P2002") {
      const existing = await db.quotationEmail.findFirst({
        where: { idempotencyKey },
      });
      if (existing) return existing;
    }
    throw e;
  }
}

export async function deliverQuotationEmailOutbox(args: { quotationEmailId: string; actor: Actor; worker?: string }) {
  const now = new Date();
  const emailRow = await prisma.quotationEmail.findUnique({
    where: { id: args.quotationEmailId },
    include: { quotation: { include: { customer: true } } },
  });
  if (!emailRow) throw new Error("Email outbox row not found.");

  await assertCanAccessQuotation(emailRow.quotationId, args.actor);

  const quotation = emailRow.quotation;
  if (!quotation) throw new Error("Quotation not found.");
  const gating = canSendQuotation({ status: quotation.status, technicalReviewStatus: quotation.technicalReviewStatus as any });
  if (!gating.ok) throw new Error(gating.reason ?? "Cannot send quotation.");

  if (emailRow.status === "SENT") return { messageId: emailRow.messageId ?? null, alreadySent: true };

  const claimed = await prisma.quotationEmail.updateMany({
    where: { id: emailRow.id, status: { in: ["QUEUED", "FAILED"] } },
    data: { status: "SENDING", sendingAt: now, sendingBy: args.worker ?? `user:${args.actor.id}` },
  });
  if (claimed.count === 0) {
    const latest = await prisma.quotationEmail.findUnique({ where: { id: emailRow.id } });
    if (latest?.status === "SENT") return { messageId: latest.messageId ?? null, alreadySent: true };
    throw new Error("Email is already being sent. Please wait.");
  }

  const to = normalizeEmail(emailRow.to);
  if (!to) throw new Error("Customer email is missing (or provide 'to').");

  const existingPdf = await getQuotationPdfForEmail(emailRow.quotationId);
  const pdfDoc =
    existingPdf ??
    (await generateAndStoreQuotationPdf({ quotationId: emailRow.quotationId, actorUserId: args.actor.id }));
  const pdfPath = await resolveUploadPath(pdfDoc.fileKey);
  const pdfBytes = await fs.readFile(pdfPath);

  const from = getFromAddress();
  const subject = emailRow.subject;
  const bodyText =
    (emailRow.bodyText?.trim() ? normalizeText(emailRow.bodyText) : null) ??
    `Dear ${quotation.customer.name},\n\nPlease find attached quotation ${quotation.quotationNumber}.\n\nRegards,\n${from}`;

  const provider = getEmailProvider();
  const attachmentFilename = `Quotation-${quotation.quotationNumber}.pdf`;

  let messageId: string | null = null;
  let threadId: string | null = null;
  const rfcMessageId =
    emailRow.rfcMessageId ||
    (emailRow.idempotencyKey ? rfcMessageIdFromIdempotencyKey(emailRow.idempotencyKey) : null) ||
    rfcMessageIdFromIdempotencyKey(`fallback:${emailRow.id}`);
  let providerLabel: string = provider.toUpperCase();

  try {
    if (provider === "gmail") {
      const res = await sendGmailMessage({
        from,
        to,
        cc: emailRow.cc?.trim() || undefined,
        subject,
        text: bodyText,
        rfcMessageId: rfcMessageId ?? undefined,
        attachmentFilename,
        attachmentBytes: pdfBytes,
        attachmentContentType: "application/pdf",
      });
      messageId = res.messageId;
      threadId = res.threadId;
      providerLabel = "GMAIL";
    } else {
      const transporter = getSmtpTransport();
      const info = await transporter.sendMail({
        from,
        to,
        cc: emailRow.cc?.trim() || undefined,
        subject,
        text: bodyText,
        messageId: rfcMessageId ?? undefined,
        attachments: [{ filename: attachmentFilename, content: pdfBytes, contentType: "application/pdf" }],
      });
      messageId = info.messageId ?? null;
      providerLabel = "SMTP";
    }
  } catch (e: unknown) {
    void captureException(e, { tags: { area: "emailSend", provider: providerLabel } });
    logger.error("email.send.failed", {
      quotationId: emailRow.quotationId,
      provider: providerLabel,
      to,
      error: e instanceof Error ? e.message : String(e),
    });

    await prisma.quotationEmail.update({
      where: { id: emailRow.id },
      data: {
        status: "FAILED",
        provider: providerLabel,
        messageId: null,
        threadId: null,
        rfcMessageId: rfcMessageId || emailRow.rfcMessageId,
        error: e instanceof Error ? e.message : String(e),
        sendingAt: null,
        sendingBy: null,
      },
    });

    await auditLog({
      actorUserId: args.actor.id,
      entityType: "Quotation",
      entityId: emailRow.quotationId,
      action: "EMAIL_FAILED",
      metadata: {
        to,
        cc: emailRow.cc?.trim() || null,
        provider: providerLabel,
        error: e instanceof Error ? e.message : String(e),
        before: { status: "APPROVED" },
        after: { status: "APPROVED" },
      },
    });

    throw e;
  }

  await prisma.$transaction(async (tx) => {
    await tx.quotationEmail.update({
      where: { id: emailRow.id },
      data: {
        status: "SENT",
        provider: providerLabel,
        messageId,
        threadId,
        rfcMessageId: rfcMessageId || emailRow.rfcMessageId,
        error: null,
        deliveredAt: now,
        sendingAt: null,
        sendingBy: null,
      },
    });

    const prevStatus = quotation.status;
    await tx.quotation.update({ where: { id: quotation.id }, data: { status: "SENT" } });
    await tx.quotationStatusHistory.create({
      data: {
        quotationId: quotation.id,
        fromStatus: prevStatus,
        toStatus: "SENT",
        actorUserId: args.actor.id,
        reason: `Email sent to ${to}`,
      },
    });
  });

  await auditLog({
    actorUserId: args.actor.id,
    entityType: "Quotation",
    entityId: quotation.id,
    action: "EMAIL_SENT",
    metadata: {
      to,
      cc: emailRow.cc?.trim() || null,
      messageId,
      threadId,
      rfcMessageId,
      provider: providerLabel,
      documentId: pdfDoc.id,
      before: { status: "APPROVED" },
      after: { status: "SENT" },
    },
  });

  void bumpQuotationSent(quotation.createdByUserId);
  return { messageId };
}

export async function sendQuotationEmail(args: {
  quotationId: string;
  actor: Actor;
  to?: string;
  cc?: string;
  subject?: string;
  message?: string;
  idempotencyKey?: string;
}) {
  const idempotencyKey = args.idempotencyKey?.trim() || crypto.randomUUID();
  const outbox = await reserveQuotationEmailOutbox({
    quotationId: args.quotationId,
    actor: args.actor,
    to: args.to,
    cc: args.cc,
    subject: args.subject,
    message: args.message,
    idempotencyKey,
  });
  const res = await deliverQuotationEmailOutbox({ quotationEmailId: outbox.id, actor: args.actor });
  return { messageId: res.messageId };
}
