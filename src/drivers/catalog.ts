/**
 * Connection-form descriptions for every engine unisql 1.0 supports. A connection can be created
 * or imported for any of them; connecting needs the driver itself, which arrives with its
 * milestone (see `drivers` in index.ts).
 */
import { kvFields, noCapabilities, password } from "./fields.ts";
import {
  mariadbDriver,
  mariadbSocketDriver,
  mysqlDriver,
  mysqlSocketDriver,
} from "./mysql.ts";
import { postgresDriver, postgresSocketDriver } from "./postgres.ts";
import { sqliteDriver } from "./sqlite.ts";
import type { DriverInfo } from "./types.ts";

export const catalog: readonly DriverInfo[] = [
  postgresDriver.info,
  mysqlDriver.info,
  mariadbDriver.info,
  sqliteDriver.info,
  postgresSocketDriver.info,
  mysqlSocketDriver.info,
  mariadbSocketDriver.info,
  {
    id: "redis",
    name: "Redis",
    model: "keyvalue",
    capabilities: noCapabilities,
    fields: kvFields,
  },
  {
    id: "valkey",
    name: "Valkey",
    model: "keyvalue",
    capabilities: noCapabilities,
    fields: kvFields,
  },
  {
    id: "mongodb",
    name: "MongoDB",
    model: "document",
    capabilities: noCapabilities,
    fields: [
      {
        key: "uri",
        label: "URI (without credentials)",
        type: "text",
        required: true,
        placeholder: "mongodb://localhost:27017",
      },
      { key: "database", label: "Database", type: "text" },
      { key: "user", label: "User", type: "text" },
      password,
    ],
  },
];

export function driverInfo(id: string): DriverInfo | undefined {
  return catalog.find((d) => d.id === id);
}
