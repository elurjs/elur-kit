import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { html } from "@elurjs/core";
import { createWebHandler } from "../src/runtime/handler.js";
import { serveStaticFile } from "../src/runtime/context.js";
import { buildSecurityHeaders } from "../src/runtime/security-headers.js";
import { handleActionRequest } from "../src/action/server.js";
import { defineAction, type ActionContext } from "../src/action/define.js";
import { matchesMiddleware } from "../src/middleware/index.js";
import { matchRoute } from "../src/ssr/match.js";
import { normalizeCachePolicy, shouldCachePublic } from "../src/cache/policy.js";
import { createFsCacheAdapter } from "../src/cache/adapter.js";
import { createStreamingResponse } from "../src/ssr/stream-response.js";
import { buildClientBundle } from "../src/build/vite-build.js";
import { build } from "../src/build/build.js";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `elur-kit-cov-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(tempDirs.map((d) => rm(d, { recursive: true, force: true })));
});

function makeActionReq(headers: Record<string, string>, body = "__elur_js_action_name=go"): Request {
  return new Request("http://localhost/__elur-js/actions", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", ...headers },
    body,
  });
}

describe("CSRF origin verification", () => {
  it("blocks cross-origin POSTs, allows same-origin and allow-listed origins, enforces strictOrigin", async () => {
    const echo = async () => () => ({ ok: true });

    // Cross-origin blocked.
    const cross = await handleActionRequest(
      makeActionReq({ Origin: "https://evil.com" }),
      echo,
    );
    assert.equal(cross.status, 403);

    // Same-origin passes.
    const same = await handleActionRequest(
      makeActionReq({ Origin: "http://localhost" }),
      echo,
    );
    assert.equal(same.status, 200);

    // Allow-listed cross-origin passes.
    const allowed = await handleActionRequest(
      makeActionReq({ Origin: "https://preview.example.com" }),
      echo,
      { allowedOrigins: ["https://preview.example.com"] },
    );
    assert.equal(allowed.status, 200);

    // No Origin/Referer: default lenient (curl/server-to-server), strict rejects.
    const lenient = await handleActionRequest(makeActionReq({}), echo);
    assert.equal(lenient.status, 200);
    const strict = await handleActionRequest(makeActionReq({}), echo, { strictOrigin: true });
    assert.equal(strict.status, 403);

    // Referer fallback is honored when Origin is absent.
    const refererCross = await handleActionRequest(
      makeActionReq({ Referer: "https://evil.com/page" }),
      echo,
    );
    assert.equal(refererCross.status, 403);
  });

  it("enforces bodyLimit via Content-Length on urlencoded bodies", async () => {
    const bigBody = `__elur_js_action_name=go&data=${"x".repeat(2048)}`;
    const res = await handleActionRequest(
      makeActionReq({ Origin: "http://localhost" }, bigBody),
      async () => () => "ok",
      { bodyLimit: 100 },
    );
    assert.equal(res.status, 413);
  });
});

describe("defineAction concurrency modes per client scope", () => {
  function ctxFor(cookie: string, extra?: Partial<ActionContext>): ActionContext {
    return {
      request: new Request("http://localhost/__elur-js/actions", { headers: { Cookie: cookie } }),
      signal: new AbortController().signal,
      params: {},
      locals: {},
      ...extra,
    };
  }

  it("queue mode serializes calls for the same client but not across clients", async () => {
    const order: string[] = [];
    const action = defineAction({ concurrency: "queue" }, async (input: { id: string; delay: number }) => {
      order.push(`start:${input.id}`);
      await new Promise((r) => setTimeout(r, input.delay));
      order.push(`end:${input.id}`);
      return input.id;
    });

    // Same client: a (slow) then b (fast) — b must wait for a.
    await Promise.all([
      action({ id: "a", delay: 40 }, ctxFor("sid=u1")),
      action({ id: "b", delay: 1 }, ctxFor("sid=u1")),
    ]);
    assert.deepEqual(order, ["start:a", "end:a", "start:b", "end:b"]);

    // Different clients run concurrently.
    order.length = 0;
    await Promise.all([
      action({ id: "x", delay: 40 }, ctxFor("sid=u1")),
      action({ id: "y", delay: 1 }, ctxFor("sid=u2")),
    ]);
    assert.deepEqual(order.slice(0, 2), ["start:x", "start:y"], "different clients start immediately");
    assert.equal(order.indexOf("end:y") < order.indexOf("end:x"), true, "fast y finishes before slow x");
  });

  it("latest mode aborts the previous call of the SAME client only", async () => {
    const aborted: string[] = [];
    const action = defineAction({ concurrency: "latest" }, async (input: { id: string }, ctx) => {
      await new Promise((r) => setTimeout(r, 50));
      if (ctx.signal.aborted) aborted.push(input.id);
      return input.id;
    });

    const first = action({ id: "first" }, ctxFor("sid=u1"));
    const second = action({ id: "second" }, ctxFor("sid=u1"));
    await Promise.all([first, second]);
    assert.deepEqual(aborted, ["first"], "same-client latest aborts the earlier call");
  });
});

describe("cache policy normalization & shouldCachePublic", () => {
  it("normalizes raw cache exports and enforces personalization guards", () => {
    assert.deepEqual(normalizeCachePolicy(undefined), { mode: "dynamic", revalidate: 0 });
    assert.deepEqual(normalizeCachePolicy({ mode: "public", revalidate: 30, tags: ["a"] }), { mode: "public", revalidate: 30, tags: ["a"] });
    assert.equal(normalizeCachePolicy({ mode: "bogus" }).mode, "dynamic");

    const clean = new Request("http://localhost/x");
    const authed = new Request("http://localhost/x", { headers: { Authorization: "Bearer t" } });
    const cookied = new Request("http://localhost/x", { headers: { Cookie: "s=1" } });
    const publicPolicy = normalizeCachePolicy({ mode: "public", revalidate: 60 });
    assert.equal(shouldCachePublic(publicPolicy, clean), true);
    assert.equal(shouldCachePublic(publicPolicy, authed), false);
    assert.equal(shouldCachePublic(publicPolicy, cookied), false);
    assert.equal(shouldCachePublic(normalizeCachePolicy({ mode: "private", revalidate: 60 }), clean), false);
    assert.equal(shouldCachePublic(normalizeCachePolicy({ mode: "dynamic", revalidate: 60 }), clean), false);
    assert.equal(shouldCachePublic(normalizeCachePolicy({ mode: "public", revalidate: 0 }), clean), false);
  });

  it("never caches responses for requests with cookies, even with defaultRevalidate", async () => {
    const cacheDir = await makeTempDir("cookie-nocache");
    let renders = 0;
    const handler = createWebHandler(
      { pages: [{ path: "/dash", pagePath: "v:dash", layouts: [], params: [] }], api: [] },
      {},
      {
        staticRoot: cacheDir,
        cacheAdapter: createFsCacheAdapter({ cacheDir }),
        defaultRevalidate: 60,
        importer: async () => ({
          default: () => { renders++; return html`<p>dash</p>`; },
        }),
      },
    );

    await handler(new Request("http://localhost/dash", { headers: { Cookie: "session=abc" } }));
    await handler(new Request("http://localhost/dash", { headers: { Cookie: "session=abc" } }));
    assert.equal(renders, 2, "cookie requests always render live");

    await handler(new Request("http://localhost/dash"));
    await handler(new Request("http://localhost/dash"));
    assert.equal(renders, 3, "clean anonymous requests use the ISR cache");
  });
});

describe("matchRoute optional catch-all & specificity", () => {
  it("optionalCatchAll matches both the bare path and nested paths", () => {
    // Scanner emits `/docs/:slug*` with optionalCatchAll for `[[...slug]]` dirs.
    const routes = [
      { path: "/docs/:slug*", pagePath: "docs", layouts: [], params: ["slug"], optionalCatchAll: true },
    ];
    const bare = matchRoute("/docs", routes);
    assert.ok(bare, "bare /docs matches optional catch-all");
    assert.deepEqual(bare?.params.slug, []);

    const nested = matchRoute("/docs/a/b/c", routes);
    assert.deepEqual(nested?.params.slug, ["a", "b", "c"]);

    const other = matchRoute("/other", routes);
    assert.equal(other, undefined);
  });

  it("static routes beat catch-all routes regardless of declaration order", () => {
    const routes = [
      { path: "/:rest*", pagePath: "catchall", layouts: [], params: ["rest"] },
      { path: "/about", pagePath: "about", layouts: [], params: [] },
    ];
    assert.equal(matchRoute("/about", routes)?.route.pagePath, "about");
    assert.equal(matchRoute("/anything/else", routes)?.route.pagePath, "catchall");
  });

  it("shorter static paths beat deeper dynamic ones at equal specificity", () => {
    const matched = matchRoute("/a/b", [
      { path: "/:x/b", pagePath: "dyn", layouts: [], params: ["x"] },
      { path: "/a/b", pagePath: "static", layouts: [], params: [] },
    ]);
    assert.equal(matched?.route.pagePath, "static");
  });
});

describe("middleware matcher patterns", () => {
  it("matches dynamic params, catch-alls, and exact paths correctly", () => {
    assert.equal(matchesMiddleware("/users/42", { matcher: ["/users/:id"] }), true);
    assert.equal(matchesMiddleware("/users", { matcher: ["/users/:id"] }), false);
    assert.equal(matchesMiddleware("/users/42/posts", { matcher: ["/users/:id"] }), false);
    assert.equal(matchesMiddleware("/users/42/posts", { matcher: ["/users/:id/:rest*"] }), true);
    assert.equal(matchesMiddleware("/users", { matcher: ["/users/:rest*"] }), true, "catch-all matches the bare base");
    assert.equal(matchesMiddleware("/exact", { matcher: ["/exact"] }), true);
    assert.equal(matchesMiddleware("/exact?query=1", { matcher: ["/exact"] }), true, "query string is stripped");
    assert.equal(matchesMiddleware("/anything", {}), true, "no matcher means run everywhere");
  });
});

describe("security headers", () => {
  it("applies HSTS only under HTTPS, replaces both nonce forms, and falls back to X-Frame-Options", () => {
    const http = buildSecurityHeaders({ hsts: true }, false);
    assert.equal(http["Strict-Transport-Security"], undefined);
    const https = buildSecurityHeaders({ hsts: true }, true);
    assert.equal(https["Strict-Transport-Security"], "max-age=15552000; includeSubDomains");

    const bare = buildSecurityHeaders({ contentSecurityPolicy: "script-src nonce" }, false, "xyz");
    assert.equal(bare["Content-Security-Policy"], "script-src 'nonce-xyz'");
    const quoted = buildSecurityHeaders({ contentSecurityPolicy: "script-src 'nonce'" }, false, "xyz");
    assert.equal(quoted["Content-Security-Policy"], "script-src 'nonce-xyz'");
    assert.ok(!quoted["Content-Security-Policy"]!.includes("''"), "no double quoting");

    const noCsp = buildSecurityHeaders({}, false);
    assert.equal(noCsp["X-Frame-Options"], "SAMEORIGIN");
    assert.equal(noCsp["X-Content-Type-Options"], "nosniff");
    assert.equal(buildSecurityHeaders(false, false)["X-Frame-Options"], undefined);
  });

  it("createWebHandler emits a unique CSP nonce per request when the policy references one", async () => {
    const staticRoot = await makeTempDir("nonce-itg");
    const handler = createWebHandler(
      { pages: [{ path: "/", pagePath: "v:p", layouts: [], params: [] }], api: [] },
      {},
      {
        staticRoot,
        securityHeaders: { contentSecurityPolicy: "script-src 'self' 'nonce'" },
        importer: async () => ({ default: () => html`<p>hi</p>` }),
      },
    );
    const r1 = await handler(new Request("http://localhost/"));
    const r2 = await handler(new Request("http://localhost/"));
    const csp1 = r1.headers.get("Content-Security-Policy") ?? "";
    const csp2 = r2.headers.get("Content-Security-Policy") ?? "";
    const n1 = csp1.match(/'nonce-([^']+)'/)?.[1];
    const n2 = csp2.match(/'nonce-([^']+)'/)?.[1];
    assert.ok(n1 && n1.length >= 16, `nonce present in CSP: ${csp1}`);
    assert.notEqual(n1, n2, "nonces must be unique per request");
    assert.equal(r1.headers.get("X-Content-Type-Options"), "nosniff");
  });
});

describe("serveStaticFile conditional & range semantics", () => {
  it("serves immutable caching for hashed names, 304/206/HEAD/416 correctly", async () => {
    const root = await makeTempDir("static-semantics");
    await writeFile(join(root, "entry-client-BvRk9kiK.js"), "const a=1;\n", "utf8");
    await writeFile(join(root, "index.html"), "<html>0123456789</html>\n", "utf8");

    // Hashed asset → immutable; unhashed → must-revalidate.
    const hashed = await serveStaticFile(root, "/entry-client-BvRk9kiK.js");
    assert.equal(hashed?.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    const plain = await serveStaticFile(root, "/index.html");
    assert.equal(plain?.headers.get("Cache-Control"), "public, max-age=0, must-revalidate");

    // ETag → 304.
    const etag = plain!.headers.get("ETag")!;
    assert.ok(etag, "ETag present");
    const conditional = await serveStaticFile(root, "/index.html", new Request("http://x/index.html", {
      headers: { "If-None-Match": etag },
    }));
    assert.equal(conditional?.status, 304);

    // Range → 206 with correct slice.
    const ranged = await serveStaticFile(root, "/index.html", new Request("http://x/index.html", {
      headers: { Range: "bytes=6-9" },
    }));
    assert.equal(ranged?.status, 206);
    assert.equal(await ranged?.text(), "0123");
    assert.equal(ranged?.headers.get("Content-Range")?.startsWith("bytes 6-9/"), true);

    // Unsatisfiable range → 416.
    const bad = await serveStaticFile(root, "/index.html", new Request("http://x/index.html", {
      headers: { Range: "bytes=9999-10000" },
    }));
    assert.equal(bad?.status, 416);

    // HEAD → same headers, empty body.
    const head = await serveStaticFile(root, "/index.html", new Request("http://x/index.html", { method: "HEAD" }));
    assert.equal(head?.status, 200);
    assert.equal(await head?.text(), "");
    assert.equal(head?.headers.get("Content-Length"), plain?.headers.get("Content-Length"));
  });
});

describe("streaming SSR error sanitization", () => {
  it("hides raw error messages in production but keeps them in dev", async () => {
    const makeHandler = (includeErrorDetail: boolean) => () => createStreamingResponse({
      route: { path: "/s", pagePath: "v:p", dataPath: "v:d", loadingPath: "v:l", layouts: [], params: [] },
      params: {},
      searchParams: new URLSearchParams(),
      config: { lang: "en" },
      includeErrorDetail,
      importer: async (id) => {
        if (id === "v:l") return { default: () => html`<p>loading</p>` };
        if (id === "v:d") return { load: () => { throw new Error("secret-db-password </script><script>alert(1)</script>"); } };
        return { default: () => html`<p>done</p>` };
      },
    });

    const prod = await (await makeHandler(false)()).text();
    assert.ok(!prod.includes("secret-db-password"), "production must not leak error messages");

    const dev = await (await makeHandler(true)()).text();
    // In dev the error surfaces in the streamed error chunk — but escaped, so
    // a `</script>` inside the message cannot break out of the script block.
    assert.ok(dev.includes("secret-db-password"), "dev surfaces the error message for debugging");
    assert.ok(!dev.includes("password </script><script>alert(1)</script>"), "raw script-closing sequence must be escaped");
  });
});

describe("serializeData XSS escaping in rendered pages", () => {
  it("escapes </script> and HTML-significant chars inside serialized page data", async () => {
    const staticRoot = await makeTempDir("serialize-xss");
    const evil = "</script><script>alert(1)</script>";
    const handler = createWebHandler(
      { pages: [{ path: "/", pagePath: "v:p", dataPath: "v:d", layouts: [], params: [] }], api: [] },
      {},
      {
        staticRoot,
        importer: async (id) => {
          if (id === "v:d") return { load: () => ({ evil }) };
          return { default: () => html`<p>page</p>` };
        },
      },
    );
    const body = await (await handler(new Request("http://localhost/"))).text();
    assert.ok(!body.includes(evil), "raw evil payload must never appear");
    assert.ok(body.includes("\\u003c/script"), "angle brackets escaped as unicode in serialized JSON");
  });
});

describe("end-to-end SSG build with content-hashed client bundle", () => {
  it("emits HTML referencing the hashed entry URL whose file exists in dist", async () => {
    // The project must live inside the repo so `@elurjs/core` resolves through
    // the workspace node_modules during the SSG render pass.
    const root = join(import.meta.dirname, `.tmp-e2e-build-${Date.now()}`);
    tempDirs.push(root);
    const appDir = join(root, "src/app");
    const islandsDir = join(root, "src/islands");
    const elurDir = join(root, ".elur");
    const outDir = join(root, "dist");
    await mkdir(appDir, { recursive: true });
    await mkdir(islandsDir, { recursive: true });
    await mkdir(elurDir, { recursive: true });

    // An island forces the client entry emission in the document shell.
    await writeFile(
      join(islandsDir, "Counter.ts"),
      `export default function Counter() { return null; }\n`,
      "utf8",
    );
    await writeFile(
      join(appDir, "page.ts"),
      `import { html } from "@elurjs/core";\nexport default function Page() { return html\`<div data-elur-island="Counter" data-props='{}'>x</div>\`; }\n`,
      "utf8",
    );
    await writeFile(
      join(elurDir, "entry-client.ts"),
      `globalThis.__entry = "client-v1";\nimport "./islands.js";\n`,
      "utf8",
    );
    await writeFile(join(elurDir, "islands.js"), `globalThis.__islands = true;\n`, "utf8");
    await writeFile(join(elurDir, "router.ts"), `globalThis.__router = true;\n`, "utf8");

    // 1. Build the client bundle (as `elur-kit build` does before rendering HTML).
    const clientResult = await buildClientBundle({
      root,
      defaultInputs: {
        "entry-client": join(elurDir, "entry-client.ts"),
        router: join(elurDir, "router.ts"),
      },
      appDir,
      islandsDir,
      outDir: join(outDir, "_elur"),
      base: "/_elur/",
      quiet: true,
    });
    assert.match(clientResult.clientEntry ?? "", /^\/_elur\/entry-client-[A-Za-z0-9_-]+\.js$/);

    // 2. Render SSG with the manifest-resolved entries.
    await build({
      appDir,
      islandsDir,
      outDir,
      lang: "en",
      clientEntry: clientResult.clientEntry,
    });

    const indexHtml = await import("node:fs/promises").then((fs) => fs.readFile(join(outDir, "index.html"), "utf8"));
    assert.ok(
      indexHtml.includes(`src="${clientResult.clientEntry}"`) || indexHtml.includes(`href="${clientResult.clientEntry}"`),
      `HTML references the hashed client entry: ${clientResult.clientEntry}`,
    );

    // 3. The referenced file physically exists in dist (HTML never points at missing assets).
    const assetPath = join(outDir, clientResult.clientEntry!.replace(/^\/_elur\//, "_elur/").split("?")[0]);
    await stat(assetPath);

    // 4. serveStaticFile serves it with immutable caching.
    const served = await serveStaticFile(outDir, clientResult.clientEntry!.split("?")[0]);
    assert.equal(served?.status, 200);
    assert.equal(served?.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  });
});

describe("multi Set-Cookie end-to-end through createWebHandler", () => {
  it("forwards the clearActionErrorCookie on HTML responses", async () => {
    const staticRoot = await makeTempDir("cookie-e2e");
    const handler = createWebHandler(
      { pages: [{ path: "/form", pagePath: "v:p", layouts: [], params: [] }], api: [] },
      {},
      {
        staticRoot,
        importer: async () => ({ default: () => html`<p>form</p>` }),
      },
    );
    // The error cookie is relayed and cleared on the next render.
    const { encodeActionErrorCookie } = await import("../src/action/error-store.js");
    const { value: cookieValue } = encodeActionErrorCookie(400, { email: "bad" });
    const res = await handler(new Request("http://localhost/form", {
      headers: { Cookie: `__elur_js_action_error=${cookieValue}` },
    }));
    assert.equal(res.status, 200);
    const setCookies = res.headers.getSetCookie();
    assert.ok(
      setCookies.some((c) => c.startsWith("__elur_js_action_error=") && c.includes("Max-Age=0")),
      `expected clearing Set-Cookie, got: ${JSON.stringify(setCookies)}`,
    );
  });
});
