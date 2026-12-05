<!--
  A labelled radio group for forms that move with ↑ / ↓: the arrows pick an option, and past the
  first or last option they are left to the form, so focus can move on. mudui's RadioGroup keeps
  them, and only marks focus on the chosen option.
-->
<script lang="ts" generics="T">
  import { getTheme } from "mudui";
  import type { KeyEvent, SelectItem } from "mudui";

  let {
    label,
    items,
    value,
    onchange,
  }: {
    label: string;
    items: SelectItem<T>[];
    value: T;
    onchange: (value: T) => void;
  } = $props();

  const theme = getTheme();
  let focused = $state(false);
  const index = $derived(items.findIndex((item) => item.value === value));

  /** The next option that can be chosen, or -1 past the end. */
  function step(direction: 1 | -1): number {
    for (let i = index + direction; i >= 0 && i < items.length; i += direction)
      if (!items[i]!.disabled) return i;
    return -1;
  }

  function onkeydown(event: KeyEvent) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const next = step(event.key === "ArrowDown" ? 1 : -1);
    if (next === -1) return; // past the edge: the form moves focus
    event.preventDefault();
    event.stopPropagation();
    onchange(items[next]!.value);
  }
</script>

<box
  gap={0}
  focusable
  onfocus={() => (focused = true)}
  onblur={() => (focused = false)}
  {onkeydown}
>
  <txt bold color={focused ? theme.accent : undefined}>{label}</txt>
  {#each items as item, i (i)}
    {@const selected = i === index}
    <box row gap={1}>
      <txt
        wrap="none"
        onclick={() => !item.disabled && onchange(item.value)}
        color={item.disabled
          ? theme.muted
          : selected && focused
            ? theme.accent
            : undefined}
        bold={selected && focused}>{selected ? "(●)" : "( )"} {item.label}</txt
      >
      {#if item.hint}<txt dim>{item.hint}</txt>{/if}
    </box>
  {/each}
</box>
