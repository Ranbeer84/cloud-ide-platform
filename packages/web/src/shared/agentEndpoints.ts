/**
 * Where the browser reaches one sandbox's agent.
 *
 * Every component that talks to the agent (Terminal, FileTree, HostEditor,
 * the fs-event socket) is handed these values instead of building URLs
 * itself. Today they point straight at the agent's published port; a later
 * phase can route them through an authenticated gateway by changing only
 * this module.
 */
export interface AgentEndpoints {
  /** Base of the File API, no trailing slash, e.g. "http://127.0.0.1:32768". Append "/fs/tree". */
  readonly httpBase: string;
  /** Base for websockets, no trailing slash, e.g. "ws://127.0.0.1:32768". */
  readonly wsBase: string;
  /** The pty websocket, e.g. "ws://127.0.0.1:32768/pty". */
  readonly ptyUrl: string;
  /** The file-change websocket, e.g. "ws://127.0.0.1:32768/fs/events". */
  readonly fsEventsUrl: string;
  /** The agent's liveness endpoint, e.g. "http://127.0.0.1:32768/health". */
  readonly healthUrl: string;
}

/**
 * Builds the endpoints from the `agentUrl` the orchestrator returns.
 * Throws if the value is not an http(s) URL; `parseSandboxView` has already
 * checked that for anything that came from the API.
 */
export function endpointsFromAgentUrl(agentUrl: string): AgentEndpoints {
  const url = new URL(agentUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported agent URL protocol: ${url.protocol}`);
  }
  const httpBase = url.origin;
  const wsBase = `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`;
  return {
    httpBase,
    wsBase,
    ptyUrl: `${wsBase}/pty`,
    fsEventsUrl: `${wsBase}/fs/events`,
    healthUrl: `${httpBase}/health`,
  };
}

export type AgentProbeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Asks the agent whether it is alive. Never throws.
 *
 * A browser reports "cannot connect", "blocked by CORS" and "DNS failure" all
 * as the same TypeError, so a failed probe can only say the connection failed,
 * not why.
 */
export async function probeAgent(endpoints: AgentEndpoints, timeoutMs = 3000): Promise<AgentProbeResult> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(endpoints.healthUrl, { signal: controller.signal, cache: "no-store" });
    if (!response.ok) {
      return { ok: false, reason: `it answered HTTP ${response.status}` };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      reason: controller.signal.aborted ? `no answer within ${Math.round(timeoutMs / 1000)}s` : "the connection failed",
    };
  } finally {
    window.clearTimeout(timer);
  }
}

/** The message shown to the host when `probeAgent` fails. */
export function describeAgentProblem(endpoints: AgentEndpoints, reason: string): string {
  return (
    `Cannot reach your sandbox at ${endpoints.httpBase} (${reason}). ` +
    "Your browser must be able to open that address, so run it on the machine that runs Docker."
  );
}