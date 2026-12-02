import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Session } from "@live/shared-types";
import { useAuth } from "../auth/AuthContext";
import { RequireAuth } from "../auth/Login";
import { getSocket } from "../shared/socketClient";
import { HostWorkspace } from "./HostWorkspace";
import { useSandbox } from "./useSandbox";

/** How long to wait for the streaming server to acknowledge a new session before giving up. */
const STREAMING_ACK_TIMEOUT_MS = 8_000;

type ShareOutcome =
  | { readonly ok: true; readonly session: Session }
  | { readonly ok: false; readonly error: string };

/** Asks the streaming server for a new session (and join code) for the host's socket. Never rejects. */
function createShare(topic: string): Promise<ShareOutcome> {
  return new Promise((resolve) => {
    getSocket()
      .timeout(STREAMING_ACK_TIMEOUT_MS)
      .emit("session:create", { topic }, (timedOut, ack) => {
        if (timedOut) {
          resolve({ ok: false, error: "The streaming server did not answer. Check that it is running, then try again." });
          return;
        }
        resolve(ack.ok ? { ok: true, session: ack.session } : { ok: false, error: ack.error });
      });
  });
}

/**
 * Puts `?session=<id>` in the address, so refreshing the page reopens this sandbox (useSandbox adopts it) instead of
 * orphaning it until the idle reaper takes it. The share code does not survive a refresh, but the sandbox does.
 */
function rememberSessionParam(id: string): void {
  const url = new URL(window.location.href);
  if (url.searchParams.get("session") !== id) {
    url.searchParams.set("session", id);
    window.history.replaceState(null, "", url);
  }
}

/** Removes `?session=<id>` from the address so a refresh does not try to reopen a sandbox that was just ended. */
function dropSessionParam(): void {
  const url = new URL(window.location.href);
  if (url.searchParams.has("session")) {
    url.searchParams.delete("session");
    window.history.replaceState(null, "", url);
  }
}

const bannerStyle: CSSProperties = { margin: 0, padding: "0.3rem 0.75rem", fontSize: 13, fontFamily: "sans-serif" };
const buttonStyle: CSSProperties = { cursor: "pointer" };

/** The host screen. Everything on it needs a signed-in account (or auth disabled in development). */
export function HostPage(): JSX.Element {
  return (
    <RequireAuth>
      <HostInterface />
    </RequireAuth>
  );
}

function HostInterface(): JSX.Element {
  const { authFetch, user, logout } = useAuth();
  const sandbox = useSandbox(authFetch);
  const [topic, setTopic] = useState("");
  const [session, setSession] = useState<Session | undefined>(undefined);
  /** True once the streaming connection dropped: the server ended the session, so its code is dead. */
  const [shareLost, setShareLost] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const sessionIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const socket = getSocket();
    const onState = (updated: Session): void => {
      if (updated.id === sessionIdRef.current) {
        setSession(updated);
      }
    };
    const onError = (payload: { readonly message: string }): void => setError(payload.message);
    // The server ends a session when its host's socket disconnects, even if the socket then reconnects.
    const onDisconnect = (): void => {
      if (sessionIdRef.current !== undefined) {
        setShareLost(true);
      }
    };
    socket.on("session:state", onState);
    socket.on("session:error", onError);
    socket.on("disconnect", onDisconnect);
    return () => {
      socket.off("session:state", onState);
      socket.off("session:error", onError);
      socket.off("disconnect", onDisconnect);
    };
  }, []);

  function adoptSession(next: Session): void {
    sessionIdRef.current = next.id;
    setSession(next);
    setShareLost(false);
  }

  async function handleCreate(): Promise<void> {
    const trimmed = topic.trim();
    if (!trimmed) {
      setError("Enter a topic before creating a session.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      // sandbox.error / sandbox.agentProblem explain it when this comes back empty.
      const ready = await sandbox.ensure();
      if (ready === undefined) {
        return;
      }
      rememberSessionParam(ready.view.sessionId);
      const outcome = await createShare(trimmed);
      if (outcome.ok) {
        adoptSession(outcome.session);
      } else {
        setError(outcome.error);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleShareAgain(): Promise<void> {
    if (session === undefined) {
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const outcome = await createShare(session.topic);
      if (outcome.ok) {
        adoptSession(outcome.session);
      } else {
        setError(outcome.error);
      }
    } finally {
      setBusy(false);
    }
  }

  function handleGoLive(): void {
    if (session === undefined) {
      return;
    }
    getSocket().emit("session:update", { sessionId: session.id, patch: { state: "live" } }, (ack) => {
      if (ack.ok) {
        setSession(ack.session);
      } else {
        setError(ack.error);
      }
    });
  }

  /** Ends the share (best effort) and deletes the sandbox. The workspace calls this after the person confirms. */
  function handleEnd(): void {
    if (session !== undefined && !shareLost && session.state !== "ended") {
      getSocket().emit("session:update", { sessionId: session.id, patch: { state: "ended" } }, (ack) => {
        if (ack.ok) {
          setSession(ack.session);
        }
      });
    }
    setSession((current) => (current === undefined ? current : { ...current, state: "ended" }));
    sandbox.end();
    dropSessionParam();
  }

  /** Back to the start: ends anything still running and clears the page. */
  function handleStartOver(): void {
    if (session !== undefined && !shareLost && session.state !== "ended") {
      getSocket().emit("session:update", { sessionId: session.id, patch: { state: "ended" } }, () => undefined);
    }
    sandbox.end();
    sessionIdRef.current = undefined;
    setSession(undefined);
    setShareLost(false);
    setError(undefined);
    dropSessionParam();
  }

  const shownError = error ?? sandbox.error;
  const { sandbox: sandboxView, endpoints } = sandbox;

  const signedInAs = user ? `Signed in as ${user.username} ` : null;

  // 1. Workspace: a live session and a sandbox this browser can reach.
  if (
    session !== undefined &&
    session.state !== "ended" &&
    sandboxView !== undefined &&
    endpoints !== undefined &&
    sandbox.agentProblem === undefined
  ) {
    return (
      <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column", background: "#16181d" }}>
        <div style={{ ...bannerStyle, display: "flex", justifyContent: "flex-end", alignItems: "center", gap: "0.5rem", color: "#999", fontSize: 12 }}>
          {signedInAs}
          <button style={buttonStyle} onClick={logout}>
            Sign out
          </button>
        </div>
        {shareLost && (
          <p role="alert" style={{ ...bannerStyle, color: "#d7ba7d" }}>
            Lost the connection to the streaming server, so viewers were disconnected and the share code no longer works.
            Your sandbox is unaffected.{" "}
            <button style={buttonStyle} onClick={() => void handleShareAgain()} disabled={busy}>
              {busy ? "Starting…" : "Share again"}
            </button>
          </p>
        )}
        {sandbox.heartbeatProblem && <p style={{ ...bannerStyle, color: "darkorange" }}>{sandbox.heartbeatProblem}</p>}
        {shownError && <p role="alert" style={{ ...bannerStyle, color: "#f48771" }}>{shownError}</p>}
        <div style={{ flex: 1, minHeight: 0 }}>
          <HostWorkspace
            session={session}
            shareActive={!shareLost}
            sandbox={sandboxView}
            endpoints={endpoints}
            onGoLive={handleGoLive}
            onEnd={handleEnd}
          />
        </div>
      </div>
    );
  }

  // 2. A session existed but it ended, or the sandbox behind it is gone.
  if (session !== undefined) {
    const reason =
      session.state === "ended"
        ? "This session has ended."
        : (sandbox.heartbeatProblem ?? sandbox.agentProblem ?? "Your sandbox is no longer available.");
    return (
      <main style={{ fontFamily: "sans-serif", padding: "2rem", maxWidth: 480 }}>
        <p style={{ textAlign: "right", fontSize: "0.85rem" }}>
          {signedInAs}
          <button onClick={logout}>Sign out</button>
        </p>
        <h1>Host a Session</h1>
        <p>{reason}</p>
        <button onClick={handleStartOver}>Start a new session</button>
      </main>
    );
  }

  // 3. Setup: no session yet.
  return (
    <main style={{ fontFamily: "sans-serif", padding: "2rem", maxWidth: 480 }}>
      <p style={{ textAlign: "right", fontSize: "0.85rem" }}>
        {signedInAs}
        <button onClick={logout}>Sign out</button>
      </p>
      <h1>Host a Session</h1>

      <div>
        <input
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          placeholder="Session topic"
          style={{ padding: "0.5rem", width: "100%", marginBottom: "0.5rem" }}
        />
        <button onClick={() => void handleCreate()} disabled={busy || sandbox.starting}>
          {busy || sandbox.starting ? "Starting…" : "Create session"}
        </button>
      </div>

      {sandboxView !== undefined && sandbox.agentProblem === undefined && <p>Using sandbox {sandboxView.sessionId}.</p>}

      {sandboxView !== undefined && sandbox.agentProblem !== undefined && (
        <div role="alert" style={{ marginTop: "1rem", padding: "0.75rem", border: "1px solid darkorange" }}>
          <p style={{ marginTop: 0 }}>{sandbox.agentProblem}</p>
          <button onClick={() => void sandbox.recheck()}>Retry connection</button>{" "}
          <button onClick={() => sandbox.end()}>End sandbox</button>
        </div>
      )}

      {sandbox.heartbeatProblem && <p style={{ color: "darkorange" }}>{sandbox.heartbeatProblem}</p>}
      {shownError && <p style={{ color: "crimson" }}>{shownError}</p>}
    </main>
  );
}