import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { html } from "@elurjs/core";
import { renderToString as coreRenderToString } from "@elurjs/core/server";
import { createWebHandler } from "../src/runtime/handler.js";
import { htmlResponse, jsonResponse, textResponse } from "../src/runtime/context.js";
import { sendWebResponse } from "../src/runtime/node-http.js";
import { buildSecurityHeaders } from "../src/runtime/security-headers.js";
import { handleActionRequest } from "../src/action/server.js";
import { defineAction, type ActionContext } from "../src/action/define.js";
import { island } from "../src/island/island.js";
import { renderToString } from "../src/render/render-to-string.js";
import { isSSR } from "../src/render/ssr-flag.js";
import { scanRoutes } from "../src/router/route-scanner.js";
import { matchRoute } from "../src/ssr/match.js";
import { renderErrorPage } from "../src/ssr/render.js";
import { createStreamingResponse } from "../src/ssr/stream-response.js";
import { streamBoundary } from "../src/middleware/stream-boundary.js";
import { loadMiddleware } from "../src/middleware/index.js";
import { buildClientBundle, readClientManifest } from "../src/build/vite-build.js";
import { buildSsrEntry } from "../src/adapters/shared.js";
import { createFsCacheAdapter, getWithSWR } from "../src/cache/adapter.js";
import { createRedisCacheAdapter, createCloudflareKVCacheAdapter } from "../src/cache/redis-adapter.js";
import { parseDocument } from "../src/content/frontmatter.js";
import { matchRewrite, matchRouteHeaders } from "../src/router/redirects.js";
import { transformProjectFiles } from "../src/build/transform-source.js";
import { build } from "../src/build/build.js";
import type { ServerResponse } from "node:http";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `elur-kit-imp-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

/** Removes elur SSR hydration comment markers so text assertions see contiguous output. */
function stripSsrMarkers(htmlText: string): string {
  return htmlText.replace(/<!--elur[\s\S]*?-->/g, "");
}

after(async () => {
  await Promise.all(tempDirs.map((d) => rm(d, { recursive: true, force: true })));
});

describe("client entry cache-busting & manifest", () => {
  it("emits content-hashed entry filenames and writes client-manifest.json by default", async () => {
    const root = await makeTempDir("cache-bust-default");
    const entryDir = join(root, ".elur");
    const outDir = join(root, "dist");
    const clientOutDir = join(outDir, "_elur");
    await mkdir(entryDir, { recursive: true });
    await writeFile(join(entryDir, "entry-client.ts"), "globalThis.__elurClientV = 'v1';\n", "utf8");
    await writeFile(join(entryDir, "router.ts"), "globalThis.__elurRouterV = 'r1';\n", "utf8");

    const res1 = await buildClientBundle({
      root,
      defaultInputs: {
        "entry-client": join(entryDir, "entry-client.ts"),
        router: join(entryDir, "router.ts"),
      },
      appDir: join(root, "src/app"),
      islandsDir: join(root, "src/islands"),
      outDir: clientOutDir,
      base: "/_elur/",
      quiet: true,
    });

    assert.ok(res1.clientEntry?.startsWith("/_elur/entry-client-"), `expected hashed entry, got ${res1.clientEntry}`);
    assert.ok(res1.routerEntry?.startsWith("/_elur/router-"), `expected hashed router, got ${res1.routerEntry}`);

    const manifest1 = readClientManifest(outDir);
    assert.equal(manifest1?.clientEntry, res1.clientEntry);
    assert.equal(manifest1?.routerEntry, res1.routerEntry);

    // Redeploy with changed client code produces a brand-new hash URL.
    await writeFile(join(entryDir, "entry-client.ts"), "globalThis.__elurClientV = 'v2-changed';\n", "utf8");
    const res2 = await buildClientBundle({
      root,
      defaultInputs: {
        "entry-client": join(entryDir, "entry-client.ts"),
        router: join(entryDir, "router.ts"),
      },
      appDir: join(root, "src/app"),
      islandsDir: join(root, "src/islands"),
      outDir: clientOutDir,
      base: "/_elur/",
      quiet: true,
    });

    assert.notEqual(res2.clientEntry, res1.clientEntry, "redeploy must bust clientEntry URL");
    assert.equal(readClientManifest(outDir)?.clientEntry, res2.clientEntry);
  });

  it("appends ?v=<hash> for custom configs with static entry filenames and syncs into adapter SSR entry", async () => {
    const root = await makeTempDir("cache-bust-custom");
    const appDir = join(root, "src/app");
    const entryDir = join(root, ".elur");
    const outDir = join(root, "dist");
    const clientOutDir = join(outDir, "_elur");
    await mkdir(appDir, { recursive: true });
    await mkdir(entryDir, { recursive: true });
    await writeFile(join(appDir, "page.ts"), "export default () => 'ok';\n", "utf8");
    await writeFile(join(entryDir, "entry-client.ts"), "export const build = 1;\n", "utf8");
    const customConfig = join(root, "vite.client.config.mjs");
    await writeFile(
      customConfig,
      `export default { build: { rollupOptions: { input: { "entry-client": ${JSON.stringify(join(entryDir, "entry-client.ts"))} }, output: { entryFileNames: "[name].js", format: "es" } } } };\n`,
      "utf8",
    );

    const res = await buildClientBundle({
      root,
      userConfigPath: customConfig,
      appDir,
      islandsDir: join(root, "src/islands"),
      outDir: clientOutDir,
      base: "/_elur/",
      quiet: true,
    });

    assert.match(res.clientEntry ?? "", /^\/_elur\/entry-client\.js\?v=[a-f0-9]{8}$/);
    const routes = await scanRoutes(appDir);
    const ssrSource = await buildSsrEntry(
      routes,
      {
        root,
        appDir: "src/app",
        islandsDir: "src/islands",
        outDir: "dist",
        clientEntry: "/_elur/entry-client.js",
        lang: "en",
      },
      entryDir,
    );
    assert.ok(ssrSource.includes(res.clientEntry!), "adapter SSR entry uses manifest versioned clientEntry");
  });
});

describe("P0 security & correctness regressions", () => {
  it("propagates middleware locals to page loaders and defineAction(), and blocks protected actions", async () => {
    const staticRoot = await makeTempDir("mw-locals");
    let loaderLocals: Record<string, unknown> | undefined;
    let actionLocals: Record<string, unknown> | undefined;

    const handler = createWebHandler(
      {
        pages: [{ path: "/admin", pagePath: "v:admin-page", dataPath: "v:admin-data", layouts: [], params: [] }],
        api: [],
      },
      { "/admin": { save: "v:admin-action" } },
      {
        staticRoot,
        middleware: {
          handler: (req, ctx) => {
            if (!req.headers.get("x-auth")) return new Response("Unauthorized", { status: 401 });
            ctx.next({ locals: { user: "alice" } });
          },
          config: { matcher: ["/admin/:path*"] },
        },
        importer: async (id) => {
          if (id === "v:admin-data") {
            return {
              load: ({ locals }: { locals?: Record<string, unknown> }) => {
                loaderLocals = locals;
                return { user: locals?.user };
              },
            };
          }
          if (id === "v:admin-page") {
            return { default: ({ data }: { data: { user: string } }) => html`<p>${data.user}</p>` };
          }
          if (id === "v:admin-action") {
            return {
              save: defineAction({}, async (_input: unknown, ctx: ActionContext) => {
                actionLocals = ctx.locals;
                return { ok: true, by: ctx.locals.user };
              }),
            };
          }
          throw new Error(`unexpected ${id}`);
        },
      },
    );

    // Unauthenticated action for /admin is blocked by middleware.
    const unauthAction = await handler(new Request("http://localhost/__elur-js/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ name: "save", page: "/admin", args: [{}] }),
    }));
    assert.equal(unauthAction.status, 401);

    // Authenticated action receives middleware locals.
    const authAction = await handler(new Request("http://localhost/__elur-js/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "x-auth": "1" },
      body: JSON.stringify({ name: "save", page: "/admin", args: [{}] }),
    }));
    assert.equal(authAction.status, 200);
    assert.equal(actionLocals?.user, "alice");

    // Authenticated page render receives middleware locals in loader.
    const pageRes = await handler(new Request("http://localhost/admin", { headers: { "x-auth": "1" } }));
    assert.equal(pageRes.status, 200);
    assert.equal(loaderLocals?.user, "alice");
  });

  it("does not silently swallow broken imports in an existing src/middleware.ts", async () => {
    const root = await makeTempDir("broken-mw");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/middleware.ts"), "import './does-not-exist-xyz.js';\nexport default () => {};\n", "utf8");
    await assert.rejects(() => loadMiddleware(root), /Error loading middleware/);
  });

  it("enforces bodyLimit on chunked multipart, blocks open redirects & prototype pollution, and preserves duplicate keys", async () => {
    const boundary = "----ElurTestBoundary";
    const bigPayload = `--${boundary}\r\nContent-Disposition: form-data; name="data"\r\n\r\n${"x".repeat(500)}\r\n--${boundary}--\r\n`;
    const chunkedStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(bigPayload));
        controller.close();
      },
    });
    const bigReq = new Request("http://localhost/__elur-js/actions", {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body: chunkedStream,
      duplex: "half",
    } as RequestInit);
    const tooLarge = await handleActionRequest(bigReq, async () => () => "ok", { bodyLimit: 100 });
    assert.equal(tooLarge.status, 413);

    // Open redirect blocked on external result strings (referer is same-origin
    // so CSRF passes; the Location must still be sanitized).
    const evilReq = new Request("http://localhost/__elur-js/actions", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: "http://localhost/form" },
      body: "__elur_js_action_name=go&__proto__=polluted&constructor=bad&tag=a&tag=b",
    });
    let captured: Record<string, unknown> | undefined;
    const redirRes = await handleActionRequest(evilReq, async () => (input: Record<string, unknown>) => {
      captured = input;
      return "//evil.com/steal";
    });
    assert.equal(redirRes.status, 303);
    assert.equal(redirRes.headers.get("Location"), "/");
    assert.deepEqual(captured?.tag, ["a", "b"]);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, "constructor"), false);

    // Absolute cross-origin string results are also blocked; same-origin absolute
    // URLs are preserved as path+search.
    const makeFormReq = () => new Request("http://localhost/__elur-js/actions", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: "http://localhost/form" },
      body: "__elur_js_action_name=go",
    });
    const crossRes = await handleActionRequest(makeFormReq(), async () => () => "https://evil.com/x");
    assert.equal(crossRes.headers.get("Location"), "/");
    const jsSchemeRes = await handleActionRequest(makeFormReq(), async () => () => "javascript:alert(1)");
    assert.equal(jsSchemeRes.headers.get("Location"), "/");
    const sameOriginRes = await handleActionRequest(makeFormReq(), async () => () => "http://localhost/ok?x=1");
    assert.equal(sameOriginRes.headers.get("Location"), "/ok?x=1");
  });

  it("isolates defineAction() concurrency per client, supports function validators, and deduplicates idempotency keys", async () => {
    let userAAborted = false;
    let releaseA!: () => void;
    const action = defineAction(
      {
        concurrency: "latest",
        input: (raw: unknown) => {
          const obj = raw as { n?: number };
          if (typeof obj?.n !== "number") throw new Error("n must be number");
          return { n: obj.n };
        },
      },
      async (input, ctx) => {
        if (input.n === 1) {
          ctx.signal.addEventListener("abort", () => { userAAborted = true; });
          await new Promise<void>((r) => { releaseA = r; });
        }
        return input.n * 2;
      },
    );

    const makeReqCtx = (cookie: string): ActionContext => ({
      request: new Request("http://localhost/__elur-js/actions", { headers: { Cookie: cookie } }),
      signal: new AbortController().signal,
      params: {},
      locals: {},
    });

    const pA = action({ n: 1 }, makeReqCtx("sid=user-a"));
    // User B calling the same action must NOT abort User A!
    const resB = await action({ n: 2 }, makeReqCtx("sid=user-b"));
    assert.equal(resB, 4);
    assert.equal(userAAborted, false, "User B must not abort User A");
    releaseA();
    assert.equal(await pA, 2);

    // Function validator returns ActionFailure on invalid input.
    const invalid = await action({ n: "nope" as unknown as number }, makeReqCtx("sid=user-a"));
    assert.equal((invalid as { status?: number }).status, 400);

    // Idempotency deduplication.
    let execCount = 0;
    const idem = defineAction({ idempotent: true, concurrency: "parallel" }, async (n: number) => {
      execCount++;
      return n + 10;
    });
    const ctx1 = { ...makeReqCtx("sid=u1"), idempotencyKey: "k-123" };
    assert.equal(await idem(5, ctx1), 15);
    assert.equal(await idem(5, ctx1), 15);
    assert.equal(execCount, 1);
  });

  it("escapes & in island data-props, fixes CSP nonce quoting, and supports full HeadersInit", async () => {
    const tpl = island("Card", ({ text }: { text: string }) => html`<p>${text}</p>`, {
      text: "A & B &quot;quoted&quot; </script>",
    });
    const rendered = await coreRenderToString(tpl);
    const match = rendered.match(/data-props='([^']*)'/);
    assert.ok(match, "data-props attribute present");
    assert.ok(!match[1].includes("&"), "raw ampersands must be escaped as \\u0026");
    assert.deepEqual(JSON.parse(match[1]), { text: "A & B &quot;quoted&quot; </script>" });

    const headers = buildSecurityHeaders({ contentSecurityPolicy: "script-src 'self' 'nonce'" }, false, "abc123");
    assert.equal(headers["Content-Security-Policy"], "script-src 'self' 'nonce-abc123'");

    const h1 = htmlResponse("<p>hi</p>", 200, new Headers({ "X-Custom": "1" }));
    assert.equal(h1.headers.get("X-Custom"), "1");
    const h2 = jsonResponse({ ok: true }, 200, [["X-Tuple", "yes"]]);
    assert.equal(h2.headers.get("X-Tuple"), "yes");
    const h3 = textResponse("ok", 200, new Headers({ "X-Text": "t" }));
    assert.equal(h3.headers.get("X-Text"), "t");
  });

  it("preserves multiple Set-Cookie headers in sendWebResponse", async () => {
    const resHeaders = new Headers();
    resHeaders.append("Set-Cookie", "a=1; Path=/");
    resHeaders.append("Set-Cookie", "b=2; Path=/");
    const webRes = new Response("ok", { status: 200, headers: resHeaders });

    let writtenHeaders: Record<string, unknown> = {};
    const mockRes = {
      writeHead(_status: number, hdrs: Record<string, unknown>) { writtenHeaders = hdrs; },
      write() { return true; },
      end() {},
      once() {},
      removeListener() {},
      destroy() {},
    } as unknown as ServerResponse;

    await sendWebResponse(mockRes, webRes);
    assert.deepEqual(writtenHeaders["set-cookie"], ["a=1; Path=/", "b=2; Path=/"]);
  });

  it("keeps isSSR() isolated across concurrent async renders and deduplicates route-group layouts", async () => {
    const results = await Promise.all([
      renderToString(async () => {
        await new Promise((r) => setTimeout(r, 10));
        return html`<span>${String(isSSR())}</span>`;
      }),
      renderToString(async () => {
        await new Promise((r) => setTimeout(r, 25));
        return html`<span>${String(isSSR())}</span>`;
      }),
    ]);
    assert.ok(results[0].includes("true"));
    assert.ok(results[1].includes("true"));
    assert.equal(isSSR(), false);

    // Route group layout should appear only once.
    const appDir = await makeTempDir("route-group");
    await mkdir(join(appDir, "(marketing)/docs/[[...slug]]"), { recursive: true });
    await writeFile(join(appDir, "(marketing)/layout.ts"), "export default ({ children }: any) => children;\n", "utf8");
    await writeFile(join(appDir, "(marketing)/docs/[[...slug]]/page.ts"), "export default () => 'docs';\n", "utf8");
    const scanned = await scanRoutes(appDir);
    assert.equal(scanned.pages.length, 1);
    assert.equal(scanned.pages[0].layouts.length, 1, "group layout must not be duplicated");
    assert.equal(scanned.pages[0].optionalCatchAll, true, "optionalCatchAll must propagate through route groups");
  });

  it("compensates relative imports correctly when delta >= 2 in transform-source", async () => {
    const root = await makeTempDir("transform-delta");
    const appDir = join(root, "app");
    // outDir depth 3 minus base depth 1 ("app" is the mirror base) → delta = 2.
    const outDir = join(root, ".elur/deep/transformed");
    await mkdir(appDir, { recursive: true });
    await writeFile(join(appDir, "page.ts"), 'import { x } from "../shared.js";\nexport default () => x;\n', "utf8");
    await transformProjectFiles({ root, appDir: "app", outDir, interpolation: "off" });
    const { readFile } = await import("node:fs/promises");
    const transformed = await readFile(join(outDir, "page.ts"), "utf8");
    assert.ok(transformed.includes('"../../../shared.js"'), `expected ../../../shared.js, got: ${transformed}`);
    assert.ok(!transformed.includes("...."), "must never produce ..../");
  });

  it("escapes </script> and blocks javascript: redirects in createStreamingResponse, and renders streamBoundary via ELUR_RENDER_PROTOCOL", async () => {
    const res = await createStreamingResponse({
      route: { path: "/s", pagePath: "v:p", dataPath: "v:d", loadingPath: "v:l", layouts: [], params: [] },
      params: {},
      searchParams: new URLSearchParams(),
      config: { lang: "en" },
      importer: async (id) => {
        if (id === "v:l") return { default: () => html`<p>loading</p>` };
        if (id === "v:d") return { load: () => { throw new Response(null, { status: 302, headers: { Location: "javascript:alert(1)" } }); } };
        return { default: () => html`<p>done</p>` };
      },
    });
    const body = await res.text();
    assert.ok(!body.includes("javascript:alert(1)"), "javascript: redirect must be blocked");

    // streamBoundary works with DOM-free core renderToString via ELUR_RENDER_PROTOCOL.
    const sb = streamBoundary({
      fallback: html`<span>wait</span>`,
      promise: Promise.resolve("ready"),
      children: (v) => html`<span>${v}</span>`,
    });
    const sbHtml = await coreRenderToString(sb);
    assert.ok(sbHtml.includes("data-elur-boundary="));
    assert.ok(sbHtml.includes("wait"));
  });
});

describe("Phase 4 cache, frontmatter, redirects, routing, error props & SSG regressions", () => {
  it("separates ISR cache keys by query string and deduplicates SWR revalidation", async () => {
    const cacheDir = await makeTempDir("isr-q");
    const adapter = createFsCacheAdapter({ cacheDir });
    let renders = 0;
    const handler = createWebHandler(
      { pages: [{ path: "/search", pagePath: "v:search", layouts: [], params: [] }], api: [] },
      {},
      {
        staticRoot: cacheDir,
        cacheAdapter: adapter,
        defaultRevalidate: 60,
        importer: async () => ({
          default: ({ searchParams }: { searchParams: URLSearchParams }) => {
            renders++;
            return html`<p>q=${searchParams.get("q") ?? ""}</p>`;
          },
        }),
      },
    );

    const r1 = stripSsrMarkers(await (await handler(new Request("http://localhost/search?q=a"))).text());
    const r2 = stripSsrMarkers(await (await handler(new Request("http://localhost/search?q=b"))).text());
    const r3 = stripSsrMarkers(await (await handler(new Request("http://localhost/search?q=a"))).text());
    assert.ok(r1.includes("q=a"));
    assert.ok(r2.includes("q=b"));
    assert.ok(r3.includes("q=a"));
    assert.equal(renders, 2, "q=a cached, q=b rendered separately");

    // Single-flight SWR in getWithSWR.
    await adapter.set("k", { html: "old", generatedAt: Date.now() - 5000, revalidate: 1 }, { revalidate: 1 });
    let bgCalls = 0;
    const reval = async () => {
      bgCalls++;
      await new Promise((r) => setTimeout(r, 30));
      return { html: "new", generatedAt: Date.now(), revalidate: 1 };
    };
    await Promise.all([getWithSWR(adapter, "k", reval), getWithSWR(adapter, "k", reval), getWithSWR(adapter, "k", reval)]);
    assert.equal(bgCalls, 1, "concurrent stale reads trigger only one background revalidation");

    // Concurrent tag index writes do not lose tags.
    await Promise.all([
      adapter.set("p1", { html: "1", generatedAt: Date.now(), revalidate: 60 }, { revalidate: 60, tags: ["t1"] }),
      adapter.set("p2", { html: "2", generatedAt: Date.now(), revalidate: 60 }, { revalidate: 60, tags: ["t2"] }),
      adapter.set("p3", { html: "3", generatedAt: Date.now(), revalidate: 60 }, { revalidate: 60, tags: ["t3"] }),
    ]);
    await adapter.invalidateTags(["t1", "t2", "t3"]);
    assert.equal(await adapter.get("p1"), null);
    assert.equal(await adapter.get("p2"), null);
    assert.equal(await adapter.get("p3"), null);
  });

  it("retains Redis and Cloudflare KV entries past revalidate for SWR and clamps KV TTL >= 60", async () => {
    let redisPx = 0;
    const redis = createRedisCacheAdapter({
      client: {
        get: async () => null,
        set: async (_k, _v, opts) => { redisPx = opts?.PX ?? 0; },
        del: async () => 0,
        keys: async () => [],
      },
      staleRetentionSeconds: 300,
    });
    await redis.set("a", { html: "x", generatedAt: Date.now(), revalidate: 10 }, { revalidate: 10 });
    assert.equal(redisPx, 310_000);

    let kvTtl = 0;
    const kv = createCloudflareKVCacheAdapter({
      namespace: {
        get: async () => null,
        put: async (_k, _v, opts) => { kvTtl = opts?.expirationTtl ?? 0; },
        delete: async () => {},
        list: async () => ({ keys: [] }),
      },
      staleRetentionSeconds: 10,
    });
    await kv.set("a", { html: "x", generatedAt: Date.now(), revalidate: 5 }, { revalidate: 5 });
    assert.equal(kvTtl, 60, "Cloudflare KV TTL clamped to >= 60s");
  });

  it("fixes frontmatter CRLF, quoted commas, single-pass unescaping, and __proto__ guard", () => {
    const doc = parseDocument(
      '---  \r\ntitle: "Hello \\\\n World"\r\ntags: ["a, b", "c"]\r\n__proto__: polluted\r\n---  \r\nBody text',
    );
    assert.equal(doc.data.title, "Hello \\n World");
    assert.deepEqual(doc.data.tags, ["a, b", "c"]);
    assert.equal(Object.prototype.hasOwnProperty.call(doc.data, "__proto__"), false);
    assert.equal(doc.body, "Body text");
  });

  it("merges all matching route headers, interpolates * in rewrites, ranks /posts/new > /:a/:b/:c/:d, passes error to 500.page, and rejects .. in SSG", async () => {
    const merged = matchRouteHeaders("/admin/users", [
      { path: "/*", headers: { "X-Global": "1", "X-Override": "a" } },
      { path: "/admin/*", headers: { "X-Admin": "1", "X-Override": "b" } },
    ]);
    assert.deepEqual(merged, { "X-Global": "1", "X-Admin": "1", "X-Override": "b" });

    assert.equal(
      matchRewrite("/api/legacy/users/42", [{ from: "/api/legacy/*", to: "/api/v2/*" }]),
      "/api/v2/users/42",
    );

    const matched = matchRoute("/posts/new", [
      { path: "/:a/:b/:c/:d", pagePath: "dyn4", layouts: [], params: ["a", "b", "c", "d"] },
      { path: "/:a/:b", pagePath: "dyn2", layouts: [], params: ["a", "b"] },
      { path: "/posts/new", pagePath: "static", layouts: [], params: [] },
    ]);
    assert.equal(matched?.route.pagePath, "static");

    const errRes = await renderErrorPage({
      routes: {
        pages: [],
        api: [],
        error500: { path: "/500", pagePath: "v:500", layouts: [], params: [] },
      },
      status: 500,
      error: new Error("db-down"),
      config: { lang: "en" },
      importer: async () => ({
        default: ({ error }: { error?: Error }) => html`<p>err:${error?.message ?? "none"}</p>`,
      }),
    });
    assert.ok(errRes && stripSsrMarkers(errRes.html).includes("err:db-down"), `got: ${errRes?.html}`);

    // SSG rejects `..` traversal from generateStaticParams.
    const root = await makeTempDir("ssg-traversal");
    const appDir = join(root, "src/app");
    const outDir = join(root, "dist");
    await mkdir(join(appDir, "[slug]"), { recursive: true });
    await writeFile(
      join(appDir, "[slug]/page.ts"),
      `export function generateStaticParams() { return [{ slug: "../../escape" }]; }\nexport default () => "bad";\n`,
      "utf8",
    );
    await assert.rejects(() => build({ appDir, outDir }), /Unsafe static route path/);
  });
});
