import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event } from "@whale-cal/shared/protocol";
import { createHandler } from "./handler";
import type { ClientConnection } from "./server";
import { DaemonServer } from "./server";
import { CalendarStore } from "./store";

let root: string | null = null;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe("daemon lifecycle commands", () => {
  test("acknowledges repeated restart requests but invokes its owner only once", async () => {
    root = mkdtempSync(join(tmpdir(), "whale-cal-restart-"));
    const sent: Event[] = [];
    const server = { send: (_client: ClientConnection, event: Event) => { sent.push(event); } } as unknown as DaemonServer;
    const store = new CalendarStore(join(root, "calendar.json"));
    let restarts = 0;
    let resolveRestart!: () => void;
    const restarted = new Promise<void>(resolve => { resolveRestart = resolve; });
    const handle = createHandler(server, store, { requestRestart: () => { restarts++; resolveRestart(); } });
    const client = {} as ClientConnection;

    handle(client, { type: "restart_daemon", reqId: "restart-1" });
    handle(client, { type: "restart_daemon", reqId: "restart-2" });

    expect(sent).toEqual([
      { type: "ack", reqId: "restart-1" },
      { type: "ack", reqId: "restart-2" },
    ]);
    expect(restarts).toBe(0);
    await restarted;
    expect(restarts).toBe(1);
  });

  test("rejects restart when the daemon has no supervising lifecycle", () => {
    root = mkdtempSync(join(tmpdir(), "whale-cal-restart-"));
    const sent: Event[] = [];
    const server = { send: (_client: ClientConnection, event: Event) => { sent.push(event); } } as unknown as DaemonServer;
    const handle = createHandler(server, new CalendarStore(join(root, "calendar.json")));

    handle({} as ClientConnection, { type: "restart_daemon", reqId: "restart-unsupported" });

    expect(sent).toEqual([{ type: "error", reqId: "restart-unsupported", message: "This daemon instance cannot restart itself." }]);
  });
});

test("one-date commands broadcast series updates and query the changed calendar and fields", () => {
  root = mkdtempSync(join(tmpdir(), "whale-cal-scope-"));
  const store = new CalendarStore(join(root, "calendar.json"));
  const hidden = store.createCalendar("Hidden");
  store.updateCalendar(hidden.id, { visible: false });
  const { id } = store.createEvent({
    title: "Lecture", startDate: "2026-03-01", calendarId: hidden.id,
    recurrence: { frequency: "weekly", interval: 1, count: 3 },
  });
  const visible = store.snapshot().calendars[0]!.id;
  const sent: Event[] = [], broadcast: Event[] = [];
  const server = {
    send: (_client: ClientConnection, event: Event) => sent.push(event),
    broadcast: (event: Event) => broadcast.push(event),
  } as unknown as DaemonServer;
  const handle = createHandler(server, store);
  const client = {} as ClientConnection;
  const occurrenceDate = "2026-03-08";
  const patch = { calendarId: visible, title: "Seminar", startDate: "2026-03-25" };
  handle(client, { type: "update_occurrence", reqId: "edit", id, occurrenceDate, patch });
  const changed = store.snapshot();
  expect(broadcast).toEqual([{ type: "event_updated", reqId: "edit", event: changed.events[0]!, revision: changed.revision }]);
  handle(client, { type: "bootstrap" });
  expect(sent.pop()).toEqual({ type: "bootstrap", database: changed, occurrenceEdits: true });
  const list = { type: "list_events", from: "2026-03-01", to: "2026-03-31", reqId: "list" } as const;
  handle(client, { ...list, query: "SEMINAR", calendarId: visible });
  const response = sent.pop();
  if (response?.type !== "events_list") throw new Error("Expected list");
  expect(response.occurrences).toMatchObject([{ occurrenceDate, startDate: patch.startDate, event: patch }]);
  expect(response.occurrences[0]!.event.exceptions).toBeUndefined();
  handle(client, { ...list, query: "Lecture" });
  expect(sent.pop()).toMatchObject({ type: "events_list", occurrences: [] });
  handle(client, { ...list, calendarId: hidden.id, includeHidden: true });
  expect(sent.pop()).toMatchObject({ type: "events_list", occurrences: [
    { startDate: "2026-03-01" }, { startDate: "2026-03-15" },
  ] });
  handle(client, { type: "delete_occurrence", reqId: "skip", id, occurrenceDate });
  expect(broadcast.pop()).toMatchObject({ type: "event_updated", reqId: "skip", event: { id, exceptions: { [occurrenceDate]: null } } });
  handle(client, { type: "reset_occurrence", reqId: "restore", id, occurrenceDate });
  expect(broadcast.pop()).toMatchObject({ type: "event_updated", reqId: "restore", event: { id } });
  expect(store.snapshot().events[0]!.exceptions).toBeUndefined();

  // Misrouted per-date commands must never fall through to a series mutation.
  const before = store.snapshot();
  const args = { id, reqId: "bad", occurrenceDate };
  handle(client, { type: "delete_event", ...args });
  handle(client, { type: "update_event", ...args, patch });
  expect(sent.map(item => item.type)).toEqual(["error", "error"]);
  expect(store.snapshot()).toEqual(before);
});

test("a pending one-off edit or deletion cannot silently affect a newly recurring series", () => {
  root = mkdtempSync(join(tmpdir(), "whale-cal-changed-"));
  const store = new CalendarStore(join(root, "calendar.json"));
  const { id } = store.createEvent({ title: "Class", startDate: "2026-03-01" });
  const sent: Event[] = [], broadcast: Event[] = [];
  const server = {
    send: (_client: ClientConnection, event: Event) => sent.push(event),
    broadcast: (event: Event) => broadcast.push(event),
  } as unknown as DaemonServer;
  const handle = createHandler(server, store);
  const client = {} as ClientConnection;
  const one = { id, singleOnly: true };
  handle(client, { ...one, type: "update_event", reqId: "convert", patch: { recurrence: { frequency: "weekly", interval: 1 } } });
  expect(broadcast[0]).toMatchObject({ type: "event_updated", reqId: "convert" });
  const before = store.snapshot();
  handle(client, { ...one, type: "update_event", reqId: "edit", patch: { title: "Accidental rename" } });
  handle(client, { ...one, type: "delete_event", reqId: "delete" });
  expect(sent.map(item => item.type)).toEqual(["error", "error"]);
  expect(store.snapshot()).toEqual(before);
  handle(client, { type: "delete_event", id, reqId: "all" });
  expect(store.snapshot().events).toEqual([]);
});
