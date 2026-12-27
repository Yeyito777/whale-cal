import { describe, expect, test } from "bun:test";
import { addDays, addMonths, daysBetween, isDateKey, monthMatrix, occurrencesForRange, startOfWeek } from "./dates";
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
