import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eventIsCompleted, occurrencesForRange, occurrencesOnDate } from "@whale-cal/shared/dates";
import type { OccurrencePatch } from "@whale-cal/shared/types";
import { CalendarStore, restoreDatabase } from "./store";

let root: string, path: string, store: CalendarStore, id: string;
const first = "2026-03-01", date = "2026-03-08", last = "2026-03-15";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cal-dates-"));
  path = join(root, "calendar.json");
  store = new CalendarStore(path);
  id = store.createEvent({
    title: "Lecture", startDate: first, startTime: "09:00", endTime: "10:00", notes: "Bring laptop",
    recurrence: { frequency: "weekly", interval: 1, count: 3, until: last },
  }).id;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function edit(patch: OccurrencePatch, day = date) {
  return store.changeOccurrence(id, day, { type: "update_occurrence", patch });
}

test("a changed slot follows unrelated series edits, preserves its own fields and can be reset", () => {
  edit({ location: "BA", notes: null, title: "Lab" });
  const changed = edit({ startDate: last });
  expect(changed.exceptions).toEqual({ [date]: {
    location: "BA", notes: null, title: "Lab", startDate: last, endDate: last,
  } });
  store = new CalendarStore(path);
  const series = store.updateEvent(id, { title: "New", notes: "Notes", startTime: "08:45" });
  expect(occurrencesOnDate([series], date)).toEqual([]);
  const items = occurrencesOnDate([series], last);
  expect(items).toHaveLength(2);
  const lab = items.find(item => item.occurrenceDate === date)!;
  expect(lab.event).toMatchObject({ title: "Lab", location: "BA", startTime: "08:45" });
  expect(lab.event.notes).toBeUndefined();
  expect(items.find(item => item.id === id + "@" + last)!.event.title).toBe("New");
  const reset = store.changeOccurrence(id, date, { type: "reset_occurrence" });
  expect(reset.exceptions).toBeUndefined();
  expect(occurrencesOnDate([reset], date)[0]!.event.notes).toBe("Notes");
});

test("completion, deletion, guarded undo and reopening address the original slot", () => {
  const moved = edit({ startDate: last });
  const done = store.completeEvent(id, true, date);
  expect(occurrencesOnDate([done], last).filter(x => eventIsCompleted(x.event, x.startDate)).map(x => x.id))
    .toEqual([id + "@" + date]);
  const removed = store.changeOccurrence(id, date, { type: "delete_occurrence" });
  expect(occurrencesForRange([removed], first, "2026-04-01").map(x => x.startDate)).toEqual([first, last]);
  expect(() => store.completeEvent(id, false, date)).toThrow("No occurrence");
  store = new CalendarStore(path);
  const restore = moved.exceptions![date]!;
  expect(() => store.changeOccurrence(id, date, { type: "reset_occurrence", restore, expectedRevision: store.revision - 1 })).toThrow("changed");
  const restored = store.changeOccurrence(id, date, { type: "reset_occurrence", restore, expectedRevision: store.revision });
  expect(restored.exceptions).toEqual(moved.exceptions);
  expect(restored.completedDates).toEqual([date]);
  expect(store.completeEvent(id, false, date).completedDates).toEqual([]);
  expect(edit({ startDate: date }).exceptions).toBeUndefined();
});

test("a moved multi-day event retains its span, including DST and end-date bounds", () => {
  store.updateEvent(id, { endDate: "2026-03-03" });
  expect(() => edit({ title: "Wrong day" }, "2026-03-09")).toThrow();
  const moved = edit({ startDate: "2026-10-31" }, last);
  expect(occurrencesOnDate([moved], "2026-11-02")[0]).toMatchObject({
    startDate: "2026-10-31", endDate: "2026-11-02", occurrenceDate: last,
  });
  const due = edit({ kind: "deadline" }, last);
  const deadline = occurrencesOnDate([due], "2026-10-31")[0]!;
  expect(deadline.event.kind).toBe("deadline");
  expect(deadline.event.endTime).toBeUndefined();
  expect(deadline.endDate).toBe(deadline.startDate);
  expect(occurrencesOnDate([due], "2026-11-01")).toEqual([]);
  expect(occurrencesOnDate([due], date)[0]!.event.kind).toBe("event");
});

test("rejects bad selectors, incompatible series changes and invalid overrides without a write", () => {
  const single = store.createEvent({ title: "Single", startDate: first });
  const other = store.createCalendar("Lab");
  edit({ calendarId: other.id, startTime: "09:45" });
  store.changeOccurrence(id, last, { type: "delete_occurrence" });
  const before = store.snapshot();
  expect(() => store.changeOccurrence(single.id, first, { type: "delete_occurrence" })).toThrow();
  expect(() => edit({ title: "Missing" }, "2026-03-22")).toThrow();
  expect(() => edit({ title: "Missing" }, "2026-02-29")).toThrow();
  expect(() => edit({ title: "Missing" }, last)).toThrow();
  for (const patch of [
    {}, { title: "  " }, { title: null }, { startDate: null }, { startDate: "bad" },
    { calendarId: "invalid" }, { endTime: "09:10" }, { startTime: null },
    { recurrence: null }, { completedDates: [date] }, { id: "replace" }, null,
  ]) expect(() => edit(patch as OccurrencePatch)).toThrow();
  expect(() => store.deleteCalendar(other.id)).toThrow();
  expect(() => store.updateEvent(id, { endTime: "09:10" })).toThrow();
  expect(() => store.updateEvent(id, { recurrence: { frequency: "weekly", interval: 1, count: 2 } })).toThrow();
  expect(() => store.updateEvent(id, { recurrence: null })).toThrow();
  expect(() => store.updateEvent(id, { startDate: "2026-03-02" })).toThrow();
  expect(store.snapshot()).toEqual(before);
  expect(new CalendarStore(path).snapshot()).toEqual(before);
});

test("a failed save rolls back the whole slot and the independent backup restores it", () => {
  edit({ title: "Midterm" });
  store.changeOccurrence(id, last, { type: "delete_occurrence" });
  const before = store.snapshot();
  const bytes = readFileSync(path);
  expect(readFileSync(path + ".bak")).toEqual(bytes);
  renameSync(path, path + ".saved");
  mkdirSync(path);
  expect(() => edit({ title: "Lost" })).toThrow();
  expect(store.snapshot()).toEqual(before);
  expect(readFileSync(path + ".bak")).toEqual(bytes);
  rmSync(path, { recursive: true });
  writeFileSync(path, "damaged");
  expect(restoreDatabase(path)).toContain(".corrupt-");
  expect(new CalendarStore(path).snapshot()).toEqual(before);
});

test("version-one readers can rebuild a base event without discarding the date changes", () => {
  edit({ title: "Quiz" });
  store.changeOccurrence(id, last, { type: "delete_occurrence" });
  const legacy = JSON.parse(readFileSync(path, "utf8"));
  expect(legacy.version).toBe(1);
  expect(legacy.events[0].exceptions).toBeUndefined();
  expect(legacy.events[0].title).toBe("Lecture");
  expect(legacy.occurrenceExceptions[id]).toEqual({ [date]: { title: "Quiz" }, [last]: null });
  legacy.events[0].title = "Renamed";
  legacy.revision++;
  writeFileSync(path, JSON.stringify(legacy));
  store = new CalendarStore(path);
  expect(occurrencesForRange(store.snapshot().events, first, last).map(item => item.event.title)).toEqual(["Renamed", "Quiz"]);
  store.deleteEvent(id);
  expect(JSON.parse(readFileSync(path, "utf8")).occurrenceExceptions).toBeUndefined();
});

test("malformed exception data never silently replaces a healthy backup", () => {
  edit({ title: "Quiz" });
  const before = readFileSync(path);
  const db = JSON.parse(before.toString());
  for (const dates of [null, [], { invalid: null }, { [date]: { recurrence: null } },
    { [date]: { startDate: last } }, { [date]: { startTime: "29:00" } }, { [date]: { title: 1 } }]) {
    db.occurrenceExceptions[id] = dates;
    const invalid = JSON.stringify(db);
    writeFileSync(path, invalid);
    expect(() => new CalendarStore(path)).toThrow("Cannot load");
    expect(readFileSync(path, "utf8")).toBe(invalid);
    expect(readFileSync(path + ".bak")).toEqual(before);
  }
});

test("undo and unrelated edits keep a custom value even when the series temporarily matches it", () => {
  const edited = edit({ title: "Workshop", notes: null });
  const restore = edited.exceptions![date]!;
  store.updateEvent(id, { title: "Workshop", notes: null });
  store.changeOccurrence(id, date, { type: "delete_occurrence" });
  const restored = store.changeOccurrence(id, date, { type: "reset_occurrence", restore, expectedRevision: store.revision });
  expect(restored.exceptions).toEqual(edited.exceptions);
  edit({ location: "Room 3" });
  const changed = store.updateEvent(id, { title: "Lecture", notes: "Slides" });
  const occurrence = occurrencesOnDate([changed], date)[0]!;
  expect(occurrence.event.title).toBe("Workshop");
  expect(occurrence.event.notes).toBeUndefined();
});
