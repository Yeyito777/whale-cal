import { randomUUID } from "node:crypto";
import { addDays, applyOccurrencePatch, daysBetween, eventIsCompleted, isDateKey, isTimeKey, scheduledOccurrence } from "@whale-cal/shared/dates";
import type { Calendar, CalendarGroup, CalendarPatch, CalendarDatabase, CalendarEvent, EventDraft, EventPatch, OccurrencePatch, RecurrenceRule } from "@whale-cal/shared/types";
import { databasePath } from "@whale-cal/shared/paths";
import { databaseFileInfo, readDatabaseFile, replaceFile, saveDatabase, warnStorage } from "./database-files";
import { checkPatch, checkSeriesChanges, differences, forStorage, fromStorage, type OccurrenceChange } from "./occurrences";
import { CALENDAR_COLORS, nextCalendarColor } from "./calendar-colors";

function nowIso(): string { return new Date().toISOString(); }

function defaultDatabase(): CalendarDatabase {
  const now = nowIso();
  return {
    version: 1,
    revision: 0,
    calendars: [{ id: randomUUID(), name: "Personal", color: CALENDAR_COLORS[0], visible: true, createdAt: now, updatedAt: now }],
    events: [],
  };
}

function cleanText(value: unknown, field: string, max: number, required = false): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${field} is required.`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${field} must be text.`);
  const text = value.trim();
  if (required && !text) throw new Error(`${field} is required.`);
  if (text.length > max) throw new Error(`${field} is too long (maximum ${max} characters).`);
  return text || undefined;
}

function cleanRecurrence(value: RecurrenceRule | undefined): RecurrenceRule | undefined {
  if (!value) return undefined;
  if (!["daily", "weekly", "monthly", "yearly"].includes(value.frequency)) {
    throw new Error("Repeat must be daily, weekly, monthly, or yearly.");
  }
  const interval = Number(value.interval);
  if (!Number.isInteger(interval) || interval < 1 || interval > 999) throw new Error("Repeat interval must be from 1 to 999.");
  if (value.until && !isDateKey(value.until)) throw new Error("Repeat-until date is invalid.");
  if (value.count !== undefined && (!Number.isInteger(value.count) || value.count < 1 || value.count > 100_000)) {
    throw new Error("Repeat count must be from 1 to 100000.");
  }
  return {
    frequency: value.frequency,
    interval,
    ...(value.until ? { until: value.until } : {}),
    ...(value.count !== undefined ? { count: value.count } : {}),
  };
}

function uniqueIds(records: { id: string }[]): boolean {
  const seen = new Set<string>();
  for (const item of records) {
    if (!item || typeof item.id !== "string" || !item.id || seen.has(item.id)) return false;
    seen.add(item.id);
  }
  return true;
}

function looksLikeDatabase(value: unknown): value is CalendarDatabase {
  if (!value || typeof value !== "object") return false;
  const db = value as Partial<CalendarDatabase>;
  if (db.version !== 1 || !Number.isSafeInteger(db.revision) || db.revision! < 0 ||
      !Array.isArray(db.calendars) || !Array.isArray(db.events) ||
      (db.groups !== undefined && !Array.isArray(db.groups))) return false;
  const groups = db.groups ?? [];
  if (!uniqueIds(groups) || !uniqueIds(db.calendars) || !uniqueIds(db.events)) return false;
  const groupIds = new Set(groups.map(group => group.id));
  const calendarIds = new Set(db.calendars.map(calendar => calendar.id));
  // Check persisted data shapes and references, independently of rules for new drafts.
  if (groups.some(group => typeof group.name !== "string")) return false;
  if (db.calendars.some(calendar => typeof calendar.name !== "string" || typeof calendar.color !== "string" ||
      typeof calendar.visible !== "boolean" || (calendar.groupId !== undefined && !groupIds.has(calendar.groupId)))) return false;
  return db.events.every(event =>
    calendarIds.has(event.calendarId) && typeof event.title === "string" &&
    (event.kind === undefined || event.kind === "event" || event.kind === "deadline") &&
    isDateKey(event.startDate) && isDateKey(event.endDate) &&
    (event.startTime === undefined || isTimeKey(event.startTime)) &&
    (event.endTime === undefined || isTimeKey(event.endTime)) &&
    (event.location === undefined || typeof event.location === "string") &&
    (event.notes === undefined || typeof event.notes === "string") &&
    (event.completed === undefined || typeof event.completed === "boolean") &&
    (event.completedDates === undefined || (Array.isArray(event.completedDates) && event.completedDates.every(isDateKey))) &&
    (event.recurrence === undefined || (Number.isInteger(event.recurrence?.interval) && !!cleanRecurrence(event.recurrence))));
}

class DamagedDatabase extends Error {}

function parseDatabase(path: string, bytes: Buffer): { contents: string; db: CalendarDatabase } {
  let contents: string;
  let parsed: unknown;
  try {
    contents = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(contents);
  } catch {
    throw new DamagedDatabase(`Cannot load ${path}: invalid UTF-8 or JSON`);
  }
  if (parsed && typeof parsed === "object" && "version" in parsed && parsed.version !== 1) {
    throw new Error(`Cannot load ${path}: unsupported database version`);
  }
  try {
    if (looksLikeDatabase(parsed) && parsed.calendars.length) return { contents, db: fromStorage(parsed) };
  } catch (error) {
    // Invalid rules and occurrence records also fail closed.
    throw new DamagedDatabase(`Cannot load ${path}: ${error}`);
  }
  throw new DamagedDatabase(`Cannot load ${path}: malformed database structure`);
}

/** Offline only. The caller must hold cald's writer lock. */
export function restoreDatabase(path = databasePath()): string | undefined {
  const backup = path + ".bak";
  const saved = readDatabaseFile(backup);
  parseDatabase(backup, saved);
  let preserved: string | undefined;
  if (databaseFileInfo(path)) {
    const current = readDatabaseFile(path);
    try {
      parseDatabase(path, current);
      throw new Error(`Refusing to replace a healthy database at ${path}`);
    } catch (error) {
      if (!(error instanceof DamagedDatabase)) throw error;
    }
    preserved = `${path}.corrupt-${Date.now()}-${randomUUID()}`;
    replaceFile(preserved, current);
  }
  replaceFile(path, saved);
  return preserved;
}

export class CalendarStore {
  private db: CalendarDatabase;
  // Reuse the bytes already serialized for disk. Rollback must also work if disk reads fail.
  private committed!: string;
  private backupConflict?: string;

  constructor(private readonly path = databasePath()) {
    this.db = this.load();
  }

  private load(): CalendarDatabase {
    const backup = this.path + ".bak";
    if (!databaseFileInfo(this.path)) {
      if (databaseFileInfo(backup)) {
        throw new Error(`Missing ${this.path}. Backup exists at ${backup}. Use cald restore --yes to recover.`);
      }
      const initial = defaultDatabase();
      this.write(initial);
      return initial;
    }
    const bytes = readDatabaseFile(this.path);
    const { db, contents } = parseDatabase(this.path, bytes);
    this.committed = contents;
    // Catch up after a crash between renames, or after a legacy daemon wrote the main file.
    try {
      const info = databaseFileInfo(backup);
      if (info) {
        const saved = readDatabaseFile(backup);
        if (saved.equals(bytes)) {
          if (info.nlink === 1) return db;
        } else {
          const previous = parseDatabase(backup, saved).db;
          if (previous.revision === db.revision) return db;
          if (previous.revision > db.revision) throw new Error(`${backup} is newer than ${this.path}`);
        }
      }
    } catch (error) {
      if (!(error instanceof DamagedDatabase)) {
        this.backupConflict = `Cannot safely replace ${backup}. Resolve the backup conflict and restart cald. ${error}`;
        warnStorage(this.backupConflict);
        return db;
      }
    }
    try { replaceFile(backup, bytes); }
    catch (error) { warnStorage(`Could not seed ${backup}: ${error}`); }
    return db;
  }

  private write(db: CalendarDatabase): void {
    if (this.backupConflict) throw new Error(this.backupConflict);
    const contents = JSON.stringify(forStorage(db), null, 2) + "\n";
    saveDatabase(this.path, contents);
    this.committed = contents;
  }

  private commit(): void {
    this.db.revision++;
    try { this.write(this.db); }
    catch (error) {
      this.db = fromStorage(JSON.parse(this.committed));
      throw error;
    }
  }

  snapshot(): CalendarDatabase {
    return structuredClone(this.db);
  }

  private calendar(id: string | undefined): Calendar {
    const calendar = id ? this.db.calendars.find(item => item.id === id) : this.db.calendars[0];
    if (!calendar) throw new Error("Calendar not found.");
    return calendar;
  }

  private normalizeDraft(draft: EventDraft): Omit<CalendarEvent, "id" | "createdAt" | "updatedAt"> {
    const kind = draft.kind === undefined ? "event" : draft.kind;
    if (kind !== "event" && kind !== "deadline") throw new Error("Type must be event or deadline.");
    const title = cleanText(draft.title, "Title", 300, true)!;
    const calendarId = this.calendar(draft.calendarId).id;
    if (!isDateKey(draft.startDate)) throw new Error("Start date must use YYYY-MM-DD.");
    const endDate = draft.endDate ?? draft.startDate;
    if (!isDateKey(endDate)) throw new Error("End date must use YYYY-MM-DD.");
    if (endDate < draft.startDate) throw new Error("End date cannot be before the start date.");
    if (draft.startTime !== undefined && !isTimeKey(draft.startTime)) throw new Error("Start time must use HH:mm.");
    if (draft.endTime !== undefined && !isTimeKey(draft.endTime)) throw new Error("End time must use HH:mm.");
    if (kind === "deadline" && (endDate !== draft.startDate || draft.endTime !== undefined)) {
      throw new Error("Deadlines have one due date and optional due time, not an end date or duration.");
    }
    if (!draft.startTime && draft.endTime) throw new Error("An end time requires a start time.");
    if (draft.startTime && draft.endTime && draft.startDate === endDate && draft.endTime <= draft.startTime) {
      throw new Error("End time must be after the start time.");
    }
    const recurrence = cleanRecurrence(draft.recurrence);
    if (recurrence?.until && recurrence.until < draft.startDate) {
      throw new Error("Repeat-until date cannot be before the start date.");
    }
    return {
      kind,
      calendarId,
      title,
      startDate: draft.startDate,
      endDate,
      ...(draft.startTime ? { startTime: draft.startTime } : {}),
      ...(draft.endTime ? { endTime: draft.endTime } : {}),
      ...(cleanText(draft.location, "Location", 500) ? { location: cleanText(draft.location, "Location", 500) } : {}),
      ...(cleanText(draft.notes, "Notes", 10_000) ? { notes: cleanText(draft.notes, "Notes", 10_000) } : {}),
      ...(recurrence ? { recurrence } : {}),
    };
  }

  createEvent(draft: EventDraft): CalendarEvent {
    const now = nowIso();
    const event: CalendarEvent = { id: randomUUID(), ...this.normalizeDraft(draft), createdAt: now, updatedAt: now };
    this.db.events.push(event);
    this.commit();
    return structuredClone(event);
  }

  private patchedDraft(old: CalendarEvent, patch: EventPatch, moveSpan = false) {
    const startDate = patch.startDate ?? old.startDate;
    const singleDay = old.endDate === old.startDate || patch.kind === "deadline";
    const endDate = singleDay ? startDate : moveSpan && patch.startDate && !patch.endDate
      ? addDays(startDate, daysBetween(old.startDate, old.endDate)) : old.endDate;
    return this.normalizeDraft({
      kind: patch.kind === undefined ? old.kind : patch.kind,
      calendarId: patch.calendarId ?? old.calendarId,
      title: patch.title ?? old.title,
      startDate,
      endDate: patch.endDate ?? endDate,
      startTime: "startTime" in patch ? patch.startTime ?? undefined : old.startTime,
      endTime: "endTime" in patch ? patch.endTime ?? undefined : patch.kind === "deadline" ? undefined : old.endTime,
      location: "location" in patch ? patch.location ?? undefined : old.location,
      notes: "notes" in patch ? patch.notes ?? undefined : old.notes,
      recurrence: "recurrence" in patch ? patch.recurrence ?? undefined : old.recurrence,
    });
  }

  private editableEventIndex(id: string, singleOnly = false): number {
    const index = this.db.events.findIndex(item => item.id === id);
    if (index === -1) throw new Error("Event not found.");
    if (typeof singleOnly !== "boolean") throw new Error("singleOnly must be a boolean.");
    if (singleOnly && this.db.events[index]!.recurrence) {
      throw new Error("This item now repeats. Select it again to choose which dates to change.");
    }
    return index;
  }

  updateEvent(id: string, patch: EventPatch, singleOnly?: boolean): CalendarEvent {
    const index = this.editableEventIndex(id, singleOnly);
    const old = this.db.events[index]!;
    const normalized = this.patchedDraft(old, patch);
    const completion = normalized.recurrence
      ? { completedDates: old.recurrence ? old.completedDates : old.completed ? [normalized.startDate] : undefined }
      : { completed: old.recurrence ? eventIsCompleted(old, normalized.startDate) : old.completed };
    const event: CalendarEvent = { id: old.id, ...normalized, ...completion, createdAt: old.createdAt, updatedAt: nowIso() };
    if (old.exceptions) {
      event.exceptions = old.exceptions;
      checkSeriesChanges(event, draft => this.normalizeDraft(draft));
    }
    this.db.events[index] = event;
    this.commit();
    return structuredClone(event);
  }

  changeOccurrence(id: string, date: string, change: OccurrenceChange): CalendarEvent {
    const event = this.db.events.find(item => item.id === id);
    if (!event) throw new Error("Event not found.");
    if (!isDateKey(date)) throw new Error("Occurrence date must use YYYY-MM-DD.");
    const slot = scheduledOccurrence(event, date);
    const previous = event.exceptions?.[date];
    const reset = change.type === "reset_occurrence";
    if (reset && change.expectedRevision !== undefined && change.expectedRevision !== this.revision) {
      throw new Error("The calendar changed. Cannot undo this edit.");
    }
    if (!reset && (!slot || previous === null)) throw new Error("No recurring occurrence starts on that date.");

    let next: OccurrencePatch | undefined | null;
    if (change.type === "delete_occurrence") {
      next = null;
    } else if (reset && change.restore === undefined) {
      // A legacy writer could have changed the recurrence since the edit.
      // Permit clearing a dormant override even if its slot no longer exists.
      if (previous === undefined) throw new Error("This date has no change to reset.");
    } else {
      if (!slot) throw new Error("No recurring occurrence starts on that date.");
      const patch = reset ? change.restore! : change.patch;
      checkPatch(patch);
      const current = applyOccurrencePatch(slot, !reset && previous ? previous : {}).event;
      const effective = this.patchedDraft({ ...current, recurrence: undefined }, patch, true);
      next = differences(slot, effective, reset ? patch : previous);
    }
    const exceptions = { ...event.exceptions };
    if (next === undefined) delete exceptions[date];
    else exceptions[date] = next;
    if (Object.keys(exceptions).length) event.exceptions = exceptions;
    else delete event.exceptions;
    event.updatedAt = nowIso();
    this.commit();
    return structuredClone(event);
  }

  completeEvent(id: string, completed: boolean, occurrenceDate?: string): CalendarEvent {
    const event = this.db.events.find(item => item.id === id);
    if (!event) throw new Error("Event not found.");
    if (typeof completed !== "boolean") throw new Error("Completed must be a boolean.");
    if (event.recurrence && !occurrenceDate) throw new Error("Recurring completion requires the occurrence start date.");
    if (occurrenceDate !== undefined && (!isDateKey(occurrenceDate) ||
      (event.recurrence
        ? !scheduledOccurrence(event, occurrenceDate) || event.exceptions?.[occurrenceDate] === null
        : event.startDate !== occurrenceDate))) {
      throw new Error("No occurrence starts on that date.");
    }
    if (eventIsCompleted(event, occurrenceDate) === completed) return structuredClone(event);
    if (event.recurrence) {
      const dates = new Set(event.completedDates ?? []);
      if (completed) dates.add(occurrenceDate!); else dates.delete(occurrenceDate!);
      event.completedDates = [...dates].sort();
    } else event.completed = completed;
    event.updatedAt = nowIso();
    this.commit();
    return structuredClone(event);
  }

  deleteEvent(id: string, singleOnly?: boolean): void {
    const index = this.editableEventIndex(id, singleOnly);
    this.db.events.splice(index, 1);
    this.commit();
  }

  createCalendar(nameValue: string, colorValue?: string, groupId?: string): Calendar {
    if (groupId !== undefined) this.group(groupId);
    const name = cleanText(nameValue, "Calendar name", 100, true)!;
    if (this.db.calendars.some(item => item.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("A calendar with that name already exists.");
    }
    const color = colorValue?.trim() || nextCalendarColor(this.db.calendars.map(calendar => calendar.color));
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error("Calendar color must be #rrggbb.");
    const now = nowIso();
    const calendar: Calendar = { id: randomUUID(), name, color, visible: true, createdAt: now, updatedAt: now, ...(groupId !== undefined ? { groupId } : {}) };
    this.db.calendars.push(calendar);
    this.commit();
    return structuredClone(calendar);
  }

  updateCalendar(id: string, patch: CalendarPatch): Calendar {
    const calendar = { ...this.calendar(id) };
    if (patch.groupId !== undefined) {
      if (patch.groupId === null) delete calendar.groupId;
      else { this.group(patch.groupId); calendar.groupId = patch.groupId; }
    }
    if (patch.name !== undefined) calendar.name = cleanText(patch.name, "Calendar name", 100, true)!;
    if (patch.color !== undefined) {
      if (!/^#[0-9a-f]{6}$/i.test(patch.color)) throw new Error("Calendar color must be #rrggbb.");
      calendar.color = patch.color.toLowerCase();
    }
    if (patch.visible !== undefined) calendar.visible = !!patch.visible;
    calendar.updatedAt = nowIso();
    this.db.calendars[this.db.calendars.findIndex(item => item.id === id)] = calendar;
    this.commit();
    return structuredClone(calendar);
  }

  deleteCalendar(id: string): void {
    const index = this.db.calendars.findIndex(item => item.id === id);
    if (index === -1) throw new Error("Calendar not found.");
    if (this.db.calendars.length === 1) throw new Error("The last calendar cannot be deleted.");
    if (this.db.events.some(event => event.calendarId === id ||
      Object.values(event.exceptions ?? {}).some(patch => patch?.calendarId === id))) {
      throw new Error("Move or delete this calendar's events first.");
    }
    this.db.calendars.splice(index, 1);
    this.commit();
  }

  private group(id: string): CalendarGroup {
    const group = this.db.groups?.find(item => item.id === id);
    if (!group) throw new Error("Calendar group not found.");
    return group;
  }

  private groupName(value: string, exceptId?: string): string {
    const name = cleanText(value, "Group name", 100, true)!;
    if (this.db.groups?.some(group => group.id !== exceptId && group.name.toLowerCase() === name.toLowerCase())) throw new Error("A group with that name already exists.");
    return name;
  }

  createGroup(value: string): CalendarGroup {
    const name = this.groupName(value), now = nowIso();
    const group = { id: randomUUID(), name, createdAt: now, updatedAt: now };
    (this.db.groups ??= []).push(group); this.commit();
    return structuredClone(group);
  }

  updateGroup(id: string, value: string): CalendarGroup {
    const group = this.group(id), name = this.groupName(value, id);
    group.name = name; group.updatedAt = nowIso(); this.commit();
    return structuredClone(group);
  }

  /** Removing a container never removes its calendars, events, or visibility choices. */
  deleteGroup(id: string): void {
    this.group(id);
    this.db.groups = this.db.groups!.filter(group => group.id !== id);
    for (const calendar of this.db.calendars) if (calendar.groupId === id) { delete calendar.groupId; calendar.updatedAt = nowIso(); }
    this.commit();
  }

  get revision(): number { return this.db.revision; }
}
