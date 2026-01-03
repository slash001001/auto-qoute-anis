import { prisma } from "@/lib/db";
import { PricingService } from "@/lib/pricing/PricingService";
import { z } from "zod";
import type { CurrencyCode } from "@/lib/pricing/money";
import { parseToCents } from "@/lib/pricing/money";
import type { PricingRuleScope, ProductCategory, TechnicalReviewStatus as DbTechnicalReviewStatus } from "@prisma/client";
import { Prisma, QuotationStatus as DbQuotationStatus } from "@prisma/client";
import type { Prisma as PrismaTypes } from "@prisma/client";
import type { Actor } from "@/lib/auth/scoping";
import { assertCanAccessCustomer, assertCanAccessQuotation, customerWhereForActor, quotationWhereForActor, isAdmin, isManager, getManagerTeamUserIds } from "@/lib/auth/scoping";
import { auditLog } from "@/lib/audit";
import { notifyApprovalDecision, notifyApprovalRequested } from "@/lib/workflow/approvalNotifications";
import { getEffectivePricingRules } from "@/lib/pricing/effectiveRules";
import { buildPricingSnapshot } from "@/lib/pricing/snapshot";
import { ttlCached } from "@/lib/cache/ttl";
import { bumpQuotationApproved, bumpQuotationCreated } from "@/lib/analytics/quotationAnalytics";

async function resolveDocumentContext(args: {
  at: Date;
  customer: { pdfTemplateId?: string | null; termsVersionId?: string | null };
}) {
  let pdfTemplateId: string | null = null;
  if (args.customer.pdfTemplateId) {
    const t = await prisma.pdfTemplate.findFirst({ where: { id: args.customer.pdfTemplateId, isActive: true }, select: { id: true } });
    pdfTemplateId = t?.id ?? null;
  }

  let termsVersionId: string | null = null;
  if (args.customer.termsVersionId) {
    const t = await prisma.termsVersion.findFirst({
      where: {
        id: args.customer.termsVersionId,
        status: "ACTIVE",
        effectiveFrom: { lte: args.at },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: args.at } }],
      },
      select: { id: true },
    });
    termsVersionId = t?.id ?? null;
  }

  if (!termsVersionId) {
    const global = await prisma.termsVersion.findFirst({
      where: {
        status: "ACTIVE",
        effectiveFrom: { lte: args.at },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: args.at } }],
      },
      orderBy: [{ effectiveFrom: "desc" }, { version: "desc" }],
      select: { id: true },
    });
    termsVersionId = global?.id ?? null;
  }

  return { pdfTemplateId, termsVersionId };
}

async function writePricingSnapshot(tx: any, args: {
  quotationId: string;
  actorUserId: string;
  effectiveAt: Date;
  currency: string;
  taxPercent: number;
  fees: any[];
  quoteDiscounts: any[];
  tierSources: Array<{ variantId: string; quantity: number; unitPrice: string | number; tierDiscountPercent: number; tierSourceRuleVersionId: string | null }>;
}) {
  const existing = await tx.quotation.findUnique({
    where: { id: args.quotationId },
    select: { pricingSnapshotRevision: true, pricingSnapshotHash: true, pricingEffectiveAt: true },
  });
  const nextRevision = (existing?.pricingSnapshotRevision ?? 0) + 1;

  const { snapshot, hash, signature } = buildPricingSnapshot({
    effectiveAt: args.effectiveAt,
    currency: args.currency,
    taxPercent: args.taxPercent,
    fees: args.fees,
    quoteDiscounts: args.quoteDiscounts,
    lines: args.tierSources.map((l) => ({
      variantId: l.variantId,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      tierDiscountPercent: l.tierDiscountPercent,
      tierSourceRuleVersionId: l.tierSourceRuleVersionId,
    })),
  });

  await tx.quotationPricingSnapshot.create({
    data: {
      quotationId: args.quotationId,
      revision: nextRevision,
      effectiveAt: args.effectiveAt,
      snapshot,
      hash,
      signature,
      createdByUserId: args.actorUserId,
    },
  });

  await tx.quotation.update({
    where: { id: args.quotationId },
    data: {
      pricingEffectiveAt: args.effectiveAt,
      pricingSnapshotRevision: nextRevision,
      pricingSnapshotHash: hash,
      pricingSnapshotSig: signature,
    },
  });

  await auditLog({
    tx,
    actorUserId: args.actorUserId,
    entityType: "Quotation",
    entityId: args.quotationId,
    action: "PRICING_SNAPSHOT_WRITTEN",
    metadata: {
      before: {
        pricingSnapshotRevision: existing?.pricingSnapshotRevision ?? 0,
        pricingSnapshotHash: existing?.pricingSnapshotHash ?? null,
        pricingEffectiveAt: existing?.pricingEffectiveAt ? new Date(existing.pricingEffectiveAt).toISOString() : null,
      },
      after: {
        pricingSnapshotRevision: nextRevision,
        pricingSnapshotHash: hash,
        pricingEffectiveAt: args.effectiveAt.toISOString(),
      },
    },
  });
}

function marginLinesFromPricing(args: {
  parsedLines: Array<{ variantId: string; quantity: number }>;
  pricingLines: Array<{ lineTotal: string }>;
  variantById: Map<string, any>;
}) {
  return args.parsedLines.map((l, idx) => {
    const v = args.variantById.get(l.variantId);
    const costCents = v ? variantCostCents(v) : null;
    const revenueCents = parseToCents(args.pricingLines[idx]?.lineTotal ?? "0");
    return { quantity: l.quantity, revenueCents, costCents };
  });
}

function validatePricingForSubmission(pricing: { lines?: Array<{ lineTotal?: string }> }) {
  const lines = pricing?.lines ?? [];
  for (const line of lines) {
    const revenue = parseToCents(line.lineTotal ?? "0");
    if (revenue <= 0n) throw new Error("Line total must be greater than zero.");
  }
}

const DiscountSchema = z.union([
  z.object({ type: z.literal("percent"), value: z.number().nonnegative() }),
  z.object({ type: z.literal("fixed"), value: z.union([z.number(), z.string()]) }),
]);

const QuoteLineSchema = z.object({
  variantId: z.string().min(1),
  quantity: z.number().int().positive(),
  unitPrice: z.union([z.string(), z.number()]),
  discounts: z.array(DiscountSchema).optional(),
  notes: z.string().optional(),
});

export const SEGMENT_OPTIONS = ["INDUSTRIAL", "COMMERCIAL", "AVIATION", "SWITCHGEAR", "CUSTOM", "LIGHT_TOWER", "OTHER"] as const;
const SegmentSchema = z.enum(SEGMENT_OPTIONS);

export const PreviewPricingSchema = z.object({
  customerId: z.string().min(1),
  segment: SegmentSchema,
  currency: z.string().optional(),
  taxPercent: z.number().nonnegative().optional(),
  quoteDiscounts: z.array(DiscountSchema).optional(),
  fees: z.array(z.object({ name: z.string(), amount: z.union([z.string(), z.number()]) })).optional(),
  lines: z.array(QuoteLineSchema).min(1),
});

export async function getActiveCustomersForSelect(actor?: Actor) {
  const where = actor ? await customerWhereForActor(actor) : {};
  const key = `select.customers.${actor ? actor.id : "anon"}`;
  return ttlCached(key, 30_000, async () => {
    return prisma.customer.findMany({
      where: { isActive: true, deletedAt: null, ...where },
      orderBy: { name: "asc" },
      select: { id: true, name: true, type: true },
      take: 200,
    });
  });
}

export async function getActiveVariantsForSelect() {
  return ttlCached("select.variants", 30_000, async () => {
    return prisma.productVariant.findMany({
      where: { isActive: true, deletedAt: null, product: { isActive: true, deletedAt: null } },
      orderBy: { createdAt: "desc" },
      include: { product: true },
      take: 500,
    });
  });
}

export async function previewPricing(input: unknown, options?: { at?: Date }) {
  const parsed = PreviewPricingSchema.parse(input);
  const effectiveAt = options?.at ?? new Date();

  const customer = await prisma.customer.findUnique({
    where: { id: parsed.customerId },
    select: { id: true, type: true, isActive: true, deletedAt: true },
  });
  if (!customer || !customer.isActive || customer.deletedAt) throw new Error("Invalid customer.");

  const variantIds = [...new Set(parsed.lines.map((l) => l.variantId))];
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: variantIds }, isActive: true, deletedAt: null, product: { isActive: true, deletedAt: null } },
    include: { product: true },
  });
  if (variants.length !== variantIds.length) throw new Error("One or more line items reference inactive products/variants.");

  const variantById = new Map(variants.map((v) => [v.id, v]));

  const productIds = [...new Set(variants.map((v) => v.productId))];
  const categories = [...new Set(variants.map((v) => v.product.category))] as ProductCategory[];

  for (const line of parsed.lines) {
    const price = typeof line.unitPrice === "number" ? line.unitPrice : Number(line.unitPrice);
    if (!Number.isFinite(price) || price <= 0) throw new Error("Unit price must be greater than zero.");
  }

  const rules = await getEffectivePricingRules({
    at: effectiveAt,
    variantIds,
    productIds,
    categories,
  });

  function bestTierPercentForLine(args: {
    variantId: string;
    productId: string;
    category: ProductCategory;
    quantity: number;
  }) {
    let best = 0;
    let bestVersionId: string | null = null;
    for (const rule of rules) {
      const scope = rule.scope as PricingRuleScope;
      const matches =
        (scope === "VARIANT" && rule.variantId === args.variantId) ||
        (scope === "PRODUCT" && rule.productId === args.productId) ||
        (scope === "CATEGORY" && rule.category === args.category);
      if (!matches) continue;
      let tierPercent = 0;
      for (const tier of rule.tiers) {
        if (tier.minQuantity <= args.quantity) tierPercent = Number(tier.discountPercent);
      }
      if (tierPercent > best) {
        best = tierPercent;
        bestVersionId = rule.versionId ?? null;
      }
    }
    return { percent: best, versionId: bestVersionId };
  }

  const tierSources: Array<{
    variantId: string;
    quantity: number;
    unitPrice: string | number;
    tierDiscountPercent: number;
    tierSourceRuleVersionId: string | null;
  }> = [];

  const pricingInput = {
    customerType: customer.type,
    currency: (parsed.currency as CurrencyCode | undefined) ?? "SAR",
    taxPercent: parsed.taxPercent ?? 0,
    fees: parsed.fees ?? [],
    quoteDiscounts: parsed.quoteDiscounts ?? [],
    lines: parsed.lines.map((l) => {
      const v = variantById.get(l.variantId);
      if (!v) throw new Error("Invalid variant.");
      const tier = bestTierPercentForLine({
        variantId: v.id,
        productId: v.productId,
        category: v.product.category,
        quantity: l.quantity,
      });
      tierSources.push({
        variantId: v.id,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        tierDiscountPercent: tier.percent,
        tierSourceRuleVersionId: tier.versionId,
      });
      return {
        sku: v.product.sku,
        variantCode: v.code,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        tierDiscountPercent: tier.percent,
        discounts: l.discounts ?? [],
        notes: l.notes ?? "",
      };
    }),
  };

  const computed = PricingService.compute(pricingInput as any);
  return { ...(computed as any), __tierSources: tierSources, __effectiveAt: effectiveAt.toISOString() } as any;
}

function formatQuotationNumber(prefix: string, next: number, padding: number) {
  const padded = String(next).padStart(padding, "0");
  const year = new Date().getFullYear();
  return `${prefix}-${year}-${padded}`;
}

export const CreateDraftQuotationSchema = PreviewPricingSchema.extend({
  expiryDate: z.string().optional(),
  internalNotes: z.string().optional(),
  customerNotes: z.string().optional(),
});

export async function createDraftQuotation(args: { input: unknown; actor: Actor }) {
  const parsed = CreateDraftQuotationSchema.parse(args.input);
  await assertCanAccessCustomer(parsed.customerId, args.actor);

  const effectiveAt = new Date();

  const customer = await prisma.customer.findUnique({
    where: { id: parsed.customerId },
    select: { id: true, type: true, isActive: true, deletedAt: true, pdfTemplateId: true, termsVersionId: true },
  });
  if (!customer || !customer.isActive || customer.deletedAt) throw new Error("Invalid customer.");
  const docContext = await resolveDocumentContext({ at: effectiveAt, customer });

  const variantIds = [...new Set(parsed.lines.map((l) => l.variantId))];
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: variantIds }, isActive: true, deletedAt: null, product: { isActive: true, deletedAt: null } },
    include: { product: true },
  });
  if (variants.length !== variantIds.length) throw new Error("One or more line items reference inactive products/variants.");
  const variantById = new Map(variants.map((v) => [v.id, v]));

  const pricing = await previewPricing(parsed, { at: effectiveAt });
  const { __tierSources, __effectiveAt, ...pricingForTotals } = pricing as any;
  validatePricingForSubmission(pricing as any);
  validatePricingForSubmission(pricing as any);
  validatePricingForSubmission(pricing as any);
  validatePricingForSubmission(pricing as any);

  const created = await prisma.$transaction(async (tx) => {
    const settings = await tx.settings.update({
      where: { id: "default" },
      data: { quotationNumberNext: { increment: 1 } },
      select: { approvalDiscount: true, approvalMinMargin: true, quotationNumberPrefix: true, quotationNumberNext: true, quotationNumberPadding: true },
    });
    const usedNumber = settings.quotationNumberNext - 1;
    const quotationNumber = formatQuotationNumber(settings.quotationNumberPrefix, usedNumber, settings.quotationNumberPadding);

    const approvalDiscountThreshold = Number(settings.approvalDiscount);
    const approvalMinMargin = Number(settings.approvalMinMargin ?? 0);
    const approval = computeApprovalDecision({
      pricing,
      approvalDiscountThreshold,
      approvalMinMargin,
      marginLines: marginLinesFromPricing({
        parsedLines: parsed.lines,
        pricingLines: pricing.lines as any,
        variantById,
      }),
    });

    const initialStatus = "DRAFT";

    const quotation = await tx.quotation.create({
      data: {
        quotationNumber,
        status: initialStatus,
        segment: parsed.segment,
        customerId: customer.id,
        createdByUserId: args.actor.id,
        revision: 1,
        pdfTemplateId: docContext.pdfTemplateId,
        termsVersionId: docContext.termsVersionId,
        expiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : null,
        currency: parsed.currency ?? "SAR",
        internalNotes: parsed.internalNotes || null,
        customerNotes: parsed.customerNotes || null,
        quoteDiscounts: parsed.quoteDiscounts ?? [],
        fees: parsed.fees ?? [],
        taxPercent: parsed.taxPercent ?? 0,
        totalsSnapshot: {
          ...pricingForTotals,
          discountPercent: approval.discountPercent,
          maxLineDiscountPercent: approval.maxLineDiscountPercent,
          approval,
        },
        lineItems: {
          create: parsed.lines.map((l, idx) => {
            const v = variantById.get(l.variantId)!;
            return {
              productId: v.productId,
              variantId: v.id,
              skuSnapshot: v.product.sku,
              variantCodeSnapshot: v.code,
              quantity: l.quantity,
              unitPrice: typeof l.unitPrice === "number" ? l.unitPrice : Number(l.unitPrice),
              discounts: l.discounts ?? [],
              notes: l.notes || null,
              sortOrder: idx,
            };
          }),
        },
        statusHistory: {
          create: {
            fromStatus: null,
            toStatus: initialStatus,
            actorUserId: args.actor.id,
            reason: "Created draft",
          },
        },
      },
    });

    await writePricingSnapshot(tx, {
      quotationId: quotation.id,
      actorUserId: args.actor.id,
      effectiveAt,
      currency: parsed.currency ?? "SAR",
      taxPercent: parsed.taxPercent ?? 0,
      fees: parsed.fees ?? [],
      quoteDiscounts: parsed.quoteDiscounts ?? [],
      tierSources: (__tierSources ?? []) as any,
    });

    return quotation;
  });

  await bumpQuotationCreated(args.actor.id);
  return { quotation: created, pricing };
}

export async function createSubmittedQuotation(args: { input: unknown; actor: Actor; forcePendingApproval?: boolean }) {
  const parsed = CreateDraftQuotationSchema.parse(args.input);
  await assertCanAccessCustomer(parsed.customerId, args.actor);

  const effectiveAt = new Date();

  const customer = await prisma.customer.findUnique({
    where: { id: parsed.customerId },
    select: { id: true, type: true, isActive: true, deletedAt: true, pdfTemplateId: true, termsVersionId: true },
  });
  if (!customer || !customer.isActive || customer.deletedAt) throw new Error("Invalid customer.");
  const docContext = await resolveDocumentContext({ at: effectiveAt, customer });

  const variantIds = [...new Set(parsed.lines.map((l) => l.variantId))];
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: variantIds }, isActive: true, deletedAt: null, product: { isActive: true, deletedAt: null } },
    include: { product: true },
  });
  if (variants.length !== variantIds.length) throw new Error("One or more line items reference inactive products/variants.");
  const variantById = new Map(variants.map((v) => [v.id, v]));

  const pricing = await previewPricing(parsed, { at: effectiveAt });
  const { __tierSources, __effectiveAt, ...pricingForTotals } = pricing as any;

  const created = await prisma.$transaction(async (tx) => {
    const settings = await tx.settings.update({
      where: { id: "default" },
      data: { quotationNumberNext: { increment: 1 } },
      select: { approvalDiscount: true, approvalMinMargin: true, quotationNumberPrefix: true, quotationNumberNext: true, quotationNumberPadding: true },
    });
    const usedNumber = settings.quotationNumberNext - 1;
    const quotationNumber = formatQuotationNumber(settings.quotationNumberPrefix, usedNumber, settings.quotationNumberPadding);

    const approvalDiscountThreshold = Number(settings.approvalDiscount);
    const approvalMinMargin = Number(settings.approvalMinMargin ?? 0);
    const approval = computeApprovalDecision({
      pricing,
      approvalDiscountThreshold,
      approvalMinMargin,
      marginLines: marginLinesFromPricing({
        parsedLines: parsed.lines,
        pricingLines: pricing.lines as any,
        variantById,
      }),
    });

    const forcedPending = args.forcePendingApproval === true;
    const initialStatus = forcedPending || approval.needsApproval ? "PENDING_APPROVAL" : "APPROVED";

    const quotation = await tx.quotation.create({
      data: {
        quotationNumber,
        status: initialStatus,
        segment: parsed.segment,
        customerId: customer.id,
        createdByUserId: args.actor.id,
        revision: 1,
        pdfTemplateId: docContext.pdfTemplateId,
        termsVersionId: docContext.termsVersionId,
        expiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : null,
        currency: parsed.currency ?? "SAR",
        internalNotes: parsed.internalNotes || null,
        customerNotes: parsed.customerNotes || null,
        quoteDiscounts: parsed.quoteDiscounts ?? [],
        fees: parsed.fees ?? [],
        taxPercent: parsed.taxPercent ?? 0,
        totalsSnapshot: {
          ...pricingForTotals,
          discountPercent: approval.discountPercent,
          maxLineDiscountPercent: approval.maxLineDiscountPercent,
          approval,
        },
        lineItems: {
          create: parsed.lines.map((l, idx) => {
            const v = variantById.get(l.variantId)!;
            return {
              productId: v.productId,
              variantId: v.id,
              skuSnapshot: v.product.sku,
              variantCodeSnapshot: v.code,
              quantity: l.quantity,
              unitPrice: typeof l.unitPrice === "number" ? l.unitPrice : Number(l.unitPrice),
              discounts: l.discounts ?? [],
              notes: l.notes || null,
              sortOrder: idx,
            };
          }),
        },
        statusHistory: {
          create: {
            fromStatus: null,
            toStatus: initialStatus,
            actorUserId: args.actor.id,
            reason: forcedPending
              ? "Submitted and moved to Pending Approval (RFQ/technical review required)"
              : approval.needsApproval
                ? `Submitted and moved to Pending Approval (${approval.reasons.join(" • ") || "Approval required"})`
                : "Submitted and auto-approved",
          },
        },
      },
    });

    await writePricingSnapshot(tx, {
      quotationId: quotation.id,
      actorUserId: args.actor.id,
      effectiveAt,
      currency: parsed.currency ?? "SAR",
      taxPercent: parsed.taxPercent ?? 0,
      fees: parsed.fees ?? [],
      quoteDiscounts: parsed.quoteDiscounts ?? [],
      tierSources: (__tierSources ?? []) as any,
    });

    return quotation;
  });

  if (created.status === "PENDING_APPROVAL") {
    await notifyApprovalRequested({ quotationId: created.id });
  }

  await bumpQuotationCreated(args.actor.id);
  return { quotation: created, pricing };
}

export async function listQuotations(args: {
  userId: string;
  roles: string[];
  q?: string;
  status?: string;
  customerId?: string;
  createdByUserId?: string;
  page?: number;
}) {
  const page = Math.max(1, args.page ?? 1);
  const pageSize = 20;
  const skip = (page - 1) * pageSize;

  const actor: Actor = { id: args.userId, roles: args.roles };
  const scopeWhere = await quotationWhereForActor(actor);

  const where: PrismaTypes.QuotationWhereInput = { ...scopeWhere };
  if (args.q?.trim()) {
    const q = args.q.trim();
    where.AND = [
      ...(where.AND ? (Array.isArray(where.AND) ? where.AND : [where.AND]) : []),
      {
        OR: [
          { quotationNumber: { contains: q, mode: Prisma.QueryMode.insensitive } },
          { customer: { name: { contains: q, mode: Prisma.QueryMode.insensitive } } },
          { createdBy: { email: { contains: q, mode: Prisma.QueryMode.insensitive } } },
        ],
      },
    ];
  }
  if (args.status?.trim()) {
    const s = args.status.trim().toUpperCase();
    if ((Object.values(DbQuotationStatus) as string[]).includes(s)) {
      where.status = s as DbQuotationStatus;
    }
  }
  if (args.customerId?.trim()) where.customerId = args.customerId.trim();
  if (args.createdByUserId?.trim()) {
    const id = args.createdByUserId.trim();
    if (isAdmin(actor)) {
      where.createdByUserId = id;
    } else if (isManager(actor)) {
      const team = await getManagerTeamUserIds(actor.id);
      const allowed = new Set([actor.id, ...team]);
      if (allowed.has(id)) where.createdByUserId = id;
    }
  }

  const total = await prisma.quotation.count({ where });
  const items = await prisma.quotation.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: { customer: true, createdBy: true },
    take: pageSize,
    skip,
  });

  return { items, total, page, pageSize };
}

export async function approveQuotation(args: { quotationId: string; actor: Actor; reason: string }) {
  const reason = args.reason.trim();
  if (!reason) throw new Error("Reason is required.");

  await assertCanAccessQuotation(args.quotationId, args.actor);

  const { updated, approvalSeconds } = await prisma.$transaction(async (tx) => {
    const q = await tx.quotation.findUnique({ where: { id: args.quotationId } });
    if (!q) throw new Error("Quotation not found.");
    if (q.status !== "PENDING_APPROVAL") throw new Error("Quotation is not pending approval.");

    const pending = await tx.quotationStatusHistory.findFirst({
      where: { quotationId: q.id, toStatus: "PENDING_APPROVAL" },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    const approvalSeconds = pending ? Math.floor((Date.now() - pending.createdAt.getTime()) / 1000) : null;

    const updated = await tx.quotation.update({
      where: { id: args.quotationId },
      data: { status: "APPROVED" },
    });
    await tx.quotationStatusHistory.create({
      data: {
        quotationId: args.quotationId,
        fromStatus: q.status,
        toStatus: "APPROVED",
        actorUserId: args.actor.id,
        reason,
      },
    });
    await auditLog({
      tx,
      actorUserId: args.actor.id,
      entityType: "Quotation",
      entityId: args.quotationId,
      action: "APPROVED",
      metadata: { reason, before: { status: q.status }, after: { status: "APPROVED" } },
    });
    return { updated, approvalSeconds };
  });

  await notifyApprovalDecision({ quotationId: args.quotationId, decision: "APPROVED", reason });
  // Event-driven analytics (best-effort).
  void bumpQuotationApproved({ createdByUserId: updated.createdByUserId, approvalSeconds });
  return updated;
}

export async function rejectQuotation(args: { quotationId: string; actor: Actor; reason: string }) {
  const reason = args.reason.trim();
  if (!reason) throw new Error("Reason is required.");

  await assertCanAccessQuotation(args.quotationId, args.actor);

  const updated = await prisma.$transaction(async (tx) => {
    const q = await tx.quotation.findUnique({ where: { id: args.quotationId } });
    if (!q) throw new Error("Quotation not found.");
    if (q.status !== "PENDING_APPROVAL") throw new Error("Quotation is not pending approval.");

    const updated = await tx.quotation.update({
      where: { id: args.quotationId },
      data: { status: "REJECTED" },
    });
    await tx.quotationStatusHistory.create({
      data: {
        quotationId: args.quotationId,
        fromStatus: q.status,
        toStatus: "REJECTED",
        actorUserId: args.actor.id,
        reason,
      },
    });
    await auditLog({
      tx,
      actorUserId: args.actor.id,
      entityType: "Quotation",
      entityId: args.quotationId,
      action: "REJECTED",
      metadata: { reason, before: { status: q.status }, after: { status: "REJECTED" } },
    });
    return updated;
  });

  await notifyApprovalDecision({ quotationId: args.quotationId, decision: "REJECTED", reason });
  return updated;
}

export async function updateDraftQuotation(args: {
  quotationId: string;
  input: unknown;
  actor: { id: string; roles: string[] };
}) {
  const parsed = CreateDraftQuotationSchema.parse(args.input);
  const actor: Actor = { id: args.actor.id, roles: args.actor.roles };

  const effectiveAt = new Date();

  await assertCanAccessQuotation(args.quotationId, actor);
  await assertCanAccessCustomer(parsed.customerId, actor);

  const quotation = await prisma.quotation.findUnique({
    where: { id: args.quotationId },
    include: { lineItems: true },
  });
  if (!quotation) throw new Error("Quotation not found.");
  if (quotation.status !== "DRAFT") throw new Error("Only Draft quotations can be edited.");

  // Access already enforced by assertCanAccessQuotation; keep Sales self-edit protection.
  const isAdmin = args.actor.roles.includes("Admin");
  const isSalesOnly = args.actor.roles.includes("Sales") && !isAdmin && !args.actor.roles.includes("Manager");
  if (isSalesOnly && quotation.createdByUserId !== args.actor.id) throw new Error("Forbidden.");

  const customer = await prisma.customer.findUnique({
    where: { id: parsed.customerId },
    select: { id: true, type: true, isActive: true, deletedAt: true, pdfTemplateId: true, termsVersionId: true },
  });
  if (!customer || !customer.isActive || customer.deletedAt) throw new Error("Invalid customer.");
  const docContext = await resolveDocumentContext({ at: effectiveAt, customer });

  const variantIds = [...new Set(parsed.lines.map((l) => l.variantId))];
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: variantIds }, isActive: true, deletedAt: null, product: { isActive: true, deletedAt: null } },
    include: { product: true },
  });
  if (variants.length !== variantIds.length) throw new Error("One or more line items reference inactive products/variants.");
  const variantById = new Map(variants.map((v) => [v.id, v]));

  const pricing = await previewPricing(parsed, { at: effectiveAt });
  const { __tierSources, __effectiveAt, ...pricingForTotals } = pricing as any;

  return prisma.$transaction(async (tx) => {
    const settings = await tx.settings.findUnique({ where: { id: "default" } });
    if (!settings) throw new Error("Settings missing.");

    const approvalDiscountThreshold = Number(settings.approvalDiscount);
    const approvalMinMargin = Number(settings.approvalMinMargin ?? 0);
    const approval = computeApprovalDecision({
      pricing,
      approvalDiscountThreshold,
      approvalMinMargin,
      marginLines: marginLinesFromPricing({
        parsedLines: parsed.lines,
        pricingLines: pricing.lines as any,
        variantById,
      }),
    });
    const newStatus = "DRAFT";

    await tx.quotationLineItem.deleteMany({ where: { quotationId: quotation.id } });

    const updated = await tx.quotation.update({
      where: { id: quotation.id },
      data: {
        status: newStatus,
        segment: parsed.segment,
        customerId: customer.id,
        revision: { increment: 1 },
        pdfTemplateId: docContext.pdfTemplateId,
        termsVersionId: docContext.termsVersionId,
        expiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : null,
        currency: parsed.currency ?? "SAR",
        internalNotes: parsed.internalNotes || null,
        customerNotes: parsed.customerNotes || null,
        quoteDiscounts: parsed.quoteDiscounts ?? [],
        fees: parsed.fees ?? [],
        taxPercent: parsed.taxPercent ?? 0,
        totalsSnapshot: {
          ...pricingForTotals,
          discountPercent: approval.discountPercent,
          maxLineDiscountPercent: approval.maxLineDiscountPercent,
          approval,
        },
        lineItems: {
          create: parsed.lines.map((l, idx) => {
            const v = variantById.get(l.variantId)!;
            return {
              productId: v.productId,
              variantId: v.id,
              skuSnapshot: v.product.sku,
              variantCodeSnapshot: v.code,
              quantity: l.quantity,
              unitPrice: typeof l.unitPrice === "number" ? l.unitPrice : Number(l.unitPrice),
              discounts: l.discounts ?? [],
              notes: l.notes || null,
              sortOrder: idx,
            };
          }),
        },
      },
    });

    await writePricingSnapshot(tx, {
      quotationId: quotation.id,
      actorUserId: args.actor.id,
      effectiveAt,
      currency: parsed.currency ?? "SAR",
      taxPercent: parsed.taxPercent ?? 0,
      fees: parsed.fees ?? [],
      quoteDiscounts: parsed.quoteDiscounts ?? [],
      tierSources: (__tierSources ?? []) as any,
    });

    await tx.quotationStatusHistory.create({
      data: {
        quotationId: quotation.id,
        fromStatus: quotation.status,
        toStatus: newStatus,
        actorUserId: args.actor.id,
        reason: "Updated draft",
      },
    });

    return { quotation: updated, pricing };
  });
}

export async function submitDraftQuotation(args: {
  quotationId: string;
  input: unknown;
  actor: { id: string; roles: string[] };
}) {
  const parsed = CreateDraftQuotationSchema.parse(args.input);
  const actor: Actor = { id: args.actor.id, roles: args.actor.roles };

  const effectiveAt = new Date();

  await assertCanAccessQuotation(args.quotationId, actor);
  await assertCanAccessCustomer(parsed.customerId, actor);

  const quotation = await prisma.quotation.findUnique({
    where: { id: args.quotationId },
    include: { lineItems: true },
  });
  if (!quotation) throw new Error("Quotation not found.");
  if (quotation.status !== "DRAFT") throw new Error("Only Draft quotations can be submitted.");

  const isAdmin = args.actor.roles.includes("Admin");
  const isSalesOnly = args.actor.roles.includes("Sales") && !isAdmin && !args.actor.roles.includes("Manager");
  if (isSalesOnly && quotation.createdByUserId !== args.actor.id) throw new Error("Forbidden.");

  const customer = await prisma.customer.findUnique({
    where: { id: parsed.customerId },
    select: { id: true, type: true, isActive: true, deletedAt: true, pdfTemplateId: true, termsVersionId: true },
  });
  if (!customer || !customer.isActive || customer.deletedAt) throw new Error("Invalid customer.");
  const docContext = await resolveDocumentContext({ at: effectiveAt, customer });

  const variantIds = [...new Set(parsed.lines.map((l) => l.variantId))];
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: variantIds }, isActive: true, deletedAt: null, product: { isActive: true, deletedAt: null } },
    include: { product: true },
  });
  if (variants.length !== variantIds.length) throw new Error("One or more line items reference inactive products/variants.");
  const variantById = new Map(variants.map((v) => [v.id, v]));

  const pricing = await previewPricing(parsed, { at: effectiveAt });
  const { __tierSources, __effectiveAt, ...pricingForTotals } = pricing as any;

    const result = await prisma.$transaction(async (tx) => {
      const settings = await tx.settings.findUnique({ where: { id: "default" } });
      if (!settings) throw new Error("Settings missing.");

      const approvalDiscountThreshold = Number(settings.approvalDiscount);
    const approvalMinMargin = Number(settings.approvalMinMargin ?? 0);
    const approval = computeApprovalDecision({
      pricing,
      approvalDiscountThreshold,
      approvalMinMargin,
      marginLines: marginLinesFromPricing({
        parsedLines: parsed.lines,
        pricingLines: pricing.lines as any,
        variantById,
      }),
    });
      const newStatus = approval.needsApproval ? "PENDING_APPROVAL" : "APPROVED";

      await tx.quotationLineItem.deleteMany({ where: { quotationId: quotation.id } });

      const updated = await tx.quotation.update({
        where: { id: quotation.id },
        data: {
          status: newStatus,
          segment: parsed.segment,
          customerId: customer.id,
          revision: { increment: 1 },
          pdfTemplateId: docContext.pdfTemplateId,
          termsVersionId: docContext.termsVersionId,
          expiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : null,
        currency: parsed.currency ?? "SAR",
        internalNotes: parsed.internalNotes || null,
        customerNotes: parsed.customerNotes || null,
        quoteDiscounts: parsed.quoteDiscounts ?? [],
        fees: parsed.fees ?? [],
        taxPercent: parsed.taxPercent ?? 0,
        totalsSnapshot: {
          ...pricingForTotals,
          discountPercent: approval.discountPercent,
          maxLineDiscountPercent: approval.maxLineDiscountPercent,
          approval,
        },
        lineItems: {
          create: parsed.lines.map((l, idx) => {
            const v = variantById.get(l.variantId)!;
            return {
              productId: v.productId,
              variantId: v.id,
              skuSnapshot: v.product.sku,
              variantCodeSnapshot: v.code,
              quantity: l.quantity,
              unitPrice: typeof l.unitPrice === "number" ? l.unitPrice : Number(l.unitPrice),
              discounts: l.discounts ?? [],
              notes: l.notes || null,
              sortOrder: idx,
            };
          }),
        },
      },
    });

    await writePricingSnapshot(tx, {
      quotationId: quotation.id,
      actorUserId: args.actor.id,
      effectiveAt,
      currency: parsed.currency ?? "SAR",
      taxPercent: parsed.taxPercent ?? 0,
      fees: parsed.fees ?? [],
      quoteDiscounts: parsed.quoteDiscounts ?? [],
      tierSources: (__tierSources ?? []) as any,
    });

    await tx.quotationStatusHistory.create({
      data: {
        quotationId: quotation.id,
        fromStatus: quotation.status,
        toStatus: newStatus,
        actorUserId: args.actor.id,
        reason: approval.needsApproval
          ? `Submitted and moved to Pending Approval (${approval.reasons.join(" • ") || "Approval required"})`
          : "Submitted and auto-approved",
      },
    });

    return { quotation: updated, pricing };
  });

  if (result.quotation.status === "PENDING_APPROVAL") {
    await notifyApprovalRequested({ quotationId: result.quotation.id });
  }

  return result;
}

function percentFromCents(numerator: bigint, denominator: bigint) {
  if (denominator <= 0n) return 0;
  return Number((numerator * 10000n) / denominator) / 100;
}

function variantCostCents(variant: { basePrice: any }) {
  const raw = process.env.APPROVAL_MARGIN_USE_BASEPRICE_AS_COST;
  const useBaseAsCost = raw === undefined ? true : raw.trim() === "1" || raw.trim().toLowerCase() === "true";
  if (!useBaseAsCost) return null;
  try {
    return parseToCents(variant.basePrice);
  } catch {
    return null;
  }
}

type ApprovalDecision = {
  discountPercent: number;
  maxLineDiscountPercent: number;
  marginPercent: number | null;
  marginUnknown: boolean;
  needsApproval: boolean;
  reasons: string[];
  thresholds: { discount: number; margin: number };
};

export function computeApprovalDecision(args: {
  pricing: { subtotal: string; discountTotal: string; lines: Array<{ lineSubtotal: string; lineDiscount: string; lineTotal: string }> };
  approvalDiscountThreshold: number;
  approvalMinMargin: number;
  marginLines: Array<{ quantity: number; revenueCents: bigint; costCents: bigint | null }>;
}): ApprovalDecision {
  const subtotalCents = parseToCents(args.pricing.subtotal);
  const discountCents = parseToCents(args.pricing.discountTotal);
  const discountPercent = percentFromCents(discountCents, subtotalCents);

  let maxLineDiscountPercent = 0;
  for (const line of args.pricing.lines) {
    const lineSubtotalCents = parseToCents(line.lineSubtotal);
    const lineDiscountCents = parseToCents(line.lineDiscount);
    const p = percentFromCents(lineDiscountCents, lineSubtotalCents);
    if (p > maxLineDiscountPercent) maxLineDiscountPercent = p;
  }

  const discountNeedsApproval =
    args.approvalDiscountThreshold > 0 &&
    (discountPercent >= args.approvalDiscountThreshold || maxLineDiscountPercent >= args.approvalDiscountThreshold);

  const revenueTotal = args.marginLines.reduce((acc, l) => acc + l.revenueCents, 0n);
  const costsUnknown = args.marginLines.some((l) => l.costCents === null);
  const marginUnknown = revenueTotal <= 0n || costsUnknown;

  let marginPercent: number | null = null;
  if (!marginUnknown) {
    const costTotal = args.marginLines.reduce((acc, l) => acc + (l.costCents ?? 0n) * BigInt(l.quantity), 0n);
    const marginCents = revenueTotal - costTotal;
    marginPercent = percentFromCents(marginCents, revenueTotal);
  }

  const marginNeedsApproval =
    args.approvalMinMargin > 0 && (marginUnknown || (marginPercent !== null && marginPercent < args.approvalMinMargin));
  const needsApproval = discountNeedsApproval || marginNeedsApproval || marginUnknown;

  const reasons: string[] = [];
  if (discountNeedsApproval)
    reasons.push(`Discount ${discountPercent.toFixed(2)}% / max line ${maxLineDiscountPercent.toFixed(2)}% >= ${args.approvalDiscountThreshold}%`);
  if (marginUnknown) reasons.push("Margin unknown (cost not available)");
  else if (marginNeedsApproval && marginPercent !== null) reasons.push(`Margin ${marginPercent.toFixed(2)}% < ${args.approvalMinMargin}%`);

  return {
    discountPercent,
    maxLineDiscountPercent,
    marginPercent,
    marginUnknown,
    needsApproval,
    reasons,
    thresholds: { discount: args.approvalDiscountThreshold, margin: args.approvalMinMargin },
  };
}

export function canSendQuotation(quotation: { status: DbQuotationStatus | string; technicalReviewStatus?: DbTechnicalReviewStatus | string | null }) {
  if (quotation.status !== "APPROVED") {
    return { ok: false, reason: "Cannot send: quotation is not approved." };
  }
  if (quotation.technicalReviewStatus && quotation.technicalReviewStatus !== "COMPLETED") {
    return { ok: false, reason: "Cannot send: technical review is not completed." };
  }
  return { ok: true as const, reason: null as const };
}
