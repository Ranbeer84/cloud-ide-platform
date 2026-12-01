import type { AuthContextValue } from "../auth/AuthContext";

/** The `authFetch` from `useAuth()`: fetch against the orchestrator with the bearer token attached. */
export type AuthFetch = AuthContextValue["authFetch"];

/**
 * The part of the orchestrator's session view that this app needs.
 *
 * The API also returns hostUrl, viewerUrl, containerId and timestamps. They
 * are deliberately not read: viewerUrl in particular carries the sandbox id,
 * but viewers join by the streaming session's code, so it is of no use here.
 */
export interface SandboxView {
  readonly sessionId: string;
  /** Where the sandbox-agent (file API, pty) can be reached, e.g. "http://127.0.0.1:32768". */
  readonly agentUrl: string;
  /** Where a web server on port 8080 inside the sandbox is reachable, e.g. "http://s1a2b3.localhost". */
  readonly previewUrl: string;
}

/**
 * - `network`: no HTTP response at all (orchestrator down, offline).
 * - `http`: the orchestrator answered with an error status.
 * - `bad_response`: it answered 2xx, but not with a sandbox view.
 */
export type SandboxApiErrorKind = "network" | "http" | "bad_response";

export class SandboxApiError extends Error {
  /** The HTTP status, or 0 when there was no response. 401 means the person has been signed out. */
  readonly status: number;
  readonly kind: SandboxApiErrorKind;

  constructor(status: number, kind: SandboxApiErrorKind, message: string) {
    super(message);
    this.name = "SandboxApiError";
    this.status = status;
    this.kind = kind;
  }
}

/** Same rule as the orchestrator's route matcher, so an id that passes here is one it can route. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Validates an untrusted response body and returns only the fields this app uses, or undefined. */
export function parseSandboxView(body: unknown): SandboxView | undefined {
  if (!isRecord(body)) {
    return undefined;
  }
  const sessionId = body["sessionId"];
  const agentUrl = body["agentUrl"];
  const previewUrl = body["previewUrl"];
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
    return undefined;
  }
  if (typeof agentUrl !== "string" || !isHttpUrl(agentUrl)) {
    return undefined;
  }
  if (typeof previewUrl !== "string" || !isHttpUrl(previewUrl)) {
    return undefined;
  }
  return { sessionId, agentUrl, previewUrl };
}

/** The orchestrator reports errors as `{ "error": { "code": "...", "message": "..." } }`. */
async function readErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (isRecord(body)) {
      const error = body["error"];
      if (isRecord(error)) {
        const message = error["message"];
        if (typeof message === "string" && message.length > 0) {
          return message;
        }
      }
    }
  } catch {
    // The body was empty or not JSON; the status code alone will do.
  }
  return undefined;
}

async function requestSandbox(
  authFetch: AuthFetch,
  path: string,
  init: RequestInit,
  action: string,
): Promise<SandboxView> {
  let response: Response;
  try {
    response = await authFetch(path, init);
  } catch {
    throw new SandboxApiError(
      0,
      "network",
      `${action}: could not reach the orchestrator. Check your connection and try again.`,
    );
  }

  if (!response.ok) {
    const detail = await readErrorMessage(response);
    throw new SandboxApiError(
      response.status,
      "http",
      detail !== undefined ? `${action}: ${detail}` : `${action} (HTTP ${response.status}).`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const view = parseSandboxView(body);
  if (view === undefined) {
    throw new SandboxApiError(
      response.status,
      "bad_response",
      `${action}: the orchestrator returned an unexpected response.`,
    );
  }
  return view;
}

/** POST /api/sessions: starts a new sandbox owned by the signed-in person. Resolves once its agent is answering. */
export function createSandbox(authFetch: AuthFetch): Promise<SandboxView> {
  return requestSandbox(authFetch, "/api/sessions", { method: "POST" }, "Could not start a sandbox");
}

/** GET /api/sessions/:id: looks up one of the caller's existing sandboxes (e.g. when the page was opened from a hostUrl). */
export async function getSandbox(authFetch: AuthFetch, sessionId: string): Promise<SandboxView> {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new SandboxApiError(400, "http", "Could not open the sandbox: the session id in the address is not valid.");
  }
  return requestSandbox(
    authFetch,
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    { method: "GET" },
    "Could not open the sandbox",
  );
}