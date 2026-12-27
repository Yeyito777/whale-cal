import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalendarStore } from "./store";

let root: string, path: string, oldLog: string | undefined;

beforeEach(() => {
  oldLog = process.env.CAL_DISABLE_FILE_LOG;
  process.env.CAL_DISABLE_FILE_LOG = "1";
  root = mkdtempSync(join(tmpdir(), "cal-storage-"));
  path = join(root, "calendar.json");
});
afterEach(() => {
  if (oldLog === undefined) delete process.env.CAL_DISABLE_FILE_LOG;
  else process.env.CAL_DISABLE_FILE_LOG = oldLog;
  rmSync(root, { recursive: true, force: true });
});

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
    expect(JSON.parse(readFileSync(path + ".bak", "utf8"))).toEqual(before);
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
      expect(readdirSync(root).sort()).toEqual(["calendar.json", "calendar.json.bak"]);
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

test("every save keeps an independent private copy of the latest committed bytes", () => {
  const store = new CalendarStore(path);
  const backup = path + ".bak";
  const check = () => {
    expect(readFileSync(backup)).toEqual(readFileSync(path));
    if (process.platform !== "win32") {
      expect(statSync(backup).mode & 0o777).toBe(0o600);
      expect(statSync(backup).ino).not.toBe(statSync(path).ino);
    }
  };
  check();
  const event = store.createEvent({ title: "Lab", startDate: "2026-09-01" });
  check();
  store.completeEvent(event.id, true);
  check();
  const saved = readFileSync(backup);
  writeFileSync(path, "truncated");
  expect(readFileSync(backup)).toEqual(saved);
});

test("backup staging failures abort the edit without changing disk or memory", () => {
  const store = new CalendarStore(path);
  const backup = path + ".bak";
  const before = store.snapshot();
  rmSync(backup, { force: true });
  mkdirSync(backup);
  expect(() => store.createGroup("Never saved")).toThrow(".bak");
  expect(store.snapshot()).toEqual(before);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(before);
  expect(readdirSync(root).sort()).toEqual(["calendar.json", "calendar.json.bak"]);
  rmSync(backup, { recursive: true });
  store.createGroup("Retry");
  expect(readFileSync(backup)).toEqual(readFileSync(path));
});

test("a missing main with any backup requires explicit recovery", () => {
  for (const contents of ["bad", '{"version":2}']) {
    writeFileSync(path + ".bak", contents);
    expect(() => new CalendarStore(path)).toThrow("restore");
    expect(readdirSync(root)).toEqual(["calendar.json.bak"]);
    expect(readFileSync(path + ".bak", "utf8")).toBe(contents);
  }
});

test("valid startup seeds legacy stores and catches up an interrupted backup without rewriting current files", () => {
  const store = new CalendarStore(path);
  const backup = path + ".bak";
  const old = readFileSync(path);
  store.createGroup("School");
  const current = readFileSync(path);
  rmSync(backup, { force: true });
  new CalendarStore(path);
  expect(readFileSync(backup)).toEqual(current);
  for (const stale of [old, Buffer.from("bad")]) {
    writeFileSync(backup, stale);
    new CalendarStore(path);
    expect(readFileSync(backup)).toEqual(current);
  }
  const id = statSync(backup).ino;
  new CalendarStore(path);
  expect(statSync(backup).ino).toBe(id);
  expect(readFileSync(path)).toEqual(current);
});

test("startup and subsequent edits never discard a newer backup", () => {
  const store = new CalendarStore(path);
  const main = readFileSync(path);
  store.createGroup("Newer");
  const backup = path + ".bak";
  for (const newer of [readFileSync(path), Buffer.from('{"version":2}')]) {
    writeFileSync(backup, newer);
    writeFileSync(path, main);
    const reopened = new CalendarStore(path);
    expect(reopened.snapshot().revision).toBe(0);
    expect(() => reopened.createGroup("Other")).toThrow(".bak");
    expect(readFileSync(backup)).toEqual(newer);
    expect(readFileSync(path)).toEqual(main);
  }
});

test("failure publishing a backup after main commit preserves the edit and previous backup", () => {
  const store = new CalendarStore(path);
  const backup = path + ".bak";
  const original = readFileSync(backup);
  const renameSyncOriginal = fs.renameSync;
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === backup) throw new Error("injected backup rename failure");
    renameSyncOriginal(from, to);
  });
  const warn = spyOn(console, "error").mockImplementation(() => {});
  try {
    store.createGroup("Lab");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("injected backup rename failure"));
    expect(store.revision).toBe(1);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(store.snapshot());
    expect(readFileSync(backup)).toEqual(original);
    expect(readdirSync(root).sort()).toEqual(["calendar.json", "calendar.json.bak"]);
  } finally {
    rename.mockRestore();
    warn.mockRestore();
  }
  expect(new CalendarStore(path).snapshot()).toEqual(store.snapshot());
  expect(readFileSync(backup)).toEqual(readFileSync(path));
});

test.skipIf(process.platform === "win32")("startup splits a preexisting hard link so truncation cannot destroy both files", () => {
  new CalendarStore(path);
  const backup = path + ".bak";
  rmSync(backup);
  fs.linkSync(path, backup);
  const saved = readFileSync(path);
  new CalendarStore(path);
  writeFileSync(path, "");
  expect(readFileSync(backup)).toEqual(saved);
});
