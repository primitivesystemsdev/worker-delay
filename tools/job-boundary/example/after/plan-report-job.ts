// AFTER. The application owns the snapshot, tenant scope and conditional write.
// Keep the local call until a worker demonstrably improves the workload.
import { Pool } from "pg";
import type { Job } from "bullmq";
import { allocate, parseAllocationInput } from "./allocate.js";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

type PlanJob = { tenantId: string; planId: string; sourceVersion: number };

export async function processPlanReport(job: Job<PlanJob>): Promise<void> {
  const { tenantId, planId, sourceVersion } = job.data;
  const { rows } = await pool.query(
    "select skus, warehouses from plan_sources where tenant_id = $1 and plan_id = $2 and source_version = $3",
    [tenantId, planId, sourceVersion],
  );
  if (rows.length === 0) return; // the plan changed or was removed: nothing to compute

  const output = allocate(parseAllocationInput({ skus: rows[0].skus, warehouses: rows[0].warehouses }));

  // Assumes a unique key on (tenant_id, plan_id, source_version).
  // The source must still match at the statement snapshot.
  await pool.query(
    `insert into allocation_reports (tenant_id, plan_id, source_version, output)
     select $1, $2, $3, $4 where exists (
       select 1 from plan_sources where tenant_id = $1 and plan_id = $2 and source_version = $3)
     on conflict (tenant_id, plan_id, source_version) do nothing`,
    [tenantId, planId, sourceVersion, JSON.stringify(output)],
  );
}
