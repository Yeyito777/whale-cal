import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("CLI keeps split UTF-8 characters in replies", async () => {
  const root = mkdtempSync(join(tmpdir(), "cal-cli-utf8-"));
  mkdirSync(join(root, "runtime"));
  const calendars = [{ id: "books", name: "Study 📚" }];
  const server = createServer(socket => {
    socket.once("data", chunk => {
      const { reqId } = JSON.parse(chunk.toString());
      const bytes = Buffer.from(JSON.stringify({ type: "calendars_list", reqId, calendars, revision: 1 }) + "\n");
      const split = bytes.indexOf("📚") + 1;
      socket.write(bytes.subarray(0, split));
      setTimeout(() => socket.end(bytes.subarray(split)), 10);
    });
  });
  try {
    server.listen(join(root, "runtime/cald.sock"));
    await once(server, "listening");
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "calendars", "--json"], {
      env: { ...process.env, CAL_CONFIG_DIR: root }, stdout: "pipe", stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(calendars);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a lost acknowledgment warns about uncertain saves without retrying", async () => {
  const root = mkdtempSync(join(tmpdir(), "cal-cli-disconnect-"));
  mkdirSync(join(root, "runtime"));
  const received: string[] = [];
  const server = createServer(socket => {
    socket.once("data", chunk => {
      received.push(JSON.parse(chunk.toString()).type);
      socket.end();
    });
  });
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
      env: { ...process.env, CAL_CONFIG_DIR: root }, stdout: "ignore", stderr: "pipe",
    });
    expect(await child.exited).toBe(1);
    return new Response(child.stderr).text();
  };
  try {
    server.listen(join(root, "runtime/cald.sock"));
    await once(server, "listening");
    expect(await run("event", "create", "--date", "2027-03-15", "--title", "Class")).toContain("before retrying");
    expect(await run("event", "edit", "id", "--date", "2027-03-15", "--title", "Lab")).toContain("before retrying");
    expect(await run("event", "delete", "id", "--date", "2027-03-15", "--yes")).toContain("before retrying");
    expect(await run("event", "reset", "id", "--date", "2027-03-15", "--yes")).toContain("before retrying");
    expect(await run("calendars")).not.toContain("before retrying");
    expect(received).toEqual(["create_event", "update_occurrence", "delete_occurrence", "reset_occurrence", "list_calendars"]);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
