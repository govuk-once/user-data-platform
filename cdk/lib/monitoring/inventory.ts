import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MonitoringInventory } from '../utils/discover-monitored-resources.js';

/**
 * The Lambdas and tables to monitor, discovered by `cdk/scripts/discover-
 * monitoring.ts` before a deploy. Empty when it hasn't run (e.g. cdk destroy).
 */
export function loadMonitoringInventory(): MonitoringInventory {
  // MONITORING_INVENTORY_PATH lets the template snapshot tests pin the
  // inventory to a fixture instead of whatever was last discovered locally.
  const inventoryPath =
    process.env.MONITORING_INVENTORY_PATH ??
    path.resolve(__dirname, '../../.generated/monitoring-inventory.json');

  if (!fs.existsSync(inventoryPath)) {
    return { lambdaNames: [], tableNames: [] };
  }

  return JSON.parse(fs.readFileSync(inventoryPath, 'utf8')) as MonitoringInventory;
}
