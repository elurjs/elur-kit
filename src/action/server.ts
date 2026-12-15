import type { ActionRequest } from "./index.js";
import { isActionFailure, isRedirectResponse, publicErrorResponse } from "../errors.js";
import { verifyOrigin, originForbidden, type OriginCheckOptions } from "./origin.js";
import type { ActionContext } from "./define.js";
import { defaultInvalidator } from "../cache/invalidation.js";
import {
  encodeActionErrorCookie,
  setActionErrorCookieHeader,
} from "./error-store.js";

/**
 * Resolves a server action by name and optional page scope.
 */
export type ActionResolver = (
  name: string,
  page?: string,
) => Promise<((...args: unknown[]) => unknown) | undefined>;

/** Options shared by `handleActionRequest` callers for CSRF protection. */
export interface ActionSecurityOptions extends OriginCheckOptions {
  /** Maximum body size in bytes. Defaults to 1MB (1_048_576). */
  bodyLimit?: number;
  /**
   * Optional hook executed after parsing the action name/page and before
   * running the action. Used by `createWebHandler` to run user middleware on
   * the action's target page scope and propagate `locals` into `ActionContext`.
   */
  beforeExecute?: (info: {
    name: string;
    page?: string;
  }) => Promise<Response | { locals?: Record<string, unknown>; params?: Record<string, string | string[]> } | void>;
}

/** Default body size limit: 1MB. */
const DEFAULT_BODY_LIMIT = 1_048_576;

const FORBIDDEN_FORM_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Reads the request body as raw bytes, enforcing a maximum size even under
 * chunked transfer encoding without `Content-Length`.
 */
async function readBodyBytesWithLimit(
  request: Request,
  limit: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; response: Response }> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength && parseInt(contentLength, 10) > limit) {
    return {
      ok: false,
      response: new Response("Request body too large", {
        status: 413,
        headers: { "Content-Type": "text/plain" },
      }),
    };
  }
  const reader = request.body?.getReader();
  if (!reader) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const chunks: Uint8Array[] = [];
  let totalSize = 0;
  try {
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalSize += value.byteLength;
      if (totalSize > limit) {
        try { reader.cancel(); } catch { /* ignore */ }
        return {
          ok: false,
          response: new Response("Request body too large", {
            status: 413,
            headers: { "Content-Type": "text/plain" },
          }),
        };
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const total = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    total.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: total };
}

/**
 * Reads the request body as text, enforcing a maximum size.
 * Returns a 413 response if the body exceeds the limit.
 */
async function readBodyWithLimit(
  request: Request,
  limit: number,
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const bytesResult = await readBodyBytesWithLimit(request, limit);
  if (!bytesResult.ok) return bytesResult;
  return { ok: true, text: new TextDecoder().decode(bytesResult.bytes) };
}

function appendFormValue(target: Record<string, unknown>, key: string, value: unknown): void {
  if (FORBIDDEN_FORM_KEYS.has(key)) return;
  if (!Object.prototype.hasOwnProperty.call(target, key)) {
    target[key] = value;
  } else if (Array.isArray(target[key])) {
    (target[key] as unknown[]).push(value);
  } else {
    target[key] = [target[key], value];
  }
}

function parseFormBody(body: string): Record<string, unknown> {
  const params = new URLSearchParams(body);
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, value] of params) {
    appendFormValue(result, key, value);
  }
  return { ...result };
}

/**
 * Ensures progressive-enhancement redirect targets stay same-origin (preventing
 * open redirects via spoofed `Referer` headers or untrusted return values).
 */
function sanitizeSameOriginRedirect(
  candidate: string | null | undefined,
  requestUrl: string,
  fromActionResult = false,
): string {
  if (!candidate) return "/";
  const trimmed = candidate.trim();
  if (!trimmed) return "/";
  // Block protocol-relative URLs and dangerous schemes.
  if (trimmed.startsWith("//") || /^(?:javascript|data|vbscript):/i.test(trimmed)) {
    return "/";
  }
  if (/^https?:/i.test(trimmed)) {
    try {
      const reqOrigin = new URL(requestUrl).origin;
      const resolved = new URL(trimmed);
      if (resolved.origin !== reqOrigin) return "/";
      return resolved.pathname + resolved.search + resolved.hash;
    } catch {
      return "/";
    }
  }
  if (fromActionResult) return trimmed;
  try {
    const reqOrigin = new URL(requestUrl).origin;
    const resolved = new URL(trimmed, reqOrigin);
    if (resolved.origin !== reqOrigin) return "/";
    return resolved.pathname + resolved.search + resolved.hash;
  } catch {
    return "/";
  }
}

async function parseActionRequest(
  request: Request,
  bodyLimit: number = DEFAULT_BODY_LIMIT,
): Promise<
  | { ok: true; name: string; page?: string; args: unknown[]; wantsJson: boolean }
  | { ok: false; response: Response }
> {
  if (request.method !== "POST") {
    return {
      ok: false,
      response: new Response("Method not allowed", {
        status: 405,
        headers: { "Content-Type": "text/plain" },
      }),
    };
  }

  const contentType = request.headers.get("Content-Type") ?? "";
  const wantsJson = (request.headers.get("Accept") ?? "").includes("application/json");

  let name: string | undefined;
  let page: string | undefined;
  let args: unknown[] = [];

  if (contentType.includes("application/json")) {
    const bodyResult = await readBodyWithLimit(request, bodyLimit);
    if (!bodyResult.ok) return { ok: false, response: bodyResult.response };
    let body: ActionRequest;
    try {
      body = JSON.parse(bodyResult.text) as ActionRequest;
    } catch {
      return {
        ok: false,
        response: new Response("Invalid JSON body", {
          status: 400,
          headers: { "Content-Type": "text/plain" },
        }),
      };
    }
    name = body.name;
    page = body.page;
    args = Array.isArray(body.args) ? body.args : [];
  } else if (
    contentType.includes("application/x-www-form-urlencoded") ||
    contentType.includes("multipart/form-data")
  ) {
    // For multipart, use the native formData() parser after checking
    // Content-Length against the limit. For urlencoded, use our size-capped
    // reader to handle chunked encoding without Content-Length.
    if (contentType.includes("multipart/form-data")) {
      // Enforce bodyLimit on the actual stream bytes (not just Content-Length)
      // so chunked multipart uploads cannot bypass the limit.
      const bytesResult = await readBodyBytesWithLimit(request, bodyLimit);
      if (!bytesResult.ok) return { ok: false, response: bytesResult.response };
      let form: FormData;
      try {
        const boundedRequest = new Request(request.url, {
          method: "POST",
          headers: { "Content-Type": contentType },
          body: bytesResult.bytes as unknown as BodyInit,
        });
        form = await boundedRequest.formData();
      } catch {
        return {
          ok: false,
          response: new Response("Invalid form body", {
            status: 400,
            headers: { "Content-Type": "text/plain" },
          }),
        };
      }
      name = form.get("__elur_js_action_name") as string | null ?? undefined;
      page = form.get("__elur_js_action_page") as string | null ?? undefined;
      const input: Record<string, unknown> = Object.create(null);
      for (const [key, value] of form) {
        if (key === "__elur_js_action_name" || key === "__elur_js_action_page") continue;
        appendFormValue(input, key, value);
      }
      args = [{ ...input }];
    } else {
      const bodyResult = await readBodyWithLimit(request, bodyLimit);
      if (!bodyResult.ok) return { ok: false, response: bodyResult.response };
      const form = parseFormBody(bodyResult.text);
      name = form.__elur_js_action_name as string | undefined;
      page = form.__elur_js_action_page as string | undefined;
      const input: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(form)) {
        if (key === "__elur_js_action_name" || key === "__elur_js_action_page") continue;
        input[key] = value;
      }
      args = [input];
    }
  } else {
    // Try to parse a plain form body as a fallback for progressive enhancement.
    const bodyResult = await readBodyWithLimit(request, bodyLimit);
    if (!bodyResult.ok) return { ok: false, response: bodyResult.response };
    const form = parseFormBody(bodyResult.text);
    name = form.__elur_js_action_name as string | undefined;
    page = form.__elur_js_action_page as string | undefined;
    const input: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(form)) {
      if (key === "__elur_js_action_name" || key === "__elur_js_action_page") continue;
      input[key] = value;
    }
    args = [input];
  }

  if (!name || typeof name !== "string") {
    return {
      ok: false,
      response: new Response("Missing action name", {
        status: 400,
        headers: { "Content-Type": "text/plain" },
      }),
    };
  }

  return { ok: true, name, page, args, wantsJson };
}

/**
 * Handles a POST request to the server action endpoint.
 *
 * Accepts both JSON requests (`{ name, page?, args }`) and HTML form submissions
 * for progressive enhancement. The provided resolver looks up the action
 * implementation, invokes it with the supplied arguments and returns the result
 * as JSON or redirects back to the request origin for form submissions.
 *
 * Origin verification (CSRF protection) runs before parsing the body: any
 * cross-origin POST is rejected with 403 unless its origin is allow-listed via
 * `security.allowedOrigins`.
 *
 * For progressive-enhancement form submissions that fail, the failure payload
 * is relayed back via a short-lived `__elur_js_action_error` cookie (SameSite=Lax,
 * Max-Age=15s) instead of a query param, so errors do not leak into browser
 * history, server logs or third-party Referer headers.
 */
export async function handleActionRequest(
  request: Request,
  resolveAction: ActionResolver,
  security: ActionSecurityOptions = {},
): Promise<Response> {
  // CSRF: verify same-origin (or allow-listed) before doing any work.
  const originError = verifyOrigin(request, security);
  if (originError) return originForbidden(originError);

  const parsed = await parseActionRequest(request, security.bodyLimit ?? DEFAULT_BODY_LIMIT);
  if (!parsed.ok) return parsed.response;

  const { name, page, args, wantsJson } = parsed;

  let actionLocals: Record<string, unknown> = {};
  let actionParams: Record<string, string | string[]> = {};
  if (security.beforeExecute) {
    const hookResult = await security.beforeExecute({ name, page });
    if (hookResult instanceof Response) return hookResult;
    if (hookResult?.locals) actionLocals = hookResult.locals;
    if (hookResult?.params) actionParams = hookResult.params;
  }

  try {
    const action = await resolveAction(name, page);
    if (!action) {
      const message = page ? `Action not found: ${name} (page: ${page})` : `Action not found: ${name}`;
      return new Response(message, {
        status: 404,
        headers: { "Content-Type": "text/plain" },
      });
    }

    // defineAction() functions take (input, ctx) and carry __elurAction
    // metadata; legacy plain actions take (...args).
    const actionMeta = (action as { __elurAction?: { invalidateTags?: readonly string[]; invalidatePaths?: readonly string[] } }).__elurAction;
    let result: unknown;
    if (actionMeta) {
      const ctx: ActionContext = {
        request,
        signal: request.signal,
        idempotencyKey: request.headers.get("Idempotency-Key") ?? undefined,
        params: actionParams,
        locals: actionLocals,
      };
      result = await action(args[0], ctx);
    } else {
      result = await action(...args);
    }

    // Cache invalidation (§9.4): actions defined with defineAction() declare
    // invalidateTags/invalidatePaths metadata; dispatch them to connected
    // cache adapters after a successful run (not on ActionFailure).
    if (!isActionFailure(result) && actionMeta) {
      const tags = actionMeta.invalidateTags ?? [];
      const paths = actionMeta.invalidatePaths ?? [];
      if (tags.length > 0 || paths.length > 0) {
        await defaultInvalidator.emit({ tags, paths, source: name });
      }
    }

    if (isActionFailure(result)) {
      if (wantsJson) {
        return new Response(JSON.stringify({ __elur_js_action_failure: true, status: result.status, data: result.data }), {
          status: result.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      // Progressive enhancement: redirect back with the failure in a cookie.
      const safeLocation = sanitizeSameOriginRedirect(request.headers.get("Referer"), request.url);
      const { value } = encodeActionErrorCookie(result.data, result.status);
      return new Response(null, {
        status: 303,
        headers: {
          Location: safeLocation,
          "Content-Type": "text/plain",
          "Set-Cookie": setActionErrorCookieHeader(value),
        },
      });
    }

    if (isRedirectResponse(result)) {
      if (wantsJson) {
        return new Response(
          JSON.stringify({ __elur_js_action_redirect: true, status: result.status, location: result.location }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(null, {
        status: result.status,
        headers: { Location: result.location, "Content-Type": "text/plain" },
      });
    }

    if (wantsJson) {
      return new Response(JSON.stringify(result ?? null), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // For progressive enhancement (plain form POST), redirect back safely.
    const safeLocation = typeof result === "string"
      ? sanitizeSameOriginRedirect(result, request.url, true)
      : sanitizeSameOriginRedirect(request.headers.get("Referer"), request.url, false);
    return new Response(null, {
      status: 303,
      headers: {
        Location: safeLocation,
        "Content-Type": "text/plain",
      },
    });
  } catch (err) {
    console.error("[elur-kit] Action error:", err);
    return publicErrorResponse(err, { includeDetail: false });
  }
}

export { verifyOrigin, originForbidden, type OriginCheckOptions } from "./origin.js";
export {
  decodeActionErrorCookie,
  clearActionErrorCookieHeader,
  setActionErrorCookieHeader,
  ACTION_ERROR_COOKIE,
} from "./error-store.js";
