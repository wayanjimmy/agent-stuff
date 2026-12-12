import { open } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, SessionManager } from "@earendil-works/pi-coding-agent";

async function readSessionId(sessionFile: string): Promise<string | undefined> {
  try {
    const fileHandle = await open(sessionFile, "r");
    try {
      const { bytesRead, buffer } = await fileHandle.read({
        buffer: Buffer.alloc(4096),
        offset: 0,
        length: 4096,
        position: 0,
      });
      const firstLine = buffer.toString("utf8", 0, bytesRead).split("\n")[0];
      const header = JSON.parse(firstLine) as { id?: unknown };
      return typeof header.id === "string" && header.id ? header.id : undefined;
    } finally {
      await fileHandle.close();
    }
  } catch {
    return undefined;
  }
}

export default function (pi: ExtensionAPI) {
  let previousSessionFile: string | undefined;

  // Capture the previous session file when a new session is created
  // via /new, /resume, or /fork
  pi.on("session_start", async (event) => {
    if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
      previousSessionFile = event.previousSessionFile;
    }
  });

  pi.registerCommand("prev", {
    description: "Insert prompt to read the previous session via xurl",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/prev requires interactive TUI mode", "error");
        return;
      }

      const prompt = await ctx.ui.custom<string>((tui, theme, _kb, done) => {
        const loader = new BorderedLoader(tui, theme, "Finding previous session...");
        let finished = false;
        const finish = (value: string) => {
          if (finished) return;
          finished = true;
          done(value);
        };
        loader.onAbort = () => finish("");

        const findPrompt = async () => {
          let sessionId = previousSessionFile
            ? await readSessionId(previousSessionFile)
            : undefined;

          // Fallback: find most recent session (excluding current)
          if (!sessionId && !loader.signal.aborted) {
            const sessionDir = ctx.sessionManager.getSessionDir() || undefined;
            const sessions = await SessionManager.list(
              ctx.cwd,
              sessionDir,
              undefined,
              loader.signal,
            );
            const currentFile = ctx.sessionManager.getSessionFile();
            const prev = sessions.find((s) => s.path !== currentFile);
            sessionId = prev?.id;
          }

          if (!sessionId || loader.signal.aborted) {
            return "";
          }

          return `Read the conversation at \`xurl pi/${sessionId}\` using xurl and summarize what I was working on`;
        };

        findPrompt()
          .then(finish)
          .catch(() => finish(""));

        return loader;
      });

      if (!prompt) {
        ctx.ui.notify("No previous session found", "error");
        return;
      }

      ctx.ui.setEditorText(prompt);
    },
  });
}
