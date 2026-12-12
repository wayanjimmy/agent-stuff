import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  discoverAndLoadExtensions,
  initTheme,
  SessionManager,
  type Extension,
  type ExtensionCommandContext,
  type ExtensionUIContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

let extensions: Extension[];
beforeAll(async () => {
  initTheme();
  const empty = await mkdtemp(join(tmpdir(), "jimbopi-compat-"));
  try {
    const loaded = await discoverAndLoadExtensions([resolve("pi-extensions")], empty, empty);
    expect(loaded.errors).toEqual([]);
    extensions = loaded.extensions;
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function extension(name: string) {
  return extensions.find((e) => basename(e.path) === `${name}.ts`)!;
}

function mockUiCustom(): ExtensionUIContext["custom"] {
  const tui = { requestRender: vi.fn() } as unknown as TUI;
  const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
  return (async (factory) => {
    let component: { dispose?: () => void } | undefined;
    try {
      return await new Promise((resolvePromise) => {
        const created = factory(tui, theme, {} as never, (value) => resolvePromise(value));
        if (created && typeof (created as Promise<unknown>).then === "function") {
          void Promise.resolve(created).then((c) => {
            component = c;
          });
        } else {
          component = created as { dispose?: () => void };
        }
      });
    } finally {
      component?.dispose?.();
    }
  }) as ExtensionUIContext["custom"];
}

describe("real Pi API compatibility", () => {
  it("loads all three extensions through Pi's loader", () => {
    expect(extensions).toHaveLength(3);
    expect(extensions.map((e) => basename(e.path)).sort()).toEqual([
      "prev-session.ts",
      "titlebar-spinner.ts",
      "whimsical.ts",
    ]);
  });

  it.each(["rpc", "print", "json"])("/prev explicitly rejects %s mode", async (mode) => {
    const notify = vi.fn();
    const custom = vi.fn();
    await extension("prev-session")
      .commands.get("prev")!
      .handler("", {
        mode,
        ui: { notify, custom },
      } as unknown as ExtensionCommandContext);
    expect(custom).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("/prev requires interactive TUI mode", "error");
  });

  it("/prev resolves previous session via custom sessionDir fallback and previousSessionFile", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "jimbopi-prev-"));
    try {
      const cwd = join(tempRoot, "project");
      const sessionDir = join(tempRoot, "sessions");

      const first = SessionManager.create(cwd, sessionDir);
      first.appendMessage({
        role: "user",
        content: [{ type: "text", text: "hello" }],
        timestamp: Date.now(),
      });
      const firstId = first.getSessionId();
      const firstFile = first.getSessionFile()!;

      const second = SessionManager.create(cwd, sessionDir);
      second.appendMessage({
        role: "user",
        content: [{ type: "text", text: "second" }],
        timestamp: Date.now(),
      });

      const { default: prevSession } = await import("../pi-extensions/prev-session");
      const handlers = new Map<string, Function>();
      let prevHandler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
      prevSession({
        on: (name: string, fn: Function) => handlers.set(name, fn),
        registerCommand: (name: string, opts: { handler: typeof prevHandler }) => {
          if (name === "prev") prevHandler = opts.handler;
        },
      } as never);

      const setEditorText = vi.fn();
      const notify = vi.fn();
      const ctx = {
        mode: "tui",
        cwd,
        sessionManager: second,
        ui: { notify, custom: mockUiCustom(), setEditorText },
      } as unknown as ExtensionCommandContext;

      // Fallback when session_start was startup (no previousSessionFile)
      await prevHandler!("", ctx);
      expect(notify).not.toHaveBeenCalled();
      expect(setEditorText).toHaveBeenLastCalledWith(
        `Read the conversation at \`xurl pi/${firstId}\` using xurl and summarize what I was working on`,
      );

      // Direct lookup from session_start previousSessionFile
      await handlers.get("session_start")!({ reason: "new", previousSessionFile: firstFile }, ctx);
      await prevHandler!("", ctx);
      expect(setEditorText).toHaveBeenLastCalledWith(
        `Read the conversation at \`xurl pi/${firstId}\` using xurl and summarize what I was working on`,
      );

      // Falls back cleanly if previousSessionFile was never flushed to disk
      await handlers.get("session_start")!(
        { reason: "new", previousSessionFile: join(sessionDir, "missing.jsonl") },
        ctx,
      );
      await prevHandler!("", ctx);
      expect(setEditorText).toHaveBeenLastCalledWith(
        `Read the conversation at \`xurl pi/${firstId}\` using xurl and summarize what I was working on`,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("sets whimsical working messages in TUI and resets on agent_settled", async () => {
    const e = extension("whimsical");
    expect(e.handlers.has("turn_start")).toBe(true);
    expect(e.handlers.has("agent_settled")).toBe(true);
    expect(e.handlers.has("turn_end")).toBe(false);

    const { default: whimsical } = await import("../pi-extensions/whimsical");
    const handlers = new Map<string, Function>();
    whimsical({
      on: (name: string, fn: Function) => handlers.set(name, fn),
    } as never);

    const setWorkingMessage = vi.fn();
    handlers.get("turn_start")!({}, { mode: "rpc", ui: { setWorkingMessage } });
    handlers.get("agent_settled")!({}, { mode: "rpc", ui: { setWorkingMessage } });
    expect(setWorkingMessage).not.toHaveBeenCalled();

    handlers.get("turn_start")!({}, { mode: "tui", ui: { setWorkingMessage } });
    expect(setWorkingMessage).toHaveBeenCalledWith(expect.any(String));
    handlers.get("agent_settled")!({}, { mode: "tui", ui: { setWorkingMessage } });
    expect(setWorkingMessage).toHaveBeenLastCalledWith();
  });

  it("keeps the title spinner running until settled and cleans up on shutdown", async () => {
    vi.useFakeTimers();
    const e = extension("titlebar-spinner");
    // Session name access needs a bound runtime; use the actual factory with a narrow API harness.
    const { default: spinner } = await import("../pi-extensions/titlebar-spinner");
    const handlers = new Map<string, Function>();
    spinner({
      on: (name: string, fn: Function) => handlers.set(name, fn),
      getSessionName: () => "audit",
    } as never);
    const setTitle = vi.fn();
    const ctx = { mode: "tui", cwd: "/tmp/project", ui: { setTitle } };
    expect(e.handlers.has("agent_end")).toBe(false);
    handlers.get("agent_start")!({}, ctx);
    handlers.get("agent_start")!({}, ctx);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(160);
    expect(setTitle).toHaveBeenLastCalledWith(expect.stringContaining("π - audit - project"));
    handlers.get("agent_settled")!({}, ctx);
    expect(vi.getTimerCount()).toBe(0);
    expect(setTitle).toHaveBeenLastCalledWith("π - audit - project");
    handlers.get("agent_start")!({}, ctx);
    handlers.get("session_shutdown")!({}, ctx);
    handlers.get("session_shutdown")!({}, ctx);
    expect(vi.getTimerCount()).toBe(0);
    handlers.get("agent_start")!({}, { ...ctx, mode: "rpc" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
