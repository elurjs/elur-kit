import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import type { Plugin, Connect, ViteDevServer } from "vite";
import { scanRoutes } from "../router/route-scanner.js";
import { scanActions, actionNames, type ActionRegistry } from "../action/scan.js";
import { handleActionRequest, type ActionSecurityOptions } from "../action/server.js";
import { scanIslands } from "../island/scan.js";
import { buildEntrySource } from "../island/generate-entry.js";
import { matchApiRoute, matchRoute } from "../ssr/match.js";
import { renderPage, renderErrorPage } from "../ssr/render.js";
import { setContentRoot, clearContentCache } from "../content/collections.js";
import { loadMiddleware, matchesMiddleware, runMiddleware, type LoadedMiddleware } from "../middleware/index.js";
import { elurJsInterpolationPlugin, shouldUseLegacyInterpolation, type InterpolationMode } from "./interpolation-plugin.js";
import { incomingMessageToRequest, readNodeRequestBody, PayloadTooLargeError, sendWebResponse } from "../runtime/node-http.js";

export interface ElurJsKitViteOptions {
  /** App directory relative to Vite root (default: src/app). */
  appDir?: string;
  /** Islands directory relative to Vite root (default: src/islands). */
  islandsDir?: string;
  /** Content directory relative to Vite root (default: src/content). */
  contentDir?: string;
  /** Where to write the generated client entry (default: .elur/entry-client.ts). */
  generatedEntry?: string;
  /** Public path for the client entry module (default: /_elur/entry-client.js). */
  clientEntry?: string;
  /** HTML lang attribute (default: es). */
  lang?: string;
  /** Import specifier for hydrateIslands in the generated entry. */
  hydrateImport?: string;
  /** Import specifier for startClientRouter in the generated entry. */
  routerImport?: string;
  /**
   * Client router flags baked into the generated dev entry. In dev the entry
   * is never gated (HMR needs it on every page), but `enabled`/`prefetch`
   * are honored so behavior matches production.
   */
  router?: {
    enabled?: boolean;
    prefetch?: boolean;
    morph?: boolean;
    loadingIndicator?: boolean;
  };
  /** CSRF / origin policy applied to the server actions endpoint in dev. */
  actionSecurity?: ActionSecurityOptions;
  /**
   * How the legacy interpolation transform is handled (default: "auto").
   * With a Elur core that supports partial attribute interpolation natively
   * the transform is not applied; use "legacy" for migrations against older
   * cores and "off" to never transform.
   */
  interpolation?: InterpolationMode;
}

/**
 * Official Vite plugin for elur-kit.
 *
 * In dev mode it generates the islands entry and renders every page via SSR.
 * In production builds it can be combined with `elur-kit build` to generate
 * static HTML files.
 */
export function elurJsKit(options: ElurJsKitViteOptions = {}): Plugin[] {
  const appDir = options.appDir ?? "src/app";
  const islandsDir = options.islandsDir ?? "src/islands";
  const contentDir = options.contentDir ?? "src/content";
  const generatedEntry = options.generatedEntry ?? ".elur/entry-client.ts";
  const clientEntry = options.clientEntry ?? "/_elur/entry-client.js";
  const lang = options.lang ?? "es";
  const hydrateImport = options.hydrateImport ?? "@elurjs/kit/island";
  const routerImport = options.routerImport ?? "@elurjs/kit/router";

  let routes: Awaited<ReturnType<typeof scanRoutes>> | null = null;
  let actions: ActionRegistry = {};
  let root: string = ".";
  let middleware: LoadedMiddleware | null = null;

  const mainPlugin: Plugin = {
    name: "elur-kit",
    enforce: "pre",

    async configResolved(config) {
      root = config.root;
      const entryPath = resolve(root, generatedEntry);
      const islands = await scanIslands(resolve(root, islandsDir));
      const source = buildEntrySource(islands, entryPath, hydrateImport, routerImport, options.router);
      await mkdir(dirname(entryPath), { recursive: true });
      await writeFile(entryPath, source, "utf8");

      const appDirPath = resolve(root, appDir);
      routes = await scanRoutes(appDirPath);
      actions = await scanActions(appDirPath);

      // Wire up the content layer root so getCollection/getEntry resolve
      // from the user's src/content directory.
      setContentRoot(resolve(root, contentDir));

      // Load user middleware (src/middleware.ts) if it exists.
      middleware = await loadMiddleware(root);
    },

    configureServer(server) {
      const ssrLoad = createSsrLoader(server, root);
      const resolveAction = createActionResolver(() => actions, () => routes, ssrLoad);

      const appDirPath = resolve(root, appDir);
      const islandsDirPath = resolve(root, islandsDir);
      const contentDirPath = resolve(root, contentDir);
      const middlewarePaths = [
        resolve(root, "src/middleware.ts"),
        resolve(root, "src/middleware.js"),
        resolve(root, "src/middleware.mjs"),
      ];
      setupHmr(server, appDirPath, islandsDirPath, contentDirPath, middlewarePaths, root, generatedEntry, hydrateImport, routerImport, options.router, () => {
        routes = null;
        actions = {};
        clearContentCache();
      }, async () => {
        middleware = await loadMiddleware(root);
      });

      const runDevMiddleware = async (
        request: Request,
        targetPath: string,
      ): Promise<
        | { kind: "response"; response: Response }
        | { kind: "continue"; request: Request; locals?: Record<string, unknown> }
      > => {
        if (!middleware || !matchesMiddleware(targetPath, middleware.config)) {
          return { kind: "continue", request };
        }
        const mwResult = await runMiddleware(middleware, request);
        if (mwResult.kind === "response") {
          return { kind: "response", response: mwResult.response };
        }
        let nextReq = request;
        if (mwResult.headers) {
          const merged = new Headers(request.headers);
          for (const [k, v] of Object.entries(mwResult.headers)) merged.set(k, v);
          nextReq = new Request(request, { headers: merged });
        }
        return { kind: "continue", request: nextReq, locals: mwResult.locals };
      };

      server.middlewares.use(async (req, res, next) => {
        const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
        const urlPath = requestUrl.pathname;

        // Server actions endpoint.
        if (urlPath === "/__elur-js/actions" && req.method === "POST") {
          try {
            const body = await readNodeRequestBody(req, options.actionSecurity?.bodyLimit);
            const request = incomingMessageToRequest(req, body);
            const response = await handleActionRequest(request, resolveAction, {
              ...options.actionSecurity,
              beforeExecute: async ({ page }) => {
                const mw = await runDevMiddleware(request, page ?? "/__elur-js/actions");
                if (mw.kind === "response") return mw.response;
                return { locals: mw.locals };
              },
            });
            await sendWebResponse(res, response);
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Request body too large");
              return;
            }
            console.error("[elur-kit] action error:", err);
            res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(String(err));
          }
          return;
        }

        if (urlPath.startsWith("/_elur/entry-client.js")) {
          const transformed = await server.transformRequest(
            "/.elur/entry-client.ts",
          );
          if (transformed) {
            res.writeHead(200, {
              "Content-Type": "application/javascript; charset=utf-8",
              "Cache-Control": "no-store, must-revalidate",
            });
            res.end(transformed.code);
            return;
          }
        }

        const currentRoutes = routes ?? (routes = await scanRoutes(appDirPath));
        const currentActions = Object.keys(actions).length ? actions : (actions = await scanActions(appDirPath));

        // Render endpoint used by the SPA router and streaming boundaries.
        if (urlPath === "/__elur-js/render") {
          const { renderPageBody, RouteNotFoundError } = await import("../ssr/stream.js");
          try {
            const page = requestUrl.searchParams.get("page") ?? "/";
            const search = requestUrl.searchParams.get("search") ?? "";
            const wantsJson = (req.headers["accept"] ?? "").includes("application/json");
            const rawRequest = incomingMessageToRequest(req);
            const mw = await runDevMiddleware(rawRequest, page);
            if (mw.kind === "response") {
              await sendWebResponse(res, mw.response);
              return;
            }
            const result = await renderPageBody({
              routes: currentRoutes,
              pathname: page,
              searchParams: new URLSearchParams(search),
              config: { lang, clientEntry },
              actions: actionNames(currentActions),
              importer: ssrLoad,
              request: mw.request,
              locals: mw.locals,
            });
            if (result.response) {
              await sendWebResponse(res, result.response);
              return;
            }
            const { body, title, head, clearActionErrorCookie, data, actions: actionsPayload } = result;
            if (wantsJson) {
              const headers: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };
              if (clearActionErrorCookie) headers["X-Elur-Action-Clear-Cookie"] = clearActionErrorCookie;
              res.writeHead(200, headers);
              res.end(JSON.stringify({
                title,
                body,
                head: head ?? null,
                data: data ?? null,
                actions: actionsPayload ?? null,
                clearActionErrorCookie: clearActionErrorCookie ?? null,
              }));
            } else {
              const headers: Record<string, string> = { "Content-Type": "text/html; charset=utf-8" };
              if (clearActionErrorCookie) headers["Set-Cookie"] = clearActionErrorCookie;
              res.writeHead(200, headers);
              res.end(body);
            }
            return;
          } catch (err) {
            if (err instanceof RouteNotFoundError) {
              res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Not Found");
              return;
            }
            console.error("[elur-kit] render endpoint error:", err);
            res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(String(err));
            return;
          }
        }

        // Skip Vite internals immediately.
        if (urlPath.startsWith("/@") || urlPath.startsWith("/node_modules/") || urlPath.startsWith("/__vite")) {
          next();
          return;
        }

        // Match API routes before falling through to static assets so paths
        // with dots in dynamic segments (e.g. /api/v1.0/users/john.doe) work.
        const apiMatch = matchApiRoute(urlPath, currentRoutes.api);
        if (apiMatch) {
          try {
            const body = req.method && req.method !== "GET" && req.method !== "HEAD"
              ? await readNodeRequestBody(req, options.actionSecurity?.bodyLimit)
              : undefined;
            const rawRequest = incomingMessageToRequest(req, body);
            const mw = await runDevMiddleware(rawRequest, urlPath);
            if (mw.kind === "response") {
              await sendWebResponse(res, mw.response);
              return;
            }
            const mod = (await ssrLoad(apiMatch.route.routePath)) as Record<
              string,
              (request: Request, context?: { params: Record<string, string | string[]>; locals?: Record<string, unknown> }) => unknown
            >;
            const handler = mod[req.method ?? "GET"];
            if (typeof handler !== "function") {
              res.writeHead(405, { "Content-Type": "text/plain" });
              res.end(`Method not allowed: ${req.method}`);
              return;
            }
            const response = (await handler(mw.request, { params: apiMatch.params, locals: mw.locals })) as Response;
            await sendWebResponse(res, response);
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Request body too large");
              return;
            }
            console.error("[elur-kit] API route error:", err);
            res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(String(err));
          }
          return;
        }

        // Run middleware before SSR rendering.
        const mw = await runDevMiddleware(incomingMessageToRequest(req), urlPath);
        if (mw.kind === "response") {
          await sendWebResponse(res, mw.response);
          return;
        }

        const handled = await handleSsrRequest(req, res, next, {
          routes: currentRoutes,
          actions: currentActions,
          clientEntry,
          lang,
          ssrLoad,
          request: mw.request,
          middlewareLocals: mw.locals,
        });
        if (!handled) next();
      });
    },
  };

  return shouldUseLegacyInterpolation(options.interpolation ?? "auto")
    ? [mainPlugin, elurJsInterpolationPlugin({ appDir, islandsDir })]
    : [mainPlugin];
}

export { elurJsInterpolationPlugin, type InterpolationPluginOptions } from "./interpolation-plugin.js";
export type { InterpolationMode } from "./interpolation-plugin.js";
export { coreSupportsPartialInterpolation, shouldUseLegacyInterpolation } from "./interpolation-plugin.js";

function setupHmr(
  server: ViteDevServer,
  appDirPath: string,
  islandsDirPath: string,
  contentDirPath: string,
  middlewarePaths: string[],
  root: string,
  generatedEntry: string,
  hydrateImport: string,
  routerImport: string,
  routerOptions: ElurJsKitViteOptions["router"],
  invalidate: () => void,
  reloadMiddleware: () => Promise<void>,
) {
  const isMiddleware = (path: string) => middlewarePaths.includes(path);
  const isRelevant = (path: string) =>
    path.startsWith(appDirPath) || path.startsWith(islandsDirPath) || path.startsWith(contentDirPath) || isMiddleware(path);

  async function regenerateIslandEntry() {
    const islands = await scanIslands(islandsDirPath);
    const entryPath = resolve(root, generatedEntry);
    const source = buildEntrySource(islands, entryPath, hydrateImport, routerImport, routerOptions);
    await mkdir(dirname(entryPath), { recursive: true });
    await writeFile(entryPath, source, "utf8");
    const entryMod = server.moduleGraph.getModuleById(entryPath);
    if (entryMod) server.moduleGraph.invalidateModule(entryMod);
  }

  server.watcher.on("change", async (path) => {
    if (!isRelevant(path)) return;
    if (isMiddleware(path)) {
      await reloadMiddleware();
      console.log("[elur-kit] HMR reloaded middleware:", path);
      return;
    }
    invalidate();
    const mod = server.moduleGraph.getModuleById(path);
    if (mod) server.moduleGraph.invalidateModule(mod);
    if (path.startsWith(islandsDirPath)) {
      await regenerateIslandEntry();
      console.log("[elur-kit] HMR reload islands after change:", path);
    } else if (path.startsWith(contentDirPath) && path.endsWith(".md")) {
      console.log("[elur-kit] HMR content changed:", path);
    } else if (path.includes(".action.ts") || path.includes(".data.ts") || path.includes("page.ts") || path.includes("layout.ts")) {
      console.log("[elur-kit] HMR reload routes/actions after change:", path);
    }
  });

  server.watcher.on("add", async (path) => {
    if (!isRelevant(path)) return;
    if (isMiddleware(path)) {
      await reloadMiddleware();
      return;
    }
    invalidate();
    if (path.startsWith(islandsDirPath)) {
      await regenerateIslandEntry();
    }
    console.log("[elur-kit] HMR new file detected:", path);
  });

  server.watcher.on("unlink", async (path) => {
    if (!isRelevant(path)) return;
    if (isMiddleware(path)) {
      await reloadMiddleware();
      return;
    }
    invalidate();
    const mod = server.moduleGraph.getModuleById(path);
    if (mod) server.moduleGraph.invalidateModule(mod);
    if (path.startsWith(islandsDirPath)) {
      await regenerateIslandEntry();
    }
    console.log("[elur-kit] HMR file removed:", path);
  });
}

function createSsrLoader(server: ViteDevServer, root: string) {
  return (filePath: string) => {
    const rel = relative(root, filePath);
    const url = "/" + rel.split("\\").join("/");
    return server.ssrLoadModule(url);
  };
}

function createActionResolver(
  getActions: () => import("../action/scan.js").ActionRegistry,
  getRoutes: () => Awaited<ReturnType<typeof scanRoutes>> | null,
  ssrLoad: (path: string) => Promise<unknown>,
) {
  return async (name: string, page?: string) => {
    const actions = getActions();
    const routes = getRoutes();
    let pageKey: string | undefined;
    if (page && routes) {
      pageKey = routes.pages.some((route) => route.path === page)
        ? page
        : (matchRoute(page, routes.pages)?.route.path ?? page);
    }
    const pageActions = pageKey ? actions[pageKey] : Object.values(actions).find((p) => p[name]) ?? undefined;
    const actionPath = pageActions ? pageActions[name] : undefined;
    if (!actionPath) return undefined;
    const mod = (await ssrLoad(actionPath)) as Record<string, unknown>;
    const action = mod[name];
    if (typeof action === "function") {
      return action as (...args: unknown[]) => unknown;
    }
    return undefined;
  };
}

interface SsrHandlerOptions {
  routes: Awaited<ReturnType<typeof scanRoutes>> | null;
  actions: ActionRegistry;
  clientEntry: string;
  lang: string;
  ssrLoad: (path: string) => Promise<unknown>;
  request: Request;
  middlewareLocals?: Record<string, unknown>;
}

const STATIC_ASSET_EXT_RE = /\.(?:css|js|mjs|cjs|ts|tsx|jsx|json|map|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|pdf|txt|xml|wasm)$/i;

async function handleSsrRequest(
  req: Connect.IncomingMessage,
  res: import("node:http").ServerResponse,
  _next: Connect.NextFunction,
  options: SsrHandlerOptions,
): Promise<boolean> {
  if (!options.routes) return false;
  const publicActions = actionNames(options.actions);

  let urlPath = req.url ?? "/";
  if (urlPath.includes("?")) urlPath = urlPath.split("?")[0];

  // Let Vite handle its own internals and assets.
  if (urlPath.startsWith("/@") || urlPath.startsWith("/node_modules/") || urlPath.startsWith("/__vite")) {
    return false;
  }

  const config = { lang: options.lang, clientEntry: options.clientEntry };
  const match = matchRoute(urlPath, options.routes.pages);
  if (match) {
    try {
      const result = await renderPage({
        route: match.route,
        params: match.params,
        searchParams: new URLSearchParams(req.url?.split("?")[1] ?? ""),
        config,
        importer: options.ssrLoad,
        actions: publicActions,
        request: options.request,
        locals: options.middlewareLocals,
      });
      if (result.response) {
        await sendWebResponse(res, result.response);
        return true;
      }
      const responseHeaders: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, must-revalidate",
      };
      if (result.clearActionErrorCookie) responseHeaders["Set-Cookie"] = result.clearActionErrorCookie;
      res.writeHead(200, responseHeaders);
      res.end(result.html);
      return true;
    } catch (err) {
      console.error("[elur-kit] SSR render error:", err);
      const errorResult = await renderErrorPage({
        routes: options.routes,
        status: 500,
        error: err,
        config,
        actions: publicActions,
        importer: options.ssrLoad,
      });
      if (errorResult) {
        res.writeHead(errorResult.status, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store, must-revalidate",
        });
        res.end(errorResult.html);
      } else {
        res.writeHead(500, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store, must-revalidate",
        });
        res.end(String(err));
      }
      return true;
    }
  }

  // Only skip unmatched static asset files so Vite can serve them from public/.
  if (STATIC_ASSET_EXT_RE.test(urlPath)) return false;

  const errorResult = await renderErrorPage({
    routes: options.routes,
    status: 404,
    config,
    actions: publicActions,
    importer: options.ssrLoad,
  });
  if (errorResult) {
    res.writeHead(errorResult.status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, must-revalidate",
    });
    res.end(errorResult.html);
    return true;
  }

  return false;
}
