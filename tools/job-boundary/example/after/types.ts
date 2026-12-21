export type AllocationInput = {
  skus: Array<{ id: string; priority: number; demand: number[] }>;
  warehouses: Array<{ id: string; capacity: number }>;
};

export type AllocationOutput = {
  lines: Array<[sku: string, allocated: number, unmet: number]>;
  unmet: number;
};
