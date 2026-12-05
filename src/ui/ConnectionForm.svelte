<script lang="ts">
  import { Button, Modal, Select, TextInput, useApp, useInput } from "mudui";
  import type { KeyEvent, SelectItem, TElement } from "mudui";
  import type { ConnectionDraft, AppState } from "../app/state.svelte.ts";
  import type { CredentialMode } from "../core/connections.ts";
  import { catalog, driverInfo, getDriver } from "../drivers/index.ts";
  import type { FieldSpec } from "../drivers/types.ts";
  import FieldCheckbox from "./FieldCheckbox.svelte";
  import FieldRadio from "./FieldRadio.svelte";

  let { appState, draft }: { appState: AppState; draft: ConnectionDraft } =
    $props();

  let saving = $state(false);
  const editing = draft.id !== undefined;
  const info = $derived(driverInfo(draft.driver));
  /** Path fields whose file doesn't exist, by key. */
  let missing = $state<Record<string, boolean>>({});
  const plainFields = $derived(
    info?.fields.filter(
      (f) => !f.secret && (!f.onlyWhenMissing || missing[f.onlyWhenMissing]),
    ) ?? [],
  );

  // check the paths that `onlyWhenMissing` fields depend on, as they're typed
  let checks = 0;
  $effect(() => {
    const keys = new Set(
      info?.fields.flatMap((f) =>
        f.onlyWhenMissing ? [f.onlyWhenMissing] : [],
      ),
    );
    const paths = [...keys].map((key) => [
      key,
      String(draft.options[key] ?? "").trim(),
    ]);
    const check = ++checks;
    Promise.all(
      paths.map(async ([key, path]) => [
        key,
        path !== "" && !(await Bun.file(path).exists()),
      ]),
    ).then((entries) => {
      if (check === checks) missing = Object.fromEntries(entries);
    });
  });

  // a hidden field keeps no value, so it isn't saved
  $effect(() => {
    for (const field of info?.fields ?? []) {
      if (field.onlyWhenMissing && !missing[field.onlyWhenMissing])
        delete draft.options[field.key];
    }
  });
  const secretFields = $derived(info?.fields.filter((f) => f.secret) ?? []);

  // the "(Socket)" engines are offered for the sockets found on this machine, one item each
  const driverItems = $derived<SelectItem<string>[]>([
    ...catalog
      .filter((d) => !d.detectedOnly)
      .map((d) => ({
        label: d.name,
        value: d.id,
        hint: getDriver(d.id) ? "" : "soon",
      })),
    ...appState.sockets.map((socket) => ({
      label: socket.label,
      value: `socket:${socket.path}`,
      // the port or version only tells sockets of the same engine apart
      hint:
        appState.sockets.filter((s) => s.driver === socket.driver).length > 1
          ? socket.detail
          : "",
    })),
  ]);
  const engineValue = $derived(
    info?.detectedOnly && draft.options.socket
      ? `socket:${draft.options.socket}`
      : draft.driver,
  );
  /** The name the form filled in for a socket, replaced when another engine is picked. */
  let autoName = "";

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

  function changeDriver(value: string) {
    if (value === engineValue || editing) return;
    const socket = appState.sockets.find((s) => `socket:${s.path}` === value);
    if (value.startsWith("socket:") && !socket) return;
    const fresh = socket
      ? appState.socketDraft(socket)
      : appState.newDraft(value);
    draft.driver = fresh.driver;
    draft.options = fresh.options;
    draft.secrets = {};
    draft.credentials = fresh.credentials;
    const named = draft.name.trim() !== "" && draft.name !== autoName;
    if (!named) draft.name = socket ? fresh.name : "";
    autoName = socket ? fresh.name : "";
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

  // --- keyboard: Enter moves on (name → engine → fields → where to save → Save button),
  // ↓ from the name goes to the engine list, ↑ / ↓ move between the fields, and ↑ from the first
  // field goes back to the name. Tab jumps between sections: name, engine, fields, where to save
  // credentials, buttons; ← / → move between the buttons, → from the engine list goes to the
  // fields and ← from a checkbox or the credentials back to it.
  const app = useApp();
  let nameBox = $state<TElement | null>(null);
  let engineBox = $state<TElement | null>(null);
  let fieldsBox = $state<TElement | null>(null);
  let credentialsBox = $state<TElement | null>(null);
  let saveBox = $state<TElement | null>(null);
  let buttonsBox = $state<TElement | null>(null);

  function inside(element: TElement, container: TElement | null): boolean {
    for (
      let node: TElement | null = element;
      node;
      node = node.parent as TElement | null
    )
      if (node === container) return true;
    return false;
  }

  function within(...containers: (TElement | null)[]): TElement[] {
    return app
      .focusable()
      .filter((el) => containers.some((c) => c && inside(el, c)));
  }

  function advance() {
    const order = within(nameBox, engineBox, fieldsBox, credentialsBox);
    const index = app.focused ? order.indexOf(app.focused) : -1;
    const next =
      index >= 0 && index < order.length - 1
        ? order[index + 1]
        : within(saveBox)[0];
    if (next) app.focus(next);
  }

  /** Tab / shift+Tab: to the first field of the next or previous section. */
  function jumpSection(focused: TElement, back: boolean): boolean {
    const sections = [
      nameBox,
      engineBox,
      fieldsBox,
      credentialsBox,
      buttonsBox,
    ].filter((box) => box && within(box).length > 0);
    const current = sections.findIndex((box) => inside(focused, box));
    // between the buttons, Tab works as usual
    if (current === -1 || (sections[current] === buttonsBox && !back))
      return false;
    if (sections[current] === buttonsBox && within(buttonsBox)[0] !== focused)
      return false;
    const target =
      sections[(current + (back ? -1 : 1) + sections.length) % sections.length];
    const first = target ? within(target)[0] : undefined;
    if (!first) return false;
    app.focus(first);
    return true;
  }

  function onkeydown(event: KeyEvent) {
    const focused = app.focused;
    if (!focused) return;
    if (event.key === "Tab") {
      if (!jumpSection(focused, event.shift)) return;
    } else if (event.key === "ArrowRight" && inside(focused, engineBox)) {
      // the fields are to the right of the engine list
      const first = within(fieldsBox, credentialsBox)[0];
      if (first) app.focus(first);
    } else if (
      event.key === "ArrowLeft" &&
      (inside(focused, fieldsBox) || inside(focused, credentialsBox)) &&
      within(engineBox).length > 0
    ) {
      // only reaches here from checkboxes and the credentials; text fields move their cursor
      app.focus(within(engineBox)[0]!);
    } else if (
      (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
      inside(focused, buttonsBox)
    ) {
      const buttons = within(buttonsBox);
      const next =
        buttons[
          buttons.indexOf(focused) + (event.key === "ArrowRight" ? 1 : -1)
        ];
      if (next) app.focus(next);
    } else if (event.key === "Enter") {
      // only from the form's own fields; buttons pass Enter on after pressing
      if (
        !within(nameBox, engineBox, fieldsBox, credentialsBox).includes(focused)
      )
        return;
      advance();
    } else if (event.key === "ArrowDown" && inside(focused, nameBox)) {
      // the name sits above the engine list, so ↓ goes there, like Enter
      advance();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // the name, the fields, where to save credentials, then the buttons
      const list = within(nameBox, fieldsBox, credentialsBox);
      const down = event.key === "ArrowDown";
      if (inside(focused, buttonsBox)) {
        if (!down && list.length) app.focus(list.at(-1)!);
      } else {
        const index = list.indexOf(focused);
        if (index === -1) return;
        const next =
          list[index + (down ? 1 : -1)] ??
          (down ? within(saveBox)[0] : undefined);
        if (next) app.focus(next);
      }
    } else return;
    event.preventDefault();
    event.stopPropagation();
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
  <box gap={1} {onkeydown}>
    <box row gap={1} justify="center" bind:this={nameBox}>
      <txt bold>Name</txt>
      <TextInput
        bind:value={draft.name}
        placeholder="my database"
        autofocus
        width={40}
        onsubmit={advance}
      />
    </box>

    <box row gap={2}>
      <box width={22} gap={1} bind:this={engineBox}>
        <txt bold>Engine</txt>
        {#if editing}
          <txt>{info?.name ?? draft.driver}</txt>
        {:else}
          <Select
            items={driverItems}
            value={engineValue}
            onchange={changeDriver}
            onselect={advance}
            height={Math.min(10, driverItems.length)}
          />
        {/if}
      </box>

      <box grow={1} gap={1}>
        <box gap={0} bind:this={fieldsBox}>
          {#each plainFields as field (field.key)}
            {#if field.type === "boolean"}
              <box paddingLeft={19}>
                <FieldCheckbox
                  label={field.label}
                  checked={draft.options[field.key] === true}
                  onchange={(checked) => (draft.options[field.key] = checked)}
                />
              </box>
            {:else}
              <box row gap={1}>
                <txt width={16}>{field.label}</txt>
                <TextInput
                  value={text(field)}
                  placeholder={field.placeholder ??
                    (field.default !== undefined ? String(field.default) : "")}
                  onchange={(value) => setText(field, value)}
                  onsubmit={advance}
                  width={40}
                />
              </box>
            {/if}
          {/each}

          {#each secretFields as field (field.key)}
            <box row gap={1}>
              <txt width={16}>{field.label}</txt>
              <TextInput
                value={draft.secrets[field.key] ?? ""}
                onchange={(value) => (draft.secrets[field.key] = value)}
                onsubmit={advance}
                mask="•"
                placeholder={editing && draft.credentials !== "ask"
                  ? "unchanged"
                  : ""}
                width={40}
              />
            </box>
          {/each}
        </box>

        <FieldCheckbox
          label="Keep query history"
          checked={draft.history}
          onchange={(checked) => (draft.history = checked)}
        />

        {#if secretFields.length > 0}
          <box bind:this={credentialsBox}>
            <FieldRadio
              label="Save credentials in"
              items={credentialItems}
              value={draft.credentials}
              onchange={(mode) => (draft.credentials = mode)}
            />
          </box>
        {/if}
      </box>
    </box>

    <box row gap={2} justify="end" bind:this={buttonsBox}>
      <Button
        label="Test"
        onclick={() => appState.testConnection($state.snapshot(draft))}
      />
      <Button label="Cancel" onclick={close} />
      <box bind:this={saveBox}>
        <Button
          label={saving ? "Saving…" : "Save"}
          variant="primary"
          onclick={save}
        />
      </box>
    </box>
    <txt dim
      >Enter next · ↑↓ fields · Tab sections · Space tick · ctrl+s save · Esc</txt
    >
  </box>
</Modal>
