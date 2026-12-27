import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalendarStore } from "./store";

let root: string, path: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cal-storage-"));
  path = join(root, "calendar.json");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a failed replacement rolls back mutations and revisions even if the file is unavailable", () => {
  const store = new CalendarStore(path);
  const group = store.createGroup("School");
  const calendar = store.createCalendar("Lectures", undefined, group.id);
  const event = store.createEvent({ calendarId: calendar.id, title: "Lab", startDate: "2026-09-01" });
  const before = store.snapshot();

  // Make rename fail after the temporary file has been written, even when run as root.
  renameSync(path, path + ".saved");
  mkdirSync(path);
  for (const change of [
    () => store.completeEvent(event.id, true),
    () => store.deleteGroup(group.id),
    () => store.deleteEvent(event.id),
    () => store.createCalendar("Never saved"),
  ]) {
    expect(change).toThrow();
    expect(store.snapshot()).toEqual(before);
    expect(readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
  }

  rmSync(path, { recursive: true });
  renameSync(path + ".saved", path);
  store.createGroup("Home");
  const reopened = new CalendarStore(path).snapshot();
  expect(reopened.revision).toBe(before.revision + 1);
  expect(reopened.events).toEqual(before.events);
  expect(reopened.calendars).toEqual(before.calendars);
  expect(reopened.groups?.map(group => group.name)).toEqual(["School", "Home"]);
});

test("a read error never moves the database aside or initializes a blank one", () => {
  mkdirSync(path);
  writeFileSync(join(path, "marker"), "original");
  expect(() => new CalendarStore(path)).toThrow();
  expect(readFileSync(join(path, "marker"), "utf8")).toBe("original");
  expect(readdirSync(root)).toEqual(["calendar.json"]);
});

test("damaged or unsupported data stays untouched across repeated startups", () => {
  const store = new CalendarStore(path);
  const event = store.createEvent({ title: "Lab", startDate: "2026-09-01" });
  const db = store.snapshot();
  for (const contents of [
    '{"version":1,',
    JSON.stringify({ ...db, version: 2 }),
    JSON.stringify({ ...db, calendars: [] }),
    JSON.stringify({ ...db, calendars: [null] }),
    JSON.stringify({ ...db, events: [null] }),
    JSON.stringify({ ...db, groups: {} }),
    JSON.stringify({ ...db, events: [event, event] }),
    JSON.stringify({ ...db, events: [{ ...event, calendarId: "missing" }] }),
    JSON.stringify({ ...db, events: [{ ...event, completedDates: {} }] }),
    JSON.stringify({ ...db, events: [{ ...event, recurrence: { frequency: "daily", interval: 0 } }] }),
  ]) {
    writeFileSync(path, contents);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => new CalendarStore(path)).toThrow("calendar.json");
      expect(readFileSync(path, "utf8")).toBe(contents);
      expect(readdirSync(root)).toEqual(["calendar.json"]);
    }
  }
});

test("invalid UTF-8 is never silently replaced in event text", () => {
  const store = new CalendarStore(path);
  store.createEvent({ title: "Lab", startDate: "2026-09-01" });
  const bytes = readFileSync(path);
  bytes[bytes.indexOf("Lab")] = 0xff;
  writeFileSync(path, bytes);
  expect(() => new CalendarStore(path)).toThrow("calendar.json");
  expect(readFileSync(path)).toEqual(bytes);
});

test("version 1 events predating kinds, groups and completion still open", () => {
  const store = new CalendarStore(path);
  const event = store.createEvent({ title: "Lab", startDate: "2026-09-01" });
  delete event.kind;
  event.recurrence = { frequency: "weekly", interval: 1, until: "2026-08-31" };
  const legacy = { ...store.snapshot(), events: [event] };
  writeFileSync(path, JSON.stringify(legacy));
  expect(new CalendarStore(path).snapshot()).toEqual(legacy);
});
