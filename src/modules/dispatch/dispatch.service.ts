
import { AppError } from "../../shared/errors/app-error.js";

export async function getMyOffers(_userId: string) {
  throw new AppError(
    501,
    "DISPATCH_NOT_IMPLEMENTED",
    "Dispatch offers are not implemented yet."
  );
}

export async function acceptOffer(
  _userId: string,
  _offerId: string
) {
  throw new AppError(
    501,
    "DISPATCH_NOT_IMPLEMENTED",
    "Offer acceptance is not implemented yet."
  );
}

export async function rejectOffer(
  _userId: string,
  _offerId: string
) {
  throw new AppError(
    501,
    "DISPATCH_NOT_IMPLEMENTED",
    "Offer rejection is not implemented yet."
  );
}
