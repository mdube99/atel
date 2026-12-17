// atel-adapter=1
import { recordEventAsync, terminalDiagnostic } from "./recorder.ts";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

const attachedProject = ""; // atel-project
const attachedExecutable = "atel"; // atel-executable

type SessionRecord = { id: string; cwd: string };

// OpenCode 2.5 ends a run with session.execution.*; older builds emit session.idle.
const turnEnds: Record<string, string> = {
  "session.idle": "",
  "session.execution.succeeded": "succeeded",
  "session.execution.failed": "failed",
  "session.execution.interrupted": "interrupted",
};

export default {
  id: "atel",
  async setup(context: any) {
    const project = process.env.ATEL_PROJECT || attachedProject;
    const bin = process.env.ATEL_BIN || attachedExecutable;
    if (!isAbsolute(project) || !isAbsolute(bin)) throw new Error("atel: invalid recorder path");
    const launchSession = process.env.ATEL_SESSION_ID || "";
    const captureTools = process.env.ATEL_PI_TOOLS !== "0";
    // Preserve the original metadata-only switch unless explicitly overridden.
    const capturePrompts = process.env.ATEL_PI_PROMPTS === undefined ? captureTools : process.env.ATEL_PI_PROMPTS === "1";
    const captureUsage = process.env.ATEL_PI_USAGE === undefined ? captureTools : process.env.ATEL_PI_USAGE === "1";
    const capture = { toolCapture: captureTools ? "full" : "metadata", capturePrompts, captureUsage };
    const locationDir = context?.location?.directory;
    const fallbackCwd = typeof locationDir === "string" && locationDir ? locationDir : process.cwd();
    const sessions = new Map<string, SessionRecord>();
    const started = new Set<string>();
    const models = new Map<string, { provider: string; model: string }>();
    const toolStarts = new Map<string, number>();
    let queue: Promise<void> = Promise.resolve();
    let closed = false;

    function report(eventType: string, error: unknown) {
      const detail = error instanceof Error ? error.message : "unknown recorder error";
      const type = terminalDiagnostic(String(eventType), 128);
      const message = terminalDiagnostic(`atel: failed to record ${type} (${detail})`);
      try {
        process.stderr.write(message + "\n");
      } catch {}
    }

    function enqueue(session: SessionRecord, sourceID: string, event: Record<string, unknown>) {
      if (!project || closed) return;
      const args = ["--project", project, "ingest", "--harness", "opencode",
        "--session", session.id, "--source-session", sourceID, "--cwd", session.cwd];
      queue = queue.then(async () => {
        try {
          await recordEventAsync(bin, args, event);
        } catch (error) {
          report(String(event.type), error);
        }
      }).catch((error) => report(String(event.type), error));
    }

    function sessionFor(sourceID: unknown, cwd?: unknown): SessionRecord | undefined {
      if (typeof sourceID !== "string" || !sourceID) return undefined;
      let session = sessions.get(sourceID);
      if (!session) {
        session = {
          id: launchSession || randomUUID(),
          cwd: typeof cwd === "string" && cwd ? cwd : fallbackCwd,
        };
        sessions.set(sourceID, session);
      }
      return session;
    }

    function record(sourceID: unknown, event: Record<string, unknown>) {
      if (!project) return;
      try {
        const session = sessionFor(sourceID);
        if (!session) return;
        enqueue(session, sourceID as string, event);
      } catch (error) {
        report(String(event.type), error);
      }
    }

    function onEvent(event: any) {
      if (!event || typeof event.type !== "string") return;
      const data = event.data;
      try {
        if (event.type === "session.created") {
          if (!data || typeof data !== "object") return;
          const sourceID = data.sessionID;
          if (typeof sourceID !== "string" || !sourceID) return;
          const cwd = data.location && typeof data.location.directory === "string" ? data.location.directory : fallbackCwd;
          let session = sessions.get(sourceID);
          if (!session) {
            session = { id: launchSession || randomUUID(), cwd };
            sessions.set(sourceID, session);
          } else if (cwd) {
            session.cwd = cwd;
          }
          if (started.has(sourceID)) return;
          started.add(sourceID);
          const payload: Record<string, unknown> = { type: "session_start", reason: "created" };
          if (typeof data.parentID === "string" && data.parentID) payload.parentSessionID = data.parentID;
          Object.assign(payload, capture);
          enqueue(session, sourceID, payload);
          return;
        }
        if (!data || typeof data !== "object") return;
        if (event.type === "session.step.started") {
          if (typeof data.sessionID !== "string" || typeof data.assistantMessageID !== "string") return;
          const provider = typeof data.model?.providerID === "string" ? data.model.providerID : "";
          const model = typeof data.model?.id === "string" ? data.model.id : "";
          models.set(data.sessionID + "\u0000" + data.assistantMessageID, { provider, model });
          return;
        }
        if (event.type === "session.step.ended") {
          if (!captureUsage) return;
          if (typeof data.sessionID !== "string" || typeof data.assistantMessageID !== "string") return;
          const key = data.sessionID + "\u0000" + data.assistantMessageID;
          const meta = models.get(key);
          models.delete(key);
          let usage: Record<string, unknown> | undefined;
          if (data.tokens && typeof data.tokens === "object") {
            const tokens = data.tokens;
            const input = tokens.input;
            // OpenCode excludes reasoning from output; atel counts it as a subset of output.
            const output = typeof tokens.output === "number" && typeof tokens.reasoning === "number"
              ? tokens.output + tokens.reasoning : tokens.output;
            const cacheRead = tokens.cache?.read;
            const cacheWrite = tokens.cache?.write;
            const reasoning = tokens.reasoning;
            const parts = [input, output, cacheRead, cacheWrite];
            const totalTokens = parts.every(value => typeof value === "number")
              ? (parts as number[]).reduce((sum, value) => sum + value, 0) : undefined;
            usage = { input, output, cacheRead, cacheWrite, reasoning, totalTokens };
            if (typeof data.cost === "number") usage.cost = { total: data.cost };
          }
          record(data.sessionID, {
            type: "message_end",
            message: {
              role: "assistant",
              provider: meta?.provider,
              model: meta?.model,
              stopReason: data.finish === "tool-calls" ? "toolUse" : data.finish,
              timestamp: typeof event.created === "number" ? event.created : Date.now(),
              usage,
            },
          });
          return;
        }
        const turnEnd = turnEnds[event.type];
        if (turnEnd !== undefined) {
          if (typeof data.sessionID !== "string") return;
          record(data.sessionID, turnEnd ? { type: "turn_end", reason: turnEnd } : { type: "turn_end" });
        }
      } catch (error) {
        report(String(event.type), error);
      }
    }

    function onPrompt(input: any) {
      try {
        if (!capturePrompts || !input || typeof input !== "object") return;
        const text = input.prompt?.text;
        if (typeof text !== "string" || text.length === 0) return;
        record(input.sessionID, {
          type: "message_end",
          message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
        });
      } catch (error) {
        report("message_end", error);
      }
    }

    function onToolBefore(input: any) {
      try {
        if (!input || typeof input !== "object") return;
        if (typeof input.sessionID !== "string" || typeof input.id !== "string") return;
        toolStarts.set(input.sessionID + "\u0000" + input.id, Date.now());
        const event: Record<string, unknown> = {
          type: "tool_execution_start",
          toolCallId: input.id,
          toolName: input.tool,
        };
        if (captureTools) event.args = input.input;
        record(input.sessionID, event);
      } catch (error) {
        report("tool_execution_start", error);
      }
    }

    function describeError(error: unknown) {
      if (error instanceof Error) return { name: error.name, message: error.message };
      return error;
    }

    function onToolAfter(input: any) {
      try {
        if (!input || typeof input !== "object") return;
        if (typeof input.sessionID !== "string" || typeof input.id !== "string") return;
        const key = input.sessionID + "\u0000" + input.id;
        const startedAt = toolStarts.get(key);
        toolStarts.delete(key);
        const isError = input.status !== "completed";
        const event: Record<string, unknown> = {
          type: "tool_execution_end",
          toolCallId: input.id,
          toolName: input.tool,
          isError,
          durationMs: startedAt === undefined ? 0 : Math.max(0, Date.now() - startedAt),
        };
        if (captureTools) event.result = isError ? describeError(input.error) : input.result;
        record(input.sessionID, event);
      } catch (error) {
        report("tool_execution_end", error);
      }
    }

    const controller = new AbortController();
    const registrations: Array<{ dispose?: () => unknown }> = [];

    async function register(domain: any, name: string, handler: (input: any) => void) {
      try {
        if (!domain || typeof domain.hook !== "function") return;
        const registration = await domain.hook(name, handler);
        if (registration && typeof registration === "object") registrations.push(registration);
      } catch (error) {
        report("register " + name, error);
      }
    }

    const consume = async () => {
      try {
        if (!context?.event || typeof context.event.subscribe !== "function") return;
        for await (const event of context.event.subscribe({ signal: controller.signal })) {
          onEvent(event);
        }
      } catch (error) {
        if (!controller.signal.aborted) report("subscription", error);
      }
    };

    // Subscribe before awaiting hook registration so early session events are
    // not missed while the server wires the plugin into the session.
    void consume();
    await register(context?.session, "prompt", onPrompt);
    await register(context?.tool, "execute.before", onToolBefore);
    await register(context?.tool, "execute.after", onToolAfter);

    return async () => {
      closed = true;
      controller.abort();
      await Promise.allSettled(registrations.map(registration =>
        Promise.resolve().then(() => typeof registration.dispose === "function" ? registration.dispose() : undefined)));
      await queue;
    };
  },
};
