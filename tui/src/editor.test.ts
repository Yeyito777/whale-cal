import { editField } from "./editor-field";
import { expect, test } from "bun:test";
import { createEditor, createState, editorDraft, editorPatch, settleEditorSave, type EditorState } from "./state";
import { inputWindow, width, wrapText } from "./text";
import { focusPrompt } from "./focus";

function fixture() {
  const state = createState();
  state.database.calendars = [{ id: "personal", name: "Personal", visible: true, color: "#1d9bf0", createdAt: "", updatedAt: "" }];
  state.selectedDate = "2026-09-15";
  state.editor = createEditor(state);
  state.editor.fields[0]!.value = "A draft that must not disappear";
  return state;
}
function set(editor: EditorState, key: string, value: string) { editor.fields.find(field => field.key === key)!.value = value; }

test("editor validates dates and times before sending a save", () => {
  const state = fixture();
  const editor = state.editor!;
  set(editor, "startTime", "1");
  expect(() => editorDraft(state, editor)).toThrow("HH:MM");
  set(editor, "startTime", "14:00"); set(editor, "endTime", "13:00");
  expect(() => editorDraft(state, editor)).toThrow("after");
  set(editor, "endTime", "15:00"); set(editor, "startDate", "2026-02-30");
  expect(() => editorDraft(state, editor)).toThrow("real date");
  set(editor, "startDate", "2026-09-15"); set(editor, "endDate", "2026-09-14");
  expect(() => editorDraft(state, editor)).toThrow("before");
  expect(state.editor).toBe(editor);
  expect(editor.fields[0]!.value).toContain("must not disappear");
});

test("only an acknowledged editor save closes the draft and opens the saved day", () => {
  const state = fixture();
  focusPrompt(state, "/search unfinished");
  const event = { ...editorDraft(state, state.editor!), calendarId: "personal", endDate: "2026-09-15", id: "saved", createdAt: "", updatedAt: "" };
  state.database.events.push(event);
  state.editor!.saving = "request-1";
  settleEditorSave(state, "unrelated", event);
  expect(state.editor).not.toBeNull();
  settleEditorSave(state, "request-1", event);
  expect(state.editor).toBeNull();
  expect(state.dayOpen).toBe(true);
  expect(state.selectedEventIndex).toBe(0);
  expect(state.mainFocus).toBe("calendar");
  expect(state.focus).toBe("calendar");
  expect(state.prompt!.text).toBe("/search unfinished");
});

test("editing a recurring event keeps the inspected occurrence date", () => {
  const state = fixture();
  const event = { id: "repeat", title: "Weekly", calendarId: "personal", startDate: "2026-09-01", endDate: "2026-09-01", recurrence: { frequency: "weekly" as const, interval: 1 }, createdAt: "", updatedAt: "" };
  state.database.events = [event];
  state.editor = createEditor(state, event);
  state.editor.saving = "request";
  state.editor.saveDate = "2026-09-15";
  settleEditorSave(state, "request", event);
  expect(state.selectedDate).toBe("2026-09-15");
});

test("long Unicode fields scroll to the cursor without splitting graphemes", () => {
  const text = "A title 東京 👩‍💻 more words here";
  const window = inputWindow(text, text.length, 12);
  expect(window.column).toBeLessThan(12);
  expect(width(window.text)).toBeLessThanOrEqual(12);
  expect(window.text).toEndWith("here");
  expect(width("👩‍💻")).toBe(2);
});

test("notes wrap rather than truncate, retaining paragraphs", () => {
  const lines = wrapText("First paragraph with more words.\n\n東京 👩‍💻 second paragraph.", 16);
  expect(lines).toContain("");
  expect(lines.join(" ")).toContain("second");
  expect(lines.every(line => width(line) <= 16)).toBe(true);
});

test("single-day dates stay linked, but explicit multi-day end dates are preserved", () => {
  const state = fixture();
  set(state.editor!, "startDate", "2026-09-17");
  expect(editorDraft(state, state.editor!).endDate).toBe("2026-09-17");
  set(state.editor!, "endDate", "2026-09-20");
  set(state.editor!, "startDate", "2026-09-18");
  expect(editorDraft(state, state.editor!).endDate).toBe("2026-09-20");
});

test("renaming a calendar in another client cannot silently move an open draft", () => {
  const state = fixture();
  state.database.calendars[0]!.name = "Renamed";
  state.database.calendars.push({ ...state.database.calendars[0]!, id: "other", name: "Personal" });
  expect(editorDraft(state, state.editor!).calendarId).toBe("personal");
  state.database.calendars.shift();
  expect(() => editorDraft(state, state.editor!)).toThrow("Calendar not found");
});

test("editing an event in similarly named calendars preserves its ID and rejects ambiguous moves", () => {
  const state = fixture();
  state.database.calendars.push(...["one", "two"].map(id => ({ ...state.database.calendars[0]!, name: "Lab", id })));
  const event = { id: "weekly", title: "Lab", calendarId: "two", startDate: state.selectedDate, endDate: state.selectedDate, createdAt: "", updatedAt: "" };
  expect(editorDraft(state, createEditor(state, event)).calendarId).toBe("two");
  set(state.editor!, "calendar", "LAB");
  expect(() => editorDraft(state, state.editor!)).toThrow("ambiguous");
  set(state.editor!, "calendar", "two");
  expect(editorDraft(state, state.editor!).calendarId).toBe("two");
});

test("editing a title does not overwrite room, notes or schedule changes from another client", () => {
  const state = fixture();
  const original = {
    id: "lecture", title: "Lecture", calendarId: "personal", location: "BA 100", notes: "Room 100",
    startDate: "2027-01-11", endDate: "2027-01-11", startTime: "10:00", endTime: "11:00",
    recurrence: { frequency: "weekly" as const, interval: 1, until: "2027-04-05" }, createdAt: "", updatedAt: "",
  };
  const editor = createEditor(state, original);
  state.database.events = [{ ...original, location: "BA 101", notes: "Bring slides", startTime: "10:30" }];
  set(editor, "title", "CSC Lecture");
  expect(editorPatch(original, editorDraft(state, editor))).toEqual({ title: "CSC Lecture" });
  set(editor, "notes", "");
  set(editor, "endTime", "");
  set(editor, "repeat", "none");
  expect(editorPatch(original, editorDraft(state, editor))).toEqual({ title: "CSC Lecture", notes: null, endTime: null, recurrence: null });
});

test("a save follows a moved event when the inspected date no longer contains it", () => {
  const state = fixture();
  const event = { id: "class", calendarId: "personal", title: "Lab", startDate: "2026-09-15", endDate: "2026-09-15", createdAt: "", updatedAt: "" };
  state.editor = createEditor(state, event);
  state.editor.saving = "update";
  state.editor.saveDate = state.selectedDate;
  const moved = { ...event, startDate: "2026-09-16", endDate: "2026-09-16" };
  state.database.events = [moved];
  settleEditorSave(state, "update", moved);
  expect(state.selectedDate).toBe(moved.startDate);
});

test("Esc and x remove the whole last character in a form field", () => {
  for (const last of ["📚", "👩‍💻", "é", "🇵🇦"]) {
    const editor = fixture().editor!;
    set(editor, "title", "Study " + last);
    editor.cursor = editor.fields[0]!.value.length;
    editField(editor, { type: "escape" });
    editField(editor, { type: "char", char: "x" });
    expect(editor.fields[0]!.value).toBe("Study ");
  }
});

test("append in a form starts after the whole character under the cursor", () => {
  const editor = fixture().editor!;
  set(editor, "title", "👩‍💻 Lab");
  editor.mode = "normal";
  editor.cursor = 0;
  editField(editor, { type: "char", char: "a" });
  editField(editor, { type: "char", char: "!" });
  expect(editor.fields[0]!.value).toBe("👩‍💻! Lab");
});
