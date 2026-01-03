import { requireRoles } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import { assertCanAccessQuotation } from "@/lib/auth/scoping";
import { withApiRoute } from "@/lib/observability/apiRoute";
import { canSendQuotation } from "@/lib/services/quotations";

export const dynamic = "force-dynamic";

export const POST = withApiRoute(
  "api.quotations.id.send.POST",
  async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await requireRoles(["Admin", "Sales"]);
  const { id } = await params;

  const quotation = await prisma.quotation.findUnique({ where: { id }, select: { id: true, status: true, technicalReviewStatus: true } });
  if (!quotation) return Response.json({ ok: false, message: "Quotation not found." }, { status: 404 });

  try {
    await assertCanAccessQuotation(id, { id: user.id, roles: user.roles });
  } catch {
    return Response.json({ ok: false, message: "Forbidden." }, { status: 403 });
  }

  const gating = canSendQuotation({ status: quotation.status, technicalReviewStatus: quotation.technicalReviewStatus });
  if (!gating.ok) return Response.json({ ok: false, message: gating.reason }, { status: 400 });

  return Response.json({ ok: false, message: "Use POST /api/quotations/{id}/send-email." }, { status: 400 });
  }
);
