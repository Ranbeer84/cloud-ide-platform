import { useCallback, useEffect, useRef, useState } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import type { ReadFileResponse, UpdateFileRequest } from "@live/shared-types";

export interface HostEditorProps {
  /** Base HTTP URL of the sandbox-agent, e.g. "http://localhost:32768". */
  readonly apiBaseUrl: string;
  /** Relative path of the file currently open, or undefined if none is selected. */
  readonly activePath: string | undefined;
  /**
   * Increase this number to say "the open file may have changed on disk" (a
   * terminal command wrote to it, or the file-event socket reconnected). The
   * editor re-reads the file and decides what to do; see `classifyDiskChange`.
   * The value it has when the editor mounts does not trigger a re-read.
   */
  readonly reloadSignal?: number;
}

/** Maps a file extension to the Monaco language id used for syntax highlighting. */
const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".js": "javascript",
  ".jsx": "javascript",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".py": "python",
  ".json": "json",
  ".md": "markdown",
  ".css": "css",
  ".html": "html",
};

function detectLanguage(filePath: string): string {
  const dotIndex = filePath.lastIndexOf(".");
  if (dotIndex === -1) {
    return "plaintext";
  }
  return LANGUAGE_BY_EXTENSION[filePath.slice(dotIndex)] ?? "plaintext";
}

const AUTOSAVE_DELAY_MS = 500;

type SaveStatus = "idle" | "loading" | "saving" | "error";

/**
 * What to do with the file's content on disk after a change notification.
 *
 * - `ignore`: nothing new. Either the disk matches what this editor last
 *   loaded or saved, or it is the echo of this editor's own write (the agent
 *   reports our own saves back to us, sometimes before the save's HTTP
 *   response arrives).
 * - `adopt`: it changed elsewhere and there are no unsaved edits here, so
 *   show the new text.
 * - `conflict`: it changed elsewhere while there are unsaved edits. The local
 *   text is kept, and its pending autosave will replace the disk copy.
 */
export type DiskChange = "ignore" | "adopt" | "conflict";

export function classifyDiskChange(input: {
  /** The file's content on disk, just read. */
  readonly disk: string;
  /** What this editor last loaded from, or successfully saved to, disk. */
  readonly saved: string;
  /** What is in the editor right now. */
  readonly live: string;
  /** The last content this editor sent to the agent for this file, if any (it may still be in flight). */
  readonly lastWritten: string | undefined;
}): DiskChange {
  if (input.disk === input.saved || input.disk === input.lastWritten) {
    return "ignore";
  }
  return input.live === input.saved ? "adopt" : "conflict";
}

/** The text Monaco was created with. A new `revision` makes the editor start over from `initialContent`. */
interface LoadedDocument {
  readonly path: string;
  readonly initialContent: string;
  readonly revision: number;
}

interface FileWrite {
  readonly path: string;
  readonly content: string;
}

const ERROR_COLOR = "#f48771";
const NOTICE_COLOR = "#d7ba7d";

function Message({ children, color = "#888" }: { readonly children: string; readonly color?: string }): JSX.Element {
  return <div style={{ padding: "1rem", color, fontFamily: "sans-serif", fontSize: 13 }}>{children}</div>;
}

/**
 * Real Monaco editor wired to the sandbox-agent's File API. Loads the active
 * file on selection, autosaves edits after a short debounce, and saves
 * immediately on Ctrl/Cmd+S.
 *
 * Three things here are deliberate, because each is a way to silently write
 * the wrong text into a file:
 *
 * - Monaco is created fresh (`key`) for each loaded document, with the text
 *   passed as `defaultValue`. Pushing text in through a `value` prop would be
 *   recorded as an undoable edit, so pressing Ctrl+Z right after opening a
 *   file would bring back the previous file's text and autosave it.
 * - Saves name their file explicitly, and the Ctrl/Cmd+S command goes through
 *   a ref. Monaco runs `onMount` once per editor, so a command that closed over
 *   the first file's save function would write every later file into it.
 * - A file that failed to load is not editable: an empty editor labelled
 *   "Saved" would invite typing over the real content.
 *
 * Changes made outside the editor (a terminal command) arrive through
 * `reloadSignal`.
 */
export function HostEditor({ apiBaseUrl, activePath, reloadSignal = 0 }: HostEditorProps): JSX.Element {
  const [doc, setDoc] = useState<LoadedDocument | undefined>(undefined);
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [loadFailed, setLoadFailed] = useState(false);
  const [conflict, setConflict] = useState(false);

  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSave = useRef<FileWrite | undefined>(undefined);
  const lastWritten = useRef<FileWrite | undefined>(undefined);
  const loadedPath = useRef<string | undefined>(undefined);
  const revision = useRef(0);
  const handledReload = useRef(reloadSignal);

  // What async callbacks need to read *now*, not as of the render that created them.
  const activePathRef = useRef(activePath);
  const contentRef = useRef(content);
  const savedContentRef = useRef(savedContent);
  useEffect(() => {
    activePathRef.current = activePath;
    contentRef.current = content;
    savedContentRef.current = savedContent;
  });

  const persist = useCallback(
    (path: string, next: string): void => {
      lastWritten.current = { path, content: next };
      if (activePathRef.current === path) {
        setStatus("saving");
      }
      const body: UpdateFileRequest = { path, content: next };
      fetch(`${apiBaseUrl}/fs/file`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
        .then((res) => {
          if (!res.ok) {
            throw new Error(`Save failed: ${res.status}`);
          }
          // A newer write may have been sent since; only the latest one decides what "saved" means.
          const latest = lastWritten.current;
          if (activePathRef.current === path && latest?.path === path && latest.content === next) {
            setSavedContent(next);
            setStatus("idle");
            setConflict(false);
          }
        })
        .catch(() => {
          if (activePathRef.current === path) {
            setStatus("error");
          }
        });
    },
    [apiBaseUrl],
  );

  const flushPendingSave = useCallback((): void => {
    if (saveTimer.current !== undefined) {
      clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
    }
    const pending = pendingSave.current;
    pendingSave.current = undefined;
    if (pending !== undefined) {
      persist(pending.path, pending.content);
    }
  }, [persist]);

  const flushRef = useRef(flushPendingSave);
  useEffect(() => {
    flushRef.current = flushPendingSave;
  });

  // Load the file whenever a different one is selected. Leaving a file (or unmounting) saves what was typed in it.
  useEffect(() => {
    loadedPath.current = undefined;
    setConflict(false);
    setLoadFailed(false);
    if (!activePath) {
      setDoc(undefined);
      setContent("");
      setSavedContent("");
      setStatus("idle");
      return undefined;
    }
    let cancelled = false;
    setStatus("loading");
    fetch(`${apiBaseUrl}/fs/file?path=${encodeURIComponent(activePath)}`)
      .then((res) => {
        if (!res.ok) {
          throw new Error(`Failed to load file: ${res.status}`);
        }
        return res.json() as Promise<ReadFileResponse>;
      })
      .then((data) => {
        if (cancelled) {
          return;
        }
        loadedPath.current = activePath;
        revision.current += 1;
        setDoc({ path: activePath, initialContent: data.content, revision: revision.current });
        setContent(data.content);
        setSavedContent(data.content);
        setStatus("idle");
      })
      .catch(() => {
        if (cancelled) {
          return;
        }
        setDoc(undefined);
        setLoadFailed(true);
        setStatus("idle");
      });
    return () => {
      cancelled = true;
      flushPendingSave();
    };
  }, [apiBaseUrl, activePath, flushPendingSave]);

  // The open file may have changed on disk (see `reloadSignal`).
  useEffect(() => {
    if (reloadSignal === handledReload.current) {
      return undefined;
    }
    handledReload.current = reloadSignal;
    const path = activePathRef.current;
    if (!path || loadedPath.current !== path) {
      // Nothing is open, or it is still loading (the load reads the latest content anyway).
      return undefined;
    }
    let cancelled = false;
    fetch(`${apiBaseUrl}/fs/file?path=${encodeURIComponent(path)}`)
      .then((res) => {
        if (!res.ok) {
          throw new Error(`Failed to re-read file: ${res.status}`);
        }
        return res.json() as Promise<ReadFileResponse>;
      })
      .then((data) => {
        if (cancelled || activePathRef.current !== path || loadedPath.current !== path) {
          return;
        }
        const written = lastWritten.current;
        const verdict = classifyDiskChange({
          disk: data.content,
          saved: savedContentRef.current,
          live: contentRef.current,
          lastWritten: written?.path === path ? written.content : undefined,
        });
        if (verdict === "adopt") {
          // Drop any queued save: it would write the old text over what just arrived.
          if (saveTimer.current !== undefined) {
            clearTimeout(saveTimer.current);
            saveTimer.current = undefined;
          }
          pendingSave.current = undefined;
          revision.current += 1;
          setDoc({ path, initialContent: data.content, revision: revision.current });
          setContent(data.content);
          setSavedContent(data.content);
          setConflict(false);
        } else if (verdict === "conflict") {
          setConflict(true);
        }
      })
      .catch(() => {
        // A failed re-read changes nothing; the next change notification tries again.
      });
    return () => {
      cancelled = true;
    };
  }, [reloadSignal, apiBaseUrl]);

  const handleChange = useCallback(
    (value: string | undefined): void => {
      const path = activePathRef.current;
      if (!path) {
        return;
      }
      const next = value ?? "";
      setContent(next);
      pendingSave.current = { path, content: next };
      if (saveTimer.current !== undefined) {
        clearTimeout(saveTimer.current);
      }
      saveTimer.current = setTimeout(flushPendingSave, AUTOSAVE_DELAY_MS);
    },
    [flushPendingSave],
  );

  const handleMount: OnMount = (editorInstance, monaco) => {
    editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const path = activePathRef.current;
      if (!path) {
        return;
      }
      pendingSave.current = { path, content: editorInstance.getValue() };
      flushRef.current();
    });
  };

  if (!activePath) {
    return <Message>Select a file to begin editing.</Message>;
  }

  const showingEditor = doc !== undefined && doc.path === activePath;
  const isDirty = content !== savedContent;

  let statusText: string;
  let statusColor = "#aaa";
  if (loadFailed) {
    statusText = "Could not load";
    statusColor = ERROR_COLOR;
  } else if (!showingEditor || status === "loading") {
    statusText = "Loading...";
  } else if (status === "saving") {
    statusText = "Saving...";
  } else if (status === "error") {
    statusText = "Save failed. Edit or press Ctrl/Cmd+S to retry.";
    statusColor = ERROR_COLOR;
  } else if (isDirty) {
    statusText = "Unsaved changes";
  } else {
    statusText = "Saved";
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div
        style={{
          padding: "0.25rem 0.5rem",
          fontSize: 12,
          color: "#aaa",
          fontFamily: "sans-serif",
          display: "flex",
          justifyContent: "space-between",
        }}
      >
        <span>{activePath}</span>
        <span style={{ color: statusColor }}>{statusText}</span>
      </div>
      {conflict && (
        <div style={{ padding: "0.2rem 0.5rem", fontSize: 12, color: NOTICE_COLOR, fontFamily: "sans-serif" }}>
          This file changed on disk while you were editing. Your version is kept and will be saved over it.
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0 }}>
        {loadFailed ? (
          <Message color={ERROR_COLOR}>{`Could not load ${activePath}. Check the connection, then select the file again.`}</Message>
        ) : showingEditor ? (
          <Editor
            key={`${doc.path}#${doc.revision}`}
            height="100%"
            language={detectLanguage(activePath)}
            defaultValue={doc.initialContent}
            onChange={handleChange}
            onMount={handleMount}
            theme="vs-dark"
            options={{ minimap: { enabled: false }, fontSize: 13, automaticLayout: true }}
          />
        ) : (
          <Message>Loading...</Message>
        )}
      </div>
    </div>
  );
}