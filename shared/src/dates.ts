import type { CalendarEvent, DateKey, EventOccurrence, OccurrencePatch, RecurrenceRule, TimeKey } from "./types";

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isDateKey(value: unknown): value is DateKey {
  if (typeof value !== "string") return false;
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 12);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

export function isTimeKey(value: unknown): value is TimeKey {
  return typeof value === "string" && TIME_RE.test(value);
}

export function dateKey(date: Date): DateKey {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function dateFromKey(key: DateKey): Date {
  const match = DATE_RE.exec(key);
  if (!match) throw new Error(`Invalid date: ${key}`);
  const result = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  if (dateKey(result) !== key) throw new Error(`Invalid date: ${key}`);
  return result;
}

export function todayKey(now = new Date()): DateKey { return dateKey(now); }

export function addDays(key: DateKey, amount: number): DateKey {
  const value = dateFromKey(key);
  value.setDate(value.getDate() + amount);
  return dateKey(value);
}

export function daysBetween(from: DateKey, to: DateKey): number {
  const a = dateFromKey(from);
  const b = dateFromKey(to);
  return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate())
    - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 86_400_000);
}

export function addMonths(key: DateKey, amount: number): DateKey {
  const source = dateFromKey(key);
  const targetMonth = source.getMonth() + amount;
  const target = new Date(source.getFullYear(), targetMonth, 1, 12);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0, 12).getDate();
  target.setDate(Math.min(source.getDate(), last));
  return dateKey(target);
}

export function addYears(key: DateKey, amount: number): DateKey {
  const source = dateFromKey(key);
  const target = new Date(source.getFullYear() + amount, source.getMonth(), 1, 12);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0, 12).getDate();
  target.setDate(Math.min(source.getDate(), last));
  return dateKey(target);
}

export function startOfWeek(key: DateKey, weekStartsOn: 0 | 1 = 1): DateKey {
  const value = dateFromKey(key);
  const offset = (value.getDay() - weekStartsOn + 7) % 7;
  return addDays(key, -offset);
}

export function endOfWeek(key: DateKey, weekStartsOn: 0 | 1 = 1): DateKey {
  return addDays(startOfWeek(key, weekStartsOn), 6);
}

export function startOfMonth(key: DateKey): DateKey {
  const date = dateFromKey(key);
  return dateKey(new Date(date.getFullYear(), date.getMonth(), 1, 12));
}

export function endOfMonth(key: DateKey): DateKey {
  const date = dateFromKey(key);
  return dateKey(new Date(date.getFullYear(), date.getMonth() + 1, 0, 12));
}

export function monthMatrix(key: DateKey, weekStartsOn: 0 | 1 = 1): DateKey[][] {
  const first = startOfWeek(startOfMonth(key), weekStartsOn);
  return Array.from({ length: 6 }, (_, week) => (
    Array.from({ length: 7 }, (_unused, day) => addDays(first, week * 7 + day))
  ));
}

export function formatMonthYear(key: DateKey): string {
  return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(dateFromKey(key));
}

export function formatLongDate(key: DateKey): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "long", month: "long", day: "numeric", year: "numeric",
  }).format(dateFromKey(key));
}

export function formatShortDate(key: DateKey): string {
  return new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(dateFromKey(key));
}

export function weekdayLabels(weekStartsOn: 0 | 1 = 1, width: "short" | "long" = "short"): string[] {
  const sunday = new Date(2024, 0, 7, 12);
  return Array.from({ length: 7 }, (_, i) => {
    const date = new Date(sunday);
    date.setDate(sunday.getDate() + ((i + weekStartsOn) % 7));
    return new Intl.DateTimeFormat(undefined, { weekday: width }).format(date);
  });
}

export function compareDateKeys(a: DateKey, b: DateKey): number { return a.localeCompare(b); }

export function eventIsAllDay(event: Pick<CalendarEvent, "startTime">): boolean {
  return !event.startTime;
}

export function eventIsCompleted(event: CalendarEvent, occurrenceDate = event.startDate): boolean {
  return event.recurrence ? (event.completedDates ?? []).includes(event.occurrenceDate ?? occurrenceDate) : event.completed === true;
}

/** A date-only deadline is due by the end of that local day, not at its start. */
export function deadlineDueAt(event: Pick<CalendarEvent, "startTime">, date: DateKey): number {
  if (event.startTime) return new Date(`${date}T${event.startTime}:00`).getTime();
  const end = dateFromKey(date);
  end.setDate(end.getDate() + 1);
  end.setHours(0, 0, 0, 0);
  return end.getTime();
}

export function deadlineIsOverdue(event: CalendarEvent, date = event.startDate, now = Date.now()): boolean {
  return event.kind === "deadline" && !eventIsCompleted(event, date) && now >= deadlineDueAt(event, date);
}

export function formatItemTime(event: Pick<CalendarEvent, "kind" | "startTime" | "endTime">): string {
  return event.kind === "deadline" ? event.startTime ? `Due ${event.startTime}` : "Due this day" : formatEventTime(event);
}

export function formatEventTime(event: Pick<CalendarEvent, "startTime" | "endTime">): string {
  if (!event.startTime) return "all-day";
  return event.endTime ? `${event.startTime}–${event.endTime}` : event.startTime;
}

export function nextOccurrenceDate(base: DateKey, rule: RecurrenceRule, index: number): DateKey {
  const amount = rule.interval * index;
  switch (rule.frequency) {
    case "daily": return addDays(base, amount);
    case "weekly": return addDays(base, amount * 7);
    case "monthly": return addMonths(base, amount);
    case "yearly": return addYears(base, amount);
  }
}

// The last recurrence period reached by this day. For months and years
// the actual (possibly clamped) start may still be later in that period.
function periodIndex(base: DateKey, rule: RecurrenceRule, day: DateKey): number {
  const years = Number(day.slice(0, 4)) - Number(base.slice(0, 4));
  switch (rule.frequency) {
    case "yearly": return Math.floor(years / rule.interval);
    case "monthly": {
      const months = years * 12 + Number(day.slice(5, 7)) - Number(base.slice(5, 7));
      return Math.floor(months / rule.interval);
    }
    case "weekly": return Math.floor(daysBetween(base, day) / (7 * rule.interval));
    case "daily": return Math.floor(daysBetween(base, day) / rule.interval);
  }
}

function occurrenceOverlaps(start: DateKey, end: DateKey, rangeStart: DateKey, rangeEnd: DateKey): boolean {
  return start <= rangeEnd && end >= rangeStart;
}

/** Look up an original series slot, even if it has moved or been removed.
 * Match a start exactly: a day covered by a multi-day event need not be a slot. */
export function scheduledOccurrence(event: CalendarEvent, date: DateKey): EventOccurrence | undefined {
  const rule = event.recurrence;
  if (!rule || date < event.startDate || (rule.until && date > rule.until)) return;
  const index = periodIndex(event.startDate, rule, date);
  if (index >= (rule.count ?? 100_000) || nextOccurrenceDate(event.startDate, rule, index) !== date) return;
  return {
    id: index === 0 ? event.id : `${event.id}@${date}`,
    event,
    startDate: date,
    endDate: addDays(date, daysBetween(event.startDate, event.endDate)),
    occurrenceIndex: index,
  };
}

/** Resolve sparse changes on top of the scheduled slot, using wall dates.
 * A date pair is stored together, optional values explicitly cleared are null. */
export function applyOccurrencePatch(slot: EventOccurrence, patch: OccurrencePatch): EventOccurrence {
  const occurrenceDate = slot.startDate;
  const startDate = patch.startDate ?? slot.startDate;
  const endDate = patch.endDate ?? slot.endDate;
  const event = { ...slot.event, ...patch, startDate, endDate, occurrenceDate };
  return {
    ...slot, startDate, endDate, occurrenceDate,
    event: {
      ...event,
      startTime: event.startTime ?? undefined,
      endTime: event.endTime ?? undefined,
      location: event.location ?? undefined,
      notes: event.notes ?? undefined,
    },
  };
}

/** Expand exceptions separately: their effective dates need not be anywhere
 * near the window containing their original slots, or even inside the series. */
export function exceptionOccurrences(event: CalendarEvent): EventOccurrence[] {
  const result: EventOccurrence[] = [];
  if (event.exceptions) {
    for (const [date, patch] of Object.entries(event.exceptions)) {
      if (!patch) continue;
      const slot = scheduledOccurrence(event, date);
      if (slot) result.push(applyOccurrencePatch(slot, patch));
    }
  }
  return result;
}

/** Expand recurring series only far enough to cover an inclusive date range. */
export function occurrencesForRange(
  events: readonly CalendarEvent[],
  rangeStart: DateKey,
  rangeEnd: DateKey,
): EventOccurrence[] {
  const output: EventOccurrence[] = [];
  for (const event of events) {
    if (event.exceptions) {
      for (const item of exceptionOccurrences(event)) {
        if (occurrenceOverlaps(item.startDate, item.endDate, rangeStart, rangeEnd)) output.push(item);
      }
    }
    if (event.startDate > rangeEnd) continue;
    const rule = event.recurrence;
    if (!rule) {
      if (occurrenceOverlaps(event.startDate, event.endDate, rangeStart, rangeEnd)) {
        output.push({ id: event.id, event, startDate: event.startDate, endDate: event.endDate, occurrenceIndex: 0 });
      }
      continue;
    }

    const duration = event.startDate === event.endDate ? 0 : daysBetween(event.startDate, event.endDate);
    // An occurrence starting before the window may carry into it. Count and
    // until always apply to starts, and indexes stay anchored to the series.
    const earliest = rangeStart <= event.endDate ? event.startDate : duration ? addDays(rangeStart, -duration) : rangeStart;
    const latest = rule.until && rule.until < rangeEnd ? rule.until : rangeEnd;
    if (earliest > latest) continue;
    const first = earliest === event.startDate ? 0 : periodIndex(event.startDate, rule, earliest);
    const last = Math.min((rule.count ?? 100_000) - 1, periodIndex(event.startDate, rule, latest));
    for (let index = first; index <= last; index++) {
      const start = index === 0 ? event.startDate : nextOccurrenceDate(event.startDate, rule, index);
      if (start > latest) break;
      if (event.exceptions?.[start] !== undefined) continue;
      const end = duration ? addDays(start, duration) : start;
      if (occurrenceOverlaps(start, end, rangeStart, rangeEnd)) {
        output.push({
          id: index === 0 ? event.id : `${event.id}@${start}`,
          event,
          startDate: start,
          endDate: end,
          occurrenceIndex: index,
        });
      }
    }
  }
  return output.sort(compareOccurrences);
}

export function compareOccurrences(a: EventOccurrence, b: EventOccurrence): number {
  return a.startDate.localeCompare(b.startDate)
    || Number(!!a.event.startTime) - Number(!!b.event.startTime)
    || (a.event.startTime ?? "").localeCompare(b.event.startTime ?? "")
    || a.event.title.localeCompare(b.event.title);
}

export function occurrencesOnDate(events: readonly CalendarEvent[], key: DateKey): EventOccurrence[] {
  return occurrencesForRange(events, key, key);
}
