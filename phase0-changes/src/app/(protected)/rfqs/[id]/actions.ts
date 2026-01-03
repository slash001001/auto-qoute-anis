"use server";

import { requireRoles } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import { redirect } from "next/navigation";
import { createSubmittedQuotation, approveQuotation } from "@/lib/services/quotations";
import { auditLog } from "@/lib/audit";
import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";

function clean(s: unknown, max = 200) {
  return String(s ?? "").trim().slice(0, max);
}

function parseOptionalPercent(value: unknown) {
  const s = String(value ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error("Invalid percent value.");
  if (n < 0 || n > 100) throw new Error("Percent must be between 0 and 100.");
  return n;
}

function parseOptionalDate(value: unknown) {
  const s = String(value ?? "").trim();
  if (!s) return null;
  // Expect YYYY-MM-DD from <input type="date" />.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error("Invalid date format.");
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new Error("Invalid date.");
  return d;
}

async function resolveCustomerIdFromExtraction(args: { rfqId: string; extracted: any }) {
  const customerEmail = clean(args.extracted?.resolvedCustomerId, 200) || clean(args.extracted?.customer?.email, 200);
  // If we already resolved a customer ID earlier, use it directly.
  if (customerEmail && customerEmail.startsWith("c")) {
    const exists = await prisma.customer.findFirst({ where: { id: customerEmail, deletedAt: null, isActive: true }, select: { id: true } });
    if (exists) return exists.id;
  }
  if (customerEmail) {
    const byEmail = await prisma.customer.findFirst({
      where: { deletedAt: null, isActive: true, email: { equals: customerEmail, mode: "insensitive" } },
      select: { id: true },
    });
    if (byEmail) return byEmail.id;
  }

  const customerName = clean(args.extracted?.customer?.name, 200);
  if (customerName) {
    const matches = await prisma.customer.findMany({
      where: { deletedAt: null, isActive: true, name: { contains: customerName, mode: "insensitive" } },
      select: { id: true },
      take: 3,
      orderBy: { createdAt: "desc" },
    });
    if (matches.length === 1) return matches[0]!.id;
  }

  throw new Error("Customer could not be resolved automatically. Please link a customer before approving.");
}

async function resolveLinesFromExtraction(extracted: any) {
  const resolvedItems = Array.isArray(extracted?.resolvedItems) ? extracted.resolvedItems : null;
  if (resolvedItems?.length) {
    const lines: Array<{ variantId: string; quantity: number; unitPrice: number; discounts?: any[] }> = [];
    for (const it of resolvedItems) {
      const variantId = clean(it?.variantId, 200);
      const q = Number(it?.quantity ?? NaN);
      const unitPrice = Number(it?.unitPrice ?? NaN);
      if (!variantId) throw new Error("One or more RFQ items could not be matched to a product variant.");
      if (!Number.isFinite(q) || q <= 0) throw new Error("Invalid quantity in resolved items.");
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw new Error("Unit price missing for one or more RFQ items. Please set a price before approval.");
      lines.push({ variantId, quantity: Math.round(q), unitPrice: unitPrice, discounts: [] });
    }
    return lines;
  }

  const items = Array.isArray(extracted?.items) ? extracted.items : [];
  if (!items.length) throw new Error("No items extracted from RFQ email.");

  const lines: Array<{ variantId: string; quantity: number; unitPrice: number; discounts?: any[] }> = [];

  for (const it of items) {
    const key = clean(it?.variantCodeOrSku, 120);
    const qty = Number(it?.quantity ?? 0);
    if (!key) throw new Error("Extracted item is missing variantCodeOrSku.");
    if (!Number.isFinite(qty) || qty <= 0) throw new Error(`Invalid quantity for item "${key}".`);

    const variant = await prisma.productVariant.findFirst({
      where: {
        isActive: true,
        deletedAt: null,
        product: { isActive: true, deletedAt: null },
        OR: [
          { code: { equals: key } },
          { product: { sku: { equals: key } } },
          { product: { sku: { contains: key, mode: "insensitive" } } },
          { code: { contains: key, mode: "insensitive" } },
        ],
      },
      orderBy: { createdAt: "desc" },
    });
    if (!variant) throw new Error(`Could not resolve product/variant for "${key}".`);

    const unitPrice = Number.isFinite(Number(it?.unitPrice)) ? Number(it.unitPrice) : Number(variant.basePrice);
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw new Error(`Unit price missing for item "${key}". Please set a price before creating the quotation.`);

    lines.push({ variantId: variant.id, quantity: Math.round(qty), unitPrice, discounts: [] });
  }

  return lines;
}

export async function linkRfqCustomerAction(formData: FormData) {
  const user = await requireRoles(["Admin", "Manager"]);
  const rfqId = clean(formData.get("rfqId"), 200);
  const customerId = clean(formData.get("customerId"), 200);
  if (!rfqId || !customerId) throw new Error("Missing rfqId/customerId.");

  await prisma.rFQ.update({ where: { id: rfqId }, data: { customerId, updatedAt: new Date(), status: "IN_REVIEW" } });
  await auditLog({ actorUserId: user.id, entityType: "RFQ", entityId: rfqId, action: "RFQ_LINK_CUSTOMER", metadata: { customerId } });
  redirect(`/rfqs/${rfqId}`);
}

export async function updateRfqQuoteOptionsAction(formData: FormData) {
  const user = await requireRoles(["Admin", "Manager"]);
  const rfqId = clean(formData.get("rfqId"), 200);
  const versionId = clean(formData.get("versionId"), 200);
  if (!rfqId || !versionId) throw new Error("Missing rfqId/versionId.");

  const quoteExpiryDate = parseOptionalDate(formData.get("quoteExpiryDate"));
  const quoteDiscountPercent = parseOptionalPercent(formData.get("quoteDiscountPercent"));
  const quoteMarginPercent = parseOptionalPercent(formData.get("quoteMarginPercent"));
  const quoteNotes = clean(formData.get("quoteNotes"), 2000) || null;

  await prisma.$transaction(async (tx: any) => {
    const version = await tx.rFQVersion.findUnique({
      where: { id: versionId },
      select: { id: true, rfqId: true, quoteExpiryDate: true, quoteDiscountPercent: true, quoteMarginPercent: true, quoteNotes: true },
    });
    if (!version || version.rfqId !== rfqId) throw new Error("RFQ version not found.");

    const updated = await tx.rFQVersion.update({
      where: { id: versionId },
      data: {
        quoteExpiryDate,
        quoteDiscountPercent,
        quoteMarginPercent,
        quoteNotes,
      },
      select: { id: true, quoteExpiryDate: true, quoteDiscountPercent: true, quoteMarginPercent: true, quoteNotes: true },
    });

    await tx.rFQ.update({ where: { id: rfqId }, data: { updatedAt: new Date(), status: "IN_REVIEW" } });

    await auditLog({
      tx: tx as any,
      actorUserId: user.id,
      entityType: "RFQVersion",
      entityId: versionId,
      action: "RFQ_QUOTE_OPTIONS_UPDATED",
      metadata: {
        rfqId,
        before: {
          quoteExpiryDate: version.quoteExpiryDate ? version.quoteExpiryDate.toISOString() : null,
          quoteDiscountPercent: version.quoteDiscountPercent ? String(version.quoteDiscountPercent) : null,
          quoteMarginPercent: version.quoteMarginPercent ? String(version.quoteMarginPercent) : null,
          quoteNotes: version.quoteNotes ?? null,
        },
        after: {
          quoteExpiryDate: updated.quoteExpiryDate ? updated.quoteExpiryDate.toISOString() : null,
          quoteDiscountPercent: updated.quoteDiscountPercent ? String(updated.quoteDiscountPercent) : null,
          quoteMarginPercent: updated.quoteMarginPercent ? String(updated.quoteMarginPercent) : null,
          quoteNotes: updated.quoteNotes ?? null,
        },
      },
    });
  });

  redirect(`/rfqs/${rfqId}`);
}

export async function updateRfqSegmentAction(formData: FormData) {
  const user = await requireRoles(["Admin", "Manager"]);
  const rfqId = clean(formData.get("rfqId"), 200);
  const segment = clean(formData.get("segment"), 120).toUpperCase();
  if (!rfqId || !segment) throw new Error("Segment is required.");

  const updated = await prisma.rFQ.update({
    where: { id: rfqId },
    data: { segment, updatedAt: new Date() },
  });

  await auditLog({
    actorUserId: user.id,
    entityType: "RFQ",
    entityId: rfqId,
    action: "RFQ_SEGMENT_UPDATED",
    metadata: { segment },
  });

  revalidatePath(`/rfqs/${updated.id}`);
}

export async function updateRfqLineItemAction(formData: FormData) {
  const user = await requireRoles(["Admin", "Manager"]);
  const rfqId = clean(formData.get("rfqId"), 200);
  const lineId = clean(formData.get("lineId"), 200);
  if (!rfqId || !lineId) throw new Error("Missing rfqId/lineId.");

  const line = await prisma.rFQLineItem.findUnique({
    where: { id: lineId },
    include: { RFQVersion: { select: { rfqId: true } } },
  });
  if (!line || line.RFQVersion.rfqId !== rfqId) throw new Error("Line item not found.");

  const clientSpecification = clean(formData.get("clientSpecification"), 2000) || null;
  const proposedSpecification = clean(formData.get("proposedSpecification"), 2000) || null;
  const make = clean(formData.get("make"), 200) || null;
  const origin = clean(formData.get("origin"), 200) || null;
  const referenceImagesRaw = clean(formData.get("referenceImages"), 2000);
  const refImages =
    referenceImagesRaw
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
  const referenceImages = refImages.length ? refImages : null;

  const unitPriceRaw = clean(formData.get("unitPrice"), 50);
  const totalPriceRaw = clean(formData.get("totalPrice"), 50);

  const unitPrice =
    unitPriceRaw === ""
      ? null
      : (() => {
          const n = Number(unitPriceRaw);
          if (!Number.isFinite(n) || n <= 0) throw new Error("Unit price must be greater than zero.");
          return new Prisma.Decimal(unitPriceRaw);
        })();

  const totalPrice =
    totalPriceRaw === ""
      ? null
      : (() => {
          const n = Number(totalPriceRaw);
          if (!Number.isFinite(n) || n <= 0) throw new Error("Total price must be greater than zero.");
          return new Prisma.Decimal(totalPriceRaw);
        })();

  let computedTotal = totalPrice;
  if (!computedTotal && unitPrice && line.quantity) {
    const qty = Number(line.quantity);
    if (Number.isFinite(qty) && qty > 0) {
      computedTotal = new Prisma.Decimal(unitPrice).mul(qty);
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.rFQLineItem.update({
      where: { id: lineId },
      data: {
        clientSpecification,
        proposedSpecification,
        make,
        origin,
        referenceImages,
        unitPrice,
        totalPrice: computedTotal,
        updatedAt: new Date(),
      },
    });

    await tx.rFQ.update({ where: { id: rfqId }, data: { updatedAt: new Date() } });

    await auditLog({
      tx,
      actorUserId: user.id,
      entityType: "RFQLineItem",
      entityId: lineId,
      action: "RFQ_LINE_UPDATED",
      metadata: {
        rfqId,
        clientSpecification,
        proposedSpecification,
        make,
        origin,
        unitPrice: unitPrice?.toString() ?? null,
        totalPrice: computedTotal?.toString() ?? null,
      },
    });
  });

  revalidatePath(`/rfqs/${rfqId}`);
}

export async function approveRfqCreateQuotationAction(formData: FormData) {
  const user = await requireRoles(["Admin", "Manager"]);
  const rfqId = clean(formData.get("rfqId"), 200);
  if (!rfqId) throw new Error("Missing rfqId.");

  const rfq = await prisma.rFQ.findUnique({
    where: { id: rfqId },
    select: { id: true, rfqNumber: true, customerId: true, quotationId: true, status: true, segment: true },
  });
  if (!rfq) throw new Error("RFQ not found.");
  if (rfq.quotationId) throw new Error("Quotation already created for this RFQ.");
  if (!rfq.segment || rfq.segment === "UNSPECIFIED") throw new Error("Segment is required before creating a quotation.");

  const version = await prisma.rFQVersion.findFirst({
    where: { rfqId },
    orderBy: { versionNumber: "desc" },
    select: { id: true, extractedJson: true, quoteExpiryDate: true, quoteDiscountPercent: true, quoteMarginPercent: true, quoteNotes: true },
  });
  if (!version) throw new Error("RFQ version not found.");
  const extracted = version.extractedJson as any;

  const customerId = rfq.customerId ?? (await resolveCustomerIdFromExtraction({ rfqId, extracted }));
  const lines = await resolveLinesFromExtraction(extracted);

  const quoteDiscountPercent = version.quoteDiscountPercent ? Number(version.quoteDiscountPercent) : null;
  const quoteMarginPercent = version.quoteMarginPercent ? Number(version.quoteMarginPercent) : null;
  const expiryDate = version.quoteExpiryDate ?? null;

  const quoteDiscounts = quoteDiscountPercent !== null ? [{ type: "percent", value: quoteDiscountPercent }] : [];

  const extraInternal: string[] = [];
  if (quoteDiscountPercent !== null) extraInternal.push(`RFQ discount: ${quoteDiscountPercent.toFixed(2)}%`);
  if (quoteMarginPercent !== null) extraInternal.push(`Target margin: ${quoteMarginPercent.toFixed(2)}%`);
  if (expiryDate) extraInternal.push(`Expiry: ${expiryDate.toISOString().slice(0, 10)}`);
  if (version.quoteNotes?.trim()) extraInternal.push(`Quote notes: ${version.quoteNotes.trim()}`);

  const input = {
    customerId,
    segment: rfq.segment,
    expiryDate: expiryDate ?? undefined,
    currency: extracted?.currency ? clean(extracted.currency, 8) : "SAR",
    internalNotes: [
      `Auto-created from RFQ ${rfq.rfqNumber} (email) and approved by ${user.email}.`,
      extraInternal.length ? `Options: ${extraInternal.join(" • ")}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    customerNotes: [clean(extracted?.notes, 1000), version.quoteNotes?.trim() || ""].filter(Boolean).join("\n"),
    quoteDiscounts,
    fees: [],
    taxPercent: undefined,
    lines,
  };

  const created = await createSubmittedQuotation({ input, actor: { id: user.id, roles: user.roles }, forcePendingApproval: true });

  await prisma.rFQ.update({
    where: { id: rfqId },
    data: { status: "QUOTED", quotationId: created.quotation.id, updatedAt: new Date() },
  });

  await auditLog({
    actorUserId: user.id,
    entityType: "RFQ",
    entityId: rfqId,
    action: "RFQ_QUOTATION_CREATED",
    metadata: { quotationId: created.quotation.id, quotationNumber: created.quotation.quotationNumber },
  });

  redirect(`/quotations/${created.quotation.id}`);
}
