/**
 * Default keybindings: command id → keys, in mudui's `KeyEvent.is()` notation.
 *
 * Modes: while a text editor has focus (insert mode) it takes every key it understands, printable
 * keys included, so single-key bindings only work in normal mode. Bindings with ctrl, alt or a
 * function key work in both. Escape leaves the editor (back to normal mode).
 *
 * User keybindings (keybindings.json) arrive in 0.8.
 */
import type { AppCommand } from "./commands.ts";

export const DEFAULT_KEYBINDINGS: Record<string, string[]> = {
  "palette.open": ["ctrl+p"],
  "help.open": ["?", "f1"],
  "app.quit": ["q", "ctrl+q"],

  "connection.new": ["n"],
  "connection.import": ["i"],
  "connection.edit": ["e"],
  "connection.duplicate": ["y"],
  "connection.delete": ["d"],
  "connection.disconnect": ["x"],
  "connection.refresh": ["r"],
  "explorer.filter": ["/"],

  "query.new": ["t", "ctrl+t"],
  "query.run": ["f5", "ctrl+r", "ctrl+Enter"],
  "query.runAll": ["shift+f5", "alt+r"],
  "query.cancel": ["ctrl+g"],
  "query.more": ["m"],
  "result.next": ["}"],
  "result.previous": ["{"],
  "history.open": ["H"],
  "table.structure": ["s"],
  "tab.close": ["alt+w"],
  "tab.next": ["alt+l", "]"],
  "tab.previous": ["alt+h", "["],

  "focus.sidebar": ["alt+1"],
  "focus.editor": ["alt+2"],
  "focus.results": ["alt+3"],
};

export interface KeyLike {
  is(description: string): boolean;
}

export class Keymap {
  readonly #byCommand: Map<string, AppCommand>;

  constructor(
    commands: AppCommand[],
    readonly bindings: Record<string, string[]> = DEFAULT_KEYBINDINGS,
  ) {
    this.#byCommand = new Map(commands.map((c) => [c.id, c]));
    for (const id of Object.keys(bindings)) {
      if (!this.#byCommand.has(id))
        throw new Error(`keybinding for unknown command "${id}"`);
    }
  }

  /** The enabled command bound to this key, if any. */
  match(event: KeyLike): AppCommand | undefined {
    for (const [id, keys] of Object.entries(this.bindings)) {
      if (!keys.some((key) => event.is(key))) continue;
      const command = this.#byCommand.get(id)!;
      if (command.enabled?.() === false) continue;
      return command;
    }
    return undefined;
  }

  keysFor(id: string): string[] {
    return this.bindings[id] ?? [];
  }

  /** `ctrl+p` → `Ctrl+p`, `f5` → `F5`. Single keys keep their case: `G` means shift+g. */
  static label(key: string): string {
    return key
      .split("+")
      .map((part) =>
        part.length === 1 ? part : part[0]!.toUpperCase() + part.slice(1),
      )
      .join("+");
  }
}
