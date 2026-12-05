import { afterAll, expect, test } from "bun:test";
import { createCommands } from "../../src/app/commands.ts";
import { DEFAULT_KEYBINDINGS, Keymap } from "../../src/app/keybindings.ts";
import { AppState } from "../../src/app/state.svelte.ts";
import { FakeUi, testCore } from "../helpers.ts";

const core = await testCore();
afterAll(() => core.cleanup());
const state = new AppState(core, new FakeUi());
const commands = createCommands(state);

const key = (description: string) => ({ is: (d: string) => d === description });

test("every default binding points at a command, and no key is bound twice", () => {
  expect(() => new Keymap(commands)).not.toThrow();
  const all = Object.values(DEFAULT_KEYBINDINGS).flat();
  expect(new Set(all).size).toBe(all.length);
});

test("disabled commands don't match", () => {
  const keymap = new Keymap(commands);
  expect(keymap.match(key("ctrl+p"))?.id).toBe("palette.open");
  expect(keymap.match(key("e"))).toBeUndefined(); // no connection selected
});

test("labels", () => {
  expect(Keymap.label("ctrl+p")).toBe("Ctrl+p");
  expect(Keymap.label("q")).toBe("q");
  expect(Keymap.label("f5")).toBe("F5");
});
