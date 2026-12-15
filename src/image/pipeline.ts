// --- Image pipeline: legacy build-time variant generation (deprecated) ---
//
// DEPRECATED: this module is a thin compatibility wrapper over the hardened
// ImageService pipeline (`processImageBatch` in `./service.js`). New code
// should use `processImageBatch` / `createImageService` directly, which expose
// the manifest, strict mode, concurrency control and content hashing.
//
// The wrapper preserves the historical public API (`processImages`,
// `isSharpAvailable`) while delegating all work to the hardened service, so
// legacy consumers automatically gain:
//   - path containment (`../` traversal rejected)
//   - atomic variant writes (temp + rename)
//   - SHA-256 content hashes
//   - bounded sharp concurrency (no memory spikes on large batches)

import type { ImageFormat } from "./index.js";
import { processImageBatch } from "./service.js";

export interface PipelineOptions {
  /** Absolute path to the public directory (source images live here). */
  publicDir: string;
  /** Absolute path to the output directory (variants are written here). */
  outDir: string;
  /** Formats to generate. Defaults to ["webp", "avif"]. */
  formats?: ImageFormat[];
  /** Quality (1-100). Defaults to 80. */
  quality?: number;
}

export interface ProcessedImage {
  /** Original source path (e.g. "/images/hero.jpg"). */
  src: string;
  /** Generated variant paths relative to outDir. */
  variants: { path: string; width: number; format: ImageFormat }[];
}

/**
 * Processes a batch of images: for each image, generates variants at the
 * specified widths and formats using sharp. Returns the list of generated
 * files.
 *
 * If sharp is not installed, returns an empty array and logs a warning once.
 *
 * @deprecated Use `processImageBatch` from `@elurjs/kit/image` (or the
 * `createImageService` API) instead — this wrapper only remains for
 * backwards compatibility and will be removed in the next major version.
 */
export async function processImages(
  images: { src: string; widths: number[]; formats: ImageFormat[] }[],
  options: PipelineOptions,
): Promise<ProcessedImage[]> {
  const result = await processImageBatch(images, {
    publicDir: options.publicDir,
    outDir: options.outDir,
    formats: options.formats,
    quality: options.quality,
  });

  if (!result.optimized) {
    console.warn(
      "[elur-kit] Image optimization requires `sharp`. Install it with:\n" +
      "  npm install sharp\n" +
      "  # or\n" +
      "  bun add sharp\n" +
      "Skipping image processing — using original files.",
    );
    return [];
  }

  const processed: ProcessedImage[] = [];
  for (const entry of Object.values(result.manifest.entries)) {
    if (entry.variants.length === 0) continue;
    processed.push({
      src: entry.src,
      variants: entry.variants.map((variant) => ({
        path: variant.url.replace(/^\//, ""),
        width: variant.width,
        format: variant.format,
      })),
    });
  }
  return processed;
}

/**
 * Checks whether sharp is available without actually loading it.
 */
export async function isSharpAvailable(): Promise<boolean> {
  try {
    // @ts-ignore — `sharp` is an optional peer dependency.
    const mod = await import("sharp");
    return typeof mod.default === "function";
  } catch {
    return false;
  }
}
