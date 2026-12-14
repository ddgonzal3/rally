import React, { useEffect, useRef, useCallback } from "react";
import { Terminal as XTerminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api } from "../lib/tauri";
import { TerminalLinkProvider, type OnFileOpen } from "../lib/terminalLinkProvider";
import { useWorkspaceStore, scriptOutputBuffers, appendPtyBuffer, clearPtyBuffer, ptyOutputBuffers } from "../stores/workspaceStore";
import { markPtyInput } from "../lib/ptyActivity";
import { showContextMenu } from "../lib/contextMenu";
import { installCopyOnSelect } from "../lib/copyOnSelect";
import type { DetectedPort } from "../lib/types";
import { useThemeStore } from "../stores/themeStore";
import { detectPorts } from "../lib/portDetection";
import { getXtermTheme, getCssVar, needsTransparency } from "../lib/xtermTheme";
import "@xterm/xterm/css/xterm.css";

interface TerminalProps {
  cwd: string;
  command?: string;
  initialInput?: string;
  exitOnComplete?: boolean;
  ptyId?: string;  // Connect to existing PTY instead of spawning
  /** Key into scriptOutputBuffers to replay buffered output on attach */
  scriptBufferKey?: string;
  /** Workspace ID for port detection — detected localhost URLs are registered here */
  workspaceId?: string;
  /** Called after a new PTY is spawned — lets the parent persist the ptyId
   *  so it survives React remounts (layout restructuring). When provided,
   *  the Terminal will NOT kill the PTY on unmount — the store manages it. */
  onPtySpawned?: (ptyId: string) => void;
  /** Called when the shell reports its CWD via OSC 7 escape sequence */
  onCwdChanged?: (cwd: string) => void;
  /** Called when the terminal title changes (OSC 0/2 sequence) */
  onTitleChange?: (title: string) => void;
  /** Called when user Cmd+clicks a file path in terminal output */
  onFileOpen?: OnFileOpen;
  /** Called when user right-clicks → Kill Terminal. Lets the parent do
   *  proper cleanup (close pane, stop script, etc.) instead of just killing the PTY. */
  onKill?: () => void;
}

// OSC 7 format: \x1b]7;file://hostname/path\x07  (or \x1b\\ as terminator)
const OSC7_REGEX = /\x1b\]7;file:\/\/[^/]*(\/[^\x07\x1b]*?)(?:\x07|\x1b\\)/g;
const OSC7_TAIL_MAX = 4096;

function parseLatestOsc7Cwd(text: string): string | null {
  OSC7_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null = null;
  let latestPath: string | null = null;
  while ((match = OSC7_REGEX.exec(text)) !== null) {
    latestPath = match[1];
  }
  if (!latestPath) return null;
  try {
    return decodeURIComponent(latestPath);
  } catch {
    return latestPath;
  }
}

function normalizeTerminalTitle(title: string | null | undefined): string {
  return (title ?? "").trim();
}

function isClaudeCodeTitle(title: string): boolean {
  const lower = title.toLowerCase();
  return lower === "claude" || lower.startsWith("claude ");
}

const encoder = new TextEncoder();
const BASE_CURSOR_WIDTH = 2;

// Minimum acceptable terminal dimensions.
// If FitAddon proposes anything smaller, we skip the resize entirely
// to prevent xterm from entering a broken state.
const MIN_COLS = 10;
const MIN_ROWS = 4;

function getStoredZoomLevel(): number {
  const saved = localStorage.getItem("rally:zoomLevel");
  const zoom = saved ? Number(saved) : 1;
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

/**
 * Propose terminal dimensions accounting for CSS zoom.
 *
 * The body has CSS `zoom: Z` but the .xterm element has `zoom: 1/Z`
 * to neutralize it (so xterm's coordinate math works at effective zoom 1.0).
 * The parent's CSS dimensions are in the body's zoomed space, so we multiply
 * by Z to convert to the terminal's internal (unzoomed) coordinate space.
 */
function zoomProposeDimensions(
  term: XTerminal,
  zoom: number,
): { cols: number; rows: number } | null {
  const element = term.element as HTMLElement | undefined;
  const parent = element?.parentElement;
  const dims = (term as any)._core?._renderService?.dimensions;
  if (!element || !parent || !dims) return null;
  if (!Number.isFinite(dims.css.cell.width) || !Number.isFinite(dims.css.cell.height)) return null;
  if (dims.css.cell.width <= 0 || dims.css.cell.height <= 0) return null;

  // Subtract scrollbar width so text doesn't render under the scrollbar.
  // Must match the CSS width set on .xterm-viewport::-webkit-scrollbar.
  const scrollbarWidth = term.options.scrollback === 0 ? 0 : 8;
  const parentStyle = window.getComputedStyle(parent);
  const parentHeight = parseInt(parentStyle.getPropertyValue("height"), 10) || parent.clientHeight;
  const parentWidth = parseInt(parentStyle.getPropertyValue("width"), 10) || parent.clientWidth;
  // Read padding from both the parent container and the .xterm element.
  // The parent container holds left/right padding for visual inset; the
  // .xterm element may have its own padding too.  Both reduce available space.
  const pPadTop = parseInt(parentStyle.getPropertyValue("padding-top"), 10) || 0;
  const pPadBottom = parseInt(parentStyle.getPropertyValue("padding-bottom"), 10) || 0;
  const pPadLeft = parseInt(parentStyle.getPropertyValue("padding-left"), 10) || 0;
  const pPadRight = parseInt(parentStyle.getPropertyValue("padding-right"), 10) || 0;
  const elementStyle = window.getComputedStyle(element);
  const ePadTop = parseInt(elementStyle.getPropertyValue("padding-top"), 10) || 0;
  const ePadBottom = parseInt(elementStyle.getPropertyValue("padding-bottom"), 10) || 0;
  const ePadLeft = parseInt(elementStyle.getPropertyValue("padding-left"), 10) || 0;
  const ePadRight = parseInt(elementStyle.getPropertyValue("padding-right"), 10) || 0;
  const availableHeight = Math.max(0, parentHeight * zoom - pPadTop - pPadBottom - ePadTop - ePadBottom);
  const availableWidth = Math.max(0, parentWidth * zoom - pPadLeft - pPadRight - ePadLeft - ePadRight - scrollbarWidth);

  return {
    cols: Math.max(2, Math.floor(availableWidth / dims.css.cell.width)),
    rows: Math.max(1, Math.floor(availableHeight / dims.css.cell.height)),
  };
}

/**
 * Safe wrapper around terminal resize.
 * Uses zoomProposeDimensions() for zoom-aware fitting, validates the
 * values, and only applies the resize if they're reasonable.
 */
function safeFit(term: XTerminal, fitAddon: FitAddon, zoom = 1): boolean {
  // Always use our custom dimension calculator so scrollbar width is
  // consistent (8px from CSS). FitAddon assumes 15px native scrollbar.
  const dims = zoomProposeDimensions(term, zoom)
    ?? (zoom === 1 ? fitAddon.proposeDimensions() : null);
  if (!dims) return false;
  if (!Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return false;
  const cols = Math.round(dims.cols);
  const rows = Math.round(dims.rows);
  if (cols < MIN_COLS || rows < MIN_ROWS) return false;
  if (cols === term.cols && rows === term.rows) return false;

  const buf = term.buffer.active;
  const distFromBottom = buf.baseY - buf.viewportY;
  const wasAtBottom = distFromBottom <= 1;

  term.resize(cols, rows);

  const newBuf = term.buffer.active;
  if (wasAtBottom) {
    // User was at the bottom — keep them there
    if (newBuf.viewportY !== newBuf.baseY) {
      term.scrollToBottom();
    }
  } else {
    // User had scrolled up — preserve their position relative to bottom
    const targetViewport = Math.max(0, newBuf.baseY - distFromBottom);
    if (newBuf.viewportY !== targetViewport) {
      term.scrollToLine(targetViewport);
    }
  }
  return true;
}

export function Terminal({ cwd, command, initialInput, exitOnComplete, ptyId: existingPtyId, scriptBufferKey, workspaceId, onPtySpawned, onCwdChanged, onTitleChange, onFileOpen, onKill }: TerminalProps) {
  const themeValues = useThemeStore((s) => s.values);
  const themeValuesRef = useRef(themeValues);
  themeValuesRef.current = themeValues;
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerminal | null>(null);
  const ptyIdRef = useRef<string | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const unlistenOutputRef = useRef<UnlistenFn | null>(null);
  const unlistenExitRef = useRef<UnlistenFn | null>(null);
  const unlistenForegroundRef = useRef<UnlistenFn | null>(null);
  const lastCwdRef = useRef<string>(cwd);
  const osc7TailRef = useRef<string>("");
  const prDetectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onTitleChangeRef = useRef(onTitleChange);
  const onKillRef = useRef(onKill);
  const lastPublishedTitleRef = useRef<string | null>(null);
  const claudeLikelyActiveRef = useRef(false);
  onTitleChangeRef.current = onTitleChange;
  onKillRef.current = onKill;
  const uiZoomRef = useRef(getStoredZoomLevel());

  const emitTitle = useCallback((title: string) => {
    const normalized = normalizeTerminalTitle(title);
    if (normalized === lastPublishedTitleRef.current) return;
    lastPublishedTitleRef.current = normalized;
    onTitleChangeRef.current?.(normalized);
  }, []);

  const syncForegroundProcess = useCallback((proc: string | null | undefined) => {
    const name = normalizeTerminalTitle(proc);
    const term = termRef.current;

    if (isClaudeCodeTitle(name)) {
      claudeLikelyActiveRef.current = true;
      if (term) {
        if (term.options.cursorBlink) term.options.cursorBlink = false;
        if (term.options.theme?.cursor !== 'transparent') {
          term.options.theme = { ...term.options.theme, cursor: 'transparent' };
        }
      }
      emitTitle("claude");
      return;
    }

    if (claudeLikelyActiveRef.current) {
      claudeLikelyActiveRef.current = false;
      if (term) {
        if (!term.options.cursorBlink) term.options.cursorBlink = true;
        const cursorColor = getCssVar('--terminal-cursor');
        if (cursorColor) {
          term.options.theme = { ...term.options.theme, cursor: cursorColor };
        }
      }
    }

    if (!name) {
      const ptyId = ptyIdRef.current;
      if (ptyId && lastPublishedTitleRef.current) {
        useWorkspaceStore.getState().removePortsByPty(ptyId);
      }
      if (!lastPublishedTitleRef.current) return;
    }

    emitTitle(name);
  }, [emitTitle]);

  useEffect(() => {
    lastCwdRef.current = cwd;
  }, [cwd]);

  // Follow the theme: colors, and font settings (which change the cell size,
  // so refit; the resulting onResize forwards the new size to the PTY).
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const newTheme = getXtermTheme();
    // Preserve cursor hiding when Claude Code is active — getXtermTheme
    // returns the visible cursor color which would overwrite 'transparent'.
    if (claudeLikelyActiveRef.current) {
      newTheme.cursor = 'transparent';
    }
    term.options.allowTransparency = needsTransparency();
    term.options.theme = newTheme;
    const fontFamily = String(themeValues["terminal-font"]);
    const fontSize = Math.round(Number(themeValues["terminal-font-size"]) * uiZoomRef.current);
    const lineHeight = Number(themeValues["terminal-line-height"]);
    if (term.options.fontFamily !== fontFamily || term.options.fontSize !== fontSize || term.options.lineHeight !== lineHeight) {
      term.options.fontFamily = fontFamily;
      term.options.fontSize = fontSize;
      term.options.lineHeight = lineHeight;
      if (fitAddonRef.current) safeFit(term, fitAddonRef.current, uiZoomRef.current);
    }
  }, [themeValues]);

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const term = termRef.current;
    const ptyId = ptyIdRef.current;

    showContextMenu(
      [
        {
          label: "Copy",
          accelerator: "CmdOrCtrl+C",
          action: () => {
            if (term) {
              const sel = term.getSelection();
              if (sel) navigator.clipboard.writeText(sel);
            }
          },
        },
        {
          label: "Paste",
          accelerator: "CmdOrCtrl+V",
          action: async () => {
            if (!ptyId) return;
            // Use Rust-side clipboard read (pbpaste) to avoid WebKit's
            // clipboard permission popup that navigator.clipboard.readText()
            // triggers in Tauri's webview. Image paste is handled separately
            // via the native paste event handler.
            try {
              const text = await api.readClipboardText();
              if (text) api.writePty(ptyId, Array.from(encoder.encode(text)));
            } catch {
              /* clipboard access failed */
            }
          },
        },
        {
          label: "Select All",
          accelerator: "CmdOrCtrl+A",
          action: () => term?.selectAll(),
        },
        "separator",
        {
          label: "Clear Terminal",
          action: () => term?.clear(),
        },
        {
          label: "Kill Terminal",
          action: () => {
            if (onKillRef.current) {
              onKillRef.current();
            } else if (ptyId) {
              api.killPty(ptyId);
            }
          },
        },
      ],
      { x: e.clientX, y: e.clientY },
    );
  }, []);

  const handleMouseDown = useCallback(() => {
    // Focus xterm's hidden textarea on click so keyboard input works.
    // Always focus — even if already active — to handle app activation
    // click-through (clicking into an inactive window should route focus
    // to the terminal that was clicked, not where focus was last).
    // Focus both synchronously AND in rAF to survive any re-renders
    // triggered by group activation (e.g. focusGroup updating store).
    const focusTextarea = () => {
      const textarea = containerRef.current?.querySelector(
        "textarea.xterm-helper-textarea"
      ) as HTMLTextAreaElement | null;
      if (textarea) textarea.focus();
    };
    focusTextarea();
    requestAnimationFrame(focusTextarea);
    // Clicking into the terminal counts as having seen its last bell, so the
    // agent sidebar stops asking for attention once you are looking at it.
    if (ptyIdRef.current) markPtyInput(ptyIdRef.current);
  }, []);

  useEffect(() => {
    if (!containerRef.current) return;

    const term = new XTerminal({
      cols: 80,
      rows: 24,
      macOptionIsMeta: true,
      cursorInactiveStyle: "none",
      theme: getXtermTheme(),
      allowTransparency: needsTransparency(),
      fontSize: Number(themeValuesRef.current["terminal-font-size"]),
      lineHeight: Number(themeValuesRef.current["terminal-line-height"]),
      fontWeight: "normal",
      fontFamily: String(themeValuesRef.current["terminal-font"]),
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      allowProposedApi: true,
      fastScrollSensitivity: 5,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    term.open(containerRef.current);
    const copyOnSelect = installCopyOnSelect(term);

    // GPU-accelerated rendering — significantly reduces scroll jank with
    // multiple terminals. Falls back to default DOM renderer on failure.
    try {
      const webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => {
        webglAddon.dispose();
      });
      term.loadAddon(webglAddon);
    } catch {
      // WebGL not available — DOM renderer is fine
    }

    // Neutralize body CSS zoom on the terminal so xterm's coordinate
    // math (selection, mouse reporting, auto-scroll) works correctly.
    // Body has `zoom: Z`; we apply `zoom: 1/Z` on the .xterm element
    // giving effective zoom 1.0. Font size is scaled to BASE*Z so text
    // appears at the same visual size as the rest of the zoomed UI.
    function applyZoomStyles(z: number) {
      const xtermEl = term.element;
      if (!xtermEl) return;
      if (z === 1) {
        xtermEl.style.zoom = "";
        xtermEl.style.position = "";
        xtermEl.style.top = "";
        xtermEl.style.left = "";
      } else {
        xtermEl.style.zoom = String(1 / z);
        // Absolute positioning removes .xterm from flex flow so it
        // doesn't fight justifyContent/flex sizing. No explicit
        // width/height — let xterm size itself from its content.
        // Any gap between .xterm and the container is filled by the
        // container background (--terminal-bg), not black.
        xtermEl.style.position = "absolute";
        xtermEl.style.top = "0";
        xtermEl.style.left = "6px";
      }
      term.options.fontSize = Math.round(Number(themeValuesRef.current["terminal-font-size"]) * z);
      term.options.cursorWidth = Math.max(1, Math.round(BASE_CURSOR_WIDTH * z));
    }

    const initialZoom = getStoredZoomLevel();
    uiZoomRef.current = initialZoom;
    applyZoomStyles(initialZoom);

    // Custom link provider: Cmd+click for file paths and URLs
    const noop: OnFileOpen = () => {};
    const linkProvider = new TerminalLinkProvider(
      term,
      () => lastCwdRef.current || cwd,
      onFileOpen || noop,
    );
    const linkDisposable = term.registerLinkProvider(linkProvider);
    term.options.linkHandler = linkProvider.oscLinkHandler;

    // Forward OSC 0/2 title changes to the parent.
    // Ignore shell-only title updates while Claude is likely active.
    const titleDisposable = term.onTitleChange((title) => {
      const normalized = normalizeTerminalTitle(title);
      if (!normalized) return;

      if (isClaudeCodeTitle(normalized)) {
        claudeLikelyActiveRef.current = true;
        // Hide cursor entirely when Claude sets the title
        if (term.options.cursorBlink) {
          term.options.cursorBlink = false;
        }
        if (term.options.theme?.cursor !== 'transparent') {
          term.options.theme = { ...term.options.theme, cursor: 'transparent' };
        }
        emitTitle("claude");
        return;
      }

      // Once Claude is active, ignore all non-Claude OSC titles.
      // Foreground-process polling decides when Claude is actually gone.
      if (claudeLikelyActiveRef.current) {
        return;
      }

      emitTitle(normalized);
    });

    // Track Cmd key for link decorations.
    // Listen on window (not termEl) so Cmd is tracked even when the terminal
    // doesn't have keyboard focus — the user may Cmd+click a link in an
    // unfocused terminal pane.
    const termEl = containerRef.current;
    const handleKeyDown = (e: KeyboardEvent) => { if (e.key === "Meta") linkProvider.cmdHeld = true; };
    const handleKeyUp = (e: KeyboardEvent) => { if (e.key === "Meta") linkProvider.cmdHeld = false; };
    const handleBlur = () => { linkProvider.cmdHeld = false; };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);

    // Intercept paste events to handle image data from clipboard.
    // xterm.js only handles text paste — images are silently ignored.
    // We detect image items, save to a temp file via Tauri, and write
    // the file path into the PTY so the running process can reference it.
    const handlePaste = (e: ClipboardEvent) => {
      if (!e.clipboardData) return;
      const items = e.clipboardData.items;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith("image/")) {
          e.preventDefault();
          e.stopPropagation();
          const blob = items[i].getAsFile();
          if (!blob) return;
          const mimeType = items[i].type;
          const reader = new FileReader();
          reader.onload = async () => {
            const dataUrl = reader.result as string;
            // Strip "data:image/png;base64," prefix
            const base64 = dataUrl.split(",")[1];
            if (!base64 || !ptyIdRef.current) return;
            try {
              const path = await api.saveClipboardImage(base64, mimeType);
              api.writePty(ptyIdRef.current, Array.from(encoder.encode(path)));
            } catch (err) {
              console.error("Failed to save clipboard image:", err);
            }
          };
          reader.readAsDataURL(blob);
          return; // handle first image only
        }
      }
    };
    // Use capture phase so we see the paste before xterm.js can handle it
    termEl.addEventListener("paste", handlePaste, true);

    // Handle Cmd+C (copy), Cmd+V (paste), Cmd+A (select all),
    // and Option+Arrow (word movement)
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;

      // Option+Left/Right: send ESC+b / ESC+f for word movement.
      // macOptionIsMeta makes xterm send CSI modified-key sequences
      // (e.g. \x1b[1;3D) which most shells don't bind by default.
      // Intercept and send the emacs-style sequences instead.
      if (ev.altKey && !ev.metaKey && !ev.ctrlKey) {
        if (ev.key === "ArrowLeft") {
          ev.preventDefault();
          if (ptyIdRef.current) {
            api.writePty(ptyIdRef.current, Array.from(encoder.encode("\x1bb")));
          }
          return false;
        }
        if (ev.key === "ArrowRight") {
          ev.preventDefault();
          if (ptyIdRef.current) {
            api.writePty(ptyIdRef.current, Array.from(encoder.encode("\x1bf")));
          }
          return false;
        }
      }

      // Shift+Arrow: let it bubble to the document handler for pane navigation
      if (ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        if (ev.key === "ArrowLeft" || ev.key === "ArrowRight" ||
            ev.key === "ArrowUp" || ev.key === "ArrowDown") {
          ev.preventDefault();
          term.clearSelection();
          return false;
        }
      }

      const isMeta = ev.metaKey; // Cmd on macOS
      if (!isMeta) return true;

      if (ev.key === "c") {
        const sel = term.getSelection();
        if (sel) {
          ev.preventDefault();
          navigator.clipboard.writeText(sel);
          return false; // prevent xterm from handling
        }
        // No selection → send as Ctrl+C (SIGINT). Still preventDefault
        // to stop macOS from playing the alert beep.
        ev.preventDefault();
        return true;
      }
      if (ev.key === "v") {
        // Ensure the xterm textarea is focused so the browser fires a native
        // paste event on it. Using navigator.clipboard.readText() triggers
        // WebKit's "Paste" permission popup in Tauri's webview, so we rely
        // on the native paste flow instead (no popup, no permission needed).
        term.focus();
        return true;
      }
      if (ev.key === "a") {
        term.selectAll();
        return false;
      }
      // Let Cmd+/ bubble to document for split shortcut
      if (ev.key === "/") {
        return false;
      }
      // Let Cmd+W bubble to document for close tab shortcut
      if (ev.key === "w") {
        return false;
      }
      // Let Cmd+Shift+[ / ] bubble to document for tab cycling
      if (ev.shiftKey && (ev.code === "BracketLeft" || ev.code === "BracketRight")) {
        return false;
      }
      // Let Cmd+Shift+C bubble for new Claude tab in flight mode
      if (ev.shiftKey && ev.key.toLowerCase() === "c") {
        return false;
      }
      // Let Cmd+0-9 bubble for flight mode focus visible count
      if (ev.key >= "0" && ev.key <= "9") {
        return false;
      }
      // Let Cmd+G bubble for grid wrap toggle
      if (ev.key.toLowerCase() === "g") {
        return false;
      }
      // Let Cmd+B / Cmd+Shift+B bubble for the sidebar and tool-rail toggles
      if (ev.key.toLowerCase() === "b") {
        return false;
      }
      // Let Cmd+K bubble for the task launcher
      if (!ev.shiftKey && ev.key.toLowerCase() === "k") {
        return false;
      }
      return true;
    });

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    // Track whether this terminal owns the PTY (should kill on unmount)
    const ownsPty = !existingPtyId;
    let ptySpawned = false;
    let rafId: number | null = null;
    let unmounted = false;
    const outputDecoder = new TextDecoder();

    async function connectToPty(ptyId: string) {
      ptyIdRef.current = ptyId;
      osc7TailRef.current = "";

      const unlistenOutput = await listen<{ data: number[] }>(
        `pty-output-${ptyId}`,
        (event) => {
          const chunk = new Uint8Array(event.payload.data);
          // Write to xterm FIRST — lowest latency for visible output
          term.write(chunk);
          // Buffer for replay (cheap — just array push)
          appendPtyBuffer(ptyId, chunk);
          // Defer heavier parsing to a macrotask so it yields to the
          // renderer. queueMicrotask runs before paint — with 6 terminals
          // firing simultaneously, that blocks frames and causes scroll jank.
          setTimeout(() => {
            const text = outputDecoder.decode(chunk, { stream: true });
            const combined = osc7TailRef.current + text;
            osc7TailRef.current = combined.slice(-OSC7_TAIL_MAX);
            const newCwd = parseLatestOsc7Cwd(combined);
            if (newCwd && newCwd !== lastCwdRef.current) {
              lastCwdRef.current = newCwd;
              onCwdChanged?.(newCwd);
            }
            // Detect GitHub PR URLs or `gh pr create` in terminal output.
            // Match against `combined` (tail + current chunk) so URLs split
            // across PTY chunks aren't missed.
            if (
              /https?:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/.test(combined) ||
              /\bgh\s+pr\s+create\b/.test(combined)
            ) {
              if (prDetectTimerRef.current) clearTimeout(prDetectTimerRef.current);
              prDetectTimerRef.current = setTimeout(() => {
                prDetectTimerRef.current = null;
                const targetCwd = lastCwdRef.current || cwd;
                useWorkspaceStore.getState().refreshPrStatusForCwd(targetCwd);
              }, 1500);
            }
            // Detect localhost ports in terminal output
            if (workspaceId && (text.includes("localhost") || text.includes("127.0.0.1") || /\bport\s+\d/i.test(text))) {
              const ports = detectPorts(text);
              const curPtyId = ptyIdRef.current;
              if (ports.length > 0 && curPtyId) {
                const store = useWorkspaceStore.getState();
                for (const p of ports) {
                  store.addDetectedPort(workspaceId, {
                    ...p,
                    source: { type: "pane", ptyId: curPtyId },
                    detectedAt: Date.now(),
                  });
                }
              }
            }
          });
        }
      );
      if (unmounted) { unlistenOutput(); return; }
      unlistenOutputRef.current = unlistenOutput;

      const unlistenExit = await listen<{ code: number | null }>(
        `pty-exit-${ptyId}`,
        (event) => {
          const code = event.payload.code;
          term.writeln(
            `\r\n\x1b[90m[Process exited${code != null ? ` with code ${code}` : ""}]\x1b[0m`
          );
          // Clean up PTY output buffer and detected ports on exit
          clearPtyBuffer(ptyId);
          useWorkspaceStore.getState().removePortsByPty(ptyId);
        }
      );
      if (unmounted) { unlistenOutput(); unlistenExit(); return; }
      unlistenExitRef.current = unlistenExit;

      const unlistenForeground = await listen<{ process: string | null }>(
        `pty-foreground-${ptyId}`,
        (event) => {
          syncForegroundProcess(event.payload.process);
        }
      );
      if (unmounted) { unlistenOutput(); unlistenExit(); unlistenForeground(); return; }
      unlistenForegroundRef.current = unlistenForeground;

      api.getPtyForegroundProcess(ptyId)
        .then((proc) => {
          if (ptyIdRef.current === ptyId) syncForegroundProcess(proc);
        })
        .catch(() => {
          /* PTY might be dead */
        });

      // Send keystrokes immediately — no batching/debouncing (matches VSCode).
      // Latency-critical: each keystroke goes directly to PTY.
      term.onData((data) => {
        if (ptyIdRef.current) {
          markPtyInput(ptyIdRef.current);
          api.writePtyString(ptyIdRef.current, data);
        }
      });

      // Debounce horizontal (col) resize at 100ms (expensive — causes reflow),
      // but send vertical (row) resize immediately (cheap). Matches VSCode strategy.
      let lastSentCols = 0;
      let lastSentRows = 0;
      let colResizeTimer: ReturnType<typeof setTimeout> | null = null;

      term.onResize(({ cols, rows }) => {
        if (!ptyIdRef.current || cols < MIN_COLS || rows < MIN_ROWS) return;
        // Skip during split drag — PTY gets resized on drag end
        if (document.documentElement.hasAttribute("data-rally-split-drag")) return;

        // Row change: send immediately
        if (rows !== lastSentRows) {
          lastSentRows = rows;
          lastSentCols = cols;
          if (colResizeTimer !== null) {
            clearTimeout(colResizeTimer);
            colResizeTimer = null;
          }
          api.resizePty(ptyIdRef.current!, cols, rows);
          return;
        }

        // Col-only change: debounce 100ms
        if (cols !== lastSentCols) {
          if (colResizeTimer !== null) clearTimeout(colResizeTimer);
          colResizeTimer = setTimeout(() => {
            colResizeTimer = null;
            if (ptyIdRef.current) {
              lastSentCols = cols;
              lastSentRows = rows;
              api.resizePty(ptyIdRef.current, cols, rows);
            }
          }, 100);
        }
      });

      // Resume foreground monitoring — this terminal is now visible
      api.resumePtyMonitor(ptyId).catch(() => {});
    }

    async function attachExistingPty() {
      if (ptySpawned || !existingPtyId) return;
      ptySpawned = true;

      try {
        // Check foreground process BEFORE replaying output to avoid a
        // cursor flash when reconnecting to a PTY running Claude Code.
        // The cached state on the Rust side makes this fast (~lock + clone).
        try {
          const proc = await api.getPtyForegroundProcess(existingPtyId);
          syncForegroundProcess(proc);
        } catch { /* PTY might be dead — proceed anyway */ }

        safeFit(term, fitAddon, uiZoomRef.current);

        if (scriptBufferKey) {
          const buf = scriptOutputBuffers.get(scriptBufferKey);
          if (buf) {
            for (const chunk of buf) {
              term.write(chunk);
            }
          }
        }

        // Replay general PTY output buffer (for regular terminals after layout changes)
        if (!scriptBufferKey) {
          const buf = ptyOutputBuffers.get(existingPtyId);
          if (buf) {
            for (const chunk of buf) {
              term.write(chunk);
            }
          }
        }

        await connectToPty(existingPtyId);

        // After replaying buffered content, clear the renderer cache so that
        // mouse-to-cell coordinate mapping is recalculated. Without this,
        // text selection can appear offset (selecting rows above the cursor).
        const core = (term as any)._core;
        if (core?._renderService) core._renderService.clear();

        // Sync PTY dimensions — this sends SIGWINCH which makes TUI apps redraw
        safeFit(term, fitAddon, uiZoomRef.current);
        if (term.cols >= MIN_COLS && term.rows >= MIN_ROWS) {
          api.resizePty(existingPtyId, term.cols, term.rows);
        }
      } catch (e) {
        term.writeln(`\x1b[31mFailed to attach to terminal: ${e}\x1b[0m`);
      }
    }

    async function spawnPty() {
      if (ptySpawned) return;
      ptySpawned = true;

      try {
        safeFit(term, fitAddon, uiZoomRef.current);
        // Ensure at least 80x24 — protects against xterm auto-sizing to
        // a tiny container during initial layout settling
        const spawnCols = Math.max(term.cols, 80);
        const spawnRows = Math.max(term.rows, 24);
        const ptyId = await api.spawnPty(cwd, command ?? null, spawnCols, spawnRows, exitOnComplete);

        // Persist ptyId so it survives layout-induced remounts
        onPtySpawned?.(ptyId);

        await connectToPty(ptyId);

        // Send initialInput after a delay to let the command start
        if (initialInput) {
          setTimeout(() => {
            if (ptyIdRef.current) {
              api.writePty(
                ptyIdRef.current,
                Array.from(encoder.encode(initialInput + "\r"))
              );
            }
          }, 1500);
        }

        // Sync dimensions after the async gap — a resize may have occurred
        // during the await (before onResize was registered), leaving the
        // PTY at stale dimensions.
        // Clear renderer cache first to ensure mouse-to-cell mapping stays correct.
        const core = (term as any)._core;
        if (core?._renderService) core._renderService.clear();
        if (safeFit(term, fitAddon, uiZoomRef.current)) {
          // safeFit resized xterm, but onResize already forwarded it.
          // No extra action needed.
        } else {
          // xterm may already be at a different size than what we spawned with.
          const currentCols = term.cols;
          const currentRows = term.rows;
          if (
            currentCols >= MIN_COLS &&
            currentRows >= MIN_ROWS &&
            (currentCols !== spawnCols || currentRows !== spawnRows)
          ) {
            api.resizePty(ptyId, currentCols, currentRows);
          }
        }
      } catch (e) {
        term.writeln(`\x1b[31mFailed to start terminal: ${e}\x1b[0m`);
      }
    }

    const initFn = existingPtyId ? attachExistingPty : spawnPty;

    const el = containerRef.current;

    // xterm fit runs normally during drag (content must render in real-time).
    // The expensive PTY resize IPC is already skipped in term.onResize during drag.
    let wasHidden = el.clientWidth < 100 || el.clientHeight < 50;
    let lastObservedW = 0;
    let lastObservedH = 0;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth < 100 || el.clientHeight < 50) { wasHidden = true; return; }

      const justBecameVisible = wasHidden;
      wasHidden = false;

      // Skip if dimensions haven't actually changed — viewport transforms
      // can trigger ResizeObserver without a real size change, and running
      // safeFit + zoom sync on 6 terminals per frame causes jank.
      const w = el.clientWidth;
      const h = el.clientHeight;
      const zoomChanged = getStoredZoomLevel() !== uiZoomRef.current;
      if (!justBecameVisible && !zoomChanged && w === lastObservedW && h === lastObservedH) return;
      lastObservedW = w;
      lastObservedH = h;

      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        // Sync zoom styles when body zoom changes (triggers ResizeObserver)
        const currentZoom = getStoredZoomLevel();
        if (currentZoom !== uiZoomRef.current) {
          uiZoomRef.current = currentZoom;
          applyZoomStyles(currentZoom);
        }
        if (!ptySpawned) {
          initFn();
        } else {
          safeFit(term, fitAddon, uiZoomRef.current);
          // After being hidden (display:none), xterm's canvas is stale — force repaint
          if (justBecameVisible) term.refresh(0, term.rows - 1);
        }
      });
    });
    observer.observe(el);

    // After split drag ends, send a final PTY resize (skipped during drag)
    const onDragEnd = () => {
      if (el.clientWidth < 100 || el.clientHeight < 50) return;
      if (ptyIdRef.current) {
          api.resizePty(ptyIdRef.current, term.cols, term.rows);
      }
    };
    document.addEventListener("rally:split-resize-end", onDragEnd);

    return () => {
      unmounted = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      // Pause foreground monitoring — this terminal is no longer visible
      if (ptyIdRef.current) {
        api.pausePtyMonitor(ptyIdRef.current).catch(() => {});
      }
      observer.disconnect();
      document.removeEventListener("rally:split-resize-end", onDragEnd);
      linkDisposable.dispose();
      titleDisposable.dispose();
      copyOnSelect.dispose();
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
      termEl.removeEventListener("paste", handlePaste, true);
      // Kill PTY on unmount ONLY if we own it AND the store isn't managing it.
      // When onPtySpawned is provided, the store persists the ptyId and handles
      // cleanup in closePane/closeGroup — so we must not kill here (the component
      // may just be remounting due to layout restructuring).
      if (ptyIdRef.current && ownsPty && !onPtySpawned) {
        clearPtyBuffer(ptyIdRef.current);
        api.killPty(ptyIdRef.current);
      }
      ptyIdRef.current = null;
      unlistenOutputRef.current?.();
      unlistenExitRef.current?.();
      unlistenForegroundRef.current?.();
      if (prDetectTimerRef.current) clearTimeout(prDetectTimerRef.current);
      term.dispose();
    };
    // `existingPtyId` and `cwd` are intentionally excluded:
    // - `existingPtyId` is only for initial spawn/attach decision at mount.
    // - `cwd` changes as the user runs `cd`; remounting on every cwd update
    //   tears down the live terminal and can leave a blank surface.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command, initialInput]);

  return (
    <div
      // The only layer painting the terminal color: a second one would
      // compound a see-through background (two 50% layers read as 75%).
      style={{ ...styles.container, background: 'var(--terminal-bg)', backdropFilter: 'var(--surface-frost)', WebkitBackdropFilter: 'var(--surface-frost)', backgroundImage: 'var(--surface-grain)' }}
      onMouseDown={handleMouseDown}
      onContextMenu={handleContextMenu}
    >
      <div ref={containerRef} style={styles.terminal} />
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    display: "flex",
    flexDirection: "column",
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
  },
  terminal: {
    flex: 1,
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
    justifyContent: "flex-end",
    position: "relative",
    paddingLeft: 6,
    // No paddingRight — let xterm's scrollbar sit flush against the right edge.
    // The scrollbar was appearing inset from the right, leaving empty padding.
  },
};
