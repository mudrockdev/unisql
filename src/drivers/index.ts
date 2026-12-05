import {
  mariadbDriver,
  mariadbSocketDriver,
  mysqlDriver,
  mysqlSocketDriver,
} from "./mysql.ts";
import { postgresDriver, postgresSocketDriver } from "./postgres.ts";
import { sqliteDriver } from "./sqlite.ts";
import type { Driver } from "./types.ts";

export { catalog, driverInfo } from "./catalog.ts";

/**
 * Drivers that can connect. The others in the catalog arrive with their milestones; plugin
 * drivers join this list in 0.6.
 */
export const drivers: ReadonlyMap<string, Driver> = new Map(
  [
    postgresDriver,
    mysqlDriver,
    mariadbDriver,
    sqliteDriver,
    postgresSocketDriver,
    mysqlSocketDriver,
    mariadbSocketDriver,
  ].map((d) => [d.info.id, d]),
);

export function getDriver(id: string): Driver | undefined {
  return drivers.get(id);
}
