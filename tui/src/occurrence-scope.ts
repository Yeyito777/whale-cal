import type { CalendarEvent, EventOccurrence } from "@whale-cal/shared/types";
import type { KeyEvent } from "./input";
import { createEditor, setNotice, type AppState } from "./state";

export interface ScopeQuestion {
  action: "edit" | "delete";
  occurrence: EventOccurrence;
  series: CalendarEvent;
  active: number;
}

export const scopeChoices = ["This date", "All dates", "Cancel"] as const;

/** A one-off editor or confirmation can outlive a change from another client. */
export function nowRepeats(state: AppState, original: CalendarEvent): boolean {
  return !original.recurrence && !!state.database.events.find(item => item.id === original.id)?.recurrence;
}

export function beginChange(state: AppState, action: ScopeQuestion["action"], occurrence: EventOccurrence): void {
  if (occurrence.event.recurrence) {
    // The displayed event may have a different title, calendar and dates from its series.
    const series = state.database.events.find(item => item.id === occurrence.event.id);
    if (!series?.recurrence) return;
    state.scope = { action, occurrence, series, active: 0 };
  } else if (action === "delete") state.confirmDelete = occurrence.event;
  else {
    if (state.view === "deadlines" && !state.dayOpen) state.selectedDate = occurrence.startDate;
    state.editor = createEditor(state, occurrence.event);
  }
}

export function chooseScope(state: AppState, index: number): void {
  const question = state.scope;
  if (!question) return;
  state.scope = null;
  const choice = scopeChoices[index];
  if (!choice || choice === "Cancel") return;
  const { action, occurrence, series } = question;
  if (!state.database.events.includes(series)) {
    setNotice(state, "Series changed. Select the date again.", "warning");
    return;
  }
  const single = choice === "This date";
  if (single && !state.occurrenceEdits) {
    setNotice(state, "This daemon does not support single-date changes.", "warning");
    return;
  }
  if (action === "delete") {
    state.confirmDelete = single ? occurrence : series;
    return;
  }
  if (state.view === "deadlines" && !state.dayOpen) state.selectedDate = occurrence.startDate;
  if (!single) {
    state.editor = createEditor(state, series);
    state.editor.inspectedDate = occurrence.occurrenceDate ?? occurrence.startDate;
    return;
  }
  // The original is the effective occurrence, so patching its title leaves the
  // dates and fields changed by other clients alone. Repeating is series-only.
  const { recurrence, ...event } = occurrence.event;
  const editor = createEditor(state, { ...event, startDate: occurrence.startDate, endDate: occurrence.endDate });
  editor.occurrenceDate = occurrence.occurrenceDate ?? occurrence.startDate;
  editor.fields = editor.fields.filter(item => item.key !== "repeat");
  state.editor = editor;
}

export function handleScopeKey(state: AppState, key: KeyEvent): void {
  const question = state.scope;
  if (!question) return;
  const count = scopeChoices.length;
  switch (key.type === "char" ? key.char : key.type) {
    case "escape": case "q": state.scope = null; break;
    case "enter": case " ": chooseScope(state, question.active); break;
    case "up": case "k": case "backtab": question.active = (question.active + count - 1) % count; break;
    case "down": case "j": case "tab": question.active = (question.active + 1) % count; break;
  }
}
