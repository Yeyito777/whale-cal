import { describe, expect, test } from "bun:test";
import { buildFrame } from "./render";
import { createEditor, createState } from "./state";
import { stripAnsi, width } from "./text";
import { addDays, startOfWeek, todayKey } from "@whale-cal/shared/dates";
import { theme } from "./theme";

function fixture(cols = 120, rows = 36) {
  const state = createState();
  Object.assign(state, { cols, rows, connected: true, notice: null, selectedDate: "2026-09-15" });
  state.database.calendars = [{ id: "work", name: "Work", color: "#c792ea", visible: true, createdAt: "", updatedAt: "" }];
  state.database.events = Array.from({ length: 24 }, (_, i) => ({
    id: `event-${i}`, title: `Event ${String(i).padStart(2, "0")}`, calendarId: "work", startDate: "2026-09-15", endDate: "2026-09-15",
    startTime: `${String(i).padStart(2, "0")}:00`, notes: "A long note with real paragraphs.\n\n" + "Readable details with 東京 and 👩‍💻. ".repeat(40), createdAt: "", updatedAt: "",
  }));
  return state;
}

// Simulate the absolute-column overlays used by the retained terminal frame.
function painted(line: string): string {
  const cells: string[] = [];
  let column = 0;
  for (const token of line.split(/(\x1b\[[0-?]*[ -/]*[@-~])/)) {
    const move = /^\x1b\[(\d+)G$/.exec(token);
    if (move) { column = Number(move[1]) - 1; continue; }
    if (token.startsWith("\x1b")) continue;
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(token)) {
      if (cells[column] === "" && column > 0) cells[column - 1] = " ";
      if (width(cells[column] ?? "") === 2) cells[column + 1] = " ";
      cells[column++] = segment;
      if (width(segment) === 2) cells[column++] = "";
    }
  }
  return cells.join("");
}

describe("calendar layouts", () => {
  for (const view of ["month", "week"] as const) {
    for (const cols of [54, 80, 120, 160]) {
      test(`${view} gives today a solid badge at ${cols} columns, independent of selection`, () => {
        const state = fixture(cols, 30);
        state.view = view;
        state.selectedDate = todayKey();
        state.sidebarOpen = cols === 80;
        const check = () => {
          const frame = buildFrame(state);
          const cell = state.layout.monthCells.find(cell => cell.date === todayKey())!;
          expect(cell).toBeDefined();
          const header = frame.rows[cell.top - 1]!;
          expect(header).toContain(theme.topbarBg + theme.text + theme.bold);
          expect(stripAnsi(header)).toContain(String(Number(todayKey().slice(8))));
          expect(frame.rows.every(row => width(row) <= cols)).toBe(true);
          if (cols >= 120) expect(stripAnsi(header)).toContain("Today");
        };
        check();
        const first = startOfWeek(todayKey(), 1);
        state.selectedDate = first === todayKey() ? addDays(first, 1) : first;
        check();
      });
    }
  }

  test("today badge retains event counts in a compact month and is absent in other months", () => {
    const state = fixture(54, 18);
    state.selectedDate = todayKey();
    state.database.events = state.database.events.slice(0, 3).map(e => ({ ...e, startDate: todayKey(), endDate: todayKey() }));
    let frame = buildFrame(state);
    const cell = state.layout.monthCells.find(cell => cell.date === todayKey())!;
    if (cell.top === cell.bottom) expect(stripAnsi(frame.rows[cell.top - 1]!)).toContain("· 3");
    state.selectedDate = addDays(todayKey(), 70);
    frame = buildFrame(state);
    expect(frame.rows.slice(2, state.layout.bodyBottom).join("")).not.toContain(theme.topbarBg);
  });

  test("day details and agenda label today explicitly", () => {
    const state = fixture();
    state.selectedDate = todayKey();
    state.database.events = state.database.events.slice(0, 1).map(e => ({ ...e, startDate: todayKey(), endDate: todayKey() }));
    state.dayOpen = true;
    let frame = buildFrame(state);
    expect(frame.rows[state.layout.bodyTop - 1]).toContain(theme.topbarBg + theme.text + theme.bold);
    expect(painted(frame.rows[state.layout.bodyTop - 1]!)).toContain("Today");
    state.dayOpen = false; state.view = "agenda";
    frame = buildFrame(state);
    expect(frame.rows[state.layout.bodyTop]).toContain(theme.topbarBg + theme.text + theme.bold);
    expect(stripAnsi(frame.rows[state.layout.bodyTop]!)).toContain("Today");
  });

  test("month uses complete grid, five weeks for September, and preserves overflow counts", () => {
    const state = fixture();
    const frame = buildFrame(state);
    expect(state.layout.monthCells).toHaveLength(35);
    expect(frame.rows.some(row => stripAnsi(row).includes("┼"))).toBe(true);
    expect(frame.rows.some(row => stripAnsi(row).includes("more"))).toBe(true);
    expect(frame.rows.every(row => width(row) <= state.cols)).toBe(true);
    expect(stripAnsi(frame.rows[0]!)).toContain("synced");
    expect(stripAnsi(frame.rows.at(-1)!)).not.toContain("synced");
  });

  for (const [cols, rows] of [[54, 18], [80, 24], [120, 36], [160, 48]] as const) {
    test(`day and editor fit ${cols}×${rows} and expose clickable targets`, () => {
      const state = fixture(cols, rows);
      state.dayOpen = true;
      state.selectedEventIndex = 23;
      let frame = buildFrame(state);
      expect(frame.rows).toHaveLength(rows);
      expect(state.layout.eventRows.some(hit => hit.index === 23)).toBe(true);
      expect(frame.rows.map(painted).join("\n")).toContain("Event 23");
      expect(frame.rows.map(painted).every(row => width(row) <= cols)).toBe(true);
      state.detailScroll = 10000;
      buildFrame(state);
      expect(state.detailScroll).toBeLessThan(10000);
      state.editor = createEditor(state, state.database.events[23]);
      state.editor.cursor = state.editor.fields[0]!.value.length;
      frame = buildFrame(state);
      const screen = frame.rows.map(painted);
      expect(screen.every(row => width(row) <= cols)).toBe(true);
      expect(screen.join("\n")).not.toContain("INSERT");
      expect(screen.join("\n")).toContain("Save");
      expect(screen.at(-2)).toContain("Next Event:");
      expect(screen.at(-1)).toContain("Happens in:");
      expect(screen.at(-3)).toBe("─".repeat(cols));
      expect(screen.at(-4)).toContain("❯");
      expect(screen.at(-5)).toBe("─".repeat(cols));
      expect(state.layout.actions.some(hit => hit.action === "save")).toBe(true);
      expect(state.layout.editorFields.every(hit => hit.row < rows - 1)).toBe(true);
      expect(frame.cursor).toContain("H");
    });
  }

  test("empty day is readable without opening an editor", () => {
    const state = fixture();
    state.database.events = [];
    state.dayOpen = true;
    const text = buildFrame(state).rows.map(painted).join("\n");
    expect(text).toContain("Nothing scheduled");
    expect(state.editor).toBeNull();
  });

  test("small terminals render all views and overlays instead of enforcing a minimum size", () => {
    for (const [cols, rows] of [[1, 1], [8, 4], [20, 10], [32, 8], [40, 16], [50, 40], [53, 17]]) {
      for (const mode of ["month", "week", "agenda", "deadlines", "day", "editor", "help", "delete", "prompt"]) {
        const state = fixture();
        buildFrame(state); // resizing must also discard old off-screen targets
        state.cols = cols!; state.rows = rows!;
        if (mode === "month" || mode === "week" || mode === "agenda" || mode === "deadlines") state.view = mode;
        if (mode === "day") state.dayOpen = true;
        if (mode === "editor") state.editor = createEditor(state);
        if (mode === "help") state.helpOpen = true;
        if (mode === "delete") state.confirmDelete = state.database.events[0]!;
        if (mode === "prompt") { state.prompt = { text: "/", cursor: 1, mode: "insert" }; state.mainFocus = "prompt"; }
        const frame = buildFrame(state);
        expect(frame.rows).toHaveLength(rows!);
        expect(frame.rows.every(row => width(painted(row)) <= cols!)).toBe(true);
        expect(frame.rows.join("\n")).not.toContain("Resize terminal");
        for (const hit of [...state.layout.actions, ...state.layout.eventRows, ...state.layout.editorFields]) {
          expect(hit.left).toBeGreaterThanOrEqual(1);
          expect(hit.right).toBeLessThanOrEqual(cols!);
          expect(hit.row).toBeGreaterThanOrEqual(1);
          expect(hit.row).toBeLessThanOrEqual(rows!);
        }
        if (cols! >= 40 && mode !== "editor" && mode !== "help" && mode !== "delete")
          expect(stripAnsi(frame.rows[0]!)).toContain("Whale Cal");
      }
    }
  });
});

describe("SSH progress view", () => {
  test("replaces the calendar with the top bar and a spinner until the route's calendar is in", () => {
    const state = fixture(80, 20);
    state.sshConnecting = { phase: "probing", message: "Connecting to remote Whale Cal daemon through SSH alias whale…" };
    const frame = buildFrame(state);
    const text = frame.rows.map(stripAnsi);
    expect(text[0]!.trim()).toBe("Whale Cal");
    expect(text[1]).toBe("─".repeat(80));
    expect(text[2]).toMatch(/^ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Connecting to remote Whale Cal daemon through SSH alias whale…/);
    expect(text.join("\n")).not.toContain("Event 00");
    expect(state.layout.actions).toEqual([]);
    expect(frame.rows.every(row => width(row) === 80)).toBe(true);
  });

  test("keeps an open sidebar's place, empty", () => {
    const state = fixture(80, 20);
    Object.assign(state, { sidebarOpen: true, sshConnecting: { phase: "loading", message: "Loading remote Whale Cal daemon through SSH alias whale…" } });
    const row = stripAnsi(buildFrame(state).rows[2]!);
    expect(row).toMatch(/^ {24}│ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Loading remote/);
    expect(row).not.toContain("Calendars");
  });
});

test("a modal owns mouse actions even when it overlaps deadline controls", () => {
  const state = fixture(80, 15);
  state.view = "deadlines";
  state.editor = createEditor(state);
  buildFrame(state);
  expect(state.layout.actions.map(hit => hit.action)).toEqual(["save", "cancel"]);
  state.editor = null;
  state.confirmDelete = state.database.events[0]!;
  buildFrame(state);
  expect(state.layout.actions.map(hit => hit.action)).toEqual(["confirm-delete", "cancel-delete"]);
});

test("agenda rows distinguish each start of an overlapping series", () => {
  const state = fixture(90, 24);
  state.view = "agenda";
  state.database.events = [{ ...state.database.events[0]!, endDate: addDays(state.selectedDate, 2),
    recurrence: { frequency: "daily", interval: 1, count: 3 } }];
  buildFrame(state);
  expect(state.layout.eventRows.map(hit => hit.occurrenceId)).toEqual(["event-0", "event-0@2026-09-16", "event-0@2026-09-17"]);
});
