/** Connection-form fields and capability sets that several drivers share. */
import type { Capabilities, FieldSpec } from "./types.ts";

export const noCapabilities: Capabilities = {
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

export const password: FieldSpec = {
  key: "password",
  label: "Password",
  type: "password",
  secret: true,
};

export function server(port: number, extra: FieldSpec[] = []): FieldSpec[] {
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

export const sqlFields = (port: number) =>
  server(port, [
    { key: "database", label: "Database", type: "text" },
    { key: "user", label: "User", type: "text" },
  ]);

export const kvFields = server(6379, [
  { key: "database", label: "Database index", type: "number", default: 0 },
  { key: "user", label: "User (ACL)", type: "text" },
  { key: "tls", label: "TLS", type: "boolean", default: false },
]);
