/**
 * The schema explorer's data for one connected connection, loaded lazily: the schema list on
 * connect, a schema's objects when it is expanded, a table's columns, keys and indexes when the
 * table is expanded.
 *
 * Tree node ids are `kind:connectionId:[…path]`, with the path as JSON so names can hold any
 * character. Connection ids are UUIDs, so they never contain `:`.
 */
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import type {
  ColumnInfo,
  IndexInfo,
  KeyInfo,
  RoutineInfo,
  TableInfo,
  TableRef,
  TriggerInfo,
} from "../drivers/types.ts";

export interface SchemaObjects {
  /** Tables, then views. */
  tables: TableInfo[];
  routines: RoutineInfo[];
  triggers: TriggerInfo[];
}

export interface TableDetails {
  columns: ColumnInfo[];
  keys: KeyInfo[];
  indexes: IndexInfo[];
}

export class Explorer {
  schemas = $state<string[]>([]);
  /** By schema name. Values are replaced, never mutated. */
  readonly objects = new SvelteMap<string, SchemaObjects>();
  /** By `tableKey`. */
  readonly details = new SvelteMap<string, TableDetails>();
  /** Node ids being loaded. */
  readonly loading = new SvelteSet<string>();
  /** Node ids whose last load failed; not retried until refreshed or expanded again. */
  readonly failed = new SvelteSet<string>();

  /** With a single schema the tree leaves the schema level out. */
  get flat(): boolean {
    return this.schemas.length === 1;
  }
}

export const tableKey = (table: TableRef): string =>
  JSON.stringify([table.schema ?? "", table.name]);

export type NodeKind =
  | "conn"
  | "schema"
  | "table"
  | "column"
  | "keys"
  | "key"
  | "indexes"
  | "index"
  | "routines"
  | "routine"
  | "triggers"
  | "trigger"
  | "info";

export interface NodeRef {
  kind: NodeKind;
  connectionId: string;
  path: (string | number)[];
}

export function nodeId(
  kind: NodeKind,
  connectionId: string,
  ...path: (string | number)[]
): string {
  return kind === "conn"
    ? `conn:${connectionId}`
    : `${kind}:${connectionId}:${JSON.stringify(path)}`;
}

export function parseNodeId(id: string): NodeRef | null {
  const match = /^([a-z]+):([^:]+)(?::(.*))?$/s.exec(id);
  if (!match) return null;
  let path: (string | number)[] = [];
  if (match[3] !== undefined) {
    try {
      path = JSON.parse(match[3]);
    } catch {
      return null;
    }
  }
  return {
    kind: match[1] as NodeKind,
    connectionId: match[2]!,
    path,
  };
}
