// SPDX-License-Identifier: Apache-2.0
// Owned by: server-core. The UI API under /api/ui (ARCHITECTURE.md "UI API"): what the
// web app reads and the few things it may do. Every route needs uiAuth; the token
// rotation and a new UI key this computer only (http/net.ts onThisComputer).
import QRCode from "qrcode";
import {
  type FeedQuery,
  type Info,
  ROUTES,
  type Snapshot,
  type StreamMessage,
  type Suggestion,
  sessionKey,
  UI_KEY_PARAM,
} from "../../shared/api.js";
import type { Control } from "../control/index.js";
import type { Ctx, Handler, Reply, Router } from "../http/router.js";
import { DOOR_HEADER, throughDoor } from "../localDoor.js";
import type { Store } from "../store/store.js";
import { type ArrangementStore, registerArrangement } from "./arrangement.js";
import { registerAttachments } from "./attachments.js";
import { uiAuth } from "./auth.js";
import { readColorThemes } from "./colorThemes.js";
import { registerSessionFiles } from "./files.js";
import { type IconForgeStore, registerIconForge } from "./iconForge.js";
import { type LabelStore, registerLabels } from "./labels.js";
import { type LimitsStore, registerLimits } from "./limits.js";
import { type MarkStore, registerMarks } from "./marks.js";
import { cutPreview } from "./preview.js";
import { registerProcessStats } from "./process.js";
import { registerReview } from "./review.js";
import { snapshotWithControl } from "./snapshot.js";
import { serveStream } from "./stream.js";
import { ViewerRegistry } from "./viewers.js";

export { snapshotWithControl };

export interface UiDeps {
  store: Store;
  control: Control;
  uiKey: () => string;
  /** Everything Info says; built by app.ts, which knows the port, the sources and the dir. */
  info: () => Info;
  /** Makes a new sink token, persists it and returns it. */
  rotateSinkToken: () => string;
  /** Makes a new UI key, persists and applies it. */
  renewUiKey?: () => void;
  /** This run's secret in `<state>/run/` (localDoor.ts): the renew route takes it from
   *  `sessionpipe-gui key renew`, and judges a request that brings the door's header by it alone. */
  doorSecret?: () => string | undefined;
  demo: { on: () => boolean; set: (on: boolean) => void };
  /** SSE ping interval (tests). */
  pingMs?: number;
  /** Who is connected to the stream; made here when the caller has none. */
  viewers?: ViewerRegistry;
  /** `<stateDir>/color-themes`: JSON token sets served at /api/ui/color-themes. */
  colorThemesDir?: string;
  /** The plugin host (server/plugins): its open suggestions ride on the snapshot, its
   *  messages on the stream. */
  plugins?: { currentSuggestions(): Suggestion[]; subscribe(l: (m: StreamMessage) => void): () => void };
  /** The person's colour labels (labels.ts): on the snapshot, on the stream, and their
   *  own routes. */
  labels?: LabelStore;
  /** The person's read marks (marks.ts): the same three places as labels. */
  marks?: MarkStore;
  /** How the person arranged the session tree (arrangement.ts): the same three places. */
  arrangement?: ArrangementStore;
  iconForge?: IconForgeStore;
  /** Each account's usage limits (limits.ts): on the snapshot, on the stream, and their
   *  own routes. */
  limits?: LimitsStore;
  /** On-demand refresh for local usage sources (e.g. Antigravity `agy`). */
  refreshLimits?: () => Promise<boolean>;
  /** More stream messages from elsewhere (a view's state written, themes/routes.ts). */
  broadcast?: { subscribe(l: (m: StreamMessage) => void): () => void };
}

/** The guard every /api/ui route wears: this machine, or the UI key; else 401. */
export const uiGuard =
  (uiKey: () => string) =>
  (h: Handler): Handler =>
  (ctx) =>
    uiAuth(ctx, uiKey()) ? h(ctx) : { status: 401, json: { reason: "unauthorized" } };

export function registerUi(router: Router, deps: UiDeps): void {
  const guard = uiGuard(deps.uiKey);
  const viewers = deps.viewers ?? new ViewerRegistry();
  const snapshot = (): Snapshot => ({
    ...snapshotWithControl(deps.store, deps.control),
    viewers: viewers.list(),
    ...(deps.plugins ? { suggestions: deps.plugins.currentSuggestions() } : {}),
    ...(deps.labels ? { labels: deps.labels.get() } : {}),
    ...(deps.marks ? { marks: deps.marks.get() } : {}),
    ...(deps.arrangement ? { arrangement: deps.arrangement.get() } : {}),
    ...(deps.limits ? { limits: deps.limits.list() } : {}),
  });

  router.get(
    ROUTES.ui.info,
    guard((ctx) => ({ status: 200, json: infoFor(deps.info(), ctx.remote.thisComputer) })),
  );
  router.get(
    ROUTES.ui.snapshot,
    guard(() => ({ status: 200, json: snapshot() })),
  );
  registerProcessStats(router, deps.store, guard);
  registerAttachments(router, { info: deps.info }, guard);
  router.get(
    ROUTES.ui.stream,
    guard((ctx) => {
      serveStream(ctx, {
        store: deps.store,
        control: deps.control,
        snapshot,
        viewers,
        pingMs: deps.pingMs,
        plugins: deps.plugins,
        more: [deps.labels, deps.marks, deps.arrangement, deps.limits, deps.broadcast].filter((x) => x !== undefined),
        allowed: (c) => uiAuth(c, deps.uiKey()),
      });
    }),
  );
  router.get(
    ROUTES.ui.viewers,
    guard(() => ({ status: 200, json: { viewers: viewers.list() } })),
  );
  if (deps.colorThemesDir) {
    const dir = deps.colorThemesDir;
    router.get(
      ROUTES.ui.colorThemes,
      guard(() => ({ status: 200, json: readColorThemes(dir), headers: { "cache-control": "no-cache" } })),
    );
  }

  router.get(
    `${ROUTES.ui.session}/:harness/:id`,
    guard((ctx): Reply => {
      const key = sessionKey(ctx.params.harness!, ctx.params.id!);
      const after = intParam(ctx, "after");
      const limit = intParam(ctx, "limit");
      const p = ctx.url.searchParams;
      const slim = p.get("slim") === "1";
      const detail = deps.store.sessionDetail(key, after, limit, {
        before: intParam(ctx, "before"),
        tail: p.get("tail") === "1",
        slim,
        agent: p.get("agent") || undefined,
      });
      if (!detail) return { status: 404, json: { reason: "not_found" } };
      const preview = intParam(ctx, "preview");
      if (slim && preview !== undefined) detail.events = detail.events.map((e) => cutPreview(e, preview));
      return { status: 200, json: detail };
    }),
  );

  router.post(
    `${ROUTES.ui.forget}/:harness/:id/forget`,
    guard((ctx): Reply => {
      const key = sessionKey(ctx.params.harness!, ctx.params.id!);
      if (!deps.store.forget(key)) return { status: 404, json: { reason: "not_found" } };
      return { status: 204, text: "" };
    }),
  );

  router.get(
    ROUTES.ui.feed,
    guard((ctx): Reply => {
      const p = ctx.url.searchParams;
      const q: FeedQuery = {};
      const limit = intParam(ctx, "limit");
      if (limit !== undefined) q.limit = limit;
      for (const k of ["before", "harness", "machine", "type", "session", "q"] as const) {
        const v = p.get(k);
        if (v) q[k] = v;
      }
      return { status: 200, json: deps.store.feed(q) };
    }),
  );

  registerReview(router, deps.store, guard);
  registerSessionFiles(router, deps.store, guard);
  if (deps.labels) registerLabels(router, deps.labels, guard);
  if (deps.marks) registerMarks(router, deps.marks, guard);
  if (deps.arrangement) registerArrangement(router, deps.arrangement, guard);
  if (deps.iconForge) registerIconForge(router, deps.iconForge, guard);
  if (deps.limits) registerLimits(router, deps.limits, guard, { refresh: deps.refreshLimits });

  router.post(
    ROUTES.ui.rotateToken,
    guard((ctx): Reply => {
      if (!ctx.remote.thisComputer) return { status: 403, json: { reason: "loopback_only" } };
      return { status: 200, json: { sinkToken: deps.rotateSinkToken() } };
    }),
  );

  // This computer only, or the run's secret from `<state>/run/` (localDoor.ts). A request
  // that brings the door's header is judged by that secret alone: another receiver's door
  // (a run file left for another folder) is refused, never taken as this computer.
  // The answer carries no key; this computer reads it from /info.
  const renewUiKey = deps.renewUiKey;
  if (renewUiKey)
    router.post(ROUTES.ui.renewKey, (ctx): Reply => {
      if (ctx.req.headers[DOOR_HEADER] !== undefined) {
        const secret = deps.doorSecret?.();
        if (secret === undefined || !throughDoor(ctx, secret))
          return { status: 403, json: { reason: "not_this_door" } };
        renewUiKey();
        return { status: 204, text: "" };
      }
      if (!ctx.remote.thisComputer)
        return uiAuth(ctx, deps.uiKey())
          ? { status: 403, json: { reason: "loopback_only" } }
          : { status: 401, json: { reason: "unauthorized" } };
      renewUiKey();
      return { status: 204, text: "" };
    });

  router.post(
    ROUTES.ui.demo,
    guard(async (ctx): Promise<Reply> => {
      let body: { on?: unknown } = {};
      try {
        body = await ctx.json<{ on?: unknown }>(4096);
      } catch {
        return { status: 400, json: { reason: "malformed" } };
      }
      if (typeof body?.on !== "boolean") return { status: 400, json: { reason: "malformed" } };
      deps.demo.set(body.on);
      return { status: 200, json: { on: deps.demo.on() } };
    }),
  );

  router.get(
    ROUTES.ui.qr,
    guard(async (): Promise<Reply> => {
      const info = deps.info();
      const base = info.urls.lan[0] ?? info.urls.local;
      // TLS mode: the phone lands on the trust page first (plain http), which installs
      // the CA and forwards to the https origin, so it never meets a certificate warning.
      const url = `${base}${info.tls?.on ? ROUTES.trust : "/"}?${UI_KEY_PARAM}=${encodeURIComponent(info.uiKey)}`;
      const svg = await QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
      return {
        status: 200,
        text: svg,
        headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store" },
      };
    }),
  );
}

/** Info as a caller may have it: the sink token, and the commands that carry it, only for
 *  this computer (http/net.ts onThisComputer). A phone or a browser elsewhere holds the board's key, which
 *  lets it read the board; a sender's token is not part of that. */
export function infoFor(info: Info, thisComputer: boolean): Info {
  if (thisComputer) return info;
  return {
    ...info,
    sinkToken: "",
    sinkCommand: "",
    ...(info.remote ? { remote: { ...info.remote, sinkCommand: "" } } : {}),
  };
}

function intParam(ctx: Ctx, name: string): number | undefined {
  const v = ctx.url.searchParams.get(name);
  if (v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isInteger(n) ? n : undefined;
}
