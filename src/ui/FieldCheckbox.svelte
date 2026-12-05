<!--
  A checkbox for forms that move on with Enter: Space and clicks toggle it, and Enter is left to
  the form. mudui's Checkbox toggles on Enter too.
-->
<script lang="ts">
  import { getTheme } from "mudui";
  import type { KeyEvent } from "mudui";

  let {
    checked,
    label,
    onchange,
  }: {
    checked: boolean;
    label: string;
    onchange: (checked: boolean) => void;
  } = $props();

  const theme = getTheme();
  let focused = $state(false);

  function onkeydown(event: KeyEvent) {
    if (event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    onchange(!checked);
  }
</script>

<box
  row
  focusable
  onfocus={() => (focused = true)}
  onblur={() => (focused = false)}
  onclick={() => onchange(!checked)}
  {onkeydown}
>
  <txt wrap="none" color={focused ? theme.accent : undefined} bold={focused}
    >{checked ? "[x]" : "[ ]"} {label}</txt
  >
</box>
