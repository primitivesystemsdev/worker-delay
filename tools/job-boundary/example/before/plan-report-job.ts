// BEFORE. A processor combines database access, allocation and progress writes.
import { Pool } from "pg";
import type { Job } from "bullmq";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
type PlanJob = { tenantId: string; planId: string; sourceVersion: number };
type Sku = { id: string; priority: number; demand: number[] };

export async function processPlanReport(job: Job<PlanJob>): Promise<void> {
  const { tenantId, planId, sourceVersion } = job.data;
  const { rows } = await pool.query(
    "select skus, warehouses from plan_sources where tenant_id = $1 and plan_id = $2 and source_version = $3",
    [tenantId, planId, sourceVersion],
  );
  if (!rows.length) return;
  const skus: Sku[] = rows[0].skus;
  const warehouses: { capacity: number }[] = rows[0].warehouses;
  let capacity = warehouses.reduce((sum, w) => sum + w.capacity, 0);
  const lines: Array<[string, number, number]> = [];
  const sorted = [...skus].sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const sku of sorted) {
    const demand = sku.demand.reduce((sum, n) => sum + n, 0);
    const allocated = Math.min(capacity, demand);
    capacity -= allocated;
    lines.push([sku.id, allocated, demand - allocated]);
    // A retry after a crash counts already processed SKUs again.
    await pool.query("update plan_progress set done = done + 1 where tenant_id = $1 and plan_id = $2", [tenantId, planId]);
  }
  const output = { lines, unmet: lines.reduce((sum, [, , n]) => sum + n, 0) };
  await pool.query(
    "insert into allocation_reports (tenant_id, plan_id, source_version, output) values ($1, $2, $3, $4)",
    [tenantId, planId, sourceVersion, JSON.stringify(output)],
  );
}
