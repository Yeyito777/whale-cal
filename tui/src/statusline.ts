import { deadlineDueAt, eventIsCompleted, exceptionOccurrences, nextOccurrenceDate } from "@whale-cal/shared/dates";
import type { CalendarEvent } from "@whale-cal/shared/types";
import { visibleCalendarIds, type AppState } from "./state";
import { theme } from "./theme";
import { pad, truncate, width } from "./text";

function occurrenceDate(event: CalendarEvent, index: number): string {
  return event.recurrence ? nextOccurrenceDate(event.startDate, event.recurrence, index) : event.startDate;
}
function startsAt(event: CalendarEvent, date: string): number {
  if (event.kind === "deadline") return deadlineDueAt(event, date);
  // Calendar wall time, intentionally using the user's local timezone (including DST).
  return new Date(`${date}T${event.startTime ?? "00:00"}:00`).getTime();
}

/**
 * When occurrence `index` starts. Occurrences past the representable calendar
 * (5-digit years, which the search below probes for open-ended yearly rules)
 * count as never: Infinity, not an exception that takes down the render.
 */
function occurrenceStartsAt(event: CalendarEvent, index: number): number {
  try {
    const timestamp = startsAt(event, occurrenceDate(event, index));
    return Number.isNaN(timestamp) ? Number.POSITIVE_INFINITY : timestamp;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export interface NextEvent { event: CalendarEvent; date: string; timestamp: number }
function nextItem(events: readonly CalendarEvent[], now: number, deadline: boolean, visible?: Set<string>): NextEvent | null {
  let next: NextEvent | null = null;
  const include = (event: CalendarEvent) => (event.kind === "deadline") === deadline && (!visible || visible.has(event.calendarId));
  const consider = (event: CalendarEvent, date: string, timestamp: number) => {
    if (!Number.isFinite(timestamp) || timestamp < now) return;
    if (!next || timestamp < next.timestamp || timestamp === next.timestamp && event.title.localeCompare(next.event.title) < 0) next = { event, date, timestamp };
  };
  for (const event of events) {
    // Exceptions have their own times, kind and calendar, in no particular order.
    for (const item of exceptionOccurrences(event)) {
      if (include(item.event) && !eventIsCompleted(item.event, item.startDate)) consider(item.event, item.startDate, startsAt(item.event, item.startDate));
    }
    if (!include(event)) continue;
    let low = 0, high = event.recurrence ? Math.min(event.recurrence.count ?? 100000, 100000) : 1;
    const count = high;
    // Find the first future occurrence without expanding years of past instances.
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (occurrenceStartsAt(event, middle) < now) low = middle + 1;
      else high = middle;
    }
    const skipped = new Set([...(event.completedDates ?? []), ...Object.keys(event.exceptions ?? {})]);
    while (low < count && (event.recurrence ? skipped.has(occurrenceDate(event, low)) : eventIsCompleted(event))) low++;
    if (low >= count) continue;
    const date = occurrenceDate(event, low);
    if (event.recurrence?.until && date > event.recurrence.until) continue;
    consider(event, date, occurrenceStartsAt(event, low));
  }
  return next;
}

export function nextEvent(events: readonly CalendarEvent[], now: number): NextEvent | null {
  return nextItem(events, now, false);
}

export function nextDeadline(events: readonly CalendarEvent[], now: number): NextEvent | null {
  return nextItem(events, now, true);
}

export function countdown(milliseconds: number): string {
  const minutes = Math.max(0, Math.ceil(milliseconds / 60000));
  return `${Math.floor(minutes / 1440)}d${Math.floor(minutes / 60) % 24}h${minutes % 60}m`;
}

export const STATUSLINE_HEIGHT = 2;

export function renderStatusline(state: AppState, now = Date.now()): [string, string] {
  const visible = visibleCalendarIds(state);
  const next = nextItem(state.database.events, now, false, visible), due = nextItem(state.database.events, now, true, visible);
  const title = (item: NextEvent | null) => !state.connected ? "offline" : !item ? "none"
    : item.event.title + (!item.event.startTime && item.event.kind !== "deadline" ? " · All day" : "");
  const remaining = (item: NextEvent | null) => state.connected && item ? countdown(item.timestamp - now) : "—";
  const left = [["Next Event: ", title(next)], ["Happens in: ", remaining(next)]] as const;
  const right = [["Next Deadline: ", title(due)], ["Due in: ", remaining(due)]] as const;
  const margin = state.cols > 0 ? " " : "";
  const separator = state.cols >= 4 ? ` ${theme.accent}│ ` : "";
  const available = Math.max(0, state.cols - width(margin) - width(separator));
  const wantedLeft = Math.max(...left.map(([label, value]) => width(label + value)));
  const wantedRight = Math.max(...right.map(([label, value]) => width(label + value)));
  // Natural-width blocks, packed left. Share space only when titles must shrink.
  const leftWidth = Math.min(wantedLeft, Math.max(Math.floor(available / 2), available - wantedRight));
  const rightWidth = Math.min(wantedRight, available - leftWidth);
  const block = (label: string, value: string, size: number) => {
    const content = `${theme.muted}${truncate(label, size)}${theme.accent}${truncate(value, Math.max(0, size - width(label)))}`;
    return pad(content, size);
  };
  const row = (leftLabel: string, leftValue: string, rightLabel: string, rightValue: string) =>
    `${theme.appBg}${pad(margin + block(leftLabel, leftValue, leftWidth) + separator + block(rightLabel, rightValue, rightWidth), state.cols)}${theme.reset}`;
  return [row(...left[0], ...right[0]), row(...left[1], ...right[1])];
}
