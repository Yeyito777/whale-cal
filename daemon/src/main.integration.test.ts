import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CalendarStore } from "./store";

function start(root: string, ...args: string[]) {
  return Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
    env: { ...process.env, CAL_CONFIG_DIR: root, CAL_DISABLE_FILE_LOG: "0" },
    stdout: "ignore", stderr: "pipe",
  });
}

async function waitForStart(root: string, child: ReturnType<typeof start>) {
  const log = join(root, "runtime/cald.log");
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(await new Response(child.stderr).text());
    if (existsSync(log) && readFileSync(log, "utf8").includes(`cald: started pid=${child.pid}\n`)) return;
    await Bun.sleep(10);
  }
  throw new Error("cald did not start");
}

async function expectBlocked(root: string, ...args: string[]) {
  const rival = start(root, ...args);
  try {
    expect(await Promise.race([rival.exited, Bun.sleep(2000).then(() => "timeout")])).toBe(1);
    expect(await new Response(rival.stderr).text()).toContain("already running");
  } finally {
    if (rival.exitCode === null) rival.kill("SIGKILL");
    await rival.exited;
  }
}

test.skipIf(process.platform === "win32")("a stalled daemon retains its socket and database until it exits", async () => {
  const root = mkdtempSync(join(tmpdir(), "cal-lock-"));
  const pid = join(root, "runtime/cald.pid");
  const socket = join(root, "runtime/cald.sock");
  const data = join(root, "data/calendar.json");
  const children: ReturnType<typeof start>[] = [];
  const launch = async () => {
    const child = start(root);
    children.push(child);
    await waitForStart(root, child);
    return child;
  };
  try {
    const owner = await launch();
    const originalSocket = statSync(socket).ino;
    const originalData = readFileSync(data, "utf8");
    process.kill(owner.pid, "SIGSTOP");
    await expectBlocked(root);
    await expectBlocked(root, "restore", "--yes");
    expect(Number(readFileSync(pid, "utf8"))).toBe(owner.pid);
    expect(statSync(socket).ino).toBe(originalSocket);

    owner.kill("SIGKILL");
    await owner.exited;
    const stale = join(root, "stale-pid");
    linkSync(pid, stale);
    const scratch = [data, data + ".bak"].map(path => `${path}.${owner.pid}.${randomUUID()}.tmp`);
    const unrelated = data + ".manual.tmp";
    for (const file of [...scratch, unrelated]) writeFileSync(file, "partial");
    const replacement = await launch();
    for (const file of scratch) expect(existsSync(file)).toBe(false);
    expect(readFileSync(unrelated, "utf8")).toBe("partial");
    expect(readFileSync(stale, "utf8")).toBe(String(owner.pid));
    expect(readFileSync(pid, "utf8")).toBe(String(replacement.pid));
    expect(readFileSync(data, "utf8")).toBe(originalData);
    replacement.kill("SIGTERM");
    expect(await replacement.exited).toBe(0);
    expect(existsSync(pid)).toBe(false);
    expect(existsSync(socket)).toBe(false);
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

test.skipIf(process.platform === "win32")("upgrade never replaces a listening socket while an older daemon is busy", async () => {
  const root = mkdtempSync(join(tmpdir(), "cal-legacy-"));
  mkdirSync(join(root, "runtime"));
  const socket = join(root, "runtime/cald.sock");
  const server = createServer(client => client.resume());
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    const inode = statSync(socket).ino;
    await expectBlocked(root);
    await expectBlocked(root, "restore", "--yes");
    expect(statSync(socket).ino).toBe(inode);
    expect(existsSync(join(root, "data/calendar.json"))).toBe(false);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a read-only SQLite lock cannot silently admit multiple writers", async () => {
    const root = mkdtempSync(join(tmpdir(), "cal-readonly-lock-"));
    mkdirSync(join(root, "runtime"));
    const lock = join(root, "runtime/cald.pid.lock");
    writeFileSync(lock, "", { mode: 0o400 });
    const child = start(root);
    try {
      expect(await Promise.race([child.exited, Bun.sleep(2000).then(() => "timeout")])).toBe(1);
      expect(await new Response(child.stderr).text()).toContain(lock);
      expect(existsSync(join(root, "data/calendar.json"))).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")("a full disk does not hide a readable calendar when the PID file cannot be written", async () => {
  const root = mkdtempSync(join(tmpdir(), "cal-full-pid-"));
  const pid = join(root, "runtime/cald.pid");
  const preload = join(root, "full.ts");
  new CalendarStore(join(root, "data/calendar.json"));
  writeFileSync(preload, `
    import { mock } from "bun:test";
    import fs from "node:fs";
    const write = fs.writeFileSync;
    mock.module("node:fs", () => ({ ...fs, writeFileSync(path, ...args) {
      if (path === ${JSON.stringify(pid)}) {
        write(path, "");
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      return write(path, ...args);
    }}));
  `);
  const child = Bun.spawn([process.execPath, "--preload", preload, join(import.meta.dir, "main.ts")], {
    env: { ...process.env, CAL_CONFIG_DIR: root, CAL_DISABLE_FILE_LOG: "0" },
    stdout: "ignore", stderr: "pipe",
  });
  try {
    await waitForStart(root, child);
    expect(existsSync(pid)).toBe(false);
    await expectBlocked(root);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});
