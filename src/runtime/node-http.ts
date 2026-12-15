import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";

/** Thrown by {@link readNodeRequestBody} when an incoming Node body exceeds `maxBytes`. */
export class PayloadTooLargeError extends Error {
  readonly status = 413;
  constructor(limit: number) {
    super(`Request body too large (limit: ${limit} bytes)`);
    this.name = "PayloadTooLargeError";
  }
}

/**
 * Reads a Node `IncomingMessage` body as a raw `Buffer` (binary-safe for
 * `multipart/form-data` uploads), enforcing an optional byte limit to prevent
 * memory exhaustion before downstream handlers run.
 */
export function readNodeRequestBody(
  req: IncomingMessage,
  maxBytes?: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const contentLength = req.headers["content-length"];
    if (maxBytes !== undefined && contentLength) {
      const declared = parseInt(Array.isArray(contentLength) ? contentLength[0] : contentLength, 10);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        settled = true;
        req.resume();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks, total));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

// Capture the global AbortController at module load time so it's immune to
// test frameworks that replace or delete globalThis.AbortController.
const GlobalAbortController =
  (globalThis as { AbortController?: typeof AbortController }).AbortController ?? AbortController;

export function incomingMessageToRequest(req: IncomingMessage, body?: BodyInit | Buffer | null): Request {
  const headers = new Headers();
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    headers.append(req.rawHeaders[index], req.rawHeaders[index + 1]);
  }

  const controller = new GlobalAbortController();
  req.once("aborted", () => controller.abort());
  req.once("close", () => {
    if (!req.complete) controller.abort();
  });

  const protocol = (req.socket as typeof req.socket & { encrypted?: boolean }).encrypted ? "https" : "http";
  const init: RequestInit = {
    method: req.method ?? "GET",
    headers,
    signal: controller.signal,
  };
  if (body !== undefined && body !== null && init.method !== "GET" && init.method !== "HEAD") {
    init.body = body as BodyInit;
  }

  return new Request(`${protocol}://${headers.get("host") ?? "localhost"}${req.url ?? "/"}`, init);
}

/**
 * Writes a Web `Response` to a Node `ServerResponse`, streaming the body.
 *
 * Unlike `res.end(Buffer.from(await response.arrayBuffer()))`, this forwards
 * chunks as they are produced — required for streaming SSR responses to reach
 * the client progressively. Buffered (non-stream) bodies behave exactly as
 * before. Honors backpressure (`drain`) and cancels the upstream stream when
 * the client disconnects (`close` before `finish`).
 */
export async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: OutgoingHttpHeaders = {};
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === "set-cookie") continue;
    headers[key] = value;
  }
  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [];
  if (setCookies.length > 0) {
    headers["set-cookie"] = setCookies;
  } else {
    const singleCookie = response.headers.get("set-cookie");
    if (singleCookie) headers["set-cookie"] = singleCookie;
  }
  if (response.body !== null) {
    // Chunk boundaries are decided as the body is read; a Content-Length
    // captured earlier would be wrong for streams. Transfer-Encoding is
    // managed by Node itself (it chunks when no length is set) — forwarding
    // it would duplicate the header (`chunked, chunked`).
    delete headers["content-length"];
    delete headers["transfer-encoding"];
  }
  res.writeHead(response.status, headers);

  const body = response.body;
  if (!body) {
    res.end();
    return;
  }

  const reader = body.getReader();
  let done = false;
  const onClose = () => {
    if (!done) void reader.cancel().catch(() => {});
  };
  res.once("close", onClose);

  try {
    for (;;) {
      const { done: readDone, value } = await reader.read();
      if (readDone) break;
      if (value && value.byteLength > 0 && !res.write(value)) {
        // Socket buffer is full: wait for it to drain before reading more.
        await new Promise<void>((resolveDrain) => res.once("drain", resolveDrain));
      }
    }
    done = true;
    res.end();
  } catch {
    done = true;
    // The client went away or the upstream stream failed: tear the socket
    // down instead of leaving a half-written response hanging.
    res.destroy();
  } finally {
    res.removeListener("close", onClose);
  }
}
