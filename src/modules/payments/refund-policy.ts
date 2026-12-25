
import { AppError } from "../../shared/errors/app-error.js";

type CancellationInitiator = "CUSTOMER" | "RESTAURANT";

type CancellableOrderStatus =
  | "PENDING_PAYMENT"
  | "PLACED"
  | "ACCEPTED"
  | "READY";

interface RefundCalculation {
  percentage: number;
  amountPaise: number;
}

const CUSTOMER_REFUND_PERCENTAGES: Record<string, number> = {
  PLACED: 100,
  ACCEPTED: 80,
  READY: 50
};

export function calculateRefund(
  orderStatus: CancellableOrderStatus,
  initiator: CancellationInitiator,
  capturedAmountPaise: number
): RefundCalculation {
  if (
    !Number.isSafeInteger(capturedAmountPaise) ||
    capturedAmountPaise < 0
  ) {
    throw new AppError(
      422,
      "INVALID_CAPTURED_AMOUNT",
      "Captured payment amount is invalid."
    );
  }

  if (orderStatus === "PENDING_PAYMENT") {
    return {
      percentage: 0,
      amountPaise: 0
    };
  }

  let percentage: number;

  if (initiator === "RESTAURANT") {
    percentage = 100;
  } else {
    percentage = CUSTOMER_REFUND_PERCENTAGES[orderStatus] ?? -1;
  }

  if (percentage < 0) {
    throw new AppError(
      409,
      "CANCELLATION_NOT_ALLOWED",
      `Cancellation is not allowed for order status ${orderStatus}.`
    );
  }

  const amountPaise = Math.round(
    (capturedAmountPaise * percentage) / 100
  );

  if (
    !Number.isSafeInteger(amountPaise) ||
    amountPaise > capturedAmountPaise
  ) {
    throw new AppError(
      422,
      "INVALID_REFUND_AMOUNT",
      "Calculated refund amount is invalid."
    );
  }

  return {
    percentage,
    amountPaise
  };
}
