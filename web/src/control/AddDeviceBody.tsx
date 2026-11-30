// SPDX-License-Identifier: Apache-2.0
// Owned by: control-web. /add-device: this browser (a phone, usually) makes its own passkey
// for the receiver's rp id and asks to be trusted (CONTROL.md §2, "a trusted device vouches
// for a new one"). The page shows six digits; on a device the machine already trusts, the
// person compares them and approves, which sends a signed `key.add` carrying this key.
// The machine verifies it like any command, adds the key and acks `delivered`; this page
// polls until then. Nothing here is trusted on its own word.
import { type MachineSummary, ROUTES } from "@shared/api";
import { useEffect, useRef, useState } from "react";
import { ActionButton } from "../components/bits";
import { BackButton, PageBar } from "../components/PageBar";
import { useMachines } from "../data/hooks";
import { apiFetch } from "../lib/net";
import { back, Link, useSearchParam } from "../lib/router";
import { ms, useNow } from "../lib/time";
import { invoke } from "../native/bridge";
import { controlApi, httpsHere, httpsPath, lastInfo } from "./api";
import { useRpId } from "./hooks";
import { sentence } from "./PendingDevices";
import { canSign, deviceKey, deviceWords, rereadOwnKeys, setupLabel, signerKind, signHint } from "./signer";
import { NAME_MAX, useDeviceRequest } from "./useDeviceRequest";
import { guessDeviceName } from "./webauthn";
import { refusalWords } from "./words";
import "./pairing.css";

export function AddDevicePage() {
  const rp = useRpId();
  const secure = canSign(rp);
  const device = signerKind() === "device";
  const machines = useMachines();
  const remoteMachines = machines.filter((m) => m.control?.remote);
  const localPaired = machines.filter((m) => m.control && !m.control.remote);
  const w = deviceWords();
  const now = useNow();
  const { phase, error, known, ask } = useDeviceRequest(rp);
  const [name, setName] = useState(device ? w.app : guessDeviceName());
  // `?ask=1` (the phone's connected sheet, "Ask now"): file the request as soon as the app
  // can sign, once, instead of waiting for a second tap here.
  const auto = useSearchParam("ask") === "1" && device;
  const remoteOnly = device && remoteMachines.length > 0 && localPaired.length === 0;
  const asked = useRef(false);
  useEffect(() => {
    if (!auto || remoteOnly || asked.current || !secure || !rp || phase.k !== "idle") return;
    asked.current = true;
    void ask(name);
  }, [auto, remoteOnly, secure, rp, phase.k, ask, name]);
  const [paired, setPaired] = useState<number | null>(null);
  const httpsHref = secure || device ? null : httpsHere();

  useEffect(() => {
    if (known[0]?.name) setName(known[0].name);
  }, [known]);

  useEffect(() => {
    let on = true;
    controlApi
      .machines()
      .then((m) => on && setPaired(m.length))
      .catch(() => on && setPaired(null));
    return () => {
      on = false;
    };
  }, []);

  if (remoteOnly) {
    return (
      <div className="page page--doc page--grouped pair add-device">
        <PageBar title={setupLabel()} back={<BackButton onClick={() => back("/machines")} label="Machines" />} />
        <RemoteRelayApprove remote={remoteMachines[0]!.control!.remote!} machines={remoteMachines} auto={auto} />
      </div>
    );
  }

  const d = "d" in phase ? phase.d : null;
  const left = d ? ms(d.expiresAt) - now : 0;
  const digits = d?.check.padStart(6, "0");

  return (
    <div className="page page--doc page--grouped pair add-device">
      <PageBar
        title={device ? setupLabel() : "Add this device"}
        back={<BackButton onClick={() => back("/machines")} label="Machines" />}
      />
      {device && remoteMachines.length > 0 && (
        <RemoteRelayApprove remote={remoteMachines[0]!.control!.remote!} machines={remoteMachines} auto={false} />
      )}
      <p className="caption pair-lead">
        {device
          ? `To start and answer sessions from ${w.this}, the machine has to trust it. You approve that once; after that, ${w.auth} signs what you send. The key never leaves ${w.its} Secure Enclave.`
          : "This device makes its own passkey, and one the machine already trusts vouches for it: the same six digits on both, one tap to approve."}
      </p>

      {d && digits && (
        <div className="pair-check">
          <span className="pair-check-label">
            {phase.k !== "waiting"
              ? "The digits were"
              : device
                ? "The request shows these digits"
                : "Approve on a device that is already trusted. It shows"}
          </span>
          <div
            className="pair-digits num"
            role="img"
            aria-label={`check digits ${digits.split("").join(" ")}`}
            data-check={d.check}
          >
            {digits.slice(0, 3)}
            <span className="pair-digits-gap" />
            {digits.slice(3)}
          </div>
          {phase.k === "waiting" && (
            <span className={`pair-countdown ${left < 90_000 ? "is-soon" : ""}`}>
              {phase.d.status === "sent"
                ? "Approved; waiting for the machine to add the key…"
                : `Waiting for approval · expires in ${countdown(left)}`}
            </span>
          )}
        </div>
      )}

      {phase.k === "added" ? (
        <div className="pair-note pair-note--ok" role="status" data-added>
          <strong>Done.</strong> This device can now answer and send: “{phase.d.name}” is{" "}
          {device ? "a key" : "a passkey"} the machine trusts.
          <br />
          <Link to="/">Open the board →</Link>
        </div>
      ) : phase.k === "failed" ? (
        <div className="pair-note pair-note--err" role="alert">
          <strong>Not added.</strong> The machine said no: {refusalWords(phase.d.code)}
          {phase.d.detail && !phase.d.code ? ` (${phase.d.detail})` : ""}.
        </div>
      ) : phase.k === "expired" ? (
        <div className="pair-note pair-note--quiet" role="status">
          <strong>The request expired.</strong> Nobody approved it within ten minutes. Ask again when a trusted device
          is at hand.
        </div>
      ) : phase.k === "rejected" ? (
        <div className="pair-note pair-note--quiet" role="status">
          <strong>Rejected.</strong> A trusted device turned this request down. Nothing was trusted.
        </div>
      ) : phase.k === "waiting" && device ? (
        <ApproveRoutes />
      ) : phase.k === "waiting" ? (
        <p className="pair-note">
          On the Mac (or any device the machine already trusts), open <strong>Machines</strong> in the GUI: this request
          is listed there with the same digits. Approve it with the passkey that paired.
        </p>
      ) : null}

      {!secure && (
        <p className="pair-note pair-note--err">
          {sentence(signHint(rp))}
          {httpsHref ? (
            <>
              {" "}
              <a href={httpsHref}>Open on {new URL(httpsHref).host} →</a>
            </>
          ) : null}
        </p>
      )}
      {secure && paired === 0 && (
        <p className="pair-note">
          No machine is paired with this receiver yet. Pair one from its terminal first (
          <Link to="/machines">Machines</Link>
          ), then add this device.
        </p>
      )}
      {error && (
        <p className="pair-note pair-note--err" role="alert">
          {error}
        </p>
      )}

      {phase.k === "busy" ||
      phase.k === "idle" ||
      phase.k === "expired" ||
      phase.k === "rejected" ||
      phase.k === "failed" ? (
        <form
          className="pair-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (phase.k !== "busy") void ask(name);
          }}
        >
          <div className="pair-field">
            <label htmlFor="add-device-name">What to call this device</label>
            <input
              id="add-device-name"
              className="field"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={NAME_MAX}
              autoComplete="off"
              aria-label="Device name"
              placeholder={guessDeviceName()}
              disabled={phase.k === "busy"}
            />
          </div>
          <div className="pair-actions">
            <ActionButton
              type="submit"
              className="btn btn--primary"
              disabled={!secure || !rp}
              pending={phase.k === "busy"}
              pendingLabel="Asking…"
            >
              {device
                ? `Add ${w.this}`
                : known.length
                  ? `Add this device with its passkey “${known[0]?.name ?? "here"}”`
                  : "Add this device"}
            </ActionButton>
            {known.length > 0 && !device && secure && phase.k !== "busy" && (
              <button type="button" className="btn btn--ghost" onClick={() => void ask(name, true)}>
                Make a new passkey instead
              </button>
            )}
          </div>
          {phase.k === "busy" && (
            <p className="pair-status" role="status">
              {phase.what}
            </p>
          )}
        </form>
      ) : null}
    </div>
  );
}

/** The app's two ways to be approved: in the browser that holds the passkey the machine
 *  trusts, or from the machine's terminal, where pairing again adds this device's key with
 *  one Touch ID (Face ID) here (CONTROL.md §2: "adding another passkey is the same pairing"). */
function ApproveRoutes() {
  const w = deviceWords();
  const browser = httpsPath("/machines");
  const local = lastInfo()?.urls.local ?? "http://localhost:7373";
  return (
    <div className="pair-note" data-routes>
      <strong>Approve it one of two ways:</strong>
      <ol className="pair-routes">
        <li>
          In your browser:{" "}
          {browser ? (
            <a href={browser} target="_blank" rel="noreferrer">
              open Machines
            </a>
          ) : (
            <>
              open <strong>Machines</strong>
            </>
          )}{" "}
          and click Approve on the request with these digits. Use the browser or phone that holds the passkey you paired
          with.
        </li>
        <li>
          Or, in a terminal on the machine, run <code>sessionpipe control pair {local}</code> and approve the pairing in
          this app with {w.auth}. On another computer, use the address it paired with (
          <code>sessionpipe control keys</code> lists it).
        </li>
      </ol>
    </div>
  );
}

function countdown(msLeft: number): string {
  const s = Math.max(0, Math.ceil(msLeft / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

/** Approval for machines reached through a spacesheep relay (`control.remote`): enrolls
 *  this app's Secure Enclave device key for `remote.rpId` on spacesheep via
 *  `POST /api/ui/spacesheep/device`, shows the match code + Devices link, and polls until
 *  approved so the person never gets routed into local-receiver passkey pairing. */
function RemoteRelayApprove({
  remote,
  machines,
  auto,
}: {
  remote: { origin: string; rpId: string };
  machines: readonly MachineSummary[];
  auto: boolean;
}) {
  const w = deviceWords();
  const host = (() => {
    try {
      return new URL(remote.origin).host;
    } catch {
      return remote.origin;
    }
  })();
  const [name, setName] = useState(w.app);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [asked, setAsked] = useState<{
    code?: string;
    keyId?: string;
    devicesUrl: string;
    trustedOn: string[];
    pending: boolean;
  } | null>(null);
  const autoFired = useRef(false);

  const openDevices = (url: string) => {
    void invoke("app_open_external", { url }).catch(() => {
      window.open(url, "_blank", "noopener,noreferrer");
    });
  };

  const ask = async () => {
    setBusy(true);
    setErr(null);
    try {
      const key = await deviceKey(remote.rpId);
      const res = await apiFetch(`${ROUTES.ui.spacesheep}/device`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ key, name: name.trim() || w.app }),
      });
      const j = (await res.json().catch(() => ({}))) as {
        code?: string;
        keyId?: string;
        trustedOn?: string[];
        devicesUrl?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
      const trustedOn = Array.isArray(j.trustedOn) ? j.trustedOn : [];
      setAsked({
        code: j.code,
        keyId: j.keyId ?? key.id,
        devicesUrl: j.devicesUrl ?? `${remote.origin}/devices`,
        trustedOn,
        pending: !trustedOn.length || !!j.code,
      });
      if (trustedOn.length > 0) void rereadOwnKeys(remote.rpId);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!auto || autoFired.current || asked || busy) return;
    autoFired.current = true;
    void ask();
  }, [auto]);

  const pollKeyId = asked?.keyId;
  const polling = !!asked?.pending && !!pollKeyId;
  useEffect(() => {
    if (!polling || !pollKeyId) return;
    let alive = true;
    const check = async () => {
      try {
        const res = await apiFetch(`${ROUTES.ui.spacesheep}/device?id=${encodeURIComponent(pollKeyId)}`);
        if (!res.ok || !alive) return;
        const j = (await res.json()) as { trustedOn?: string[]; pending?: boolean };
        const trustedOn = Array.isArray(j.trustedOn) ? j.trustedOn : [];
        const stillPending = !!j.pending;
        setAsked((prev) => (prev ? { ...prev, trustedOn, pending: stillPending } : prev));
        if (trustedOn.length > 0) void rereadOwnKeys(remote.rpId);
      } catch {
        // transient network error; next tick retries
      }
    };
    const timer = window.setInterval(() => void check(), 3_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [polling, pollKeyId, remote.rpId]);

  const names = machines.map((m) => m.name);
  const done = !!asked && !asked.pending && asked.trustedOn.length > 0;
  const code = asked?.code?.trim();

  return (
    <div data-remote-relay-approve>
      <p className="caption pair-lead">
        {names.length === 1 ? `${names[0]} is` : `${names.join(" and ")} are`} paired on <strong>{host}</strong>.
        Approve {w.this} on {host} once, and {w.auth} signs what you send from here. The key never leaves {w.its} Secure
        Enclave.
      </p>

      {asked && code && !done && (
        <div className="pair-check">
          <span className="pair-check-label">Approve on {host}. It shows</span>
          <div className="pair-digits num" role="img" aria-label={`check code ${code.split("").join(" ")}`}>
            {code}
          </div>
          <span className="pair-countdown">Waiting for approval on {host}…</span>
        </div>
      )}

      {done ? (
        <div className="pair-note pair-note--ok" role="status" data-added>
          <strong>Done.</strong> {w.this} is approved on {host}.
          <br />
          <Link to="/">Open the board →</Link>
        </div>
      ) : asked ? (
        <div className="pair-note">
          Open <strong>Devices</strong> on {host}, confirm the number matches, and approve with your passkey.
          <div className="pair-actions" style={{ marginTop: 12 }}>
            <button type="button" className="btn btn--primary" onClick={() => openDevices(asked.devicesUrl)}>
              Open {host}/devices →
            </button>
            <ActionButton type="button" className="btn btn--ghost" pending={busy} onClick={() => void ask()}>
              Ask again
            </ActionButton>
          </div>
        </div>
      ) : (
        <form
          className="pair-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void ask();
          }}
        >
          <div className="pair-field">
            <label htmlFor="add-remote-device-name">What to call this device</label>
            <input
              id="add-remote-device-name"
              className="field"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={NAME_MAX}
              autoComplete="off"
              aria-label="Device name"
              placeholder={w.app}
              disabled={busy}
            />
          </div>
          <div className="pair-actions">
            <ActionButton type="submit" className="btn btn--primary" pending={busy} pendingLabel={`Asking ${host}…`}>
              Approve {w.this} on {host}
            </ActionButton>
          </div>
        </form>
      )}

      {err && (
        <p className="pair-note pair-note--err" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}
