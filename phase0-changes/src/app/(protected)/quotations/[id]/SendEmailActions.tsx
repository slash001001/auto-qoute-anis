"use client";

import { useState } from "react";
import { csrfFetch } from "@/lib/client/csrfFetch";

export default function SendEmailActions({
  quotationId,
  defaultTo,
  sendBlockedReason,
}: {
  quotationId: string;
  defaultTo: string;
  sendBlockedReason?: string | null;
}) {
  const [to, setTo] = useState(defaultTo);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  async function send() {
    if (sendBlockedReason) {
      setError(sendBlockedReason);
      return;
    }
    setError(null);
    setOk(null);
    const trimmed = to.trim();
    if (!trimmed) {
      setError("Recipient email is required.");
      return;
    }
    const sessionKey = `aq.sendEmail:${quotationId}:${trimmed.toLowerCase()}`;
    const idempotencyKey =
      sessionStorage.getItem(sessionKey) ||
      (() => {
        const v = crypto.randomUUID();
        sessionStorage.setItem(sessionKey, v);
        return v;
      })();
    setBusy(true);
    try {
      const res = await csrfFetch(`/api/quotations/${quotationId}/send-email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-idempotency-key": idempotencyKey },
        body: JSON.stringify({ to: trimmed }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.message || "Send failed.");
      setOk("Email sent.");
      sessionStorage.removeItem(sessionKey);
      window.location.reload();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Send failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card space-y-3 p-4">
      <h2 className="text-sm font-semibold">Send quotation</h2>
      <label className="space-y-1 text-sm">
        <div className="text-slate-700">To</div>
        <input
          className="w-full rounded-md border px-3 py-2 text-sm"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          placeholder="customer@example.com"
        />
      </label>
      {sendBlockedReason ? <div className="text-sm text-amber-700">{sendBlockedReason}</div> : null}
      {error ? <div className="text-sm text-red-700">{error}</div> : null}
      {ok ? <div className="text-sm text-green-700">{ok}</div> : null}
      <button
        className="btn-primary disabled:opacity-50"
        type="button"
        disabled={busy || Boolean(sendBlockedReason)}
        onClick={send}
      >
        {busy ? "Sending…" : "Send email"}
      </button>
      <p className="text-xs text-slate-600">Requires email provider env vars, Approved status, and completed technical review.</p>
    </div>
  );
}
