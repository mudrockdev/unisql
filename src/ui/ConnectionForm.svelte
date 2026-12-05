<script lang="ts">
  import {
    Button,
    Checkbox,
    Modal,
    RadioGroup,
    Select,
    TextInput,
    useInput,
  } from "mudui";
  import type { SelectItem } from "mudui";
  import type { ConnectionDraft, AppState } from "../app/state.svelte.ts";
  import type { CredentialMode } from "../core/connections.ts";
  import { catalog, driverInfo, getDriver } from "../drivers/index.ts";
  import type { FieldSpec } from "../drivers/types.ts";

  let { appState, draft }: { appState: AppState; draft: ConnectionDraft } =
    $props();

  let saving = $state(false);
  const editing = draft.id !== undefined;
  const info = $derived(driverInfo(draft.driver));
  const plainFields = $derived(info?.fields.filter((f) => !f.secret) ?? []);
  const secretFields = $derived(info?.fields.filter((f) => f.secret) ?? []);

  const driverItems: SelectItem<string>[] = catalog.map((d) => ({
    label: d.name,
    value: d.id,
    hint: getDriver(d.id) ? "" : "soon",
  }));

  const credentialItems = $derived<SelectItem<CredentialMode>[]>([
    {
      label: "OS keyring",
      value: "keyring",
      disabled: !appState.keyringAvailable,
      hint: appState.keyringAvailable ? "" : "not available",
    },
    { label: "Local store (credentials.db)", value: "local" },
    { label: "Don't save, ask each time", value: "ask" },
  ]);

  function changeDriver(id: string) {
    if (id === draft.driver || editing) return;
    const fresh = appState.newDraft(id);
    draft.driver = id;
    draft.options = fresh.options;
    draft.secrets = {};
  }

  function text(field: FieldSpec): string {
    const value = draft.options[field.key];
    return value === undefined ? "" : String(value);
  }

  function setText(field: FieldSpec, value: string) {
    draft.options[field.key] =
      field.type === "number" && /^\d+$/.test(value) ? Number(value) : value;
  }

  function close() {
    appState.overlay = null;
  }

  async function save() {
    if (saving) return;
    saving = true;
    try {
      const saved = await appState.saveConnection($state.snapshot(draft));
      if (saved) {
        close();
        appState.ui.success(`Saved "${saved.name}"`);
      }
    } finally {
      saving = false;
    }
  }

  useInput((event) => {
    if (event.is("ctrl+s")) {
      event.preventDefault();
      event.stopPropagation();
      save();
    }
  });
</script>

<Modal
  title={editing ? "Edit connection" : "New connection"}
  width={84}
  onclose={close}
>
  <box row gap={2}>
    <box width={20} gap={1}>
      <txt bold>Engine</txt>
      {#if editing}
        <txt>{info?.name ?? draft.driver}</txt>
      {:else}
        <Select
          items={driverItems}
          value={draft.driver}
          onchange={changeDriver}
          height={7}
        />
      {/if}
    </box>

    <box grow={1} gap={0}>
      <box row gap={1}>
        <txt width={18}>Name</txt>
        <TextInput
          bind:value={draft.name}
          placeholder="my database"
          autofocus
          width={40}
        />
      </box>

      {#each plainFields as field (field.key)}
        <box row gap={1}>
          <txt width={18}>{field.label}</txt>
          {#if field.type === "boolean"}
            <Checkbox
              checked={draft.options[field.key] === true}
              onchange={(checked) => (draft.options[field.key] = checked)}
            />
          {:else}
            <TextInput
              value={text(field)}
              placeholder={field.placeholder ??
                (field.default !== undefined ? String(field.default) : "")}
              onchange={(value) => setText(field, value)}
              width={40}
            />
          {/if}
        </box>
      {/each}

      {#each secretFields as field (field.key)}
        <box row gap={1}>
          <txt width={18}>{field.label}</txt>
          <TextInput
            bind:value={draft.secrets[field.key]}
            mask="•"
            placeholder={editing && draft.credentials !== "ask"
              ? "unchanged"
              : ""}
            width={40}
          />
        </box>
      {/each}

      <box row gap={1}>
        <txt width={18}>Group</txt>
        <TextInput bind:value={draft.group} placeholder="optional" width={40} />
      </box>
      <box row gap={1}>
        <txt width={18}>Color</txt>
        <TextInput
          bind:value={draft.color}
          placeholder="optional, e.g. cyan or #ff8800"
          width={40}
        />
      </box>
      <box row gap={2} paddingLeft={19}>
        <Checkbox bind:checked={draft.readOnly} label="Read-only" />
        <Checkbox bind:checked={draft.production} label="Production" />
      </box>

      {#if secretFields.length > 0}
        <box gap={0} marginTop={1}>
          <txt bold>Save credentials in</txt>
          <RadioGroup items={credentialItems} bind:value={draft.credentials} />
        </box>
      {/if}
    </box>
  </box>

  <box row gap={2} justify="end">
    <Button
      label="Test"
      onclick={() => appState.testConnection($state.snapshot(draft))}
    />
    <Button label="Cancel" onclick={close} />
    <Button
      label={saving ? "Saving…" : "Save"}
      variant="primary"
      onclick={save}
    />
  </box>
  <txt dim>Tab moves between fields · ctrl+s save · Esc cancel</txt>
</Modal>
