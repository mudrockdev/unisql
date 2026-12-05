/**
 * Builds the sidebar tree from the app state: connections → schemas → tables and views (then
 * routines and triggers) → columns, keys and indexes. A connection with a single schema leaves
 * the schema level out.
 */
import type { TreeNode } from "mudui";
import { nodeId, tableKey, type Explorer } from "../app/explorer.svelte.ts";
import type { AppState } from "../app/state.svelte.ts";
import { driverInfo } from "../drivers/index.ts";
import type { KeyInfo, TableInfo } from "../drivers/types.ts";

export type ExplorerItem =
  | { type: "connection"; id: string }
  | { type: "table"; connectionId: string; table: TableInfo };

type Node = TreeNode<ExplorerItem>;

export interface ExplorerTree {
  nodes: Node[];
  /** Nodes that hold filter matches, opened while the filter is set. */
  forced: string[];
}

const MUTED = "gray";

/** Hints are drawn in full, so long ones would push the label out of the sidebar. */
function short(text: string, max = 14): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function info(parent: string, connectionId: string, label: string): Node {
  return { id: nodeId("info", connectionId, parent), label, color: MUTED };
}

function keyNode(
  connectionId: string,
  table: TableInfo,
  key: KeyInfo,
  i: number,
): Node {
  const columns = key.columns.join(", ");
  const id = nodeId("key", connectionId, table.schema ?? "", table.name, i);
  if (key.kind === "foreign") {
    const target = key.references!;
    const to = target.columns.length ? `(${target.columns.join(", ")})` : "";
    return { id, label: `${columns} → ${target.table}${to}`, hint: "FK" };
  }
  return { id, label: columns, hint: key.kind === "primary" ? "PK" : "UQ" };
}

function tableChildren(
  connectionId: string,
  explorer: Explorer,
  table: TableInfo,
  id: string,
): Node[] {
  const details = explorer.details.get(tableKey(table));
  if (!details)
    return [
      info(
        id,
        connectionId,
        explorer.failed.has(id) ? "couldn't load" : "loading…",
      ),
    ];
  const path = [table.schema ?? "", table.name] as const;
  const nodes: Node[] = details.columns.map((column) => ({
    id: nodeId("column", connectionId, ...path, column.name),
    label: column.name,
    hint: short(
      `${column.primaryKey ? "PK " : ""}${column.type.toLowerCase()}`,
    ),
  }));
  if (details.keys.length)
    nodes.push({
      id: nodeId("keys", connectionId, ...path),
      label: "Keys",
      hint: String(details.keys.length),
      color: MUTED,
      children: details.keys.map((key, i) =>
        keyNode(connectionId, table, key, i),
      ),
    });
  if (details.indexes.length)
    nodes.push({
      id: nodeId("indexes", connectionId, ...path),
      label: "Indexes",
      hint: String(details.indexes.length),
      color: MUTED,
      children: details.indexes.map((index) => ({
        id: nodeId("index", connectionId, ...path, index.name),
        label: index.name,
        hint: short(
          `${index.primary ? "PK " : index.unique ? "UQ " : ""}${index.columns.join(", ")}${index.predicate ? " …" : ""}`,
        ),
      })),
    });
  return nodes;
}

/** A schema's objects, narrowed by the filter. Null when the filter leaves nothing. */
function schemaChildren(
  connectionId: string,
  explorer: Explorer,
  schema: string,
  parent: string,
  filter: string,
  forced: string[],
): Node[] | null {
  const objects = explorer.objects.get(schema);
  if (!objects) {
    if (filter) return null;
    const id = nodeId("schema", connectionId, schema);
    return [
      info(
        parent,
        connectionId,
        explorer.failed.has(id) ? "couldn't load" : "loading…",
      ),
    ];
  }
  const matches = (name: string) => name.toLowerCase().includes(filter);
  const nodes: Node[] = objects.tables
    .filter((t) => matches(t.name))
    .map((table) => {
      const id = nodeId("table", connectionId, schema, table.name);
      return {
        id,
        label: table.name,
        hint: table.kind === "view" ? "view" : undefined,
        value: { type: "table", connectionId, table },
        children: tableChildren(connectionId, explorer, table, id),
      };
    });

  const routines = objects.routines.filter((r) => matches(r.name));
  if (routines.length) {
    const id = nodeId("routines", connectionId, schema);
    if (filter) forced.push(id);
    nodes.push({
      id,
      label: "Routines",
      hint: String(routines.length),
      color: MUTED,
      children: routines.map((routine, i) => ({
        id: nodeId("routine", connectionId, schema, i),
        label: `${routine.name}(${routine.arguments})`,
        hint: routine.kind === "procedure" ? "proc" : "fn",
      })),
    });
  }

  const triggers = objects.triggers.filter((t) => matches(t.name));
  if (triggers.length) {
    const id = nodeId("triggers", connectionId, schema);
    if (filter) forced.push(id);
    nodes.push({
      id,
      label: "Triggers",
      hint: String(triggers.length),
      color: MUTED,
      children: triggers.map((trigger) => ({
        id: nodeId(
          "trigger",
          connectionId,
          schema,
          trigger.name,
          trigger.table,
        ),
        label: trigger.name,
        hint: short(`on ${trigger.table}`),
      })),
    });
  }

  if (filter && nodes.length === 0) return null;
  if (nodes.length === 0) return [info(parent, connectionId, "empty")];
  return nodes;
}

function connectionChildren(
  appState: AppState,
  connectionId: string,
  filter: string,
  forced: string[],
): Node[] | undefined {
  const explorer = appState.explorer.get(connectionId);
  if (!explorer) return undefined;
  const conn = nodeId("conn", connectionId);
  if (explorer.flat) {
    const children = schemaChildren(
      connectionId,
      explorer,
      explorer.schemas[0]!,
      conn,
      filter,
      forced,
    );
    if (children && filter) forced.push(conn);
    return children ?? undefined;
  }
  const nodes: Node[] = [];
  for (const schema of explorer.schemas) {
    const id = nodeId("schema", connectionId, schema);
    const children = schemaChildren(
      connectionId,
      explorer,
      schema,
      id,
      filter,
      forced,
    );
    if (!children) continue;
    if (filter) forced.push(id);
    nodes.push({ id, label: schema, children });
  }
  if (filter && nodes.length) forced.push(conn);
  return nodes;
}

export function explorerTree(appState: AppState): ExplorerTree {
  const filter = appState.explorerFilter.trim().toLowerCase();
  const forced: string[] = [];
  const nodes = appState.connections.map((connection): Node => {
    const id = connection.id;
    const connected = appState.sessions.has(id);
    const status = appState.connecting.has(id)
      ? "connecting…"
      : connected
        ? "●"
        : "";
    return {
      id: nodeId("conn", id),
      label: connection.name,
      hint: [driverInfo(connection.driver)?.name ?? connection.driver, status]
        .filter(Boolean)
        .join(" "),
      value: { type: "connection", id },
      children: connected
        ? connectionChildren(appState, id, filter, forced)
        : undefined,
    };
  });
  return { nodes, forced };
}
