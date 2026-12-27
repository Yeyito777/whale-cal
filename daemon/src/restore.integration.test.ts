import { beforeEach, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { CalendarStore } from "./store";

let root: string, data: string, main: string, backup: string, saved: Buffer<ArrayBuffer>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cal-restore-"));
  data = join(root, "data");
  main = join(data, "calendar.json");
  backup = main + ".bak";
  const store = new CalendarStore(main);
  store.createEvent({ title: "Lab", startDate: "2026-09-01", notes: "🌙" });
  saved = readFileSync(main);
  writeFileSync(backup, saved);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function run(...args: string[]) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
    env: { ...process.env, CAL_CONFIG_DIR: root, CAL_DISABLE_FILE_LOG: "1" },
    stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

test("explicit restore preserves damaged bytes and never replaces a healthy database", async () => {
  const damaged = Buffer.from([123, 0xff, 0, 10]);
  writeFileSync(main, damaged);
  for (const args of [[], ["--yes", "extra"], ["--force"]]) {
    expect((await run("restore", ...args)).code).toBe(2);
    expect(readFileSync(main)).toEqual(damaged);
  }
  const marker = join(root, "runtime/cald.load-error");
  expect((await run()).code).toBe(1);
  expect((await run("status")).stdout).toContain("cald restore --yes");
  expect(existsSync(marker)).toBe(true);
  const restored = await run("restore", "--yes");
  expect(existsSync(marker)).toBe(false);
  expect(restored.code).toBe(0);
  expect(readFileSync(main)).toEqual(saved);
  expect(readFileSync(backup)).toEqual(saved);
  const copies = readdirSync(data).filter(file => file.startsWith("calendar.json.corrupt-"));
  expect(copies).toHaveLength(1);
  expect(readFileSync(join(data, copies[0]!))).toEqual(damaged);
  expect(restored.stdout).toContain(copies[0]!);
  if (process.platform !== "win32") expect(statSync(main).ino).not.toBe(statSync(backup).ino);
  const inode = statSync(main).ino;
  expect((await run("restore", "--yes")).code).toBe(1);
  expect(statSync(main).ino).toBe(inode);
  expect(new CalendarStore(main).snapshot().events[0]?.notes).toBe("🌙");
});

test("restore recreates a missing main only on explicit request", async () => {
  rmSync(main);
  expect(() => new CalendarStore(main)).toThrow("restore");
  expect(existsSync(main)).toBe(false);
  expect((await run("restore", "--yes")).code).toBe(0);
  expect(readFileSync(main)).toEqual(saved);
  expect(readdirSync(data).sort()).toEqual(["calendar.json", "calendar.json.bak"]);
});

test("invalid and missing backups, newer formats and non-files are refused without changing data", async () => {
  writeFileSync(main, "damaged");
  rmSync(backup);
  expect((await run("restore", "--yes")).code).toBe(1);
  for (const bad of ["truncated", '{"version":2}', JSON.stringify({ ...JSON.parse(saved.toString()), events: [null] })]) {
    writeFileSync(backup, bad);
    expect((await run("restore", "--yes")).code).toBe(1);
    expect(readFileSync(main, "utf8")).toBe("damaged");
    expect(readFileSync(backup, "utf8")).toBe(bad);
  }
  writeFileSync(backup, saved);
  writeFileSync(main, '{"version":2}');
  expect((await run("restore", "--yes")).code).toBe(1);
  expect(readFileSync(main, "utf8")).toBe('{"version":2}');
  rmSync(main);
  mkdirSync(main);
  expect((await run("restore", "--yes")).code).toBe(1);
  expect(statSync(main).isDirectory()).toBe(true);
  expect(readdirSync(data).sort()).toEqual(["calendar.json", "calendar.json.bak"]);
});

test("the supervisor restores the caller’s calendar even when it changes directories", async () => {
  const project = resolve(import.meta.dir, "../..");
  const caller = join(project, "daemon");
  writeFileSync(main, "damaged");
  const child = Bun.spawn([process.execPath, join(project, "scripts/supervise-daemon.ts"), "restore", "--yes"], {
    cwd: caller, env: { ...process.env, CAL_CONFIG_DIR: relative(caller, root), CAL_DISABLE_FILE_LOG: "1" },
    stdout: "ignore", stderr: "inherit",
  });
  expect(await child.exited).toBe(0);
  expect(readFileSync(main)).toEqual(saved);
});
