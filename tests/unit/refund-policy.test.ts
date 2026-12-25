
import { describe, expect, it } from "vitest";
import { calculateRefund } from "../../src/modules/payments/refund-policy.js";

describe("Refund policy", () => {
  const capturedAmount = 50_000; // ₹500 in paise

  describe("Customer cancellation", () => {
    it("gives a 100% refund when the order is PLACED", () => {
      expect(
        calculateRefund("PLACED", "CUSTOMER", capturedAmount)
      ).toEqual({
        percentage: 100,
        amountPaise: 50_000
      });
    });

    it("gives an 80% refund when the order is ACCEPTED", () => {
      expect(
        calculateRefund("ACCEPTED", "CUSTOMER", capturedAmount)
      ).toEqual({
        percentage: 80,
        amountPaise: 40_000
      });
    });

    it("gives a 50% refund when the order is READY", () => {
      expect(
        calculateRefund("READY", "CUSTOMER", capturedAmount)
      ).toEqual({
        percentage: 50,
        amountPaise: 25_000
      });
    });
  });

  describe("Restaurant cancellation", () => {
    it.each(["PLACED", "ACCEPTED", "READY"] as const)(
      "gives a 100% refund when the order is %s",
      status => {
        expect(
          calculateRefund(status, "RESTAURANT", capturedAmount)
        ).toEqual({
          percentage: 100,
          amountPaise: 50_000
        });
      }
    );
  });

  describe("Payment and cancellation restrictions", () => {
    it("does not refund an unpaid order", () => {
      expect(
        calculateRefund("PENDING_PAYMENT", "CUSTOMER", capturedAmount)
      ).toEqual({
        percentage: 0,
        amountPaise: 0
      });
    });

    it("rejects customer cancellation after pickup", () => {
      expect(() =>
        calculateRefund(
          "PICKED_UP" as never,
          "CUSTOMER",
          capturedAmount
        )
      ).toThrow("Cancellation is not allowed");
    });

    it("rejects invalid captured amounts", () => {
      expect(() =>
        calculateRefund("PLACED", "CUSTOMER", -100)
      ).toThrow("Captured payment amount is invalid.");
    });

    it("rejects fractional paise amounts", () => {
      expect(() =>
        calculateRefund("PLACED", "CUSTOMER", 100.5)
      ).toThrow("Captured payment amount is invalid.");
    });
  });
});
