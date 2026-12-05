<script lang="ts">
  import { fit, getTheme, ScrollView, Spinner, stringWidth } from "mudui";
  import type { AppState, QueryTab } from "../app/state.svelte.ts";
  import { tokenize, type TokenKind } from "../app/sql.ts";
  import { driverInfo } from "../drivers/index.ts";
  import type { KeyInfo } from "../drivers/types.ts";

  let { appState, tab }: { appState: AppState; tab: QueryTab } = $props();

  const theme = getTheme();
  const structure = $derived(appState.structures.get(tab.id));
  const dialect = $derived(
    driverInfo(appState.connection(tab.connectionId)?.driver ?? "")?.dialect ??
      "postgres",
  );

  const COLORS: Partial<Record<TokenKind, string>> = {
    keyword: "blue",
    string: "green",
    number: "yellow",
    comment: "gray",
    quoted: "cyan",
  };

  /** A table as aligned lines: each column as wide as its widest cell. */
  function table(head: string[], rows: string[][]): string[] {
    const widths = head.map((h, i) =>
      Math.min(
        40,
        Math.max(stringWidth(h), ...rows.map((r) => stringWidth(r[i] ?? ""))),
      ),
    );
    const line = (cells: string[]) =>
      cells
        .map((c, i) => fit(c, widths[i]!))
        .join("  ")
        .trimEnd();
    return [line(head), ...rows.map(line)];
  }

  function keyText(key: KeyInfo): string {
    const columns = key.columns.join(", ");
    if (key.kind !== "foreign")
      return `${key.kind === "primary" ? "PRIMARY KEY" : "UNIQUE"} (${columns})`;
    const target = key.references!;
    const table = target.schema
      ? `${target.schema}.${target.table}`
      : target.table;
    const to = target.columns.length ? ` (${target.columns.join(", ")})` : "";
    return `FOREIGN KEY (${columns}) → ${table}${to}`;
  }

  const sections = $derived.by(() => {
    if (!structure || "error" in structure) return null;
    return {
      columns: table(
        ["Column", "Type", "Null", "Default", "Key"],
        structure.columns.map((c) => [
          c.name,
          c.type,
          c.nullable ? "yes" : "no",
          c.default ?? "",
          c.primaryKey ? "PK" : "",
        ]),
      ),
      keys: structure.keys.map(
        (k) => `${keyText(k)}${k.name ? `  ${k.name}` : ""}`,
      ),
      indexes: table(
        ["Index", "Columns", "Kind", "Where"],
        structure.indexes.map((i) => [
          i.name,
          i.columns.join(", "),
          i.primary ? "primary" : i.unique ? "unique" : "",
          i.predicate ?? "",
        ]),
      ),
      ddl: highlight(structure.ddl),
    };
  });

  /** DDL lines as colored runs. */
  function highlight(sql: string): { text: string; color?: string }[][] {
    const lines: { text: string; color?: string }[][] = [[]];
    for (const token of tokenize(sql, dialect)) {
      const parts = sql.slice(token.start, token.end).split("\n");
      parts.forEach((part, i) => {
        if (i > 0) lines.push([]);
        if (part) lines.at(-1)!.push({ text: part, color: COLORS[token.kind] });
      });
    }
    return lines;
  }
</script>

<box grow={1} region="results" paddingX={1}>
  {#if structure === null || structure === undefined}
    <box row gap={1}><Spinner /><txt dim>reading the structure…</txt></box>
  {:else if "error" in structure}
    <txt color="red" wrap="wrap">{structure.error}</txt>
  {:else if sections}
    <ScrollView grow={1}>
      <txt bold color="cyan">Columns</txt>
      {#each sections.columns as line, i (i)}
        <txt
          wrap="none"
          bold={i === 0}
          color={i === 0 ? theme.muted : undefined}>{line}</txt
        >
      {/each}
      <txt> </txt>
      <txt bold color="cyan">Keys</txt>
      {#each sections.keys as line, i (i)}<txt wrap="none">{line}</txt>{:else}
        <txt dim>none</txt>
      {/each}
      <txt> </txt>
      <txt bold color="cyan">Indexes</txt>
      {#if structure.indexes.length}
        {#each sections.indexes as line, i (i)}
          <txt
            wrap="none"
            bold={i === 0}
            color={i === 0 ? theme.muted : undefined}>{line}</txt
          >
        {/each}
      {:else}
        <txt dim>none</txt>
      {/if}
      <txt> </txt>
      <txt bold color="cyan">DDL</txt>
      {#each sections.ddl as runs, i (i)}
        <txt wrap="wrap"
          >{#each runs as run, j (j)}<txt color={run.color}>{run.text}</txt
            >{/each}{runs.length ? "" : " "}</txt
        >
      {/each}
    </ScrollView>
  {/if}
</box>
