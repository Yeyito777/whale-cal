import { Database } from "bun:sqlite";
import { connect } from "node:net";
import { appendFileSync, existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dataDir, pidPath, runtimeDir, socketPath, isWindows } from "@whale-cal/shared/paths";
import { DAEMON_RESTART_EXIT_CODE, loadFailureMessage, loadFailurePath } from "@whale-cal/shared/lifecycle";
import { DaemonServer } from "./server";
import { discardInterruptedSaves } from "./database-files";
import { CalendarStore, restoreDatabase } from "./store";
import { createHandler } from "./handler";
import { runIpcProxy } from "./ipc-proxy";
import { log } from "./log";

const SOCKET = socketPath();
const PID = pidPath();

function probe(mode: "status" | "startup"): Promise<boolean> {
  if (!isWindows && !existsSync(SOCKET)) return Promise.resolve(false);
  return new Promise(resolve => {
    const socket = connect(SOCKET);
    let buffer = "";
    let done = false;
    const finish = (result: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    // A busy pre-lock daemon might take longer than the status timeout to answer.
    // On startup, only a missing or refused socket is safe to replace.
    const timer = setTimeout(() => finish(mode === "startup"), 700);
    socket.once("connect", () => {
      if (mode === "startup") finish(true);
      else socket.write(`${JSON.stringify({ type: "probe", reqId: "status" })}\n`);
    });
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\n")) {
        try { finish(JSON.parse(buffer.slice(0, buffer.indexOf("\n"))).type === "pong"); }
        catch { finish(false); }
      }
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(mode === "startup" && error.code !== "ENOENT" && error.code !== "ECONNREFUSED");
    });
  });
}

// Serialize startup before probing or removing a stale socket. An open SQLite
// transaction provides a process lock which the OS releases even after SIGKILL.
// Only the lock lives here. Calendar data stays in its existing JSON file.
function acquireLock(): Database {
  const path = `${PID}.lock`;
  const lock = new Database(path);
  try {
    // SQLite can silently open a read-only file and grant multiple callers
    // BEGIN IMMEDIATE. Require a real write in this never-committed transaction.
    // Keep its rollback journal in memory so taking the lock needs no disk space.
    lock.exec("PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE; PRAGMA user_version = 1");
    return lock;
  } catch (error) {
    lock.close();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "SQLITE_BUSY") throw new Error("cald is already running");
    if (code === "SQLITE_READONLY") throw new Error(`Cannot write calendar lock at ${path}`);
    throw error;
  }
}

async function acquireWriterLock(): Promise<Database> {
  mkdirSync(runtimeDir(), { recursive: true });
  const lock = acquireLock();
  if (await probe("startup")) {
    lock.close();
    throw new Error("cald is already running");
  }
  return lock;
}

function clearLoadFailure(): void {
  try { unlinkSync(loadFailurePath); } catch { /* no previous failure */ }
}

async function restore(): Promise<void> {
  const lock = await acquireWriterLock();
  try {
    const preserved = restoreDatabase();
    clearLoadFailure();
    console.log("Restored calendar.json from calendar.json.bak.");
    if (preserved) console.log(`Damaged original preserved at ${preserved}`);
  } finally { lock.close(); }
}

async function start(): Promise<void> {
  const lock = await acquireWriterLock();
  process.once("exit", () => {
    try { unlinkSync(PID); } catch { /* best effort */ }
    lock.close();
  });
  // The previous owner may have died leaving a read-only or linked PID file.
  rmSync(PID, { force: true });
  try {
    writeFileSync(PID, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    // The SQLite lock still excludes writers. Keep serving reads when the
    // filesystem has room for the socket but not a PID file's data block.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOSPC" && code !== "EDQUOT") throw error;
    rmSync(PID, { force: true });
    console.error(`cald: running without ${PID}: ${error}`);
  }
  let store: CalendarStore;
  try {
    store = new CalendarStore();
  } catch (error) {
    try { appendFileSync(loadFailurePath, "", { mode: 0o600 }); } catch { /* disk may be full */ }
    throw error;
  }
  discardInterruptedSaves(dataDir());
  clearLoadFailure();
  let handler: ReturnType<typeof createHandler> | null = null;
  const server = new DaemonServer(SOCKET, (client, command) => handler?.(client, command));
  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    server.broadcast({ type: "daemon_shutdown" });
    await server.stop();
    process.exit(code);
  };
  handler = createHandler(server, store, { requestRestart: () => void stop(DAEMON_RESTART_EXIT_CODE) });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void stop());
  process.on("uncaughtException", error => { log("error", error.stack ?? error.message); void stop(1); });
  process.on("unhandledRejection", error => { log("error", String(error)); void stop(1); });
  await server.start();
  log("info", `cald: started pid=${process.pid}`);
}

const command = process.argv[2];
if (command === "proxy") {
  runIpcProxy(SOCKET).catch(error => { console.error(loadFailureMessage() ?? error.message); process.exit(1); });
} else if (command === "status") {
  probe("status").then(running => {
    console.log(running ? `cald is running (${SOCKET})` : loadFailureMessage() ?? "cald is not running");
    process.exit(running ? 0 : 1);
  });
} else if (command === "restore") {
  if (process.argv.length !== 4 || process.argv[3] !== "--yes") {
    console.error("Usage: cald restore --yes");
    process.exit(2);
  }
  restore().catch(error => { console.error(`cald: ${error.message}`); process.exit(1); });
} else if (command) {
  console.error(`Unknown cald command: ${command}`);
  process.exit(2);
} else {
  start().catch(error => { console.error(`cald: ${error.message}`); process.exit(1); });
}
