import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { z } from "zod";
import {
  appVersionSchema,
  appsMetadataSchema,
  upstreamsMetadataSchema,
  type AppsMetadata,
  type UpstreamsMetadata,
} from "../src/schema.js";

export interface GitHubReleaseAsset {
  name: string;
  size: number;
  digest?: string | null;
  browser_download_url: string;
  content_type?: string;
}

export interface GitHubRelease {
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  created_at: string;
  assets: GitHubReleaseAsset[];
}

export interface DirectDownload {
  pageURL: string;
  downloadURL: string;
  fileName: string;
  version: string;
  build?: string | undefined;
  modifiedAt: string;
  size: number;
  description: string;
}

export interface SyncUpdate {
  repository: string;
  appId: string;
  version: string;
  reason: string;
  file: string;
  key: string;
}

export interface SyncManifest {
  checkedAt: string;
  updates: SyncUpdate[];
}

type Upstream = UpstreamsMetadata["upstreams"][number];
type VersionEntry = AppsMetadata["apps"][number]["versions"][number];

interface CliOptions {
  trackersPath: string;
  outputDir: string;
  manifestOutput: string;
  dryRun: boolean;
  local: boolean;
  publicBaseUrl?: string | undefined;
  githubOutput?: string | undefined;
}

export function versionFromTag(tagName: string): string {
  return tagName.trim().replace(/^v/iu, "");
}

export function selectIpaAsset(
  release: GitHubRelease,
): GitHubReleaseAsset | undefined {
  const ipaAssets = release.assets.filter((asset) =>
    asset.name.toLowerCase().endsWith(".ipa"),
  );
  return (
    ipaAssets.find((asset) => /unsigned/iu.test(asset.name)) ?? ipaAssets[0]
  );
}

export function sha256FromDigest(
  digest: string | null | undefined,
): string | undefined {
  return digest?.match(/^sha256:([a-f0-9]{64})$/iu)?.[1]?.toLowerCase();
}

export function releaseDescription(release: GitHubRelease): string {
  const description = (release.body ?? "").trim().replaceAll("\r\n", "\n");
  const fallback = release.name?.trim() || `Release ${release.tag_name}`;
  return (description || fallback).slice(0, 50_000);
}

export function parseDirectDownloadPage(
  html: string,
  pageURL: string,
  urlPattern: string,
  fileNamePattern: string,
): Omit<DirectDownload, "description" | "modifiedAt" | "size"> {
  const downloadURL = html.match(new RegExp(urlPattern, "iu"))?.[0];
  if (!downloadURL) {
    throw new Error(`${pageURL}: direct IPA URL was not found`);
  }

  let fileName: string;
  try {
    fileName = decodeURIComponent(
      new URL(downloadURL).pathname.split("/").at(-1) ?? "",
    );
  } catch {
    throw new Error(`${pageURL}: invalid direct IPA URL: ${downloadURL}`);
  }
  if (!new RegExp(fileNamePattern, "iu").test(fileName)) {
    throw new Error(`${pageURL}: unexpected IPA filename '${fileName}'`);
  }

  const version = fileName.match(/twoyi_([0-9.]+)_[0-9]+\.ipa$/iu)?.[1];
  if (!version) {
    throw new Error(`${pageURL}: cannot extract version from '${fileName}'`);
  }
  const build = fileName.match(/twoyi_[0-9.]+_([0-9]+)\.ipa$/iu)?.[1];
  if (!build) {
    throw new Error(`${pageURL}: cannot extract build from '${fileName}'`);
  }
  const parsedURL = new URL(downloadURL);
  if (parsedURL.protocol !== "https:") {
    throw new Error(`${pageURL}: direct IPA URL must use HTTPS`);
  }

  return {
    pageURL,
    downloadURL: `http://${parsedURL.host}${parsedURL.pathname}`,
    fileName,
    version,
    build,
  };
}

export function parseDirectDownloadHead(
  headers: Headers,
  url: string,
): Pick<DirectDownload, "modifiedAt" | "size"> {
  const contentLength = headers.get("content-length");
  const size = contentLength ? Number(contentLength) : Number.NaN;
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`${url}: HEAD response has no valid Content-Length`);
  }

  const lastModified =
    headers.get("last-modified") ?? headers.get("date");
  if (!lastModified || Number.isNaN(Date.parse(lastModified))) {
    throw new Error(`${url}: HEAD response has no valid Last-Modified`);
  }

  return {
    size,
    modifiedAt: new Date(lastModified).toISOString(),
  };
}

export function normalizeR2PublicBaseUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("R2 public base URL is required");
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("R2 public base URL must be an absolute URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("R2 public base URL must use HTTPS");
  }
  if (url.search || url.hash) {
    throw new Error(
      "R2 public base URL must not include query parameters or a fragment",
    );
  }

  return url.toString().replace(/\/+$/u, "");
}

export function upsertAppVersion(
  metadata: AppsMetadata,
  appId: string,
  versionEntry: VersionEntry,
): AppsMetadata {
  if (!metadata.apps.some((app) => app.id === appId)) {
    throw new Error(`App '${appId}' does not exist in data/apps.json`);
  }

  return appsMetadataSchema.parse({
    apps: metadata.apps.map((app) => {
      if (app.id !== appId) {
        return app;
      }

      const existingIndex = app.versions.findIndex(
        (version) => version.version === versionEntry.version,
      );
      const versions =
        existingIndex < 0
          ? [versionEntry, ...app.versions]
          : app.versions.map((version, index) =>
              index === existingIndex ? versionEntry : version,
            );

      return { ...app, versions };
    }),
  });
}

export function upsertTrackedVersion(
  metadata: AppsMetadata,
  upstream: Upstream,
  versionEntry: VersionEntry,
): AppsMetadata {
  if (metadata.apps.some((app) => app.id === upstream.appId)) {
    return upsertAppVersion(metadata, upstream.appId, versionEntry);
  }
  if (!upstream.createApp) {
    throw new Error(
      `App '${upstream.appId}' does not exist and upstream '${upstream.repository}' has no createApp defaults`,
    );
  }

  return appsMetadataSchema.parse({
    apps: [
      ...metadata.apps,
      {
        id: upstream.appId,
        ...upstream.createApp,
        versions: [versionEntry],
      },
    ],
  });
}

function parseCli(): CliOptions {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      trackers: { type: "string", default: "data/upstreams.json" },
      "output-dir": { type: "string", default: ".release-sync" },
      "manifest-output": {
        type: "string",
        default: ".release-sync/manifest.json",
      },
      "dry-run": { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      "public-base-url": { type: "string" },
      "github-output": { type: "string" },
    },
  });

  return {
    trackersPath: values.trackers,
    outputDir: values["output-dir"],
    manifestOutput: values["manifest-output"],
    dryRun: values["dry-run"],
    local: values.local,
    publicBaseUrl: values["public-base-url"],
    githubOutput: values["github-output"],
  };
}

async function fetchJson<T>(url: string): Promise<T> {
  const headers = new Headers({
    Accept: "application/vnd.github+json",
    "User-Agent": "SignAll-App-Source-Release-Sync",
    "X-GitHub-Api-Version": "2022-11-28",
  });
  if (process.env.GITHUB_TOKEN) {
    headers.set("Authorization", `Bearer ${process.env.GITHUB_TOKEN}`);
  }

  const response = await fetch(url, {
    headers,
    redirect: "follow",
    signal: AbortSignal.timeout(5 * 60_000),
  });
  if (!response.ok) {
    throw new Error(
      `Upstream request returned HTTP ${response.status} for ${url}: ${await response.text()}`,
    );
  }
  return (await response.json()) as T;
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: {
      Accept: "text/html",
      "User-Agent": "SignAll-App-Source-Direct-Sync",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Upstream page returned HTTP ${response.status}: ${url}`);
  }
  return await response.text();
}

async function fetchDirectDownloadHead(
  url: string,
): Promise<Pick<DirectDownload, "modifiedAt" | "size">> {
  const response = await fetch(url, {
    method: "HEAD",
    headers: { "User-Agent": "SignAll-App-Source-Direct-Sync" },
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Direct IPA HEAD returned HTTP ${response.status}: ${url}`);
  }

  return {
    ...parseDirectDownloadHead(response.headers, url),
  };
}

function safeFileName(name: string): string {
  return name
    .replace(/[^A-Za-z0-9._+-]/gu, "-")
    .replace(/-+/gu, "-");
}

export async function downloadReleaseAsset(
  asset: GitHubReleaseAsset,
  outputPath: string,
): Promise<string> {
  const headers = new Headers({
    Accept: "application/octet-stream",
    "User-Agent": "SignAll-App-Source-Release-Sync",
  });
  if (process.env.GITHUB_TOKEN) {
    headers.set("Authorization", `Bearer ${process.env.GITHUB_TOKEN}`);
  }

  const response = await fetch(asset.browser_download_url, {
    headers,
    redirect: "follow",
    signal: AbortSignal.timeout(5 * 60_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(
      `IPA download returned HTTP ${response.status}: ${asset.browser_download_url}`,
    );
  }

  const partialPath = `${outputPath}.part`;
  const hash = createHash("sha256");
  const hashingStream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      Readable.fromWeb(response.body as never),
      hashingStream,
      createWriteStream(partialPath),
    );
    await rename(partialPath, outputPath);
  } catch (error) {
    await rm(partialPath, { force: true });
    throw error;
  }

  return hash.digest("hex");
}

async function writeOutputs(
  options: CliOptions,
  manifest: SyncManifest,
): Promise<void> {
  await mkdir(dirname(resolve(options.manifestOutput)), { recursive: true });
  await writeFile(
    resolve(options.manifestOutput),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  if (!options.githubOutput) {
    return;
  }

  const versions = manifest.updates
    .map((update) => update.version)
    .filter((version, index, all) => all.indexOf(version) === index)
    .join(",");
  const lines = [
    `updated=${manifest.updates.length > 0}`,
    `manifest=${resolve(options.manifestOutput)}`,
    `versions=${versions}`,
  ];
  await appendFile(options.githubOutput, `${lines.join("\n")}\n`, "utf8");
}

async function syncRelease(
  options: CliOptions,
  metadata: AppsMetadata,
  upstream: Upstream,
): Promise<SyncUpdate | undefined> {
  if (upstream.telegramChannel) {
    return syncTelegramRelease(options, metadata, upstream, upstream.telegramChannel);
  }
  if (upstream.directDownload) {
    return syncDirectDownload(options, metadata, upstream);
  }

  const release = await fetchJson<GitHubRelease>(
    `https://api.github.com/repos/${upstream.repository}/releases/latest`,
  );
  if (release.draft || release.prerelease) {
    throw new Error(
      `${upstream.repository}: latest release is a draft or prerelease`,
    );
  }

  const version = versionFromTag(release.tag_name);
  const asset = selectIpaAsset(release);
  if (!asset) {
    console.warn(
      `${upstream.repository}: skipping release ${release.tag_name} because it has no IPA asset`,
    );
    return undefined;
  }
  const app = metadata.apps.find((candidate) => candidate.id === upstream.appId);
  const existingVersion = app?.versions.find(
    (candidate) => candidate.version === version,
  );
  const remoteDigest = sha256FromDigest(asset.digest);
  if (
    existingVersion &&
    existingVersion.file.size === asset.size &&
    (!remoteDigest || existingVersion.file.sha256 === remoteDigest) &&
    (!options.publicBaseUrl ||
      (await existingR2ObjectExists(
        options.publicBaseUrl,
        existingVersion.file.key,
      )))
  ) {
    console.log(
      `${upstream.repository}: version ${version} is already up to date`,
    );
    return undefined;
  }

  if (options.dryRun) {
    console.log(
      `${upstream.repository}: dry run found ${version}, ${asset.size} bytes, ${asset.browser_download_url}`,
    );
    return undefined;
  }

  const fileName = safeFileName(asset.name);
  const key = `apps/${upstream.appId}/${version}/${fileName}`;
  const outputDir = resolve(options.outputDir);
  await mkdir(outputDir, { recursive: true });
  const outputPath = join(outputDir, `${upstream.appId}-${basename(fileName)}`);
  const sha256 = await downloadReleaseAsset(asset, outputPath);
  const downloadedSize = (await stat(outputPath)).size;

  if (downloadedSize !== asset.size) {
    throw new Error(
      `${upstream.repository}: downloaded IPA size mismatch, expected ${asset.size}, got ${downloadedSize}`,
    );
  }
  if (remoteDigest && remoteDigest !== sha256) {
    throw new Error(
      `${upstream.repository}: downloaded IPA digest mismatch, GitHub says ${remoteDigest}, downloaded ${sha256}`,
    );
  }

  const versionEntry = appVersionSchema.parse({
    version,
    versionDate: release.published_at ?? release.created_at,
    versionDescription: releaseDescription(release),
    file: {
      key,
      size: downloadedSize,
      sha256,
    },
  });
  const existingApp = metadata.apps.some(
    (candidate) => candidate.id === upstream.appId,
  );
  const nextMetadata = upsertTrackedVersion(
    metadata,
    upstream,
    versionEntry,
  );
  metadata.apps.splice(0, metadata.apps.length, ...nextMetadata.apps);

  const reason = !existingApp
    ? "new app"
    : existingVersion
      ? "release asset changed"
      : "new release";
  console.log(
    `${upstream.repository}: prepared ${version}, ${sha256}, R2 key ${key}`,
  );
  return {
    repository: upstream.repository,
    appId: upstream.appId,
    version,
    reason,
    file: outputPath,
    key,
  };
}

async function syncDirectDownload(
  options: CliOptions,
  metadata: AppsMetadata,
  upstream: Upstream,
): Promise<SyncUpdate | undefined> {
  const config = upstream.directDownload;
  if (!config) {
    throw new Error(`${upstream.repository}: direct download config missing`);
  }

  const html = await fetchText(config.pageURL);
  const parsed = parseDirectDownloadPage(
    html,
    config.pageURL,
    config.urlPattern,
    config.fileNamePattern,
  );
  const head = await fetchDirectDownloadHead(parsed.downloadURL);
  const app = metadata.apps.find((candidate) => candidate.id === upstream.appId);
  const existingVersion = app?.versions.find(
    (candidate) => candidate.version === parsed.version,
  );
  const expectsUpload = !(
    existingVersion &&
    existingVersion.file.size === head.size &&
    existingVersion.file.key.endsWith(`/${parsed.fileName}`) &&
    (!options.publicBaseUrl ||
      (await existingR2ObjectExists(
        options.publicBaseUrl,
        existingVersion.file.key,
      )))
  );
  if (!expectsUpload) {
    console.log(
      `${upstream.repository}: version ${parsed.version} is already up to date`,
    );
    return undefined;
  }

  const key = `apps/${upstream.appId}/${parsed.version}/${safeFileName(parsed.fileName)}`;
  const outputDir = resolve(options.outputDir);
  await mkdir(outputDir, { recursive: true });
  const outputPath = join(
    outputDir,
    `${upstream.appId}-${basename(safeFileName(parsed.fileName))}`,
  );
  if (options.dryRun) {
    console.log(
      `${upstream.repository}: dry run found ${parsed.version}${parsed.build ? ` (${parsed.build})` : ""}, ${head.size} bytes, modified ${head.modifiedAt}, ${parsed.downloadURL}`,
    );
    return undefined;
  }
  const sha256 = await downloadReleaseAsset(
    {
      name: parsed.fileName,
      size: head.size,
      browser_download_url: parsed.downloadURL,
    },
    outputPath,
  );
  const downloadedSize = (await stat(outputPath)).size;
  if (downloadedSize !== head.size) {
    throw new Error(
      `${upstream.repository}: downloaded IPA size mismatch, expected ${head.size}, got ${downloadedSize}`,
    );
  }

  const versionEntry = appVersionSchema.parse({
    version: parsed.version,
    versionDate: head.modifiedAt,
    versionDescription:
      "A full Android system inside one app. No jailbreak, no JIT.",
    file: {
      key,
      size: downloadedSize,
      sha256,
    },
  });
  const existingApp = metadata.apps.some(
    (candidate) => candidate.id === upstream.appId,
  );
  const nextMetadata = upsertTrackedVersion(metadata, upstream, versionEntry);
  metadata.apps.splice(0, metadata.apps.length, ...nextMetadata.apps);

  const reason = !existingApp
    ? "new app"
    : existingVersion
      ? "direct download changed"
      : "new direct download";
  console.log(
    `${upstream.repository}: prepared ${parsed.version}${parsed.build ? ` (${parsed.build})` : ""}, ${sha256}, R2 key ${key}`,
  );
  return {
    repository: upstream.repository,
    appId: upstream.appId,
    version: parsed.version,
    reason,
    file: outputPath,
    key,
  };
}

const telegramAttachmentSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().regex(/^YinYue-[0-9]+(?:\.[0-9]+)+\+[0-9]+-ios-arm64-unsigned\.ipa$/u),
  version: z.string().regex(/^[0-9]+(?:\.[0-9]+)+$/u),
  build: z.string().regex(/^[0-9]+$/u),
  date: z.string().datetime({ offset: true }),
  description: z.string().trim().min(1).max(50_000),
  size: z.number().int().positive(),
});

async function syncTelegramRelease(
  options: CliOptions,
  metadata: AppsMetadata,
  upstream: Upstream,
  channel: string,
): Promise<SyncUpdate | undefined> {
  const credentials = ["TELEGRAM_API_ID", "TELEGRAM_API_HASH", "TELEGRAM_SESSION"];
  const missing = credentials.filter((name) => !process.env[name]?.trim());
  if (missing.length === credentials.length) {
    console.log(`${upstream.repository}: skipped; Telegram credentials are not configured`);
    return undefined;
  }
  if (missing.length > 0) {
    throw new Error(`${upstream.repository}: missing ${missing.join(", ")}`);
  }

  const python = process.env.TELEGRAM_PYTHON || "python3";
  const script = fileURLToPath(new URL("./telegram-release.py", import.meta.url));
  const run = promisify(execFile);
  const { stdout } = await run(python, [script, channel], { timeout: 225_000 });
  const attachment = telegramAttachmentSchema.parse(JSON.parse(stdout));
  const fileName = safeFileName(attachment.name);
  const key = `apps/${upstream.appId}/${attachment.version}/${fileName}`;
  const app = metadata.apps.find((item) => item.id === upstream.appId);
  const current = app?.versions.find((item) => item.version === attachment.version);
  if (
    current?.file.key === key &&
    current.file.size === attachment.size &&
    (!options.publicBaseUrl || await existingR2ObjectExists(options.publicBaseUrl, key))
  ) {
    console.log(`${upstream.repository}: version ${attachment.version} is already up to date`);
    return undefined;
  }

  const source = `https://t.me/${channel}/${attachment.id}`;
  if (options.dryRun) {
    console.log(`${upstream.repository}: dry run found ${attachment.version} (${attachment.build}), ${attachment.size} bytes, ${source}`);
    return undefined;
  }
  const bundleId = app?.bundleIdentifier ?? upstream.createApp?.bundleIdentifier;
  if (!bundleId) {
    throw new Error(`${upstream.repository}: bundle identifier is required`);
  }

  const outputDir = resolve(options.outputDir);
  await mkdir(outputDir, { recursive: true });
  const outputPath = join(outputDir, `${upstream.appId}-${fileName}`);
  const partialPath = `${outputPath}.part`;
  try {
    await run(python, [
      script, channel, "--message", String(attachment.id), "--name", attachment.name,
      "--bundle-id", bundleId, "--output", partialPath,
    ], { timeout: 225_000 });
    const contents = await readFile(partialPath);
    if (contents.length !== attachment.size) {
      throw new Error(`${upstream.repository}: downloaded size differs from the checked attachment`);
    }
    const sha256 = createHash("sha256").update(contents).digest("hex");
    const entry = appVersionSchema.parse({
      version: attachment.version,
      versionDate: attachment.date,
      versionDescription: attachment.description,
      file: { key, size: attachment.size, sha256 },
    });
    const next = upsertTrackedVersion(metadata, upstream, entry);
    await rename(partialPath, outputPath);
    metadata.apps.splice(0, metadata.apps.length, ...next.apps);
    console.log(`${upstream.repository}: prepared ${attachment.version} (${attachment.build}), ${sha256}, R2 key ${key}`);
  } finally {
    await rm(partialPath, { force: true });
  }

  return {
    repository: upstream.repository,
    appId: upstream.appId,
    version: attachment.version,
    reason: !app ? "new app" : current ? "Telegram attachment changed" : "new Telegram release",
    file: outputPath,
    key,
  };
}

async function existingR2ObjectExists(
  publicBaseUrl: string,
  key: string,
): Promise<boolean> {
  const base = publicBaseUrl.trim().replace(/\/+$/u, "");
  const url = `${base}/${key}`;
  const response = await fetch(url, {
    method: "HEAD",
    signal: AbortSignal.timeout(30_000),
  });
  return response.ok;
}

async function main(): Promise<void> {
  const options = parseCli();
  if (options.publicBaseUrl !== undefined) {
    options.publicBaseUrl = normalizeR2PublicBaseUrl(options.publicBaseUrl);
  }
  const metadataPath = join(process.cwd(), "data", "apps.json");
  const metadata = appsMetadataSchema.parse(
    JSON.parse(await readFile(metadataPath, "utf8")),
  );
  const trackers = upstreamsMetadataSchema.parse(
    JSON.parse(await readFile(resolve(options.trackersPath), "utf8")),
  );

  const updates: SyncUpdate[] = [];
  for (const upstream of trackers.upstreams) {
    const update = await syncRelease(options, metadata, upstream);
    if (update) {
      updates.push(update);
    }
  }

  if (updates.length > 0 && !options.dryRun && !options.local) {
    await writeFile(
      metadataPath,
      `${JSON.stringify(metadata, null, 2)}\n`,
      "utf8",
    );
  }

  const manifest: SyncManifest = {
    checkedAt: new Date().toISOString(),
    updates,
  };
  if (!options.dryRun && !options.local) {
    await writeOutputs(options, manifest);
  }

  if (updates.length === 0) {
    console.log("No upstream updates found.");
  } else {
    console.log(
      `Prepared ${updates.length} update(s): ${updates.map((update) => `${update.appId}@${update.version}`).join(", ")}`,
    );
    for (const update of updates) {
      console.log(`Local IPA: ${update.file}`);
      console.log(`R2 key: ${update.key}`);
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
