import Link from "next/link";
import { requireRoles } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import { updateSettingsAction } from "./actions";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  await requireRoles(["Admin"]);
  const settings = await prisma.settings.findUnique({ where: { id: "default" } });

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold">Settings</h1>
          <p className="text-sm text-slate-600">Company info, VAT, approval thresholds, numbering, and terms.</p>
        </div>
        <Link className="btn-secondary" href="/">
          Back
        </Link>
      </div>

      <form action={updateSettingsAction} className="card space-y-6 p-4">
        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Company</h2>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Company name</div>
              <input
                name="companyName"
                defaultValue={settings?.companyName ?? "Alrouf LED"}
                className="w-full rounded-md border px-3 py-2 text-sm"
                required
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Company email</div>
              <input
                name="companyEmail"
                defaultValue={settings?.companyEmail ?? ""}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Company phone</div>
              <input
                name="companyPhone"
                defaultValue={settings?.companyPhone ?? ""}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm md:col-span-2">
              <div className="text-slate-700">Company address</div>
              <textarea
                name="companyAddress"
                defaultValue={settings?.companyAddress ?? ""}
                className="w-full rounded-md border px-3 py-2 text-sm"
                rows={3}
              />
            </label>
          </div>
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Approvals</h2>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Approval discount threshold (%)</div>
              <input
                name="approvalDiscount"
                type="number"
                min="0"
                step="0.01"
                defaultValue={settings?.approvalDiscount?.toString() ?? "0"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Minimum margin (%)</div>
              <input
                name="approvalMinMargin"
                type="number"
                min="0"
                step="0.01"
                defaultValue={settings?.approvalMinMargin?.toString() ?? "0"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
          </div>
          <p className="text-xs text-slate-600">
            If computed discount % exceeds this value, quotation is created/updated as Pending Approval.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Feature flags & AI kill switch</h2>
          <div className="grid gap-3 md:grid-cols-3">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="aiKillSwitch" defaultChecked={settings?.aiKillSwitch ?? false} className="h-4 w-4" />
              <span>Disable AI (kill switch)</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                name="featureGmailInboxSync"
                defaultChecked={settings?.featureGmailInboxSync ?? false}
                className="h-4 w-4"
              />
              <span>Gmail Inbox Sync</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                name="featureRfqClassification"
                defaultChecked={settings?.featureRfqClassification ?? false}
                className="h-4 w-4"
              />
              <span>RFQ Classification (LLM)</span>
            </label>
          </div>
          <p className="text-xs text-slate-600">Toggles take effect immediately for this server process; persist in Settings.</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Approval SLA</h2>
          <p className="text-sm text-slate-600">Used for reminders/escalations and the approval queue SLA badge.</p>
          <div className="grid gap-3 md:grid-cols-4">
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">SLA hours</div>
              <input
                name="approvalSlaHours"
                type="number"
                min="1"
                step="1"
                defaultValue={settings?.approvalSlaHours?.toString() ?? "24"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Escalation hours</div>
              <input
                name="approvalEscalationHours"
                type="number"
                min="1"
                step="1"
                defaultValue={settings?.approvalEscalationHours?.toString() ?? "48"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">First reminder (hours)</div>
              <input
                name="approvalReminderHours"
                type="number"
                min="1"
                step="1"
                defaultValue={settings?.approvalReminderHours?.toString() ?? "24"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Repeat reminder (hours)</div>
              <input
                name="approvalReminderRepeatHours"
                type="number"
                min="1"
                step="1"
                defaultValue={settings?.approvalReminderRepeatHours?.toString() ?? "24"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
          </div>
          <p className="text-xs text-slate-600">
            Run `node scripts/workflow/run-approval-reminders.mjs` on a schedule (cron) to send reminders and escalations.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold">VAT / Tax</h2>
          <label className="space-y-1 text-sm">
            <div className="text-slate-700">VAT % (default)</div>
            <input
              name="vatPercent"
              type="number"
              min="0"
              step="0.01"
              defaultValue={settings?.vatPercent?.toString() ?? "0"}
              className="w-full rounded-md border px-3 py-2 text-sm"
            />
          </label>
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Quotation numbering</h2>
          <div className="grid gap-3 md:grid-cols-3">
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Prefix</div>
              <input
                name="quotationNumberPrefix"
                defaultValue={settings?.quotationNumberPrefix ?? "Q"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Next number</div>
              <input
                name="quotationNumberNext"
                type="number"
                min="1"
                step="1"
                defaultValue={settings?.quotationNumberNext?.toString() ?? "1"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Padding</div>
              <input
                name="quotationNumberPadding"
                type="number"
                min="1"
                step="1"
                defaultValue={settings?.quotationNumberPadding?.toString() ?? "5"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
          </div>
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Document numbering</h2>
          <p className="text-sm text-slate-600">Used for stored PDFs (immutable document numbers).</p>
          <div className="grid gap-3 md:grid-cols-3">
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Prefix</div>
              <input
                name="documentNumberPrefix"
                defaultValue={settings?.documentNumberPrefix ?? "DOC"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Next number</div>
              <input
                name="documentNumberNext"
                type="number"
                min="1"
                step="1"
                defaultValue={settings?.documentNumberNext?.toString() ?? "1"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <div className="text-slate-700">Padding</div>
              <input
                name="documentNumberPadding"
                type="number"
                min="1"
                step="1"
                defaultValue={settings?.documentNumberPadding?.toString() ?? "5"}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            </label>
          </div>
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Terms & conditions</h2>
          <textarea
            name="termsTemplate"
            defaultValue={settings?.termsTemplate ?? ""}
            className="w-full rounded-md border px-3 py-2 text-sm"
            rows={6}
          />
        </section>

        <div className="flex items-center justify-end">
          <button className="btn-primary" type="submit">
            Save settings
          </button>
        </div>
      </form>
    </div>
  );
}
