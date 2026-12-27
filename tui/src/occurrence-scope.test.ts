import { expect, test } from "bun:test";
import { eventIsCompleted } from "@whale-cal/shared/dates";
import type { CalendarEvent } from "@whale-cal/shared/types";
import { DaemonClient } from "./client";
import { runCommand } from "./commands";
import { commandCompletions } from "./completion";
import { daySchedule, scheduleOverlaps } from "./day-schedule";
import { deadlineKey, deadlineOccurrences } from "./deadline-list";
import { beginChange, chooseScope, handleScopeKey, nowRepeats } from "./occurrence-scope";
import { buildFrame } from "./render";
import {
  createState, deadlineCompletionTargets, deadlinesInView, editorDraft, editorPatch, eventsOnSelectedDate, followOccurrence,
  markDeadline, rememberOccurrenceChange, searchableOccurrences, selectedOccurrence, settleEditorSave, toggleCalendarVisibility,
} from "./state";
import { nextDeadline, nextEvent, renderStatusline } from "./statusline";
import { stripAnsi } from "./text";

const first = "2027-03-07", second = "2027-03-14", third = "2027-03-21";
function fixture(changes: Partial<CalendarEvent> = {}) {
  const state = createState();
  Object.assign(state, { connected: true, occurrenceEdits: true, selectedDate: second, notice: null, cols: 120, rows: 35 });
  state.database.calendars = ["Classes", "Sports"].map(name => ({ name, id: name, color: "#33aaff", visible: true, createdAt: "", updatedAt: "" }));
  const series: CalendarEvent = {
    id: "lab", calendarId: "Classes", title: "Lab", startDate: first, endDate: first, startTime: "10:00", endTime: "11:00",
    recurrence: { frequency: "weekly", interval: 1, until: third }, location: "A", createdAt: "", updatedAt: "", ...changes,
  };
  state.database.events = [series];
  return { state, series };
}
const screen = (state: ReturnType<typeof createState>) => buildFrame(state).rows.map(stripAnsi).join("\n");
const moved = { title: "Review", startDate: third, endDate: third, startTime: "10:30", location: null };

test("ordinary events skip the question and retain normal delete confirmation", () => {
  const { state, series } = fixture({ recurrence: undefined });
  state.selectedDate = first;
  beginChange(state, "edit", selectedOccurrence(state)!);
  expect(state.scope).toBeNull();
  expect(state.editor?.originalEvent).toBe(series);
  Object.assign(state, { editor: null });
  beginChange(state, "delete", selectedOccurrence(state)!);
  expect(state.scope).toBeNull();
  expect(state.confirmDelete).toBe(series);
});

test("an open one-off confirmation or draft cannot silently change a new series", () => {
  const { state, series: original } = fixture({ recurrence: undefined });
  expect(nowRepeats(state, original)).toBe(false);
  const series = { ...original, recurrence: { frequency: "weekly" as const, interval: 1 } };
  state.database.events = [series];
  expect(nowRepeats(state, original)).toBe(true);
  expect(nowRepeats(state, series)).toBe(false);
  const client = new DaemonClient(() => {});
  const writes: unknown[] = [];
  (client as any).wire = { input: { write: (line: string) => writes.push(JSON.parse(line)) } };
  const patch = { title: "Review" };
  client.updateEvent(original.id, patch, true);
  client.deleteEvent(original.id, true);
  client.updateEvent(series.id, patch);
  client.deleteEvent(series.id);
  const common = { id: original.id, reqId: expect.any(String) };
  expect(writes).toEqual([
    { ...common, type: "update_event", patch, singleOnly: true },
    { ...common, type: "delete_event", singleOnly: true },
    { ...common, type: "update_event", patch },
    { ...common, type: "delete_event" },
  ]);
});

test("repeating actions ask first, support keyboard and mouse choices, and cancel safely", () => {
  const { state, series } = fixture();
  const selected = selectedOccurrence(state)!;
  beginChange(state, "edit", selected);
  for (const [cols, rows] of [[54, 18], [120, 36]] as const) {
    Object.assign(state, { cols, rows });
    const frame = screen(state);
    expect(frame).toContain("Edit repeating event?");
    expect(frame).toContain("▸ This date");
    expect(frame).toContain("All dates");
    expect(frame).toContain("Cancel");
    expect(state.layout.actions.map(hit => hit.action)).toEqual(["scope:0", "scope:1", "scope:2"]);
    for (const hit of state.layout.actions) expect(hit.left >= 1 && hit.right <= cols && hit.row <= rows).toBe(true);
  }
  handleScopeKey(state, { type: "escape" });
  expect(state.editor).toBeNull();
  expect(state.scope).toBeNull();
  beginChange(state, "delete", selected);
  handleScopeKey(state, { type: "backtab" });
  handleScopeKey(state, { type: "enter" });
  expect(state.confirmDelete).toBeNull();
  beginChange(state, "delete", selected);
  chooseScope(state, 0);
  expect(state.confirmDelete).toBe(selected);
  expect(screen(state)).toContain("This date only");
  Object.assign(state, { confirmDelete: null });
  beginChange(state, "delete", selected);
  handleScopeKey(state, { type: "char", char: "j" });
  handleScopeKey(state, { type: "enter" });
  expect(state.confirmDelete).toBe(series);
  expect(screen(state)).toContain("entire recurring series");
});

test("an old daemon or refreshed series cannot turn a single-date request into an entire-series mutation", () => {
  const { state, series } = fixture();
  state.occurrenceEdits = false;
  beginChange(state, "delete", selectedOccurrence(state)!);
  chooseScope(state, 0);
  expect(state.confirmDelete).toBeNull();
  expect(state.notice?.text).toContain("does not support");
  state.occurrenceEdits = true;
  beginChange(state, "edit", selectedOccurrence(state)!);
  state.database.events = [{ ...series, title: "Changed elsewhere" }];
  chooseScope(state, 0);
  expect(state.editor).toBeNull();
  expect(state.notice?.text).toContain("Series changed");
});

test("single edit starts with this occurrence's span, even on its second day, and moves over DST", () => {
  const { state } = fixture({ endDate: "2027-03-08" });
  state.selectedDate = "2027-03-15";
  beginChange(state, "edit", selectedOccurrence(state)!);
  handleScopeKey(state, { type: "enter" });
  const editor = state.editor!;
  expect(editor.occurrenceDate).toBe(second);
  expect(editor.fields.some(field => field.key === "repeat")).toBe(false);
  expect(editorDraft(state, editor)).toMatchObject({ startDate: second, endDate: "2027-03-15" });
  editor.fields.find(field => field.key === "startDate")!.value = "2027-03-13";
  expect(editorPatch(editor.originalEvent!, editorDraft(state, editor))).toEqual({ startDate: "2027-03-13", endDate: second });
});

test("editing an already moved occurrence uses its own fields and original slot, all dates uses the base series", () => {
  const { state, series } = fixture({ exceptions: { [second]: moved } });
  state.selectedDate = third;
  state.selectedEventIndex = 1;
  beginChange(state, "edit", selectedOccurrence(state)!);
  expect(screen(state)).toContain("From " + second);
  chooseScope(state, 0);
  const editor = state.editor!;
  expect(editor.occurrenceDate).toBe(second);
  expect(editorDraft(state, editor)).toMatchObject({ title: "Review", startDate: third, startTime: "10:30" });
  editor.fields.find(f => f.key === "location")!.value = "B";
  expect(editorPatch(editor.originalEvent!, editorDraft(state, editor))).toEqual({ location: "B" });
  Object.assign(state, { editor: null });
  beginChange(state, "edit", selectedOccurrence(state)!);
  chooseScope(state, 1);
  expect(state.editor?.originalEvent).toBe(series);
  expect(editorDraft(state, state.editor!)).toMatchObject({ title: "Lab", startDate: first, recurrence: series.recurrence });
});

test("save follows the exact occurrence after a collision, including busy time and completion", () => {
  const { state, series } = fixture();
  beginChange(state, "edit", selectedOccurrence(state)!);
  chooseScope(state, 0);
  state.editor!.saving = "save";
  state.editor!.saveDate = third;
  const changed = { ...series, exceptions: { [second]: moved } };
  state.database.events = [changed];
  settleEditorSave(state, "save", changed);
  expect(state.selectedDate).toBe(third);
  expect(selectedOccurrence(state)?.occurrenceDate).toBe(second);
  expect(eventsOnSelectedDate(state)).toHaveLength(2);
  const schedule = () => daySchedule(eventsOnSelectedDate(state), third);
  expect(scheduleOverlaps(schedule().rows).get(1)?.[0]?.time).toBe("10:30–11:00");
  const done = { ...changed, completedDates: [second] };
  state.database.events = [done];
  expect(eventsOnSelectedDate(state).map(item => eventIsCompleted(item.event, item.startDate))).toEqual([false, true]);
  expect(scheduleOverlaps(schedule().rows).size).toBe(0);
  toggleCalendarVisibility(state, "Sports");
  expect(selectedOccurrence(state)?.occurrenceDate).toBe(second);
});

test("deadline marks and filters distinguish two occurrences due together", () => {
  const { state, series } = fixture({ kind: "deadline", endTime: undefined, exceptions: { [second]: moved } });
  state.view = "deadlines";
  state.deadlineFilter = "all";
  const items = deadlineOccurrences([series], third);
  expect(items.map(deadlineKey)).toEqual(["lab@" + first, "lab@" + third, "lab@" + second]);
  followOccurrence(state, series, second);
  expect(selectedOccurrence(state)?.event.title).toBe("Review");
  markDeadline(state);
  expect(deadlineCompletionTargets(state).map(deadlineKey)).toEqual(["lab@" + second]);
  beginChange(state, "edit", selectedOccurrence(state)!);
  chooseScope(state, 0);
  expect(state.editor?.occurrenceDate).toBe(second);
  expect(editorDraft(state, state.editor!).startDate).toBe(third);
});

test("deadline exceptions can cross both series bounds or switch to a timed event", () => {
  const before = "2027-03-01", after = "2027-03-22";
  const { series } = fixture({ kind: "deadline", endTime: undefined, exceptions: {
    [first]: { startDate: after, endDate: after },
    [second]: { kind: "event", endTime: "12:00" },
    [third]: { startDate: before, endDate: before },
  } });
  expect(deadlineOccurrences([series], third).map(item => item.startDate)).toEqual([before]);
  expect(deadlineOccurrences([series], after).map(item => item.startDate)).toEqual([before, after]);
  const now = new Date(first + "T09:00:00").getTime();
  expect(nextDeadline([series], now)?.date).toBe(after);
  expect(nextEvent([series], now)?.date).toBe(second);
  expect(nextEvent([{ ...series, completedDates: [second] }], now)).toBeNull();
});

test("moved dates drive search, deadlines, next item and calendar visibility independently of the series", () => {
  const before = "2027-03-04";
  const { state, series } = fixture({ exceptions: {
    [first]: null, [second]: { kind: "deadline", calendarId: "Sports", title: "Practice", startDate: before, endDate: before, endTime: null },
  } });
  const now = new Date(before + "T09:00:00").getTime();
  expect(nextEvent([series], now)?.date).toBe(third);
  expect(nextDeadline([series], now)?.date).toBe(before);
  expect(searchableOccurrences(state).map(item => item.startDate)).toEqual([third, before]);
  state.selectedDate = before;
  toggleCalendarVisibility(state, "Classes");
  expect(eventsOnSelectedDate(state).map(item => item.event.title)).toEqual(["Practice"]);
  expect(deadlinesInView(state).map(deadlineKey)).toEqual(["lab@" + second]);
  expect(commandCompletions("/search ", 8, state).map(item => item.label)).toEqual(["Practice"]);
  expect(stripAnsi(renderStatusline(state, now)[0])).toContain("Next Event: none");
  for (const view of ["month", "week", "agenda", "deadlines"] as const) {
    state.view = view;
    expect(screen(state)).toContain("Practice");
    expect(screen(state)).not.toContain("Lab");
  }
  toggleCalendarVisibility(state, "Sports");
  expect(eventsOnSelectedDate(state)).toHaveLength(0);
  expect(deadlinesInView(state)).toHaveLength(0);
  expect(stripAnsi(renderStatusline(state, now)[0])).toContain("Next Deadline: none");
});

test("single-date commands and guarded undo retain the original date and prior sparse patch", () => {
  const { state, series } = fixture({ exceptions: { [second]: moved } });
  state.database.revision = 17;
  const client = new DaemonClient(() => {});
  const writes: unknown[] = [];
  (client as any).wire = { input: { write: (line: string) => writes.push(JSON.parse(line)) } };
  client.updateOccurrence(series.id, second, { title: "Lab 2" });
  client.deleteOccurrence(series.id, second);
  expect(runCommand("/undo", state)).toEqual({ type: "undo" });
  rememberOccurrenceChange(state, series, second);
  const undo = state.undo!;
  client.resetOccurrence(undo.id, undo.occurrenceDate, undo.expectedRevision, undo.restore);
  rememberOccurrenceChange(state, series, first);
  client.resetOccurrence(series.id, first, 18, state.undo?.restore);
  const common = { id: series.id, reqId: expect.any(String), occurrenceDate: second };
  expect(writes).toEqual([
    { ...common, type: "update_occurrence", patch: { title: "Lab 2" } },
    { ...common, type: "delete_occurrence" },
    { ...common, type: "reset_occurrence", expectedRevision: 17, restore: moved },
    { ...common, type: "reset_occurrence", occurrenceDate: first, expectedRevision: 18 },
  ]);
});
