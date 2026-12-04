import { useState, type CSSProperties } from "react";
import type { FsChangeEvent, Session } from "@live/shared-types";
import type { AgentEndpoints } from "../shared/agentEndpoints";
import type { SandboxView } from "../shared/sandboxApi";
import { HostEditor } from "./Editor";
import { FileTree } from "./FileTree";
import { PreviewPanel } from "./PreviewPanel";
import { ShareLink } from "./ShareLink";
import { Terminal } from "./Terminal";
import { useFsEvents } from "./useFsEvents";

export interface HostWorkspaceProps {
  /** The streaming session viewers join with its code. */
  readonly session: Session;
  /**
   * False once the streaming connection has dropped. The server ends a
   * session when its host disconnects, so the code no longer works even though
   * the sandbox is fine.
   */
  readonly shareActive: boolean;
  readonly sandbox: SandboxView;
  readonly endpoints: AgentEndpoints;
  readonly onGoLive: () => void;
  /** Called after the person confirms that ending deletes the sandbox and its files. */
  readonly onEnd: () => void;
}

function isSameOrInside(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

/**
 * Where the open file is after a change in the sandbox: its new path if it
 * (or a folder above it) was renamed, undefined if it (or a folder above it)
 * was deleted, otherwise unchanged.
 */
export function followActivePath(activePath: string | undefined, event: FsChangeEvent): string | undefined {
  if (activePath === undefined) {
    return undefined;
  }
  if (event.type === "delete") {
    return isSameOrInside(activePath, event.entry.path) ? undefined : activePath;
  }
  if (event.type === "rename") {
    if (activePath === event.from.path) {
      return event.to.path;
    }
    if (activePath.startsWith(`${event.from.path}/`)) {
      return `${event.to.path}${activePath.slice(event.from.path.length)}`;
    }
  }
  return activePath;
}

/** True when the open file's content was written outside the editor (or by its own save), so it should be re-read. */
export function touchesOpenFile(activePath: string | undefined, event: FsChangeEvent): boolean {
  return (
    activePath !== undefined &&
    (event.type === "update" || event.type === "create") &&
    event.entry.path === activePath
  );
}

const STATE_COLOR: Readonly<Record<Session["state"], string>> = {
  waiting: "#d7ba7d",
  live: "#6ec07a",
  ended: "#888",
};

const buttonStyle: CSSProperties = {
  background: "#2a2f3a",
  color: "#ddd",
  border: "1px solid #3a4150",
  borderRadius: 4,
  padding: "0.25rem 0.7rem",
  fontSize: 13,
  cursor: "pointer",
};

function tabStyle(selected: boolean): CSSProperties {
  return {
    ...buttonStyle,
    background: selected ? "#3a4150" : "transparent",
    border: "1px solid transparent",
    color: selected ? "#fff" : "#aaa",
    padding: "0.15rem 0.7rem",
  };
}

type BottomTab = "terminal" | "preview";

/**
 * The host's workspace: file tree, editor, and terminal/preview, all talking
 * to the sandbox's agent, with the session's share and state controls on top.
 *
 * Fills its parent, which must have a height. The terminal and the preview
 * both stay mounted when you switch tabs, so the shell is not lost.
 */
export function HostWorkspace({
  session,
  shareActive,
  sandbox,
  endpoints,
  onGoLive,
  onEnd,
}: HostWorkspaceProps): JSX.Element {
  const [activePath, setActivePath] = useState<string | undefined>(undefined);
  /** Bumped whenever the open file may have changed on disk; the editor re-reads it. */
  const [reloadSignal, setReloadSignal] = useState(0);
  /** Changing this remounts the terminal, which opens a fresh shell. */
  const [terminalKey, setTerminalKey] = useState(0);
  const [bottomTab, setBottomTab] = useState<BottomTab>("terminal");
  /** The invite panel is a dropdown over the workspace, closed by default so it never pushes the editor down. */
  const [showShare, setShowShare] = useState(false);

  const fsConnection = useFsEvents(endpoints.fsEventsUrl, {
    onEvent: (event) => {
      if (touchesOpenFile(activePath, event)) {
        setReloadSignal((count) => count + 1);
      }
      setActivePath((current) => followActivePath(current, event));
    },
    // Changes made while the socket was down were not delivered.
    onReconnected: () => setReloadSignal((count) => count + 1),
  });

  function handleEnd(): void {
    if (window.confirm("End this session? Your sandbox and every file in it will be deleted.")) {
      onEnd();
    }
  }

  const viewers = session.viewerCount;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", background: "#16181d", color: "#ddd", fontFamily: "sans-serif" }}>
      <div style={{ position: "relative", display: "flex", alignItems: "center", gap: "0.75rem", padding: "0.4rem 0.75rem", borderBottom: "1px solid #2a2f3a" }}>
        <strong>{session.topic}</strong>
        <span style={{ fontSize: 12, color: shareActive ? STATE_COLOR[session.state] : "#d7ba7d" }}>
          {shareActive ? session.state : "not shared"}
        </span>
        {shareActive && (
          <span style={{ fontSize: 12, color: "#999" }}>
            {viewers} {viewers === 1 ? "viewer" : "viewers"}
          </span>
        )}
        {shareActive && (
          <span style={{ fontSize: 12, color: "#999" }}>
            Join code <strong style={{ fontFamily: "monospace", letterSpacing: "0.1em", color: "#ddd" }}>{session.code}</strong>
          </span>
        )}
        <span style={{ flex: 1 }} />
        {shareActive && (
          <button type="button" style={buttonStyle} onClick={() => setShowShare((shown) => !shown)}>
            {showShare ? "Hide share link" : "Share"}
          </button>
        )}
        <button
          type="button"
          style={buttonStyle}
          onClick={onGoLive}
          disabled={!shareActive || session.state === "live"}
        >
          Go live
        </button>
        <button type="button" style={buttonStyle} onClick={handleEnd}>
          End session
        </button>
        {shareActive && showShare && (
          <div style={{ position: "absolute", top: "100%", right: "0.75rem", zIndex: 10, background: "#16181d", padding: "0.5rem", border: "1px solid #3a4150", borderRadius: 6, boxShadow: "0 8px 24px rgba(0,0,0,0.5)" }}>
            <ShareLink code={session.code} viewerCount={session.viewerCount} topic={session.topic} />
          </div>
        )}
      </div>

      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: "240px minmax(0, 1fr)",
          gridTemplateRows: "minmax(0, 1fr) 280px",
        }}
      >
        <div style={{ gridRow: "1 / span 2", borderRight: "1px solid #2a2f3a", overflow: "auto", minHeight: 0 }}>
          <div style={{ padding: "0.4rem 0.6rem", fontSize: 12, color: "#999", display: "flex", justifyContent: "space-between" }}>
            <span>Files</span>
            {fsConnection === "reconnecting" && <span style={{ color: "#d7ba7d" }}>reconnecting...</span>}
          </div>
          <FileTree
            apiBaseUrl={endpoints.httpBase}
            wsBaseUrl={endpoints.wsBase}
            activePath={activePath}
            onSelectFile={setActivePath}
          />
        </div>

        <div style={{ minHeight: 0, minWidth: 0, overflow: "hidden" }}>
          <HostEditor apiBaseUrl={endpoints.httpBase} activePath={activePath} reloadSignal={reloadSignal} />
        </div>

        <div style={{ minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column", borderTop: "1px solid #2a2f3a" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "0.25rem", padding: "0.2rem 0.4rem" }}>
            <button type="button" style={tabStyle(bottomTab === "terminal")} aria-pressed={bottomTab === "terminal"} onClick={() => setBottomTab("terminal")}>
              Terminal
            </button>
            <button type="button" style={tabStyle(bottomTab === "preview")} aria-pressed={bottomTab === "preview"} onClick={() => setBottomTab("preview")}>
              Preview
            </button>
            <span style={{ flex: 1 }} />
            <button type="button" style={{ ...buttonStyle, padding: "0.15rem 0.6rem", fontSize: 12 }} onClick={() => setTerminalKey((key) => key + 1)}>
              Restart terminal
            </button>
          </div>
          <div style={{ flex: 1, minHeight: 0, display: bottomTab === "terminal" ? "block" : "none" }}>
            <Terminal key={terminalKey} wsUrl={endpoints.ptyUrl} height="100%" />
          </div>
          <div style={{ flex: 1, minHeight: 0, display: bottomTab === "preview" ? "block" : "none" }}>
            <PreviewPanel previewUrl={sandbox.previewUrl} />
          </div>
        </div>
      </div>
    </div>
  );
}