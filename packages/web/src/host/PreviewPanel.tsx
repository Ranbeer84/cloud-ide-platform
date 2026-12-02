import { useState } from "react";

export interface PreviewPanelProps {
  /**
   * Where a web server on port 8080 inside the sandbox is served, e.g.
   * "http://s1a2b3.localhost". It comes from `parseSandboxView`, which only
   * accepts http(s) URLs, so it is safe to use as a link target.
   */
  readonly previewUrl: string;
}

const buttonStyle = {
  background: "#2a2f3a",
  color: "#ddd",
  border: "1px solid #3a4150",
  borderRadius: 4,
  padding: "0.15rem 0.6rem",
  fontSize: 12,
  cursor: "pointer",
} as const;

/**
 * Shows where the sandbox's web server can be reached and can embed it.
 *
 * The browser cannot tell from here whether anything is listening on port
 * 8080: a cross-origin request cannot read the status code, and an iframe's
 * load event fires for error pages too. So instead of a "running" light, the
 * hint says what a 502 page means.
 *
 * The embedded page lives on its own `<id>.localhost` origin, so it cannot
 * reach this app even with `allow-same-origin` (which only lets the page use
 * its own cookies and storage).
 */
export function PreviewPanel({ previewUrl }: PreviewPanelProps): JSX.Element {
  const [embedded, setEmbedded] = useState(false);
  const [reloads, setReloads] = useState(0);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", fontFamily: "sans-serif", fontSize: 13 }}>
      <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", padding: "0.35rem 0.5rem", color: "#ccc" }}>
        <strong style={{ fontWeight: 600 }}>Preview</strong>
        <a
          href={previewUrl}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: "#6cb6ff", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}
        >
          {previewUrl}
        </a>
        <span style={{ flex: 1 }} />
        {embedded && (
          <button type="button" style={buttonStyle} onClick={() => setReloads((count) => count + 1)}>
            Reload
          </button>
        )}
        <button type="button" style={buttonStyle} onClick={() => setEmbedded((shown) => !shown)}>
          {embedded ? "Hide" : "Show here"}
        </button>
      </div>
      <div style={{ padding: "0 0.5rem 0.5rem", color: "#888", fontSize: 12 }}>
        Shows whatever is listening on port 8080 inside your sandbox. A 502 Bad Gateway page means nothing is
        listening there yet.
      </div>
      {embedded && (
        <iframe
          key={reloads}
          src={previewUrl}
          title="Sandbox preview"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          style={{ flex: 1, minHeight: 0, border: "none", background: "#fff" }}
        />
      )}
    </div>
  );
}