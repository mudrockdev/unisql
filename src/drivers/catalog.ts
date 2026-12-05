/**
 * Connection-form descriptions for every engine unisql 1.0 supports. A connection can be created
 * or imported for any of them; connecting needs the driver itself, which arrives with its
 * milestone (see `implementedDrivers` in index.ts).
 */
import { sqliteDriver } from "./sqlite.ts";
import type { Capabilities, DriverInfo, FieldSpec } from "./types.ts";

const none: Capabilities = {
  schemas: false,
  views: false,
  routines: false,
  triggers: false,
  transactions: false,
  explain: false,
  readOnly: false,
  cancel: false,
  tls: false,
  ssh: false,
  unixSocket: false,
};

const password: FieldSpec = {
  key: "password",
  label: "Password",
  type: "password",
  secret: true,
};

function server(port: number, extra: FieldSpec[] = []): FieldSpec[] {
  return [
    {
      key: "host",
      label: "Host",
      type: "text",
      required: true,
      default: "localhost",
    },
    { key: "port", label: "Port", type: "number", default: port },
    ...extra,
    password,
  ];
}

const sqlFields = (port: number) =>
  server(port, [
    { key: "database", label: "Database", type: "text" },
    { key: "user", label: "User", type: "text" },
  ]);

const kvFields = server(6379, [
  { key: "database", label: "Database index", type: "number", default: 0 },
  { key: "user", label: "User (ACL)", type: "text" },
  { key: "tls", label: "TLS", type: "boolean", default: false },
]);

export const catalog: readonly DriverInfo[] = [
  {
    id: "postgres",
    name: "PostgreSQL",
    model: "relational",
    capabilities: none,
    fields: sqlFields(5432),
  },
  {
    id: "mysql",
    name: "MySQL",
    model: "relational",
    capabilities: none,
    fields: sqlFields(3306),
  },
  {
    id: "mariadb",
    name: "MariaDB",
    model: "relational",
    capabilities: none,
    fields: sqlFields(3306),
  },
  sqliteDriver.info,
  {
    id: "redis",
    name: "Redis",
    model: "keyvalue",
    capabilities: none,
    fields: kvFields,
  },
  {
    id: "valkey",
    name: "Valkey",
    model: "keyvalue",
    capabilities: none,
    fields: kvFields,
  },
  {
    id: "mongodb",
    name: "MongoDB",
    model: "document",
    capabilities: none,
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
