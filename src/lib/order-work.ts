import { calculateTotalQuantity, PRODUCT_COLUMNS } from "@/lib/catalog";
import { emptyQuantities } from "@/lib/order-quantities";
import type { DeliveryQuantities, OrderRecord } from "@/lib/types";

// Existing category fields always include both kinds of work. A missing
// breakdown means an older order, whose notes cannot establish the split.
export function newWork(order: OrderRecord) {
  const values = emptyQuantities();
  for (const { key } of PRODUCT_COLUMNS) {
    values[key] = order[key] - (order.alterations?.[key] ?? 0);
  }
  return values;
}

export function validAlterations(totals: DeliveryQuantities, alterations: DeliveryQuantities) {
  return PRODUCT_COLUMNS.every(({ key }) =>
    Number.isSafeInteger(totals[key]) && Number.isSafeInteger(alterations[key]) &&
    alterations[key] >= 0 && alterations[key] <= totals[key]
  ) && Number.isSafeInteger(calculateTotalQuantity(totals));
}

function count(value: FormDataEntryValue | null) {
  if (value === "" || value === null) return 0;
  return typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : NaN;
}

export function readOrderWork(form: FormData) {
  const totals = emptyQuantities();
  const split = PRODUCT_COLUMNS.some(({ key }) => form.has("alter." + key));
  const alterations = emptyQuantities();
  for (const { key } of PRODUCT_COLUMNS) {
    if (split && (!form.has(key) || !form.has("alter." + key))) return null;
    alterations[key] = count(form.get("alter." + key));
    totals[key] = count(form.get(key)) + alterations[key];
  }
  if (!validAlterations(totals, alterations) ||
      (split && calculateTotalQuantity(totals) === 0)) return null;
  return { ...totals, alterations: split ? alterations : undefined };
}

export function csvAlterations(cell: (name: string) => string) {
  if (!PRODUCT_COLUMNS.some(({ label }) => cell("修改" + label))) return;
  const values = emptyQuantities();
  for (const { key, label } of PRODUCT_COLUMNS) {
    values[key] = count(cell("修改" + label));
  }
  return values;
}
