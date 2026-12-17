import { spawn, spawnSync } from "node:child_process";
import { randomUUID as fileID } from "node:crypto";
import { openSync, unlinkSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as tempPath } from "node:path";

// Recorder diagnostics can contain payload-derived text. Escape terminal controls
// and bound UTF-8 bytes before sending the message to stderr.
export function terminalDiagnostic(value: string, limit = 2048): string {
  let text = "";
  let bytes = 0;
  for (const character of value) {
    const safe = /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(character)
      ? `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}` : character;
    const size = Buffer.byteLength(safe);
    if (bytes + size > limit - 3) return text + "...";
    text += safe;
    bytes += size;
  }
  return text;
}

// Write one event to an unlinked file descriptor so pipes are never used for
// the payload and a killed host leaves no named payload behind.
function prepareEvent(event: object): number {
  const data = Buffer.from(JSON.stringify(event));
  const path = tempPath(tmpdir(), 'atel-' + fileID());
  const fd = openSync(path, 'wx+', 0o600);
  try {
    // Unlink before writing so even a killed host leaves no named payload.
    unlinkSync(path);
    // Positional writes leave the inherited stdin offset at zero.
    for (let offset = 0; offset < data.length;) {
      const n = writeSync(fd, data, offset, data.length - offset, offset);
      if (!n) throw new Error('short write preparing recorder input');
      offset += n;
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// Synchronous acknowledgement matters for detached OMP notifications. Avoid
// spawnSync's piped input: EOF can be lost on macOS (nodejs/node#67280).
export function recordEvent(bin: string, args: string[], event: object) {
  const fd = prepareEvent(event);
  try {
    const result = spawnSync(bin, args, {
      encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
      stdio: [fd, 'ignore', 'pipe'], shell: false,
    });
    if (result.error || result.status !== 0) {
      const error = result.error ? ", error " + (result.error.code || "spawn error") : "";
      const stderr = result.stderr ? "; recorder stderr: " + result.stderr.trim() : "";
      throw new Error(`status ${result.status}, signal ${result.signal}${error}${stderr}`);
    }
  } finally {
    closeSync(fd);
  }
}

// Asynchronous acknowledgement keeps in-process host servers responsive.
export function recordEventAsync(bin: string, args: string[], event: object): Promise<void> {
  return new Promise((resolve, reject) => {
    let fd: number;
    try {
      fd = prepareEvent(event);
    } catch (error) {
      reject(error);
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { stdio: [fd, 'ignore', 'pipe'], shell: false });
    } catch (error) {
      closeSync(fd);
      reject(error);
      return;
    }
    closeSync(fd);
    let stderr = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('status null, signal SIGKILL, timeout'));
    }, 10000);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 1024 * 1024) stderr += chunk.slice(0, 1024 * 1024 - stderr.length);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      const detail = stderr ? "; recorder stderr: " + stderr.trim() : "";
      finish(new Error(`status null, signal null, error ${error.code || "spawn error"}${detail}`));
    });
    child.on("close", (status, signal) => {
      if (status === 0) {
        finish();
        return;
      }
      const detail = stderr ? "; recorder stderr: " + stderr.trim() : "";
      finish(new Error(`status ${status}, signal ${signal}${detail}`));
    });
  });
}
