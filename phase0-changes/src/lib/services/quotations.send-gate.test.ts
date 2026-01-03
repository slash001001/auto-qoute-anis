import { describe, it, expect } from "vitest";
import { canSendQuotation } from "./quotations";

describe("canSendQuotation", () => {
  it("blocks when status is not approved", () => {
    const res = canSendQuotation({ status: "DRAFT", technicalReviewStatus: "PENDING" });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/not approved/i);
  });

  it("blocks when technical review is pending", () => {
    const res = canSendQuotation({ status: "APPROVED", technicalReviewStatus: "PENDING" });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/technical review/i);
  });

  it("allows when approved and technical review completed", () => {
    const res = canSendQuotation({ status: "APPROVED", technicalReviewStatus: "COMPLETED" });
    expect(res.ok).toBe(true);
    expect(res.reason).toBeNull();
  });
});
