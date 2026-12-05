<script lang="ts">
  import { Modal, ScrollView } from "mudui";
  import type { AppCommand } from "../app/commands.ts";
  import { Keymap } from "../app/keybindings.ts";

  let {
    commands,
    keymap,
    onclose,
  }: { commands: AppCommand[]; keymap: Keymap; onclose: () => void } = $props();

  const groups = $derived.by(() => {
    const byGroup = new Map<string, { label: string; keys: string }[]>();
    for (const command of commands) {
      const keys = keymap.keysFor(command.id).map(Keymap.label).join(", ");
      if (!byGroup.has(command.group)) byGroup.set(command.group, []);
      byGroup
        .get(command.group)!
        .push({ label: command.label, keys: keys || "palette" });
    }
    return [...byGroup];
  });
</script>

<Modal title="Keybindings" width={72} {onclose}>
  <ScrollView height={20}>
    {#each groups as [group, entries] (group)}
      <txt bold color="cyan">{group}</txt>
      {#each entries as entry (entry.label)}
        <box row>
          <txt width={22} color={entry.keys === "palette" ? "gray" : "yellow"}
            >{entry.keys}</txt
          >
          <txt>{entry.label}</txt>
        </box>
      {/each}
    {/each}
    <txt dim
      >Single keys work outside text fields. In an editor, Esc leaves it.</txt
    >
  </ScrollView>
  <txt dim>Esc close</txt>
</Modal>
