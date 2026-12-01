"use server";

import { bindOperation } from "@/server/operations/web";
import * as operations from "@/server/operations/inventory/stock";

const purchaseFromBrowser = {
  ...operations.addPurchase,
  input: operations.addPurchase.input.transform(input => {
    // Guarded receipts must reach the operation's account check and payload-bound receipt table
    // even when an older client supplies the generic browser replay key.
    if (input.expectedAccountId === undefined) return input;
    return { ...input, requestId: input.requestId ?? input.idempotencyKey, idempotencyKey: undefined };
  }),
};
export const addPurchase = bindOperation(purchaseFromBrowser, false);
export const setShoppingRequest = bindOperation(operations.setShoppingRequest, false);
export const recordUse = bindOperation(operations.recordUse, false);
export const stockTake = bindOperation(operations.stockTake, false);
export const explodeKit = bindOperation(operations.explodeKit, false);
export const undoExplode = bindOperation(operations.undoExplode, false);
export const correctTransaction = bindOperation(operations.correctTransaction, false);
export const setEstimate = bindOperation(operations.setEstimate, false);
