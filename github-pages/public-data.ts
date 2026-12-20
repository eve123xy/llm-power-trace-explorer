import type { Run, Sample } from "../app/lib/types";

export type PublicRun = Run & {
  /** Per-run payload (legacy layout). Bundled catalogs use display_bundle_file_id instead. */
  run_json_file_id?: string;
  /** Shared Drive file holding several runs as {entry: PublicRunDetail}. */
  display_bundle_file_id?: string;
  display_bundle_entry?: string;
  /** Bundle referenced by file name; resolved to an ID by listing the Drive data folder. */
  display_bundle_name?: string;
  /** Optional downloadable artifacts. Compact public records embed this data in run_json_file_id. */
  raw_csv_file_id?: string | null;
  metadata_json_file_id?: string | null;
  /** Optional Google Drive CSV containing the time-binned inference demand series. */
  request_timeline_file_id?: string | null;
};

export type InferenceRequestTimelinePoint = {
  time_relative_s: number | string;
  window_s?: number | string | null;
  requests_arrived?: number | string | null;
  active_requests?: number | string | null;
  mean_prompt_tokens?: number | string | null;
  mean_output_tokens?: number | string | null;
  mean_request_tokens?: number | string | null;
};

export type PublicRunDetail = {
  run: PublicRun;
  samples: Sample[];
  /** Optional request-demand series aligned to the power trace's relative time. */
  inference_timeline?: InferenceRequestTimelinePoint[];
};

type DriveConfiguration = {
  apiKey: string;
  catalogFileId: string;
  folderId: string | null;
};

function driveConfiguration(): DriveConfiguration {
  const apiKey = import.meta.env.VITE_GOOGLE_DRIVE_API_KEY?.trim();
  const catalogFileId = import.meta.env.VITE_GOOGLE_DRIVE_CATALOG_FILE_ID?.trim();
  if (!apiKey || !catalogFileId) {
    throw new Error("This deployment is missing its Google Drive public-data configuration.");
  }
  const folderId = import.meta.env.VITE_GOOGLE_DRIVE_FOLDER_ID?.trim() || null;
  return { apiKey, catalogFileId, folderId };
}

function googleDriveContentUrl(fileId: string) {
  const { apiKey } = driveConfiguration();
  const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
  url.searchParams.set("alt", "media");
  url.searchParams.set("key", apiKey);
  return url.toString();
}

async function loadJson<T>(fileId: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(googleDriveContentUrl(fileId), { signal });
  if (!response.ok) throw new Error(`Google Drive data request failed (${response.status})`);
  return response.json() as Promise<T>;
}

type DriveFile = { id: string; name: string; mimeType: string };

/** Every file under the data folder, subfolders included, so dropped-in folders are picked up. */
async function listFolder(folderId: string, signal?: AbortSignal): Promise<DriveFile[]> {
  const { apiKey } = driveConfiguration();
  const files: DriveFile[] = [];
  let pageToken = "";
  do {
    const url = new URL("https://www.googleapis.com/drive/v3/files");
    url.searchParams.set("q", `'${folderId}' in parents and trashed=false`);
    url.searchParams.set("pageSize", "1000");
    url.searchParams.set("fields", "nextPageToken,files(id,name,mimeType)");
    url.searchParams.set("key", apiKey);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`Google Drive folder listing failed (${response.status})`);
    const page = await response.json() as { files: DriveFile[]; nextPageToken?: string };
    for (const file of page.files) {
      if (file.mimeType === "application/vnd.google-apps.folder") files.push(...await listFolder(file.id, signal));
      else files.push(file);
    }
    pageToken = page.nextPageToken ?? "";
  } while (pageToken);
  return files;
}

/**
 * The run catalog is served with the site (metadata only), so the explorer opens even when Google
 * Drive throttles downloads; the Drive copy is the fallback. Any `catalog-*.json` found in the data
 * folder is merged on top. Extra catalogs name their bundles by file name (display_bundle_name), so
 * new data goes live by dropping files into Drive.
 */
export async function loadMainCatalog(signal?: AbortSignal): Promise<PublicRun[]> {
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}catalog.json`, { signal });
    if (response.ok) return await response.json() as PublicRun[];
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  return loadJson<PublicRun[]>(driveConfiguration().catalogFileId, signal);
}

/** Drive catalogs whose runs are already in the catalog served with the site. */
const MERGED_INTO_SITE_CATALOG = new Set(["catalog-inference.json"]);

/** Runs from `catalog-*.json` files dropped into the Drive folder that the main catalog lacks. */
export async function loadExtraCatalogs(main: PublicRun[], signal?: AbortSignal): Promise<PublicRun[]> {
  const { catalogFileId, folderId } = driveConfiguration();
  if (!folderId) return [];
  const files = await listFolder(folderId, signal);
  const clean = (name: string) => name.replace(//g, "").trim();
  const idByName = new Map(files.map((file) => [clean(file.name), file.id]));
  const extras = files.filter((file) => /^catalog-.+\.json$/i.test(clean(file.name))
    && !MERGED_INTO_SITE_CATALOG.has(clean(file.name)) && file.id !== catalogFileId);
  const seen = new Set(main.map((run) => run.run_id));
  const added: PublicRun[] = [];
  for (const file of extras) {
    const runs = await loadJson<PublicRun[]>(file.id, signal).catch(() => []);
    for (const run of runs) {
      const bundleId = run.display_bundle_file_id ?? (run.display_bundle_name ? idByName.get(run.display_bundle_name) : undefined);
      if (seen.has(run.run_id) || !bundleId) continue;
      seen.add(run.run_id);
      added.push({ ...run, display_bundle_file_id: bundleId });
    }
  }
  return added;
}

const bundleCache = new Map<string, Promise<Record<string, PublicRunDetail>>>();

function loadBundle(fileId: string) {
  let bundle = bundleCache.get(fileId);
  if (!bundle) {
    // Not tied to one caller's AbortSignal: other runs in the same bundle reuse it.
    bundle = loadJson<Record<string, PublicRunDetail>>(fileId);
    bundle.catch(() => bundleCache.delete(fileId));
    bundleCache.set(fileId, bundle);
  }
  return bundle;
}

export async function loadRun(run: PublicRun, signal?: AbortSignal): Promise<PublicRunDetail> {
  if (run.display_bundle_file_id) {
    const bundle = await loadBundle(run.display_bundle_file_id);
    signal?.throwIfAborted();
    const entry = bundle[run.display_bundle_entry ?? run.run_id];
    if (!entry) throw new Error(`Run ${run.run_id} is missing from its data bundle`);
    return { ...entry, run: { ...entry.run, ...run } };
  }
  if (!run.run_json_file_id) throw new Error(`Run ${run.run_id} has no published data file`);
  return loadJson<PublicRunDetail>(run.run_json_file_id, signal);
}

export const publicArtifactUrl = (fileId: string) => googleDriveContentUrl(fileId);
