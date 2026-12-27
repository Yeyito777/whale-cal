import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test.skipIf(process.platform === "win32")("a damaged calendar is named by CLI, proxy and terminal launcher without disclosing contents", async () => {
  const root = mkdtempSync(join(tmpdir(), "cal-load-error-"));
  const path = join(root, "data/calendar.json");
  const run = async (file: string, ...args: string[]) => {
    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../..", file), ...args], {
      env: { ...process.env, CAL_CONFIG_DIR: root, CAL_DISABLE_FILE_LOG: "1" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).not.toBe(0);
    return out + err;
  };
  try {
    mkdirSync(join(root, "data"));
    const damaged = "private calendar contents";
    writeFileSync(path, damaged);
    for (const output of [
      await run("daemon/src/main.ts"),
      await run("cli/src/main.ts", "status"),
      await run("daemon/src/main.ts", "proxy"),
      await run("scripts/launch.ts"),
    ]) {
      expect(output).toContain(path);
      expect(output).not.toContain(damaged);
    }
    expect(readFileSync(path, "utf8")).toBe(damaged);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);
