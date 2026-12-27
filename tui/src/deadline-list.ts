import { addMonths, deadlineDueAt, eventIsCompleted, exceptionOccurrences, occurrencesForRange, todayKey } from "@whale-cal/shared/dates";
import type { CalendarEvent, EventOccurrence } from "@whale-cal/shared/types";

export type DeadlineFilter = "pending" | "completed" | "all";
export const deadlineKey = (item: EventOccurrence) => `${item.event.id}@${item.occurrenceDate ?? item.startDate}`;

/** Keep all one-off deadlines and past recurring occurrences; bound only future
 * expansion of recurring series. An overdue deadline never ages out. */
export function deadlineOccurrences(events: readonly CalendarEvent[], through = addMonths(todayKey(), 12)): EventOccurrence[] {
  return events.flatMap(event => {
    if (event.kind !== "deadline") return exceptionOccurrences(event).filter(item => item.event.kind === "deadline" && item.startDate <= through);
    // Include exceptions moved before the first scheduled deadline.
    let from = event.startDate;
    for (const patch of Object.values(event.exceptions ?? {})) {
      if (patch?.startDate && patch.startDate < from) from = patch.startDate;
    }
    return occurrencesForRange([event], from, event.recurrence ? through : event.endDate).filter(item => item.event.kind === "deadline");
  })
    .map(item => ({ item, due: deadlineDueAt(item.event, item.startDate) }))
    .sort((a, b) => a.due - b.due || a.item.event.title.localeCompare(b.item.event.title)
      || deadlineKey(a.item).localeCompare(deadlineKey(b.item)))
    .map(({ item }) => item);
}

export function filterDeadlines(items: readonly EventOccurrence[], filter: DeadlineFilter): EventOccurrence[] {
  return items.filter(item => filter === "all" || eventIsCompleted(item.event, item.startDate) === (filter === "completed"));
}
