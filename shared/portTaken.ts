// SPDX-License-Identifier: Apache-2.0
// The words `service install` says about a port another program holds, and the desktop
// app's reading of them back (web/src/native/logic.ts). One definition, so the two can't
// drift. The desktop shell reads the same lines for its progress line and the port to wait
// on (lifecycle/supervisor.rs progress_for, port_named); shared/install-lines.json is the
// table both sides are tested against.

/** Another program on a port: what the system said about it (lsof, ss, netstat), when it said. */
export interface PortUser {
  name?: string;
  pid?: number;
}

/** A port another program holds, as the installer refuses it. */
export interface PortTaken {
  port: number;
  user: PortUser;
  /** `--port-fallback` looked at these too, and every one was taken. */
  alsoTaken?: { from: number; to: number };
}

const ANOTHER = "another program";
/** Who holds a port on Windows when http.sys does (pid 4): an address another app
 *  registered with Windows, not a program of its own. */
export const WINDOWS_ITSELF = "Windows itself";

/** `Docker (pid 812)`, `Docker`, `another program (pid 812)` or `another program`. */
export function portUserWords(u: PortUser): string {
  const who = u.name ?? ANOTHER;
  return u.pid ? `${who} (pid ${u.pid})` : who;
}

/** The refusal (stderr). The hint to pick a port is the CLI's: after `--port-fallback` (the
 *  app's), which picks ports itself, it says which ones it tried instead. */
export function portTakenLine(t: PortTaken): string {
  const head = `port ${t.port} is in use by ${portUserWords(t.user)}`;
  return t.alsoTaken
    ? `${head}, and so is every port from ${t.alsoTaken.from} to ${t.alsoTaken.to}`
    : `${head} (try --port)`;
}

/** `--port-fallback` moving on (stdout): one line, before the install on the new port. */
export function portMovedLine(from: number, user: PortUser, to: number): string {
  return `port ${from} is in use by ${portUserWords(user)}: using port ${to} instead`;
}

// The moved line starts the same way and is no refusal: the lookahead leaves it out.
const TAKEN =
  /^(?!.*: using port \d+ instead$)(?:sessionpipe-gui: )?(?:would refuse: )?port (\d+) is in use by (.+?)(?:, and so is every port from (\d+) to (\d+))?(?: \(try --port\))?$/;
const USER = /^(.*?)(?: \(pid (\d+)\))?$/;

/** A refusal line read back; null for any other line. An older installer's
 *  `port 7373 is in use by another program (try --port)` reads too. */
export function parsePortTaken(line: string): PortTaken | null {
  const m = TAKEN.exec(line.trim());
  if (!m) return null;
  const u = USER.exec(m[2]!)!;
  const user: PortUser = {};
  if (u[1] && u[1] !== ANOTHER) user.name = u[1];
  if (u[2]) user.pid = Number(u[2]);
  const t: PortTaken = { port: Number(m[1]), user };
  if (m[3] && m[4]) t.alsoTaken = { from: Number(m[3]), to: Number(m[4]) };
  return t;
}
