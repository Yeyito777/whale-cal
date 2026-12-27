import { existsSync } from "node:fs";
import { join } from "node:path";
import { databasePath, runtimeDir } from "./paths";

/** Exit code understood by Whale Cal's service managers and source supervisor as a restart request. */
export const DAEMON_RESTART_EXIT_CODE = 75;

// A failed startup has no socket on which to report an error. The marker is
// empty so calendar contents and parser diagnostics never reach a client.
export const loadFailurePath = join(runtimeDir(), "cald.load-error");

export function loadFailureMessage(): string | undefined {
  if (!existsSync(loadFailurePath)) return undefined;
  const path = databasePath();
  const backup = existsSync(`${path}.bak`) ? " Backup available. Run cald restore --yes to recover it." : "";
  return `Cannot load ${path}.${backup}`;
}
