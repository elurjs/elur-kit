import { mkdir, rm, rename, stat, cp, access, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, dirname, relative } from "node:path";
import { build as viteBuild, type InlineConfig, type PluginOption } from "vite";
import { elurJsInterpolationPlugin, shouldUseLegacyInterpolation, type InterpolationMode } from "../vite/interpolation-plugin.js";
import { importFile } from "../utils/import-module.js";

// --- Programmatic Vite build orchestration ---
//
// Replaces the previous `spawnSync("npx", ["vite", "build", ...])` approach
// with direct use of the Vite JavaScript API. Benefits:
//
//   * No child-process overhead or `npx` resolution latency.
//   * Shared module cache across build phases (faster large builds).
//   * Structured errors instead of exit-code parsing.
//   * Atomic output staging: build into a temp directory, then rename to the
//     final destination so a crashed build never leaves a half-written dist.

export interface ClientBuildOptions {
  /** Project root (absolute). */
  root: string;
  /**
   * Absolute path to the user's Vite client config (e.g.
   * vite.client.config.ts). When omitted, a default config is generated
   * from `defaultInputs` — the generated entry plus, in split builds, the
   * generated router module — so projects get a working bundle with zero
   * client config.
   */
  userConfigPath?: string;
  /**
   * Default bundle inputs (name → absolute entry path) used when no user
   * config is present. With `entry-client` + `router` keys the output is
   * `entry-client.js` + `router.js`.
   */
  defaultInputs?: Record<string, string>;
  /** Absolute path to the app directory (used by the interpolation plugin). */
  appDir: string;
  /** Absolute path to the islands directory (used by the interpolation plugin). */
  islandsDir: string;
  /** Output directory for the client bundle (absolute). */
  outDir: string;
  /** Optional base path. */
  base?: string;
  /** Optional log prefix. */
  logPrefix?: string;
  /** Suppress bundle logs (kit's and Vite's); errors still surface. */
  quiet?: boolean;
  /**
   * How the legacy interpolation transform is handled (default: "auto").
   * With a Elur core that supports partial attribute interpolation natively
   * the transform is not applied; use "legacy" for migrations against older
   * cores and "off" to never transform.
   */
  interpolation?: InterpolationMode;
}

export interface ClientBuildManifest {
  version: 1;
  /** Resolved public URL for the client hydration entry (hashed or `?v=<hash>`). */
  clientEntry?: string;
  /** Resolved public URL for the split router chunk (hashed or `?v=<hash>`). */
  routerEntry?: string;
}

export interface ClientBuildResult {
  /** Output directory (same as `outDir` input). */
  outDir: string;
  /** Number of chunks/assets emitted, if reported by Vite. */
  outputCount: number;
  /** Resolved public URL for the built client entry (cache-busted). */
  clientEntry?: string;
  /** Resolved public URL for the built router chunk (cache-busted), if emitted. */
  routerEntry?: string;
}

const CLIENT_MANIFEST_FILENAME = "client-manifest.json";

function looksHashedFileName(fileName: string): boolean {
  // Heuristic fallback for output patterns we cannot inspect (function-valued
  // `entryFileNames`). Matches Vite-style base64url hashes after `-` or `.`
  // (e.g. `entry-client-EMizGRwJ.js`). Requires a digit, an uppercase letter
  // or `-`/`_` inside the stem so plain lowercase words (`vendor`, `index`)
  // are not mistaken for content hashes.
  const match = /[-.]([A-Za-z0-9_-]{8,})\.m?js$/.exec(fileName);
  if (!match) return false;
  return /[0-9A-Z_-]/.test(match[1]);
}

/**
 * Whether a rollup output filename pattern embeds the content hash.
 * Returns undefined when the pattern is a function or missing (unknown).
 */
function patternHasHashToken(pattern: unknown): boolean | undefined {
  if (typeof pattern === "string") return pattern.includes("[hash");
  return undefined;
}

function resolveOutputPatterns(output: unknown): { entry?: unknown } {
  if (!output || typeof output !== "object") return {};
  if (Array.isArray(output)) return resolveOutputPatterns(output[0]);
  return { entry: (output as Record<string, unknown>).entryFileNames };
}

function toVersionedUrl(
  base: string,
  fileName: string,
  code: string,
  patternHashed?: boolean,
): string {
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  const cleanFile = fileName.replace(/^\/+/, "");
  // Filenames emitted through a `[hash]` pattern are already content-addressed:
  // appending `?v=` would be redundant. The filename heuristic covers cases
  // where the pattern cannot be inspected (function-valued patterns).
  if (patternHashed === true || looksHashedFileName(cleanFile)) {
    return `${normalizedBase}${cleanFile}`;
  }
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 8);
  return `${normalizedBase}${cleanFile}?v=${hash}`;
}

/**
 * Reads `_elur/client-manifest.json` from a build output directory so SSR
 * servers (`preview`, `start`) and deployment adapters serve the exact
 * content-hashed client entry and router URLs emitted by the last build.
 */
export function readClientManifest(outDir: string): ClientBuildManifest | null {
  const manifestPath = join(outDir, "_elur", CLIENT_MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as ClientBuildManifest;
    if (parsed && parsed.version === 1) return parsed;
  } catch {
    // Ignore malformed manifest and fall back to defaults.
  }
  return null;
}

/**
 * Build the client hydration bundle using the Vite JavaScript API.
 *
 * The user's config is loaded programmatically and the elur interpolation
 * plugin is injected so partial attribute interpolations inside islands are
 * transformed before reaching the browser.
 */
export async function buildClientBundle(options: ClientBuildOptions): Promise<ClientBuildResult> {
  const log = options.logPrefix ?? "[client]";
  const quiet = options.quiet ?? false;
  if (!quiet) console.log(`${log} Building hydration bundle...`);

  const userConfig = options.userConfigPath
    ? await loadUserConfig(options.userConfigPath, options.root)
    : defaultClientConfig(options.defaultInputs);
  const pluginOptions: PluginOption = shouldUseLegacyInterpolation(options.interpolation ?? "auto")
    ? elurJsInterpolationPlugin({
      appDir: options.appDir,
      islandsDir: options.islandsDir,
    })
    : [];

  const config: InlineConfig = {
    ...userConfig,
    root: options.root,
    base: options.base ?? userConfig.base ?? "/",
    logLevel: quiet ? "silent" : userConfig.logLevel,
    build: {
      ...(userConfig.build ?? {}),
      outDir: options.outDir,
      emptyOutDir: true,
    },
    plugins: [...(userConfig.plugins ?? []), pluginOptions],
    configFile: false,
  };

  const result = await viteBuild(config);
  const outputs = Array.isArray(result) ? result : [result];
  let outputCount = 0;
  let clientEntry: string | undefined;
  let routerEntry: string | undefined;
  const resolvedBase = options.base ?? userConfig.base ?? "/_elur/";

  // Determine whether entry filenames are already content-hashed by the
  // effective rollup output pattern. A string pattern is authoritative; a
  // missing pattern means Vite's client default (`assets/[name]-[hash].js`,
  // hashed); a function pattern cannot be inspected and falls back to the
  // per-file heuristic inside `toVersionedUrl`.
  const entryPattern = resolveOutputPatterns(
    (config.build?.rollupOptions as Record<string, unknown> | undefined)?.output,
  ).entry;
  const entryPatternHashed = typeof entryPattern === "string" || typeof entryPattern === "function"
    ? patternHasHashToken(entryPattern)
    : true;

  for (const r of outputs) {
    if (!("output" in r) || !Array.isArray(r.output)) continue;
    outputCount += r.output.length;
    for (const item of r.output) {
      if (item.type !== "chunk" || !item.isEntry) continue;
      if (item.name === "entry-client" || item.fileName.startsWith("entry-client")) {
        clientEntry = toVersionedUrl(resolvedBase, item.fileName, item.code, entryPatternHashed);
      } else if (item.name === "router" || item.fileName.startsWith("router")) {
        routerEntry = toVersionedUrl(resolvedBase, item.fileName, item.code, entryPatternHashed);
      }
    }
  }

  const manifest: ClientBuildManifest = { version: 1, clientEntry, routerEntry };
  await mkdir(options.outDir, { recursive: true });
  await writeFile(
    join(options.outDir, CLIENT_MANIFEST_FILENAME),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );

  if (!quiet) console.log(`${log} ✓ ${outputCount} asset(s) emitted → ${relative(options.root, options.outDir)}`);
  return { outDir: options.outDir, outputCount, clientEntry, routerEntry };
}

export async function loadUserConfig(path: string, _root: string): Promise<InlineConfig> {
  const mod = (await importFile(path)) as Record<string, unknown>;
  const raw = mod.default ?? mod;
  const resolved = typeof raw === "function" ? await raw({ command: "build", mode: "production" }) : raw;
  return (resolved && typeof resolved.then === "function" ? await resolved : resolved) ?? {};
}

/**
 * Resolves a user Vite config's `build.rollupOptions.input` to a list of
 * absolute entry paths. Used to detect whether the bundle will emit the
 * generated router module as its own chunk (split build) or not (legacy
 * single-entry bundle — the router stays embedded in the entry).
 */
export async function resolveClientInputs(userConfigPath: string, root: string): Promise<string[]> {
  const config = await loadUserConfig(userConfigPath, root);
  const input = config.build?.rollupOptions?.input;
  if (!input || typeof input === "string") {
    return input ? [resolve(root, input)] : [];
  }
  const list = Array.isArray(input) ? input : Object.values(input);
  return list
    .filter((v): v is string => typeof v === "string")
    .map((v) => resolve(root, v));
}

/**
 * The synthesized client bundle config used when the project does not ship
 * its own `vite.client.config.*`: named inputs with `[name].js` filenames in
 * ES format — the same contract the docs give to hand-written client
 * configs, so `entry-client` → `entry-client.js` and `router` → `router.js`.
 */
function defaultClientConfig(defaultInputs?: Record<string, string>): InlineConfig {
  return {
    build: {
      rollupOptions: {
        input: defaultInputs ?? {},
        output: {
          entryFileNames: "[name]-[hash].js",
          chunkFileNames: "chunks/[name]-[hash].js",
          format: "es",
        },
      },
    },
  };
}

// --- Atomic output staging ---

export interface AtomicStageOptions {
  /** Final destination directory (absolute). */
  outDir: string;
  /** Build into this temp directory first, then rename to `outDir`. */
  tempDir?: string;
  /** Whether to preserve existing content in `outDir` during the swap. */
  keepExisting?: boolean;
}

export interface AtomicStage {
  tempDir: string;
  /** Call after the build succeeds to atomically swap temp → outDir. */
  commit: () => Promise<void>;
  /** Call on failure to clean up the temp directory. */
  rollback: () => Promise<void>;
}

/**
 * Prepare an atomic staging directory for build output.
 *
 * Usage:
 *   const stage = await beginAtomicStage({ outDir });
 *   try {
 *     await buildInto(stage.tempDir);
 *     await stage.commit();
 *   } catch (err) {
 *     await stage.rollback();
 *     throw err;
 *   }
 */
export async function beginAtomicStage(options: AtomicStageOptions): Promise<AtomicStage> {
  const outDir = resolve(options.outDir);
  const tempDir = resolve(options.tempDir ?? join(dirname(outDir), `.${basename(outDir)}.tmp-${process.pid}`));

  // Start from a clean temp directory.
  await rm(tempDir, { recursive: true, force: true });
  await mkdir(tempDir, { recursive: true });

  const commit = async () => {
    // Backup the existing output if requested, then swap.
    const backup = options.keepExisting && existsSync(outDir) ? `${outDir}.bak-${process.pid}` : undefined;
    if (backup) {
      await rm(backup, { recursive: true, force: true });
      await safeRename(outDir, backup);
    }
    try {
      await safeRename(tempDir, outDir);
    } catch (err) {
      // On some platforms, renaming across mount points fails. Fall back to a
      // recursive copy + clean, which is not atomic but still correct.
      if (isCrossDevice(err)) {
        await cp(tempDir, outDir, { recursive: true, force: true });
        await rm(tempDir, { recursive: true, force: true });
      } else {
        if (backup) await safeRename(backup, outDir);
        throw err;
      }
    }
    if (backup) await rm(backup, { recursive: true, force: true });
  };

  const rollback = async () => {
    await rm(tempDir, { recursive: true, force: true });
  };

  return { tempDir, commit, rollback };
}

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? "output";
}

async function safeRename(src: string, dest: string): Promise<void> {
  await rm(dest, { recursive: true, force: true });
  try {
    await rename(src, dest);
  } catch (err) {
    if (isCrossDevice(err)) {
      await cp(src, dest, { recursive: true, force: true });
      await rm(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

function isCrossDevice(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "EXDEV";
}

// --- Public asset copy ---

export interface CopyPublicAssetsOptions {
  /** Absolute path to the public directory. */
  publicDir: string;
  /** Absolute path to the output directory. */
  outDir: string;
}

/**
 * Copy the public directory into the output directory.
 * Returns the number of files copied.
 */
export async function copyPublicAssets(options: CopyPublicAssetsOptions): Promise<number> {
  try {
    await access(options.publicDir);
    const s = await stat(options.publicDir);
    if (!s.isDirectory()) return 0;
  } catch {
    return 0;
  }
  await mkdir(options.outDir, { recursive: true });
  await cp(options.publicDir, options.outDir, { recursive: true, force: true });
  return countFiles(options.outDir);
}

async function countFiles(dir: string): Promise<number> {
  const { readdir } = await import("node:fs/promises");
  let count = 0;
  async function walk(d: string): Promise<void> {
    const entries = await readdir(d, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) await walk(path);
      else count++;
    }
  }
  await walk(dir);
  return count;
}
