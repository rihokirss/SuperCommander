import { useEffect, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { TerminalSquare, X, Plus, Maximize2, Minimize2, RefreshCw } from "lucide-react";
import { command, desktop } from "../api";
import { IconButton } from "./Primitives";
import { TerminalSync, type TerminalSyncStatus } from "../terminalSync";
import { TerminalEcho } from "../terminalEcho";
import type { Text } from "../i18n";
import "@xterm/xterm/css/xterm.css";
export type TerminalTab = {
  id: string;
  source: string;
  path: string;
  label: string;
  generation?: number;
};
export function TerminalPanel({
  path,
  source,
  label,
  syncPath,
  tabs,
  activeTab,
  focusRequest,
  generation,
  reconnecting,
  onReconnect,
  onSelectTab,
  onNewTab,
  onCloseTab,
  onDirectoryChange,
  t,
  onClose,
  theme,
  palette,
  hidden,
  fullscreen,
  height,
  onResize,
  onToggleFullscreen,
}: {
  path: string;
  source: string;
  label: string;
  syncPath: string | null;
  tabs: TerminalTab[];
  activeTab: string;
  focusRequest: number | null;
  generation: number;
  reconnecting: boolean;
  onReconnect: () => void;
  onSelectTab: (id: string, focus?: boolean) => void;
  onNewTab: () => void;
  onCloseTab: (id: string) => void;
  onDirectoryChange: (path: string) => void;
  t: Text;
  onClose: () => void;
  theme: "dark" | "light";
  palette: string;
  hidden: boolean;
  fullscreen: boolean;
  height: number;
  onResize: (height: number) => void;
  onToggleFullscreen: () => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const resizeStart = useRef<{ y: number; height: number } | null>(null);
  const [error, setError] = useState("");
  const [ended, setEnded] = useState(false);
  const [copyError, setCopyError] = useState("");
  const [syncStatus, setSyncStatus] = useState<TerminalSyncStatus>("waiting");
  const instance = useRef<Terminal | null>(null);
  const focusedRequest = useRef<number | null>(null);
  const sync = useRef<TerminalSync | null>(null);
  const target = useRef(syncPath);
  const lastDirectory = useRef(path);
  target.current = syncPath;
  const directoryChanged = useRef(onDirectoryChange);
  directoryChanged.current = onDirectoryChange;
  function resize(height: number) {
    const section = panel.current;
    const pane =
      section?.parentElement?.querySelector<HTMLElement>(".pane-layout");
    if (!section || !pane) return;
    const max = Math.max(
      120,
      section.offsetHeight + Math.max(0, pane.offsetHeight - 180),
    );
    onResize(Math.round(Math.max(120, Math.min(max, height))));
  }
  const terminalTheme = (light: boolean) => ({
    background: "#00000000",
    foreground: light ? "#18354d" : "#d8ebfa",
    cursor: light ? "#287db8" : "#a6dcff",
    selectionBackground: light
      ? "#acd9f7"
      : palette.toLowerCase().includes("red")
        ? "#f1a3ad"
        : "#80caff",
    selectionForeground:
      !light && palette.toLowerCase().includes("red") ? "#35151b" : "#102b42",
    selectionInactiveBackground: light
      ? "#c5e5fc"
      : palette.toLowerCase().includes("red")
        ? "#b8757c"
        : "#6398bd",
  });
  useEffect(() => {
    if (instance.current)
      instance.current.options.theme = terminalTheme(theme === "light");
  }, [theme, palette]);
  useEffect(() => {
    if (!element.current || !desktop) return;
    let id: string | undefined;
    let disposed = false;
    let stopped = false;
    let statusTimer: number | undefined;
    setEnded(false);
    setError("");
    setCopyError("");
    setSyncStatus("waiting");
    let pendingInput = "";
    let writeQueue = Promise.resolve();
    const marker = crypto.randomUUID().replaceAll("-", "");
    function stop(detail = "") {
      if (disposed || stopped) return;
      stopped = true;
      pendingInput = "";
      window.clearTimeout(statusTimer);
      window.clearTimeout(markerTimeout);
      term.options.disableStdin = true;
      setEnded(true);
      setError(detail);
    }
    function send(data: string) {
      if (disposed || stopped) return;
      if (!id) {
        pendingInput += data;
        return;
      }
      const session = id;
      writeQueue = writeQueue
        .then(() => {
          if (!disposed && !stopped)
            return command("terminal_write", { source, id: session, data });
        })
        .then(() => {})
        .catch((e) => {
          stop(String(e));
        });
    }
    const term = new Terminal({
      fontFamily: "Cascadia Code, Consolas, monospace",
      fontSize: 12,
      cursorBlink: true,
      allowTransparency: true,
      theme: terminalTheme(theme === "light"),
      scrollback: 5000,
    });
    const fit = new FitAddon();
    instance.current = term;
    const echo = new TerminalEcho(marker);
    let echoTimeout: number | undefined;
    const showBufferedOutput = () => {
      window.clearTimeout(echoTimeout);
      const buffered = echo.cancel();
      if (buffered?.length) term.write(buffered);
    };
    const follow = new TerminalSync(source === "local", (data) => {
      echo.begin(data);
      window.clearTimeout(echoTimeout);
      echoTimeout = window.setTimeout(showBufferedOutput, 5000);
      send(data);
    }, setSyncStatus, marker, (cwd) => directoryChanged.current(cwd));
    sync.current = follow;
    follow.setTarget(target.current || lastDirectory.current);
    let seenPrompt = false;
    const promptMarker = term.parser.registerOscHandler(633, (data) => {
      const prefix = `SC:${marker}:`;
      if (!data.startsWith(prefix)) return false;
      if (data === `${prefix}OK`) {
        follow.acknowledge();
        return true;
      }
      if (data === `${prefix}FAIL`) return true;
      try {
        const bytes = Uint8Array.from(atob(data.slice(prefix.length)), (value) =>
          value.charCodeAt(0),
        );
        const cwd = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        lastDirectory.current = cwd;
        seenPrompt = true;
        follow.prompt(cwd);
      } catch {
        /* Ignore malformed shell markers. */
      }
      return true;
    });
    const markerTimeout = window.setTimeout(() => {
      if (!disposed && !seenPrompt) follow.unsupported();
    }, 12000);
    term.attachCustomKeyEventHandler((event) => {
      const key = event.key.toLowerCase();
      const copy =
        event.ctrlKey && !event.altKey && !event.metaKey &&
        (key === "c" || (!event.shiftKey && event.key === "Insert"));
      if (copy && (term.hasSelection() || (event.shiftKey && key === "c"))) {
        event.preventDefault();
        event.stopPropagation();
        if (event.type === "keydown" && !event.repeat) {
          const text = term.getSelection();
          if (text) {
            setCopyError("");
            command("write_clipboard_text", { text }).catch((e) => {
              if (!disposed) setCopyError(String(e));
            });
          }
        }
        // Keep the selection so holding Ctrl+C cannot start sending interrupts.
        return false;
      }
      if (
        event.type === "keydown" && event.key === "Escape" &&
        !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && term.hasSelection()
      ) {
        event.preventDefault();
        event.stopPropagation();
        term.clearSelection();
        return false;
      }
      return !(
        event.ctrlKey &&
        (key === "o" ||
          (!event.altKey && key === "j") ||
          event.key === "`" ||
          event.code === "Backquote")
      );
    });
    term.loadAddon(fit);
    term.open(element.current);
    fit.fit();
    const channel = new Channel<number[]>();
    channel.onmessage = (data) => {
      if (!disposed) {
        const output = echo.push(Uint8Array.from(data));
        if (output?.length) term.write(output);
      }
    };
    async function checkStatus() {
      if (disposed || stopped || !id || source === "local") return;
      try {
        const status = await command<{ connected: boolean; terminalRunning: boolean }>(
          "ssh_status", { source, terminal: id },
        );
        if (!status.connected || !status.terminalRunning) stop();
      } catch (e) {
        stop(String(e));
      }
      if (!disposed && !stopped) statusTimer = window.setTimeout(checkStatus, 3000);
    }
    command<string>("terminal_open", {
      source, path: target.current || lastDirectory.current, channel, marker,
    })
      .then((session) => {
        if (disposed) {
          command("terminal_close", { source, id: session }).catch(() => {});
          return;
        }
        id = session;
        command("terminal_resize", {
          source,
          id,
          rows: term.rows,
          cols: term.cols,
        }).catch((e) => stop(String(e)));
        if (pendingInput) {
          send(pendingInput);
          pendingInput = "";
        }
        statusTimer = window.setTimeout(checkStatus, 1000);
      })
      .catch((e) => {
        stop(String(e));
      });
    const keyInput = term.onKey(({ key }) => {
      showBufferedOutput();
      follow.input(key);
    });
    // xterm's onData also contains terminal protocol replies, which are not
    // typed commands. Track keyboard, paste and composition separately.
    const mount = element.current;
    const markPaste = (event: ClipboardEvent) => {
      showBufferedOutput();
      follow.input(event.clipboardData?.getData("text/plain") || "input");
    };
    const markComposition = () => {
      showBufferedOutput();
      follow.input("input");
    };
    mount.addEventListener("paste", markPaste, true);
    mount.addEventListener("compositionstart", markComposition, true);
    const input = term.onData((data) => {
      send(data);
    });
    const observer = new ResizeObserver(() => {
      if (!element.current?.offsetHeight) return;
      fit.fit();
      if (id && !stopped)
        command("terminal_resize", {
          source,
          id,
          rows: term.rows,
          cols: term.cols,
        }).catch(() => {});
    });
    observer.observe(element.current);
    return () => {
      disposed = true;
      window.clearTimeout(markerTimeout);
      window.clearTimeout(statusTimer);
      window.clearTimeout(echoTimeout);
      promptMarker.dispose();
      observer.disconnect();
      mount.removeEventListener("paste", markPaste, true);
      mount.removeEventListener("compositionstart", markComposition, true);
      keyInput.dispose();
      input.dispose();
      term.dispose();
      instance.current = null;
      sync.current = null;
      if (id) command("terminal_close", { source, id }).catch(() => {});
    };
  }, [path, source, generation]);
  useEffect(() => {
    sync.current?.setTarget(syncPath);
  }, [syncPath]);
  useEffect(() => {
    // Apply each user focus request once; following a file pane is passive.
    if (hidden || focusRequest === null || focusRequest === focusedRequest.current) return;
    focusedRequest.current = focusRequest;
    instance.current?.focus();
  }, [hidden, focusRequest, generation]);
  return (
    <section
      ref={panel}
      className={`terminal-panel glass ${fullscreen ? "terminal-fullscreen" : ""}`}
      style={
        fullscreen
          ? undefined
          : { height: Math.max(120, Number.isFinite(height) ? height : 242) }
      }
      hidden={hidden}
      data-terminal-source={source}
      data-terminal-id={activeTab}
    >
      {!fullscreen && (
        <div
          className="terminal-resize"
          role="separator"
          aria-label={t.resizeTerminal}
          data-tooltip={t.resizeTerminal}
          aria-orientation="horizontal"
          aria-valuemin={120}
          aria-valuemax={window.innerHeight}
          aria-valuenow={Math.round(height)}
          tabIndex={0}
          onPointerDown={(event) => {
            if (event.button !== 0 || !panel.current) return;
            resizeStart.current = {
              y: event.clientY,
              height: panel.current.offsetHeight,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
            event.preventDefault();
          }}
          onPointerMove={(event) => {
            if (
              resizeStart.current &&
              event.currentTarget.hasPointerCapture(event.pointerId)
            )
              resize(
                resizeStart.current.height +
                  resizeStart.current.y -
                  event.clientY,
              );
          }}
          onPointerUp={() => {
            resizeStart.current = null;
          }}
          onPointerCancel={() => {
            resizeStart.current = null;
          }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            resize(
              (panel.current?.offsetHeight ?? height) +
                (event.key === "ArrowUp" ? 16 : -16),
            );
          }}
        >
          <span />
        </div>
      )}
      <header>
        <div className="terminal-tabbar">
          <div className="terminal-tabs" role="tablist" aria-label={t.terminalTabs}>
            {tabs.map((tab, index) => (
              <div
                className={`terminal-tab ${activeTab === tab.id ? "active" : ""}`}
                key={tab.id}
              >
                <button
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  tabIndex={activeTab === tab.id ? 0 : -1}
                  data-terminal-tab-id={tab.id}
                  data-tooltip={tab.label}
                  onClick={() => onSelectTab(tab.id)}
                  onKeyDown={(event) => {
                    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
                      return;
                    event.preventDefault();
                    const next =
                      event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? tabs.length - 1
                          : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) %
                            tabs.length;
                    const id = tabs[next].id;
                    onSelectTab(id, false);
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() =>
                        document
                          .querySelector<HTMLElement>(
                            `.terminal-panel:not([hidden]) [data-terminal-tab-id="${id}"]`,
                          )
                          ?.focus(),
                      ),
                    );
                  }}
                >
                  <TerminalSquare size={13} />
                  <span>{tab.source === "local" ? t.local : tab.label}</span>
                  <small>{index + 1}</small>
                </button>
                <IconButton
                  title={`${t.closeTerminalTab}: ${tab.label}`}
                  onClick={() => onCloseTab(tab.id)}
                >
                  <X size={11} />
                </IconButton>
              </div>
            ))}
          </div>
          <IconButton title={t.newTerminalTab} shortcut="Ctrl+Shift+J" onClick={onNewTab}>
            <Plus size={14} />
          </IconButton>
        </div>
        <div className="terminal-controls">
          {desktop && !ended && !syncPath && (
            <small className="terminal-sync-status" data-tooltip={t.terminalDifferentSource}>
              {t.terminalDifferentSource}
            </small>
          )}
          {desktop && !ended && syncPath && syncStatus !== "synced" && (
            <small
              className="terminal-sync-status"
              data-tooltip={
                syncStatus === "failed"
                  ? t.terminalSyncFailed
                  : syncStatus === "unsupported"
                    ? t.terminalSyncUnsupported
                    : t.terminalSyncWaiting
              }
            >
              {syncStatus === "failed"
                ? t.terminalSyncFailed
                : syncStatus === "unsupported"
                  ? t.terminalSyncUnsupported
                  : t.terminalSyncWaiting}
            </small>
          )}
          <small className="terminal-current-label">{syncPath || label}</small>
          <small>Ctrl+O</small>
          <IconButton
            title={fullscreen ? t.restorePanels : t.fullTerminal}
            onClick={onToggleFullscreen}
          >
            {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </IconButton>
          <IconButton title={t.close} onClick={onClose}>
            <X size={14} />
          </IconButton>
        </div>
      </header>
      {!desktop ? (
        <div className="terminal-notice">
          <p>{t.terminalHint}</p>
          <span>{t.desktopOnly}</span>
        </div>
      ) : (
        <div ref={element} className="terminal-mount" />
      )}
      {(ended || error) && (
        <div className="terminal-ended" role="status">
          <span>{t.terminalError}{error && <small>{error}</small>}</span>
          {source !== "local" && (
            <button className="secondary" disabled={reconnecting} onClick={onReconnect}>
              <RefreshCw size={13} className={reconnecting ? "spin" : undefined} />
              {reconnecting ? t.sshReconnecting : t.sshReconnect}
            </button>
          )}
        </div>
      )}
      {copyError && (
        <div className="inline-error terminal-copy-error" role="alert">
          {t.terminalCopyFailed} {copyError}
        </div>
      )}
    </section>
  );
}
