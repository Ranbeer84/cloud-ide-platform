import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { describeAgentProblem, endpointsFromAgentUrl, probeAgent, type AgentEndpoints } from "../shared/agentEndpoints";
import { createSandbox, getSandbox, SandboxApiError, type AuthFetch, type SandboxView } from "../shared/sandboxApi";

/** How often the host tells the orchestrator the sandbox is still in use. */
const HEARTBEAT_INTERVAL_MS = 30_000;
/** Consecutive failed heartbeats before the person is warned. */
const HEARTBEAT_FAILURES_BEFORE_WARNING = 3;

/** A sandbox whose agent has just answered a health check, so the workspace can be shown. */
export interface ReadySandbox {
  readonly view: SandboxView;
  readonly endpoints: AgentEndpoints;
}

export interface UseSandboxResult {
  /** The sandbox this page holds, or undefined before one is created/adopted and after it ends. */
  readonly sandbox: SandboxView | undefined;
  /** Where the browser reaches the sandbox's agent. Defined exactly when `sandbox` is. */
  readonly endpoints: AgentEndpoints | undefined;
  /** True while a sandbox is being created or looked up. */
  readonly starting: boolean;
  /** Why the last create/lookup failed. Cleared when the next attempt starts. */
  readonly error: string | undefined;
  /** Set when the sandbox exists but this browser cannot reach its agent. Cleared by a successful `recheck`/`ensure`. */
  readonly agentProblem: string | undefined;
  /** Set when the orchestrator stops answering heartbeats, or the sandbox is gone. */
  readonly heartbeatProblem: string | undefined;
  /**
   * Makes sure there is a usable sandbox: reuses the one held, otherwise
   * creates one. Resolves to undefined when none is usable, in which case
   * `error` or `agentProblem` says why. Safe to call twice at once: both
   * calls share one creation.
   */
  ensure(): Promise<ReadySandbox | undefined>;
  /** Re-checks that the agent is reachable, e.g. after the person fixed their network. */
  recheck(): Promise<void>;
  /** Forgets the sandbox and asks the orchestrator to delete it (best effort). */
  end(): void;
}

/**
 * Owns one sandbox for the host page.
 *
 * - If the page was opened from an orchestrator hostUrl (`/host?session=<id>`),
 *   that sandbox is looked up and adopted on mount.
 * - A heartbeat runs for as long as a sandbox is held, so a host who is only
 *   watching does not lose it to the idle reaper.
 * - If the sandbox disappears (the heartbeat gets a 404) it is forgotten, so
 *   the next `ensure()` starts a fresh one instead of reusing a dead id.
 *
 * Pass the `authFetch` from `useAuth()`; its identity is stable.
 */
export function useSandbox(authFetch: AuthFetch): UseSandboxResult {
  const [view, setView] = useState<SandboxView | undefined>(undefined);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [agentProblem, setAgentProblem] = useState<string | undefined>(undefined);
  const [heartbeatProblem, setHeartbeatProblem] = useState<string | undefined>(undefined);

  // Refs mirror what async code needs to read *now*, not as of the render that created the callback.
  const viewRef = useRef<SandboxView | undefined>(undefined);
  const pendingRef = useRef<Promise<ReadySandbox | undefined> | undefined>(undefined);
  const aliveRef = useRef(false);

  const endpoints = useMemo(
    () => (view === undefined ? undefined : endpointsFromAgentUrl(view.agentUrl)),
    [view],
  );

  const forget = useCallback((): void => {
    viewRef.current = undefined;
    setView(undefined);
    setAgentProblem(undefined);
  }, []);

  /** Probes the agent and records the outcome in `agentProblem`. */
  const verify = useCallback(async (target: SandboxView): Promise<ReadySandbox | undefined> => {
    const reachable = endpointsFromAgentUrl(target.agentUrl);
    const probe = await probeAgent(reachable);
    if (!aliveRef.current) {
      return undefined;
    }
    if (!probe.ok) {
      setAgentProblem(describeAgentProblem(reachable, probe.reason));
      return undefined;
    }
    setAgentProblem(undefined);
    return { view: target, endpoints: reachable };
  }, []);

  /** Runs one create-or-adopt, then verifies the agent. Only one runs at a time (see `pendingRef`). */
  const start = useCallback(
    (load: () => Promise<SandboxView>): Promise<ReadySandbox | undefined> => {
      // `task` is assigned just below, before any `await` in the function can resume, so the `finally` block
      // always sees it. The compiler cannot prove that, hence the explicit `| undefined`.
      let task: Promise<ReadySandbox | undefined> | undefined;
      const running: Promise<ReadySandbox | undefined> = (async () => {
        setStarting(true);
        setError(undefined);
        setHeartbeatProblem(undefined);
        try {
          const next = await load();
          if (!aliveRef.current) {
            return undefined;
          }
          viewRef.current = next;
          setView(next);
          return await verify(next);
        } catch (caught) {
          // A 401 means authFetch has already signed the person out; the sign-in form takes over.
          const signedOut = caught instanceof SandboxApiError && caught.status === 401;
          if (aliveRef.current && !signedOut) {
            setError(caught instanceof Error ? caught.message : "Something went wrong while starting the sandbox.");
          }
          return undefined;
        } finally {
          if (pendingRef.current === task) {
            pendingRef.current = undefined;
          }
          if (aliveRef.current) {
            setStarting(false);
          }
        }
      })();
      task = running;
      pendingRef.current = running;
      return running;
    },
    [verify],
  );

  // Adopt the sandbox named in the address bar. The pendingRef/viewRef checks make this run once even though
  // React StrictMode mounts, unmounts and re-mounts every effect in development.
  useEffect(() => {
    aliveRef.current = true;
    const requested = new URLSearchParams(window.location.search).get("session");
    if (requested !== null && requested !== "" && pendingRef.current === undefined && viewRef.current === undefined) {
      void start(() => getSandbox(authFetch, requested));
    }
    return () => {
      aliveRef.current = false;
    };
  }, [authFetch, start]);

  const ensure = useCallback(async (): Promise<ReadySandbox | undefined> => {
    const pending = pendingRef.current;
    if (pending !== undefined) {
      const result = await pending;
      // Ready, or a sandbox exists but its agent is unreachable (agentProblem says so): either way, stop here.
      // Only a failed lookup of a sandbox from the address bar falls through to creating a new one.
      if (result !== undefined || viewRef.current !== undefined) {
        return result;
      }
    }
    const current = viewRef.current;
    if (current !== undefined) {
      return verify(current);
    }
    return start(() => createSandbox(authFetch));
  }, [authFetch, start, verify]);

  const recheck = useCallback(async (): Promise<void> => {
    const current = viewRef.current;
    if (current !== undefined) {
      await verify(current);
    }
  }, [verify]);

  const end = useCallback((): void => {
    const id = viewRef.current?.sessionId;
    forget();
    setError(undefined);
    setHeartbeatProblem(undefined);
    if (id !== undefined) {
      authFetch(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {
        // Best effort: anything left behind is reaped when the heartbeat stops.
      });
    }
  }, [authFetch, forget]);

  // Heartbeat: POST /api/sessions/:id/heartbeat now and then every 30 seconds for as long as a sandbox is held.
  const sandboxId = view?.sessionId;
  useEffect(() => {
    if (sandboxId === undefined) {
      return undefined;
    }
    const target = `/api/sessions/${encodeURIComponent(sandboxId)}/heartbeat`;
    let cancelled = false;
    let consecutiveFailures = 0;
    let timer: number | undefined;

    const stop = (): void => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };

    const beat = async (): Promise<void> => {
      let failed = false;
      try {
        const response = await authFetch(target, { method: "POST" });
        if (cancelled) {
          return;
        }
        if (response.ok) {
          consecutiveFailures = 0;
          setHeartbeatProblem(undefined);
          return;
        }
        if (response.status === 404) {
          stop();
          setHeartbeatProblem("The sandbox no longer exists: it was ended or timed out.");
          if (viewRef.current?.sessionId === sandboxId) {
            forget();
          }
          return;
        }
        if (response.status === 401) {
          // authFetch has already signed the person out; RequireAuth shows the sign-in form.
          stop();
          return;
        }
        failed = true;
      } catch {
        failed = true;
      }
      if (cancelled || !failed) {
        return;
      }
      consecutiveFailures += 1;
      if (consecutiveFailures >= HEARTBEAT_FAILURES_BEFORE_WARNING) {
        setHeartbeatProblem("Cannot reach the orchestrator. The sandbox may be shut down if this continues.");
      }
    };

    void beat();
    timer = window.setInterval(() => {
      void beat();
    }, HEARTBEAT_INTERVAL_MS);

    return () => {
      cancelled = true;
      stop();
    };
  }, [sandboxId, authFetch, forget]);

  return { sandbox: view, endpoints, starting, error, agentProblem, heartbeatProblem, ensure, recheck, end };
}