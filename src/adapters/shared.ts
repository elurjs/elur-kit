import { existsSync } from "node:fs";
import { mkdir, readdir, copyFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { scanRoutes } from "../router/route-scanner.js";
import type { AdapterOptions } from "./index.js";
import type { PageRoute } from "../router/route-scanner.js";
import { importFile } from "../utils/import-module.js";
import { readClientManifest } from "../build/vite-build.js";

/**
 * Shared helper: copy a directory recursively.
 */
export async function copyStatic(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  const entries = await readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const src = join(from, entry.name);
    const dest = join(to, entry.name);
    if (entry.isDirectory()) {
      await copyStatic(src, dest);
    } else {
      await copyFile(src, dest);
    }
  }
}

/** Adds every module the SSR runtime may import for a page to the registry. */
function collectPageModules(
  page: PageRoute,
  moduleSet: Set<string>,
): void {
  moduleSet.add(page.pagePath);
  if (page.dataPath) moduleSet.add(page.dataPath);
  if (page.loadingPath) moduleSet.add(page.loadingPath);
  for (const layout of page.layouts) {
    moduleSet.add(layout);
    const layoutDataPath = layout.replace(/layout\.ts$/, "layout.data.ts");
    if (layoutDataPath !== layout && existsSync(layoutDataPath)) {
      moduleSet.add(layoutDataPath);
    }
  }
  if (page.slots) {
    for (const slotMap of Object.values(page.slots)) {
      for (const slotPath of Object.values(slotMap)) {
        moduleSet.add(slotPath);
      }
    }
  }
  if (page.actionPath) {
    moduleSet.add(page.actionPath);
  }
}

/**
 * Build a self-contained SSR entry file for a platform adapter.
 * The generated module exports a default `handler(request: Request): Response`
 * and `createHandler(extraOptions)` powered by `createWebHandler`, embedding
 * the full route table and module registry so the runtime never touches the
 * file system.
 */
export async function buildSsrEntry(
  routes: Awaited<ReturnType<typeof scanRoutes>>,
  options: AdapterOptions,
  entryDir: string,
): Promise<string> {
  // Collect all module paths that the SSR runtime may need to import.
  const moduleSet = new Set<string>();
  for (const page of routes.pages) {
    collectPageModules(page, moduleSet);
  }
  if (routes.error404) collectPageModules(routes.error404, moduleSet);
  if (routes.error500) collectPageModules(routes.error500, moduleSet);
  for (const api of routes.api) {
    moduleSet.add(api.routePath);
  }
  const modules = Array.from(moduleSet);

  const imports = modules
    .map((path, index) => {
      const rel = relativeToPosix(entryDir, path);
      return `import * as m_${index} from ${JSON.stringify(rel)};`;
    })
    .join("\n");

  const renderPageRecord = (page: PageRoute): string => `{
    path: ${JSON.stringify(page.path)},
    pagePath: ${JSON.stringify(page.pagePath)},
    dataPath: ${JSON.stringify(page.dataPath ?? undefined)},
    actionPath: ${JSON.stringify(page.actionPath ?? undefined)},
    loadingPath: ${JSON.stringify(page.loadingPath ?? undefined)},
    layouts: ${JSON.stringify(page.layouts)},
    params: ${JSON.stringify(page.params)},
    optionalCatchAll: ${JSON.stringify(page.optionalCatchAll ?? false)},
    slots: ${JSON.stringify(page.slots ?? undefined)},
  }`;

  const pages = routes.pages.map(renderPageRecord).join(",\n");

  const apiRoutes = routes.api
    .map((api) => `  { path: ${JSON.stringify(api.path)}, routePath: ${JSON.stringify(api.routePath)}, params: ${JSON.stringify(api.params)} },`)
    .join("\n");

  // Build ActionRegistry (`{ [pagePath]: { [actionName]: actionFilePath } }`)
  // matching the exact shape `createWebHandler` expects.
  const actionsRegistry: Record<string, Record<string, string>> = {};
  for (const page of routes.pages) {
    if (!page.actionPath) continue;
    const mod = (await importFile(page.actionPath)) as Record<string, unknown>;
    const pageActions: Record<string, string> = {};
    for (const [name, value] of Object.entries(mod)) {
      if (name === "default") continue;
      if (typeof value === "function") {
        pageActions[name] = page.actionPath;
      }
    }
    if (Object.keys(pageActions).length > 0) {
      actionsRegistry[page.path] = pageActions;
    }
  }

  // Detect optional user middleware (`src/middleware.ts` or `.js` / `.mjs`).
  let middlewareImport = "";
  let middlewareBinding = "undefined";
  for (const candidate of ["src/middleware.ts", "src/middleware.js", "src/middleware.mjs"]) {
    const abs = resolve(options.root, candidate);
    if (existsSync(abs)) {
      middlewareImport = `\nimport * as userMiddleware from ${JSON.stringify(relativeToPosix(entryDir, abs))};`;
      middlewareBinding = `typeof (userMiddleware as { default?: unknown }).default === "function" ? { handler: (userMiddleware as { default: unknown }).default, config: (userMiddleware as { config?: unknown }).config } : undefined`;
      break;
    }
  }

  // Resolve cache-busted client entry & split router chunk from
  // `_elur/client-manifest.json` when available so SSR HTML always matches
  // the hashed assets emitted by `elur-kit build`.
  const resolvedOutDir = resolve(options.root, options.outDir);
  const clientManifest = readClientManifest(resolvedOutDir);
  const resolvedClientEntry = clientManifest?.clientEntry ?? options.clientEntry;
  const routerEnabled = options.router?.enabled !== false;
  const resolvedRouterEntry =
    routerEnabled && options.js !== "legacy"
      ? (clientManifest?.routerEntry ??
        (existsSync(join(resolvedOutDir, "_elur", "router.js")) ? "/_elur/router.js" : undefined))
      : undefined;

  const baseHandlerOptions = {
    lang: options.lang,
    clientEntry: resolvedClientEntry,
    renderEndpoint: true,
    router: { enabled: routerEnabled, entry: resolvedRouterEntry },
    js: options.js === "legacy" ? "legacy" : "modern",
    streaming: options.streaming === true,
    logLevel: options.logLevel,
    redirects: options.redirects,
    rewrites: options.rewrites,
    routeHeaders: options.routeHeaders,
    securityHeaders: options.securityHeaders,
    actionSecurity: options.actionSecurity
      ? {
        allowedOrigins: options.actionSecurity.allowedOrigins,
        strictOrigin: options.actionSecurity.strictOrigin,
        bodyLimit: options.actionSecurity.bodyLimit,
      }
      : undefined,
  };

  return `// AUTO-GENERATED by @elurjs/kit. Do not edit.
import { createWebHandler, type WebHandlerOptions } from "@elurjs/kit/runtime";
${imports}${middlewareImport}

const registry = new Map<string, unknown>([
${modules.map((path, index) => `  [${JSON.stringify(path)}, m_${index}],`).join("\n")}
]);

const routes = {
  pages: [
${pages}
  ],
  api: [
${apiRoutes}
  ],
  error404: ${routes.error404 ? renderPageRecord(routes.error404) : "undefined"},
  error500: ${routes.error500 ? renderPageRecord(routes.error500) : "undefined"},
};

const actions = ${JSON.stringify(actionsRegistry)};
const middleware = ${middlewareBinding};
const baseOptions: WebHandlerOptions = ${JSON.stringify(baseHandlerOptions)};

async function loadModule(path: string) {
  const mod = registry.get(path);
  if (mod) return mod;
  throw new Error(\`Module not found in registry: \${path}\`);
}

export function createHandler(extraOptions: Partial<WebHandlerOptions> = {}) {
  return createWebHandler(routes as never, actions, {
    ...baseOptions,
    middleware: middleware as never,
    importer: loadModule,
    ...extraOptions,
  });
}

const defaultHandler = createHandler();

export default function handler(request: Request): Promise<Response> {
  return defaultHandler(request);
}
`;
}

function relativeToPosix(from: string, to: string): string {
  return relative(from, to).split("\\").join("/");
}

/**
 * Write a generated SSR entry file for an adapter.
 */
export async function writeSsrEntry(
  entryPath: string,
  routes: Awaited<ReturnType<typeof scanRoutes>>,
  options: AdapterOptions,
): Promise<void> {
  await writeFile(
    entryPath,
    await buildSsrEntry(routes, options, dirname(entryPath)),
    "utf8",
  );
}
