import Link from "next/link";
import { requireRoles } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import {
  approveRfqCreateQuotationAction,
  linkRfqCustomerAction,
  updateRfqQuoteOptionsAction,
  updateRfqSegmentAction,
  updateRfqLineItemAction,
} from "./actions";

export const dynamic = "force-dynamic";

const SEGMENT_OPTIONS = ["INDUSTRIAL", "COMMERCIAL", "AVIATION", "SWITCHGEAR", "CUSTOM", "LIGHT_TOWER", "OTHER"];

export default async function RfqDetailPage({ params }: { params: Promise<{ id: string }> }) {
  await requireRoles(["Admin", "Manager"]);
  const { id } = await params;

  const rfq = await prisma.rFQ.findUnique({
    where: { id },
    include: {
      Customer: true,
      RFQVersion: { orderBy: { versionNumber: "desc" }, take: 1, include: { RFQLineItem: { orderBy: { lineNumber: "asc" } } } },
      inboundEmails: { orderBy: { receivedAt: "desc" }, take: 5 },
      Quotation: { select: { id: true, quotationNumber: true } },
    },
  });

  if (!rfq) {
    return (
      <div className="space-y-3">
        <h1 className="text-2xl font-semibold">RFQ not found</h1>
        <Link className="text-sm underline" href="/rfqs">
          Back
        </Link>
      </div>
    );
  }

  const latestVersion = rfq.RFQVersion?.[0] ?? null;
  const extracted = (latestVersion?.extractedJson ?? null) as any;
  const rfqLines = latestVersion?.RFQLineItem ?? [];

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold">{rfq.rfqNumber}</h1>
          <p className="text-sm text-slate-600">
            Status: {rfq.status} • Received: {new Date(rfq.receivedAt).toLocaleString()}
            {rfq.dueAt ? ` • Due: ${new Date(rfq.dueAt).toLocaleDateString()}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link className="btn-secondary" href="/rfqs">
            Back
          </Link>
          {rfq.Quotation ? (
            <Link className="btn-primary" href={`/quotations/${rfq.Quotation.id}`}>
              Open quotation {rfq.Quotation.quotationNumber}
            </Link>
          ) : null}
        </div>
      </div>

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Customer</h2>
        <div className="text-sm text-slate-700">
          {rfq.Customer ? (
            <>
              <div className="font-medium">{rfq.Customer.name}</div>
              <div className="text-xs text-slate-600">{rfq.Customer.email ?? ""}</div>
            </>
          ) : (
            <div className="text-slate-600">No customer linked.</div>
          )}
        </div>
        {!rfq.Customer ? (
          <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            Customer auto-link failed. Use the manual link below only if needed.
            <form action={linkRfqCustomerAction} className="mt-3 flex flex-col gap-2 md:flex-row md:items-end">
              <input type="hidden" name="rfqId" value={rfq.id} />
              <label className="flex-1 space-y-1 text-sm">
                <div className="text-amber-900">Customer ID</div>
                <input className="w-full rounded-md border px-3 py-2 text-sm" name="customerId" placeholder="Paste customerId (from Admin → Customers)" />
              </label>
              <button className="btn-secondary" type="submit">
                Link customer
              </button>
            </form>
          </div>
        ) : null}
      </section>

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Segment (required)</h2>
        <form action={updateRfqSegmentAction} className="flex flex-col gap-3 md:flex-row md:items-end">
          <input type="hidden" name="rfqId" value={rfq.id} />
          <label className="space-y-1 text-sm md:flex-1">
            <div className="text-slate-700">Segment</div>
            <select className="w-full rounded-md border px-3 py-2 text-sm" name="segment" defaultValue={rfq.segment ?? ""}>
              <option value="">Select segment…</option>
              {SEGMENT_OPTIONS.map((s) => (
                <option key={s} value={s}>
                  {s.replaceAll("_", " ")}
                </option>
              ))}
            </select>
          </label>
          <button className="btn-secondary" type="submit">
            Save segment
          </button>
        </form>
        <div className="text-xs text-slate-600">Segment must be set before creating a quotation.</div>
      </section>

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Inbound emails</h2>
        {rfq.inboundEmails.length ? (
          <div className="space-y-3">
            {rfq.inboundEmails.map((m) => (
              <div key={m.id} className="rounded-lg border border-slate-200 bg-white p-3">
                <div className="text-xs text-slate-600">
                  <span className="font-semibold text-slate-700">{m.from}</span> • {new Date(m.receivedAt).toLocaleString()}
                </div>
                <div className="mt-1 text-sm font-medium">{m.subject}</div>
                <pre className="mt-2 whitespace-pre-wrap rounded-md bg-slate-50 p-2 text-xs text-slate-800">
                  {(m.textBody || m.snippet || "—").trim()}
                </pre>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-sm text-slate-600">No linked inbound email.</div>
        )}
      </section>

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Extracted (LLM)</h2>
        {Array.isArray((extracted as any)?.resolvedItems) ? (
          <div className="rounded-md border border-slate-200 bg-white p-3">
            <div className="text-sm font-semibold">Resolved items (auto)</div>
            <div className="mt-2 overflow-hidden rounded-lg border border-slate-200">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-600">
                  <tr>
                    <th className="px-3 py-2">#</th>
                    <th className="px-3 py-2">Description</th>
                    <th className="px-3 py-2">Qty</th>
                    <th className="px-3 py-2">Matched SKU</th>
                    <th className="px-3 py-2">Matched Variant</th>
                    <th className="px-3 py-2">Score</th>
                  </tr>
                </thead>
                <tbody>
                  {(extracted as any).resolvedItems.map((it: any) => (
                    <tr key={String(it.lineNumber)} className="border-b last:border-0">
                      <td className="px-3 py-2 text-xs text-slate-600">{it.lineNumber}</td>
                      <td className="px-3 py-2 text-xs">{it.description}</td>
                      <td className="px-3 py-2 text-xs">{it.quantity ?? "—"}</td>
                      <td className="px-3 py-2 text-xs font-mono">{it.sku ?? "—"}</td>
                      <td className="px-3 py-2 text-xs font-mono">{it.variantCode ?? "—"}</td>
                      <td className="px-3 py-2 text-xs">{it.matchScore ?? 0}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
        <pre className="overflow-auto rounded-md border border-slate-200 bg-slate-50 p-3 text-xs">
          {JSON.stringify(extracted, null, 2)}
        </pre>
      </section>

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Costing sheet (per line)</h2>
        {rfqLines.length === 0 ? (
          <div className="text-sm text-slate-600">No line items captured yet.</div>
        ) : (
          <div className="space-y-4">
            {rfqLines.map((line) => (
              <form key={line.id} action={updateRfqLineItemAction} className="rounded-lg border border-slate-200 bg-white p-3 space-y-3">
                <input type="hidden" name="rfqId" value={rfq.id} />
                <input type="hidden" name="lineId" value={line.id} />
                <div className="text-sm font-semibold">
                  Line {line.lineNumber}: {line.description}
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="text-xs text-slate-600">Qty: {line.quantity?.toString() ?? "—"}</div>
                  <div className="text-xs text-slate-600">Confidence: {line.confidence?.toString() ?? "—"}</div>
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <label className="space-y-1 text-sm">
                    <div className="text-slate-700">Client specification</div>
                    <textarea name="clientSpecification" defaultValue={line.clientSpecification ?? ""} className="w-full rounded-md border px-3 py-2 text-sm" rows={2} />
                  </label>
                  <label className="space-y-1 text-sm">
                    <div className="text-slate-700">Proposed specification</div>
                    <textarea name="proposedSpecification" defaultValue={line.proposedSpecification ?? ""} className="w-full rounded-md border px-3 py-2 text-sm" rows={2} />
                  </label>
                  <label className="space-y-1 text-sm">
                    <div className="text-slate-700">Make</div>
                    <input name="make" defaultValue={line.make ?? ""} className="w-full rounded-md border px-3 py-2 text-sm" />
                  </label>
                  <label className="space-y-1 text-sm">
                    <div className="text-slate-700">Origin</div>
                    <input name="origin" defaultValue={line.origin ?? ""} className="w-full rounded-md border px-3 py-2 text-sm" />
                  </label>
                  <label className="space-y-1 text-sm">
                    <div className="text-slate-700">Reference images (comma or newline separated)</div>
                    <textarea
                      name="referenceImages"
                      defaultValue={Array.isArray(line.referenceImages) ? line.referenceImages.join(", ") : ""}
                      className="w-full rounded-md border px-3 py-2 text-sm"
                      rows={2}
                    />
                  </label>
                  <label className="space-y-1 text-sm">
                    <div className="text-slate-700">Unit price</div>
                    <input name="unitPrice" defaultValue={line.unitPrice?.toString() ?? ""} className="w-full rounded-md border px-3 py-2 text-sm" />
                  </label>
                  <label className="space-y-1 text-sm">
                    <div className="text-slate-700">Total price</div>
                    <input name="totalPrice" defaultValue={line.totalPrice?.toString() ?? ""} className="w-full rounded-md border px-3 py-2 text-sm" />
                  </label>
                </div>
                <div className="flex items-center justify-end">
                  <button className="btn-secondary" type="submit">
                    Save line
                  </button>
                </div>
              </form>
            ))}
          </div>
        )}
      </section>

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Quote options (editable)</h2>
        <div className="text-sm text-slate-700">
          Optional fields applied when you approve/create the quotation. Saved <span className="font-semibold">directly to the database</span>.
        </div>

        {latestVersion ? (
          <form action={updateRfqQuoteOptionsAction} className="grid gap-3 md:grid-cols-4">
            <input type="hidden" name="rfqId" value={rfq.id} />
            <input type="hidden" name="versionId" value={latestVersion.id} />

            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Expiry date</div>
              <input
                type="date"
                name="quoteExpiryDate"
                defaultValue={latestVersion.quoteExpiryDate ? new Date(latestVersion.quoteExpiryDate).toISOString().slice(0, 10) : ""}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>

            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Discount %</div>
              <input
                name="quoteDiscountPercent"
                inputMode="decimal"
                defaultValue={latestVersion.quoteDiscountPercent ? String(latestVersion.quoteDiscountPercent) : ""}
                placeholder="e.g. 5"
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>

            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Target margin %</div>
              <input
                name="quoteMarginPercent"
                inputMode="decimal"
                defaultValue={latestVersion.quoteMarginPercent ? String(latestVersion.quoteMarginPercent) : ""}
                placeholder="e.g. 18"
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>

            <label className="space-y-1 text-sm md:col-span-4">
              <div className="text-slate-700">Notes</div>
              <textarea
                name="quoteNotes"
                defaultValue={latestVersion.quoteNotes ?? ""}
                placeholder="Optional notes to include when generating the quotation."
                className="h-24 w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>

            <div className="md:col-span-4 flex items-center justify-end">
              <button className="btn-secondary" type="submit">
                Save options
              </button>
            </div>
          </form>
        ) : (
          <div className="text-sm text-slate-600">No RFQ version found.</div>
        )}
      </section>

      <section className="card p-4 space-y-3">
        <h2 className="text-sm font-semibold">Create quotation (pending review)</h2>
        <div className="text-sm text-slate-700">
          This will create a quotation from the extracted RFQ data and move it to <span className="font-semibold">Pending Approval/Technical Review</span>.
          Ensure segment is set and line prices/specs are correct before creating.
        </div>
        <form action={approveRfqCreateQuotationAction}>
          <input type="hidden" name="rfqId" value={rfq.id} />
          <button
            className="btn-primary disabled:opacity-50"
            type="submit"
            disabled={Boolean(rfq.quotationId) || !rfq.segment || rfq.segment === "UNSPECIFIED"}
          >
            {rfq.quotationId ? "Quotation already created" : "Create quotation from RFQ"}
          </button>
        </form>
        {!rfq.segment || rfq.segment === "UNSPECIFIED" ? (
          <div className="text-xs text-amber-700">Set segment before creating the quotation.</div>
        ) : null}
      </section>
    </div>
  );
}
