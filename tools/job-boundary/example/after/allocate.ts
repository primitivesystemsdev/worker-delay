// The worker receives a bounded snapshot. It needs no credentials or clients.
import type { AllocationInput, AllocationOutput } from "./types.js";

function id(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function count(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

// Assumes JSON-decoded data. Also bound the payload before decoding it.
export function parseAllocationInput(value: unknown): AllocationInput {
  const v = value as AllocationInput;
  if (!v || !Array.isArray(v.skus) || !Array.isArray(v.warehouses)) throw new TypeError("invalid snapshot");
  if (v.skus.length > 5000 || v.warehouses.length > 64) throw new RangeError("snapshot too large");
  const seen = new Set<string>();
  for (const sku of v.skus) {
    if (!id(sku?.id) || seen.has(sku.id) || !count(sku.priority, 1000) ||
        !Array.isArray(sku.demand) || sku.demand.length > 365 || !sku.demand.every((n) => count(n, 1e6))) {
      throw new TypeError("invalid SKU");
    }
    seen.add(sku.id);
  }
  seen.clear();
  for (const warehouse of v.warehouses) {
    if (!id(warehouse?.id) || seen.has(warehouse.id) || !count(warehouse.capacity, 1e9)) throw new TypeError("invalid warehouse");
    seen.add(warehouse.id);
  }
  return { skus: v.skus, warehouses: v.warehouses };
}

export function allocate(input: AllocationInput): AllocationOutput {
  let capacity = input.warehouses.reduce((sum, w) => sum + w.capacity, 0);
  const lines: AllocationOutput["lines"] = [];
  // Break priority ties by code unit so host locales cannot change the result.
  const sorted = [...input.skus].sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const sku of sorted) {
    const demand = sku.demand.reduce((sum, n) => sum + n, 0);
    const allocated = Math.min(capacity, demand);
    capacity -= allocated;
    lines.push([sku.id, allocated, demand - allocated]);
  }
  return { lines, unmet: lines.reduce((sum, [, , n]) => sum + n, 0) };
}
