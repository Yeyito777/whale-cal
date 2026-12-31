import type { KeyEvent } from "./input";
import type { EditorState } from "./state";
import { nextGrapheme, previousGrapheme } from "./text";

function insertText(editor: EditorState, text: string): void {
  const current = editor.fields[editor.active]!;
  const inserted = current.key === "notes" ? text.replace(/\r\n?/g, "\n") : text.replace(/[\r\n]+/g, " ");
  current.value = current.value.slice(0, editor.cursor) + inserted + current.value.slice(editor.cursor);
  editor.cursor += inserted.length;
}

/** Edit the active text field after the form has handled navigation and actions. */
export function editField(editor: EditorState, key: KeyEvent): void {
  const current = editor.fields[editor.active]!;
  if (editor.mode === "insert") {
    if (key.type === "escape") {
      editor.mode = "normal";
      if (editor.cursor === current.value.length) editor.cursor = previousGrapheme(current.value, editor.cursor);
      return;
    }
    if (key.type === "char" && key.char) { insertText(editor, key.char); return; }
    if (key.type === "paste" && key.text) { insertText(editor, key.text); return; }
    if (key.type === "left") editor.cursor = previousGrapheme(current.value, editor.cursor);
    if (key.type === "right") editor.cursor = nextGrapheme(current.value, editor.cursor);
    if (key.type === "home") editor.cursor = 0;
    if (key.type === "end") editor.cursor = current.value.length;
    if (key.type === "backspace" && editor.cursor > 0) {
      const previous = previousGrapheme(current.value, editor.cursor);
      current.value = current.value.slice(0, previous) + current.value.slice(editor.cursor);
      editor.cursor = previous;
    }
    if (key.type === "delete" && editor.cursor < current.value.length) {
      current.value = current.value.slice(0, editor.cursor) + current.value.slice(nextGrapheme(current.value, editor.cursor));
    }
    return;
  }
  if (key.type !== "char" || !key.char) return;
  switch (key.char) {
    case "i": editor.mode = "insert"; return;
    case "a": editor.cursor = nextGrapheme(current.value, editor.cursor); editor.mode = "insert"; return;
    case "h": editor.cursor = previousGrapheme(current.value, editor.cursor); return;
    case "l": editor.cursor = nextGrapheme(current.value, editor.cursor); return;
    case "0": editor.cursor = 0; return;
    case "$": editor.cursor = current.value.length; return;
    case "x": {
      const end = nextGrapheme(current.value, editor.cursor);
      current.value = current.value.slice(0, editor.cursor) + current.value.slice(end);
      return;
    }
  }
}
