import { describe, expect, it } from "vitest";
import { computeApprovalDecision } from "@/lib/services/quotations";

const basePricing = {
  subtotal: "100.00",
  discountTotal: "0.00",
  lines: [{ lineSubtotal: "100.00", lineDiscount: "0.00", lineTotal: "100.00" }],
};

describe("computeApprovalDecision", () => {
  it("forces approval when margin is unknown", () => {
    const res = computeApprovalDecision({
      pricing: basePricing,
      approvalDiscountThreshold: 5,
      approvalMinMargin: 10,
      marginLines: [{ quantity: 1, revenueCents: 10000n, costCents: null }],
    });
    expect(res.needsApproval).toBe(true);
    expect(res.marginUnknown).toBe(true);
  });

  it("requires approval when discount exceeds threshold", () => {
    const res = computeApprovalDecision({
      pricing: {
        subtotal: "100.00",
        discountTotal: "30.00",
        lines: [{ lineSubtotal: "100.00", lineDiscount: "30.00", lineTotal: "70.00" }],
      },
      approvalDiscountThreshold: 10,
      approvalMinMargin: 0,
      marginLines: [{ quantity: 1, revenueCents: 7000n, costCents: 1000n }],
    });
    expect(res.needsApproval).toBe(true);
    expect(res.reasons.join(" ")).toContain("Discount");
  });

  it("approves when discount and margin meet thresholds", () => {
    const res = computeApprovalDecision({
      pricing: basePricing,
      approvalDiscountThreshold: 10,
      approvalMinMargin: 5,
      marginLines: [{ quantity: 1, revenueCents: 10000n, costCents: 2000n }],
    });
    expect(res.needsApproval).toBe(false);
    expect(res.marginUnknown).toBe(false);
    expect(res.marginPercent).toBeCloseTo(80);
  });

  it("requires approval when margin below min", () => {
    const res = computeApprovalDecision({
      pricing: basePricing,
      approvalDiscountThreshold: 50,
      approvalMinMargin: 20,
      marginLines: [{ quantity: 1, revenueCents: 10000n, costCents: 9500n }],
    });
    expect(res.needsApproval).toBe(true);
    expect(res.marginPercent).toBeCloseTo(5);
    expect(res.reasons.join(" ")).toMatch(/margin/i);
  });
});
