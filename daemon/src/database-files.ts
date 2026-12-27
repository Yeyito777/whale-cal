import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { log } from "./log";

export function databaseFileInfo(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`Expected a regular file at ${path}`);
  return stat;
}

export function readDatabaseFile(path: string): Buffer {
  if (!databaseFileInfo(path)) throw new Error(`Missing database file ${path}`);
  return readFileSync(path);
}

function discard(temp: string) {
  try { unlinkSync(temp); } catch { /* preserve the original error */ }
}

// Only run after acquiring the writer lock and loading a healthy main file.
// A killed writer can leave two full-size, uncommitted copies behind.
export function discardInterruptedSaves(dir: string): void {
  const staged = /^calendar\.json(?:\.bak)?\.[1-9]\d*\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && staged.test(entry.name)) discard(join(dir, entry.name));
    }
  } catch { /* Calendar files can be readable even if the directory cannot be listed. */ }
}

function stage(path: string, contents: string | Buffer): string {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    return temp;
  } catch (error) {
    discard(temp);
    throw error;
  }
}

function syncDirectory(path: string) {
  if (process.platform === "win32") return;
  const dir = openSync(dirname(path), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

export function warnStorage(message: string) {
  console.error(`cald: ${message}`);
  log("warn", message);
}

// For seeding backups, preserving evidence of damage, and explicit offline recovery.
export function replaceFile(path: string, contents: Buffer): void {
  const temp = stage(path, contents);
  try { renameSync(temp, path); }
  catch (error) { discard(temp); throw error; }
  syncDirectory(path);
}

export function saveDatabase(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const backup = path + ".bak";
  databaseFileInfo(backup); // Reject unsafe targets before changing the main file.
  const mainTemp = stage(path, contents);
  let backupTemp: string | undefined;
  try {
    backupTemp = stage(backup, contents);
    renameSync(mainTemp, path);
  } catch (error) {
    discard(mainTemp);
    if (backupTemp) discard(backupTemp);
    throw error;
  }

  // The main rename commits the edit. Never publish an uncommitted backup, or
  // roll back memory if publishing the backup or flushing the directory fails.
  try { renameSync(backupTemp, backup); }
  catch (error) {
    discard(backupTemp);
    warnStorage(`Saved ${path} but could not update ${backup}: ${error}`);
  }
  try { syncDirectory(path); }
  catch (error) { warnStorage(`Saved ${path} but could not sync its directory: ${error}`); }
}
