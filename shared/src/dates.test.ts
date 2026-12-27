import { describe, expect, test } from "bun:test";
import { addDays, addMonths, daysBetween, eventIsCompleted, isDateKey, monthMatrix, occurrencesForRange, startOfWeek } from "./dates";
import type { CalendarEvent } from "./types";

describe("calendar date arithmetic", () => {
  test("validates real calendar dates", () => {
    expect(isDateKey("2024-02-29")).toBe(true);
    expect(isDateKey("2023-02-29")).toBe(false);
    expect(isDateKey("2026-13-01")).toBe(false);
  });

  test("uses local calendar days without millisecond/DST drift", () => {
    expect(addDays("2026-03-08", 1)).toBe("2026-03-09");
    expect(daysBetween("2026-03-08", "2026-03-09")).toBe(1);
    expect(startOfWeek("2026-08-31", 1)).toBe("2026-08-31");
  });

  test("clamps month navigation to the destination month", () => {
    expect(addMonths("2025-01-31", 1)).toBe("2025-02-28");
    expect(addMonths("2024-01-31", 1)).toBe("2024-02-29");
  });

  test("builds a stable six-week month matrix", () => {
    const matrix = monthMatrix("2026-08-31", 1);
    expect(matrix).toHaveLength(6);
    expect(matrix[0]?.[0]).toBe("2026-07-27");
    expect(matrix[5]?.[6]).toBe("2026-09-06");
  });
});

describe("recurrence expansion", () => {
  const base: CalendarEvent = {
    id: "event", calendarId: "cal", title: "Standup", startDate: "2026-08-31", endDate: "2026-08-31",
    startTime: "09:00", endTime: "09:15", createdAt: "now", updatedAt: "now",
    recurrence: { frequency: "weekly", interval: 1, count: 3 },
  };

  test("expands and identifies recurring instances", () => {
    const occurrences = occurrencesForRange([base], "2026-09-01", "2026-09-30");
    expect(occurrences.map(item => item.startDate)).toEqual(["2026-09-07", "2026-09-14"]);
    expect(occurrences[0]?.id).toBe("event@2026-09-07");
  });

  test("late windows skip past years without renumbering a series", () => {
    let steps = 0;
    const daily = { ...base, recurrence: { frequency: "daily" as const, get interval() { steps++; return 2; } } };
    const start = addDays(base.startDate, 20_000);
    const [item] = occurrencesForRange([daily], start, start);
    expect(item).toMatchObject({ occurrenceIndex: 10_000, startDate: start, id: `event@${start}` });
    expect(steps).toBeLessThan(30);
  });

  test("clamped recurrences can overlap the window after their inclusive limit", () => {
    const monthly = { ...base, startDate: "2024-01-31", endDate: "2024-02-02",
      recurrence: { frequency: "monthly" as const, interval: 1, until: "2024-02-29" } };
    expect(occurrencesForRange([monthly], "2024-03-02", "2024-04-30")).toMatchObject([
      { startDate: "2024-02-29", endDate: "2024-03-02", occurrenceIndex: 1 },
    ]);
    const yearly = { ...base, startDate: "2024-02-29", endDate: "2024-03-01",
      recurrence: { frequency: "yearly" as const, interval: 2, count: 3 } };
    expect(occurrencesForRange([yearly], "2026-03-01", "2030-03-01").map(item => item.startDate))
      .toEqual(["2026-02-28", "2028-02-29"]);
  });

  test("stops at the end of the four-digit calendar", () => {
    const yearly = { ...base, startDate: "9999-01-01", endDate: "9999-01-01",
      recurrence: { frequency: "yearly" as const, interval: 1 } };
    expect(occurrencesForRange([yearly], yearly.startDate, "9999-12-31")).toHaveLength(1);
  });

  test("preserves duration for multi-day recurrences", () => {
    const recurring = { ...base, endDate: "2026-09-01" };
    const occurrences = occurrencesForRange([recurring], "2026-09-07", "2026-09-08");
    expect(occurrences[0]?.endDate).toBe("2026-09-08");
  });
});

describe("individual recurring dates", () => {
  const series: CalendarEvent = {
    id: "lecture", calendarId: "cal", title: "Lecture", startDate: "2026-03-01", endDate: "2026-03-02",
    startTime: "23:00", endTime: "01:00", createdAt: "", updatedAt: "", notes: "Series notes",
    recurrence: { frequency: "weekly", interval: 1, count: 4, until: "2026-03-22" },
    completedDates: ["2026-03-08"],
    exceptions: {
      "2026-03-01": { startDate: "2026-02-25", endDate: "2026-02-26" },
      "2026-03-08": { startDate: "2026-03-15", endDate: "2026-03-16", notes: null },
      "2026-03-22": { startDate: "2026-11-01", endDate: "2026-11-02", title: "Make-up" },
    },
  };

  test("an exception can move before the series or past its last date and carry into the next day", () => {
    expect(occurrencesForRange([series], "2026-02-26", "2026-02-26")).toMatchObject([
      { id: "lecture", occurrenceDate: "2026-03-01", occurrenceIndex: 0, startDate: "2026-02-25" },
    ]);
    expect(occurrencesForRange([series], "2026-11-02", "2026-11-02")).toMatchObject([
      { id: "lecture@2026-03-22", occurrenceIndex: 3, startDate: "2026-11-01",
        event: { title: "Make-up", startTime: "23:00", endTime: "01:00" } },
    ]);
    expect(occurrencesForRange([series], "2026-03-01", "2026-03-09")).toEqual([]);
  });

  test("a moved date keeps its own identity and completion beside its unchanged neighbour", () => {
    const items = occurrencesForRange([series], "2026-03-15", "2026-03-15");
    expect(items).toHaveLength(2);
    const moved = items.find(item => item.occurrenceDate === "2026-03-08")!;
    const regular = items.find(item => item.id === "lecture@2026-03-15")!;
    expect(moved.id).toBe("lecture@2026-03-08");
    expect(moved.event.notes).toBeUndefined();
    expect(regular.event.notes).toBe("Series notes");
    expect(eventIsCompleted(moved.event, moved.startDate)).toBe(true);
    expect(eventIsCompleted(regular.event, regular.startDate)).toBe(false);
  });

  test("a cancellation consumes its slot, including clamped month and leap-day slots", () => {
    for (const frequency of ["monthly", "yearly"] as const) {
      const startDate = frequency === "monthly" ? "2025-01-31" : "2024-02-29";
      const event = { ...series, startDate, endDate: startDate, recurrence: { frequency, interval: 1, count: 3 },
        exceptions: { "2025-02-28": null } };
      const items = occurrencesForRange([event], startDate, "2027-12-31");
      expect(items.map(x => x.occurrenceIndex)).toEqual([0, 2]);
    }
  });
});
