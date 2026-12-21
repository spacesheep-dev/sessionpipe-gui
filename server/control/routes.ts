// SPDX-License-Identifier: Apache-2.0
// The machine wire of HTTP.md §3: pair and its status (sink token or poll key), then
// hello, the long-poll, acks and off, each with the machine's own token and nothing
// else. A sink token on a machine call is 401, a machine token anywhere else is 401.
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { ROUTES } from "../../shared/api.js";
import type { Ctx, Reply, Router } from "../http/router.js";
import { HttpError, proxyEntry } from "../http/router.js";
import { CODE_RE, MACHINE_RE, POLL_KEY_RE, parseAcks, parseHello, parseNoticeAcks, parseNoticeInput } from "./parse.js";
import { type ControlState, keyOf, type MachineRow, type MessageRow, WAIT_MAX_S } from "./state.js";

export interface MachineRouteDeps {
  state: ControlState;
  sinkToken: () => string;
  /** ROUTES.control */
  base: string;
  /** The browser origins passkeys work on (app.ts `origins`): the pairing link the
   *  terminal prints names one of these, never a bare LAN or tailnet address. */
  origins?: () => string[];
}

/** The pairing link a terminal prints (CONTROL.md §2 step 2). A daemon reaches the
 *  receiver on whatever address it was given — http://100.x.y.z:7373, a tailnet name —
 *  and a page opened on that address can't make or use a passkey (the rp id is the
 *  https host, or localhost). So the link names a passkey origin: the one the daemon
 *  came in on when that is one, else the first. On 2026-11-03 a person opened the
 *  printed http://100.68.187.81:7373/pair link on the Mac that runs the GUI and met the
 *  UI-key wall, then "sending works from https://…; open it there". */
export function pairUrlFor(requestOrigin: string, origins: readonly string[], code: string): string {
  const same = origins.find((o) => o.replace(/\/+$/, "") === requestOrigin.replace(/\/+$/, ""));
  const base = (same ?? origins[0] ?? requestOrigin).replace(/\/+$/, "");
  // The code alone: the board's key never rides along. The link is opened where the board
  // is already open (this computer, or a browser with the board's cookie), and Machines on
  // the computer itself lists the pairing too.
  return `${base}/pair?code=${encodeURIComponent(code)}`;
}

/** Equal secrets, in constant time whatever their lengths; never two empty ones. */
export function secretEquals(a: string | undefined, b: string): boolean {
  // An empty secret matches nothing, an empty one included.
  if (a === undefined || a === "" || b === "") return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

const unauthorized = (error: string) => new HttpError(401, { reason: "unauthorized", error });
const notFound = () => new HttpError(404, { reason: "not_found" });

/** The origin a machine reached us on, for the pairing url the terminal prints and the
 *  WebAuthn origin check. Through a trusted proxy (ctx.remote.forwarded) the proxy's
 *  X-Forwarded-Host and -Proto name the origin the browser saw; from anyone else the two
 *  headers are not read. */
export function requestOrigin(ctx: Ctx): string {
  const h = ctx.req.headers;
  const via = ctx.remote.forwarded;
  const host = (via ? proxyEntry(h["x-forwarded-host"]) : undefined) ?? h.host;
  const proto = via && proxyEntry(h["x-forwarded-proto"]) === "https" ? "https" : "http";
  return host ? `${proto}://${host}` : "http://localhost";
}

/** The machine a bearer belongs to; 401 for any other bearer (the daemon then stops polling). */
export function machineGate(state: ControlState, ctx: Ctx): MachineRow {
  const m = state.machineByToken(ctx.bearer());
  if (!m) throw unauthorized("Not this machine's token. Run `sessionpipe control pair` again.");
  return m;
}

/** control-poll.json: the carried command, byte for byte, with its signature parts. */
export function wireMessage(m: MessageRow): Record<string, unknown> {
  return {
    id: m.id,
    cmd: m.cmd,
    ...(m.csig ? { csig: m.csig } : {}),
    ...(m.grant ? { grant: m.grant } : {}),
    ...(m.confirm ? { confirm: m.confirm } : {}),
    at: m.at,
    expires_at: m.expiresAt,
  };
}

export function registerMachineRoutes(to: Router, d: MachineRouteDeps): void {
  const { state, base } = d;
  // Every route here is a machine's: a daemon or a terminal calls it with the sink token,
  // its own token or a pairing's poll key, never a page with this machine's standing. So
  // it answers a daemon under whatever name it reached the receiver by (guard.ts `wire`);
  // a request a browser marks as another origin's is still refused.
  const router = to.wire;

  // CONTROL.md §2 step 1 (and renewal, step 3; and open pairing).
  router.post(`${base}/pair`, async (ctx): Promise<Reply> => {
    const bearer = ctx.bearer();
    const body = await ctx.json<Record<string, unknown>>(64 * 1024);
    const facts = parseHello(body);
    if (!facts)
      throw new HttpError(400, {
        reason: "bad_request",
        error: "Send control-pair.json: name, harnesses, modes, version.",
      });
    let pollKey: string | undefined;
    if (bearer === undefined) {
      if (typeof body.poll_key !== "string" || !POLL_KEY_RE.test(body.poll_key))
        throw new HttpError(401, {
          reason: "token_required",
          error: "Pair with the sink token (--token), or send a poll_key for open pairing.",
        });
      pollKey = body.poll_key;
    } else if (!secretEquals(bearer, d.sinkToken())) {
      throw unauthorized("That is not this receiver's sink token.");
    }
    const existingId = typeof body.machine === "string" && MACHINE_RE.test(body.machine) ? body.machine : undefined;
    let m = existingId ? state.machine(existingId) : undefined;
    if (existingId && !m)
      throw new HttpError(404, {
        reason: "not_found",
        error: "This machine was forgotten here. Pair it again without its old id.",
      });
    // An open pairing carries no credential, so it may only renew a row it started: one of
    // that machine's own open pairings holds the same poll key. Anyone else naming a machine
    // that is already here, a paired one above all, would rewrite its name, folders and
    // harnesses, end the code its own terminal is waiting on, and put a pairing under its
    // name that hands the sink token to whoever holds the new poll key once approved.
    if (m && pollKey !== undefined && !m.pairings.some((p) => state.pollKeyMatches(p, pollKey)))
      throw new HttpError(401, {
        reason: "token_required",
        error: "This machine is known here: renew it with the sink token (--token), or the poll_key that started it.",
      });
    if (m) state.applyFacts(m, facts);
    else m = state.createMachine(state.newMachineId(), facts);
    const p = state.startPairing(m, { fromIp: ctx.remote.ip, ...(pollKey ? { pollKey } : {}) });
    return {
      status: 201,
      json: {
        machine: m.id,
        code: p.code,
        // The code alone, whoever started it: the link is opened where the board is
        // already open, and the board lists it among the pairings that wait.
        url: pairUrlFor(requestOrigin(ctx), d.origins?.() ?? [], p.code),
        check: p.check,
        expires_at: p.expiresAt,
      },
    };
  });

  // CONTROL.md §2 step 3–4: the terminal asks how its pairing stands.
  router.get(`${base}/pair`, (ctx): Reply => {
    const code = ctx.url.searchParams.get("code") ?? "";
    const found = CODE_RE.test(code) ? state.findPairing(code) : undefined;
    if (!found) throw notFound();
    const { machine, pairing } = found;
    const bearer = ctx.bearer();
    const allowed = secretEquals(bearer, d.sinkToken()) || (pairing.open && state.pollKeyMatches(pairing, bearer));
    if (!allowed) throw unauthorized("The pairing's sink token or poll_key, please.");
    if (pairing.deliveredAt) throw notFound();
    if (!pairing.approved)
      return {
        status: 200,
        json: { status: Date.parse(pairing.expiresAt) > Date.now() ? "pending" : "expired" },
        headers: { "cache-control": "no-store" },
      };
    const { key, proof, by } = pairing.approved;
    const out: Record<string, unknown> = {
      status: "paired",
      // The whole key: a device key keeps its type, store and uv, or the machine would
      // store it as a passkey and refuse every signature it makes (CONTROL.md §2).
      key: keyOf(key),
      proof,
    };
    // The machine's own token, minted once, at its first pairing (§2 step 4). A second
    // key added later leaves the token as it is.
    if (!machine.tokenHash) out.token = state.mintToken(machine);
    if (pairing.open) {
      out.sink_token = d.sinkToken();
      out.account = by;
    }
    state.markDelivered(pairing);
    return { status: 200, json: out, headers: { "cache-control": "no-store" } };
  });

  router.post(`${base}/hello`, async (ctx): Promise<Reply> => {
    const m = machineGate(state, ctx);
    const h = parseHello(await ctx.json(256 * 1024));
    if (!h) throw new HttpError(400, { reason: "bad_request", error: "Send control-hello.json." });
    state.hello(m, h);
    return { status: 204 };
  });

  // The long-poll: 200 with every message waiting, 204 after `wait` seconds of nothing.
  router.get(base, async (ctx): Promise<Reply | undefined> => {
    const machine = ctx.url.searchParams.get("machine") ?? "";
    if (!MACHINE_RE.test(machine)) throw new HttpError(400, { reason: "bad_request", error: "Which machine?" });
    const m = machineGate(state, ctx);
    if (m.id !== machine) throw unauthorized("That token belongs to another machine.");
    const asked = Number(ctx.url.searchParams.get("wait") ?? WAIT_MAX_S);
    const wait = Math.max(0, Math.min(Number.isFinite(asked) ? asked : WAIT_MAX_S, WAIT_MAX_S));
    const gone = new AbortController();
    const onClose = () => gone.abort();
    ctx.res.on("close", onClose);
    const { messages, notices } = await state.pollWithNotices(m, wait * 1000, gone.signal);
    ctx.res.off("close", onClose);
    if (gone.signal.aborted) return undefined;
    if (!messages.length && !notices.length) return { status: 204, headers: { "cache-control": "no-store" } };
    return {
      status: 200,
      json: {
        messages: messages.map(wireMessage),
        ...(notices.length ? { notices } : {}),
      },
      headers: { "cache-control": "no-store" },
    };
  });

  router.post(`${base}/ack`, async (ctx): Promise<Reply> => {
    const m = machineGate(state, ctx);
    const acks = parseAcks(await ctx.json(4 * 1024 * 1024), () => new Date().toISOString());
    if (!acks) throw new HttpError(400, { reason: "bad_request", error: "Send control-ack.json." });
    return { status: 202, json: state.ack(m, acks) };
  });

  // CONTROL.md §14.4: the daemon's notice outcomes (`ran`, `refused`, `taken`, `no_match`, etc.).
  router.post(`${base}/notices/ack`, async (ctx): Promise<Reply> => {
    const m = machineGate(state, ctx);
    const acks = parseNoticeAcks(await ctx.json(256 * 1024), () => new Date().toISOString());
    if (!acks) throw new HttpError(400, { reason: "bad_request", error: "Send control-notice-ack.json." });
    return { status: 202, json: state.ackNotices(m, acks) };
  });

  // RFC 0004 local notice webhook: scripts, git hooks, or local build tools authenticated with
  // the receiver's sink token can offer an unsigned notice to machines that listed its topic.
  router.post(ROUTES.notices, async (ctx): Promise<Reply> => {
    if (!secretEquals(ctx.bearer(), d.sinkToken()))
      throw unauthorized("Present the receiver's sink token as a Bearer token.");
    const input = parseNoticeInput(await ctx.json(16 * 1024));
    if (!input) {
      throw new HttpError(400, {
        reason: "bad_request",
        error: "Send a valid notice: topic, subject, optional event, state, for, by, machineId (no extra fields).",
      });
    }
    return { status: 202, json: { deliveries: state.offerNotice(input) } };
  });

  // HTTP.md §3: a file a start names, by its hash, to a machine paired here (one account
  // per GUI). 404 when it is not held: never uploaded, or expired.
  router.get(`${base}/files/:sha`, (ctx): Reply | undefined => {
    machineGate(state, ctx);
    const f = state.files.get(ctx.params.sha ?? "");
    if (!f) throw notFound();
    ctx.res.writeHead(200, {
      "content-type": f.type,
      "content-length": String(f.size),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    // A file that can't be read once the answer has begun (gone meanwhile, made room
    // from) ends that answer, and nothing else.
    createReadStream(f.path)
      .on("error", () => ctx.res.destroy())
      .pipe(ctx.res);
    return undefined;
  });

  router.post(`${base}/off`, (ctx): Reply => {
    const m = machineGate(state, ctx);
    state.removeMachine(m.id);
    return { status: 204 };
  });
}
