import { requireRoles } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import { reserveQuotationEmailOutbox, sendQuotationEmail } from "@/lib/services/emailSend";
import { canSendQuotation } from "@/lib/services/quotations";
import { assertCanAccessQuotation } from "@/lib/auth/scoping";
import { withApiRoute } from "@/lib/observability/apiRoute";
import { enqueueJob } from "@/lib/jobs/queue";
import crypto from "node:crypto";

export const dynamic = "force-dynamic";

export const POST = withApiRoute(
  "api.quotations.id.sendEmail.POST",
  async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await requireRoles(["Admin", "Sales"]);
  const { id } = await params;
  const body = await req.json().catch(() => ({}));

  const quotation = await prisma.quotation.findUnique({ where: { id }, select: { id: true, status: true, technicalReviewStatus: true } });
  if (!quotation) return Response.json({ ok: false, message: "Quotation not found." }, { status: 404 });

  try {
    await assertCanAccessQuotation(id, { id: user.id, roles: user.roles });
  } catch {
    return Response.json({ ok: false, message: "Forbidden." }, { status: 403 });
  }

  try {
    const gating = canSendQuotation({ status: quotation.status, technicalReviewStatus: quotation.technicalReviewStatus });
    if (!gating.ok) return Response.json({ ok: false, message: gating.reason }, { status: 400 });

    const url = new URL(req.url);
    const asyncMode = url.searchParams.get("async") === "1";

    const headerKey = req.headers.get("x-idempotency-key")?.trim() || "";
    const idempotencyKey = headerKey || crypto.randomUUID();

    const payload = {
      quotationId: id,
      actor: { id: user.id, roles: user.roles },
      to: typeof body?.to === "string" ? body.to : undefined,
      cc: typeof body?.cc === "string" ? body.cc : undefined,
      subject: typeof body?.subject === "string" ? body.subject : undefined,
      message: typeof body?.message === "string" ? body.message : undefined,
    };

    if (asyncMode) {
      const { outbox, job } = await prisma.$transaction(async (tx) => {
        const outbox = await reserveQuotationEmailOutbox({ ...payload, idempotencyKey, db: tx as any });
        const job = await enqueueJob(
          {
            type: "QUOTATION_EMAIL_SEND",
            payload: { quotationEmailId: outbox.id, actor: payload.actor },
            idempotencyKey: `quotationEmail:${outbox.id}`,
            createdByUserId: user.id,
          },
          tx as any
        );
        return { outbox, job };
      });
      return Response.json({ ok: true, queued: true, jobId: job.id, quotationEmailId: outbox.id, idempotencyKey });
    }

    const res = await sendQuotationEmail({ ...payload, idempotencyKey });
    return Response.json({ ok: true, queued: false, messageId: res.messageId, idempotencyKey });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Send failed.";
    return Response.json({ ok: false, message }, { status: 400 });
  }
  },
  { rateLimit: { limit: 10, windowMs: 60_000 } }
);
