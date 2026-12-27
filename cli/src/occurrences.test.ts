import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventOccurrence } from "@whale-cal/shared/types";
import { createHandler } from "../../daemon/src/handler";
import { DaemonServer } from "../../daemon/src/server";
import { CalendarStore } from "../../daemon/src/store";

interface CliTest {
  store: CalendarStore;
  run: (...args: string[]) => Promise<{ out: string; err: string; code: number }>;
  ok: (...args: string[]) => Promise<string>;
}

function testCli(name: string, check: (cli: CliTest) => Promise<void>) {
  test(name, async () => {
    const root = mkdtempSync(join(tmpdir(), "cal-one-"));
    mkdirSync(join(root, "runtime"));
    const oldLog = process.env.CAL_DISABLE_FILE_LOG;
    process.env.CAL_DISABLE_FILE_LOG = "1";
    const store = new CalendarStore(join(root, "data/calendar.json"));
    let handler: ReturnType<typeof createHandler>;
    const server = new DaemonServer(join(root, "runtime/cald.sock"), (client, command) => handler(client, command));
    handler = createHandler(server, store);
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
        env: { ...process.env, CAL_CONFIG_DIR: root }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { out, err, code };
    };
    const ok = async (...args: string[]) => {
      const result = await run(...args);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      return result.out;
    };
    try {
      await server.start();
      await check({ store, run, ok });
    } finally {
      await server.stop();
      if (oldLog === undefined) delete process.env.CAL_DISABLE_FILE_LOG; else process.env.CAL_DISABLE_FILE_LOG = oldLog;
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);
}

testCli("CLI edits, completes, deletes and restores a single date even when it moves onto another occurrence", async ({ store, run, ok }) => {
  const event = store.createEvent({
    title: "Class", startDate: "2027-03-07", startTime: "09:00", endTime: "10:00",
    recurrence: { frequency: "weekly", interval: 1, count: 3 },
  });
  const original = "2027-03-14";
  const moved = "2027-03-21";
  const target = [event.id, "--date", original];
  const list = ["events", "--from", moved, "--to", moved];
  const before = store.snapshot();
  for (const args of [
    ["edit", event.id, "--title", "Missing date"],
    ["edit", ...target],
    ["edit", ...target, "--move-to", "2027-02-29"],
    ["edit", ...target, "--clear-repeat"],
    ["edit", ...target, "--repeat", "daily"],
    ["update", ...target, "--move-to", moved],
    ["delete", ...target],
    ["delete", event.id, "--date=", "--yes"],
    ["reset", event.id, "--yes"],
    ["reset", ...target],
  ]) expect((await run("event", ...args)).code).toBe(2);
  expect(store.snapshot()).toEqual(before);

  const changed = JSON.parse(await ok("event", "edit", ...target, "--move-to", moved, "--title", "Lab", "--json"));
  expect(changed.title).toBe("Class");
  expect(changed.exceptions[original]).toMatchObject({ startDate: moved, title: "Lab" });
  await ok("event", "edit", ...target, "--location", "Room 5");
  await ok("event", "complete", ...target);
  const items: EventOccurrence[] = JSON.parse(await ok(...list, "--json"));
  expect(items).toHaveLength(2);
  expect(items.find(item => item.occurrenceDate === original)).toMatchObject({
    id: `${event.id}@${original}`, startDate: moved, endDate: moved,
    event: { id: event.id, title: "Lab", location: "Room 5" },
  });
  const lines = (await ok(...list)).trim().split("\n");
  const lab = lines.find(line => line.includes("Lab"));
  expect(lab).toContain("[done]");
  expect(lab).toContain(`[original:${original}]`);
  expect(lab).toContain(`[occurrence:${event.id}@${original}]`);
  const regular = lines.find(line => line.includes("Class"));
  expect(regular).toContain(`[occurrence:${event.id}@${moved}]`);
  expect(regular).not.toContain("[done]");
  await ok("event", "reopen", ...target);
  expect(await ok(...list)).not.toContain("[done]");
  const deleted = JSON.parse(await ok("event", "delete", ...target, "--yes", "--json"));
  expect(deleted.exceptions[original]).toBeNull();
  const remaining = JSON.parse(await ok(...list, "--json"));
  expect(remaining).toHaveLength(1);
  expect(remaining[0].event.title).toBe("Class");
  expect(await ok("event", "get", event.id)).toContain(`${original} removed`);
  await ok("event", "reset", ...target, "--yes");
  expect(await ok("events", "--from", original, "--to", original)).toContain("Class");
  expect(await ok(...list)).not.toContain("Lab");

  // Existing --date behavior must remain available for changing the whole series.
  const updated = JSON.parse(await ok("event", "update", event.id, "--date", "2027-03-06", "--end-date", "2027-03-06", "--json"));
  expect(updated.startDate).toBe("2027-03-06");
  expect(JSON.parse(await ok("event", "delete", event.id, "--yes", "--json"))).toEqual({ deleted: true, id: event.id });
});

testCli("editing the first occurrence can clear fields and move a deadline before the series", async ({ store, run, ok }) => {
  const event = store.createEvent({
    title: "Workshop", startDate: "2027-11-07", endDate: "2027-11-08", location: "Main hall", notes: "Bring book",
    startTime: "09:00", endTime: "11:00", recurrence: { frequency: "weekly", interval: 1, count: 2 },
  });
  const first = [event.id, "--date", event.startDate];
  const moved = "2027-11-06";
  await ok("event", "edit", ...first, "--move-to", moved, "--type", "deadline", "--start", "17:00", "--clear-location", "--clear-notes");
  await ok("event", "update", event.id, "--title", "Assignment");
  const [item] = JSON.parse(await ok("events", "--from", moved, "--to", moved, "--json"));
  expect(item).toMatchObject({
    id: event.id, occurrenceDate: event.startDate, startDate: moved, endDate: moved,
    event: { title: "Assignment", kind: "deadline", startTime: "17:00" },
  });
  expect(item.event.endTime).toBeUndefined();
  expect(item.event.location).toBeUndefined();
  expect(item.event.notes).toBeUndefined();
  expect((await run("event", "delete", event.id, "--date", moved, "--yes")).code).toBe(1);
  const reset = JSON.parse(await ok("event", "reset", ...first, "--yes", "--json"));
  expect(reset.exceptions?.[event.startDate]).toBeUndefined();
  expect(reset).toMatchObject({ title: "Assignment", location: "Main hall", endTime: "11:00", notes: "Bring book" });
});
