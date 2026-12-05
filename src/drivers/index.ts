import { sqliteDriver } from "./sqlite.ts";
import type { Driver } from "./types.ts";

export { catalog, driverInfo } from "./catalog.ts";

/**
 * Drivers that can connect. The others in the catalog arrive with their milestones; plugin
 * drivers join this list in 0.6.
 */
export const drivers: ReadonlyMap<string, Driver> = new Map([
  [sqliteDriver.info.id, sqliteDriver],
]);

export function getDriver(id: string): Driver | undefined {
  return drivers.get(id);
}
