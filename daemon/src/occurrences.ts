import { applyOccurrencePatch, isDateKey, isTimeKey, scheduledOccurrence } from "@whale-cal/shared/dates";
import type { CalendarDatabase, CalendarEvent, EventDraft, EventOccurrence, OccurrencePatch } from "@whale-cal/shared/types";

export type OccurrenceChange =
  | { type: "update_occurrence"; patch: OccurrencePatch }
  | { type: "delete_occurrence" }
  | { type: "reset_occurrence"; restore?: OccurrencePatch; expectedRevision?: number };

// Old daemons rebuild the event record on update but pass through unknown
// top-level fields. Keep the map there on disk so even a legacy title edit
// preserves custom dates. Clients get the map on the series for event_updated.
type StoredDatabase = CalendarDatabase & {
  occurrenceExceptions?: Record<string, NonNullable<CalendarEvent["exceptions"]>>;
};

export function forStorage(db: CalendarDatabase): StoredDatabase {
  const changes = db.events.filter(event => event.exceptions);
  if (!changes.length) return db;
  return {
    ...db,
    occurrenceExceptions: Object.fromEntries(changes.map(event => [event.id, event.exceptions!])),
    events: db.events.map(({ exceptions, ...event }) => event),
  };
}

function validField(key: string, value: unknown): boolean {
  switch (key) {
    case "kind": return value === "event" || value === "deadline";
    case "calendarId":
    case "title": return typeof value === "string" && !!value.trim();
    case "startDate":
    case "endDate": return isDateKey(value);
    case "startTime":
    case "endTime": return value === null || isTimeKey(value);
    case "notes":
    case "location": return value === null || typeof value === "string";
    default: return false;
  }
}

export function checkPatch(patch: OccurrencePatch): void {
  if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Object.keys(patch).length) {
    throw new Error("Choose at least one field to change on this date.");
  }
  for (const [key, value] of Object.entries(patch)) {
    if (!validField(key, value)) throw new Error(`Invalid occurrence field: ${key}.`);
  }
}

export function fromStorage(db: StoredDatabase): CalendarDatabase {
  const changes = db.occurrenceExceptions;
  if (db.events.some(event => event.exceptions !== undefined || event.occurrenceDate !== undefined)) {
    throw new Error("Unexpected occurrence data on a stored event.");
  }
  if (changes === undefined) return db;
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new Error("Invalid occurrence data.");
  const events = new Map(db.events.map(item => [item.id, item]));
  for (const [id, dates] of Object.entries(changes)) {
    if (!dates || typeof dates !== "object" || Array.isArray(dates)) throw new Error("Invalid occurrence data.");
    for (const [day, patch] of Object.entries(dates)) {
      if (!isDateKey(day)) throw new Error("Invalid occurrence date.");
      if (patch === null) continue;
      checkPatch(patch);
      if ((patch.startDate === undefined) !== (patch.endDate === undefined) ||
          (patch.startDate && patch.endDate && patch.startDate > patch.endDate)) {
        throw new Error("Invalid occurrence span.");
      }
    }
    // A legacy writer may have intentionally deleted the entire series.
    const event = events.get(id);
    if (event) event.exceptions = dates;
  }
  delete db.occurrenceExceptions;
  return db;
}

/** Inherit unchanged fields. Keep explicit overrides when a series edit
 * temporarily makes the two values equal, including during undo. */
export function differences(
  slot: EventOccurrence,
  effective: EventDraft,
  previous?: OccurrencePatch | null,
): OccurrencePatch | undefined {
  const patch: OccurrencePatch = {};
  const base = slot.event;
  if (effective.kind !== (base.kind ?? "event") || previous?.kind === effective.kind) patch.kind = effective.kind;
  if (effective.calendarId !== base.calendarId || previous?.calendarId === effective.calendarId) patch.calendarId = effective.calendarId;
  if (effective.title !== base.title || previous?.title === effective.title) patch.title = effective.title;
  if (effective.startDate !== slot.startDate || effective.endDate !== slot.endDate ||
      (previous?.startDate === effective.startDate && previous.endDate === effective.endDate)) {
    patch.startDate = effective.startDate;
    patch.endDate = effective.endDate;
  }
  for (const key of ["startTime", "endTime", "location", "notes"] as const) {
    const value = effective[key] ?? null;
    if (effective[key] !== base[key] || previous?.[key] === value) patch[key] = value;
  }
  return Object.keys(patch).length ? patch : undefined;
}

export function checkSeriesChanges(event: CalendarEvent, validate: (draft: EventDraft) => void): void {
  if (!event.exceptions) return;
  for (const [date, patch] of Object.entries(event.exceptions)) {
    const slot = scheduledOccurrence(event, date);
    if (!slot) throw new Error(`This change would remove the modified date ${date}. Reset it first.`);
    if (patch) {
      const effective = applyOccurrencePatch(slot, patch).event;
      try { validate({ ...effective, recurrence: undefined }); }
      catch (error) { throw new Error(`Incompatible change for ${date}: ${error}`); }
    }
  }
}
