import Link from "next/link";
import { requireRoles, userHasRole } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import ApprovalActions from "./ApprovalActions";
import SendEmailActions from "./SendEmailActions";
import PdfActions from "./PdfActions";
import { quotationWhereForActor } from "@/lib/auth/scoping";
import { completeTechnicalReviewAction, resetTechnicalReviewAction } from "./technicalReviewActions";

export const dynamic = "force-dynamic";

export default async function QuotationDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireRoles(["Admin", "Sales", "Manager", "Viewer"]);
  const { id } = await params;
  const scope = await quotationWhereForActor({ id: user.id, roles: user.roles });

  const quotation = await prisma.quotation.findFirst({
    where: { id, ...scope },
    include: {
      customer: true,
      lineItems: { orderBy: { sortOrder: "asc" } },
      statusHistory: { orderBy: { createdAt: "desc" }, take: 10, include: { actor: true } },
      documents: { where: { type: "QUOTATION_PDF" }, orderBy: { createdAt: "desc" }, take: 1 },
      emails: { orderBy: { sentAt: "desc" }, take: 5, include: { actor: true } },
      inboundEmails: { orderBy: { receivedAt: "desc" }, take: 10 },
      technicalReviewer: { select: { id: true, email: true, name: true } },
    },
  });

  if (!quotation) {
    return (
      <div className="space-y-3">
        <h1 className="text-2xl font-semibold">Quotation not found</h1>
        <Link className="text-sm underline" href="/">
          Back
        </Link>
      </div>
    );
  }

  const canApprove = userHasRole(user, ["Admin", "Manager"]);
  const canGeneratePdf = userHasRole(user, ["Admin", "Sales", "Manager"]);
  const canSend = userHasRole(user, ["Admin", "Sales"]);
  const latestPdf = quotation.documents[0] ?? null;
  const approval = (quotation.totalsSnapshot as any)?.approval ?? null;
  const approvalMargin = approval?.marginUnknown ? "UNKNOWN" : typeof approval?.marginPercent === "number" ? `${approval.marginPercent.toFixed(2)}%` : "—";
  const approvalStatus = approval?.needsApproval ? "Requires approval" : "Meets auto-approve policy";
  const sendBlockedReason =
    quotation.status !== "APPROVED"
      ? "Cannot send: quotation is not approved."
      : quotation.technicalReviewStatus !== "COMPLETED"
        ? "Cannot send: technical review is not completed."
        : null;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold">{quotation.quotationNumber}</h1>
          <p className="text-sm text-slate-600">
            Status: {quotation.status} • Segment: {quotation.segment} • Customer: {quotation.customer.name}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {quotation.status === "DRAFT" ? (
            <Link className="btn-secondary" href={`/quotations/${quotation.id}/edit`}>
              Edit draft
            </Link>
          ) : null}
          <Link className="btn-secondary" href="/quotations/new">
            New quotation
          </Link>
        </div>
      </div>

      {quotation.status === "PENDING_APPROVAL" ? (
        canApprove ? (
          <ApprovalActions quotationId={quotation.id} />
        ) : (
          <div className="card p-4 text-sm text-slate-700">
            This quotation is pending approval.
          </div>
        )
      ) : null}

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Technical review</h2>
        <div className="text-sm text-slate-700 space-y-1">
          <div>Status: {quotation.technicalReviewStatus}</div>
          {quotation.technicalReviewedAt ? (
            <div>
              Reviewed at {new Date(quotation.technicalReviewedAt).toLocaleString()}{" "}
              {quotation.technicalReviewer ? `by ${quotation.technicalReviewer.email ?? quotation.technicalReviewer.name ?? ""}` : ""}
            </div>
          ) : (
            <div className="text-amber-700">Not reviewed yet.</div>
          )}
          {quotation.technicalReviewNotes ? <div className="text-slate-700">Notes: {quotation.technicalReviewNotes}</div> : null}
        </div>
        {canApprove ? (
          <div className="space-y-2">
            <form action={completeTechnicalReviewAction} className="space-y-2">
              <input type="hidden" name="quotationId" value={quotation.id} />
              <label className="space-y-1 text-sm">
                <div className="text-slate-700">Review notes (optional)</div>
                <textarea name="notes" defaultValue={quotation.technicalReviewNotes ?? ""} className="w-full rounded-md border px-3 py-2 text-sm" rows={3} />
              </label>
              <button className="btn-primary" type="submit">
                Mark review complete
              </button>
            </form>
            {quotation.technicalReviewStatus === "COMPLETED" ? (
              <form action={resetTechnicalReviewAction} className="inline-flex">
                <input type="hidden" name="quotationId" value={quotation.id} />
                <button className="btn-secondary" type="submit">
                  Mark as needs review
                </button>
              </form>
            ) : null}
            {quotation.technicalReviewStatus !== "COMPLETED" ? (
              <div className="text-xs text-amber-700">Sending is blocked until technical review is completed.</div>
            ) : null}
          </div>
        ) : (
          <div className="text-xs text-slate-600">Only Admin/Manager can update technical review status.</div>
        )}
      </section>

      <section className="card p-4 space-y-2">
        <h2 className="text-sm font-semibold">Approval rationale</h2>
        {approval ? (
          <div className="text-sm text-slate-700 space-y-1">
            <div>Status: {approvalStatus}</div>
            <div>Discount: {approval.discountPercent?.toFixed?.(2) ?? "—"}% (max line {approval.maxLineDiscountPercent?.toFixed?.(2) ?? "—"}%)</div>
            <div>
              Margin: {approvalMargin} • Thresholds: discount {approval.thresholds?.discount ?? "—"}% / margin {approval.thresholds?.margin ?? "—"}%
            </div>
            {approval.reasons?.length ? <div>Reasons: {approval.reasons.join(" • ")}</div> : null}
          </div>
        ) : (
          <div className="text-sm text-slate-600">No approval rationale captured.</div>
        )}
      </section>

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Pricing rationale</h2>
        <div className="text-xs text-slate-600">Snapshot of computed pricing lines (subtotal, discount, total) for transparency.</div>
        {Array.isArray((quotation.totalsSnapshot as any)?.lines) ? (
          <div className="overflow-hidden rounded-lg border border-slate-200">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-600">
                <tr>
                  <th className="px-3 py-2">Line</th>
                  <th className="px-3 py-2">Subtotal</th>
                  <th className="px-3 py-2">Discount</th>
                  <th className="px-3 py-2">Total</th>
                </tr>
              </thead>
              <tbody>
                {(quotation.totalsSnapshot as any).lines.map((l: any, idx: number) => (
                  <tr key={idx} className="border-b last:border-0">
                    <td className="px-3 py-2 text-xs text-slate-600">#{idx + 1}</td>
                    <td className="px-3 py-2 text-xs">{l.lineSubtotal ?? "—"}</td>
                    <td className="px-3 py-2 text-xs text-amber-700">{l.lineDiscount ?? "—"}</td>
                    <td className="px-3 py-2 text-xs font-medium">{l.lineTotal ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="text-sm text-slate-600">Pricing snapshot not available.</div>
        )}
      </section>

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Documents</h2>
        <div className="text-xs text-slate-600">
          Quotation revision: {quotation.revision} • Pricing snapshot rev: {quotation.pricingSnapshotRevision}
          {latestPdf?.documentNumber ? ` • Latest doc: ${latestPdf.documentNumber}` : ""}
          {typeof latestPdf?.quotationRevision === "number" ? ` (rev ${latestPdf.quotationRevision}${latestPdf.watermarked ? ", watermarked" : ""})` : ""}
        </div>
        {canGeneratePdf ? (
          <PdfActions quotationId={quotation.id} hasPdf={Boolean(latestPdf)} />
        ) : latestPdf ? (
          <a className="btn-primary" href={`/api/quotations/${quotation.id}/pdf`} target="_blank" rel="noreferrer">
            Open PDF
          </a>
        ) : (
          <span className="text-sm text-slate-600">No PDF generated yet.</span>
        )}
      </section>

      {canSend ? <SendEmailActions quotationId={quotation.id} defaultTo={quotation.customer.email ?? ""} sendBlockedReason={sendBlockedReason} /> : null}

      {quotation.emails.length ? (
        <section className="card p-4">
          <h2 className="text-sm font-semibold">Email history</h2>
          <div className="mt-3 overflow-hidden rounded-lg border border-slate-200">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-600">
                <tr>
                  <th className="px-3 py-2">When</th>
                  <th className="px-3 py-2">To</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">By</th>
                </tr>
              </thead>
              <tbody>
                {quotation.emails.map((e) => (
                  <tr key={e.id} className="border-b last:border-0">
                    <td className="px-3 py-2">{new Date(e.sentAt).toLocaleString()}</td>
                    <td className="px-3 py-2">{e.to}</td>
                    <td className="px-3 py-2">{e.status}</td>
                    <td className="px-3 py-2">{e.actor.email}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <section id="replies" className="card p-4">
        <h2 className="text-sm font-semibold">Replies</h2>
        <div className="mt-2 text-xs text-slate-600">Inbound email replies linked to this quotation.</div>
        {quotation.inboundEmails.length ? (
          <div className="mt-3 space-y-3">
            {quotation.inboundEmails.map((m) => (
              <div key={m.id} className="rounded-lg border border-slate-200 bg-white p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs text-slate-600">
                    <span className="font-semibold text-slate-700">{m.from}</span> • {new Date(m.receivedAt).toLocaleString()}
                  </div>
                  <div className="text-xs text-slate-500">{m.provider}</div>
                </div>
                <div className="mt-1 text-sm font-medium">{m.subject}</div>
                <pre className="mt-2 whitespace-pre-wrap rounded-md bg-slate-50 p-2 text-xs text-slate-800">
                  {(m.textBody || m.snippet || "—").trim()}
                </pre>
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-3 text-sm text-slate-600">No linked email replies yet.</div>
        )}
      </section>

      <section className="card p-4">
        <h2 className="text-sm font-semibold">Line items</h2>
        <div className="mt-3 overflow-hidden rounded-lg border border-slate-200">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-600">
              <tr>
                <th className="px-3 py-2">SKU</th>
                <th className="px-3 py-2">Variant</th>
                <th className="px-3 py-2">Qty</th>
                <th className="px-3 py-2">Unit price</th>
              </tr>
            </thead>
            <tbody>
              {quotation.lineItems.map((li) => (
                <tr key={li.id} className="border-b last:border-0">
                  <td className="px-3 py-2 font-medium">{li.skuSnapshot}</td>
                  <td className="px-3 py-2">{li.variantCodeSnapshot}</td>
                  <td className="px-3 py-2">{li.quantity}</td>
                  <td className="px-3 py-2">{li.unitPrice.toString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card p-4">
        <h2 className="text-sm font-semibold">Totals snapshot</h2>
        <pre className="mt-3 overflow-auto rounded-md border border-slate-200 bg-slate-50 p-3 text-xs">
          {JSON.stringify(quotation.totalsSnapshot, null, 2)}
        </pre>
      </section>

      <section className="card p-4">
        <h2 className="text-sm font-semibold">Status history</h2>
        <div className="mt-3 overflow-hidden rounded-lg border border-slate-200">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-600">
              <tr>
                <th className="px-3 py-2">When</th>
                <th className="px-3 py-2">From</th>
                <th className="px-3 py-2">To</th>
                <th className="px-3 py-2">By</th>
                <th className="px-3 py-2">Reason</th>
              </tr>
            </thead>
            <tbody>
              {quotation.statusHistory.length === 0 ? (
                <tr>
                  <td className="px-3 py-2 text-slate-600" colSpan={5}>
                    No status history.
                  </td>
                </tr>
              ) : (
                quotation.statusHistory.map((h) => (
                  <tr key={h.id} className="border-b last:border-0">
                    <td className="px-3 py-2">{new Date(h.createdAt).toLocaleString()}</td>
                    <td className="px-3 py-2">{h.fromStatus ?? "—"}</td>
                    <td className="px-3 py-2">{h.toStatus}</td>
                    <td className="px-3 py-2">{h.actor.email}</td>
                    <td className="px-3 py-2">{h.reason ?? "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
