import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { loadMetadata } from "../src/metadata.js";

const WRANGLER_UPLOAD_LIMIT = 300 * 1024 * 1024;
const MULTIPART_PART_SIZE = 16 * 1024 * 1024;

function findWrangler(rootDir: string): string {
  return join(rootDir, "node_modules", "wrangler", "bin", "wrangler.js");
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Set ${name}`);
  }
  return value;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export async function uploadToR2(input: {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  key: string;
  filePath: string;
}): Promise<void> {
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${input.accountId}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: {
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  const upload = new Upload({
    client,
    params: {
      Bucket: input.bucket,
      Key: input.key,
      Body: createReadStream(input.filePath),
      ContentType: "application/octet-stream",
    },
    partSize: MULTIPART_PART_SIZE,
    queueSize: 4,
    leavePartsOnError: false,
  });

  upload.on("httpUploadProgress", (progress) => {
    if (progress.loaded !== undefined && progress.total !== undefined) {
      const percentage = Math.floor((progress.loaded / progress.total) * 100);
      console.log(`R2 upload ${input.key}: ${percentage}%`);
    }
  });

  await upload.done();
}

export function shouldUseMultipartUpload(size: number): boolean {
  return size > WRANGLER_UPLOAD_LIMIT;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      file: { type: "string" },
      key: { type: "string" },
      bucket: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });

  if (!values.file || !values.key) {
    throw new Error(
      "Usage: npm run ipa:upload -- --file <path-to.ipa> --key <apps/app-id/version/file.ipa> [--bucket name] [--dry-run]",
    );
  }

  const rootDir = process.cwd();
  const filePath = resolve(values.file);
  const key = values.key;
  if (!existsSync(filePath)) {
    throw new Error(`IPA does not exist: ${filePath}`);
  }
  if (!filePath.toLowerCase().endsWith(".ipa")) {
    throw new Error("The input file must have an .ipa extension");
  }

  const metadata = await loadMetadata(rootDir);
  const configuredFile = metadata.apps
    .flatMap((app) => app.versions)
    .map((version) => version.file)
    .find((candidate) => candidate.key === key);
  if (!configuredFile) {
    throw new Error(
      `Key '${key}' is not declared in data/apps.json. Add the version metadata first.`,
    );
  }

  const size = statSync(filePath).size;
  const sha256 = await sha256File(filePath);
  if (size !== configuredFile.size) {
    throw new Error(
      `Size mismatch for ${key}: file is ${size}, metadata says ${configuredFile.size}`,
    );
  }
  if (sha256 !== configuredFile.sha256) {
    throw new Error(
      `SHA-256 mismatch for ${key}: file is ${sha256}, metadata says ${configuredFile.sha256}`,
    );
  }

  const bucket = values.bucket ?? process.env.R2_BUCKET;
  if (!bucket) {
    throw new Error("Set R2_BUCKET or pass --bucket");
  }

  if (values["dry-run"]) {
    console.log(`Dry run passed for ${bucket}/${key} (${size} bytes, ${sha256})`);
    return;
  }

  if (shouldUseMultipartUpload(size)) {
    await uploadToR2({
      accountId: requireEnv("CLOUDFLARE_ACCOUNT_ID"),
      accessKeyId: requireEnv("R2_ACCESS_KEY_ID"),
      secretAccessKey: requireEnv("R2_SECRET_ACCESS_KEY"),
      bucket,
      key,
      filePath,
    });
  } else {
    const wrangler = findWrangler(rootDir);
    if (!existsSync(wrangler)) {
      throw new Error("Wrangler is not installed. Run npm install first.");
    }

    const result = spawnSync(
      process.execPath,
      [
        wrangler,
        "r2",
        "object",
        "put",
        `${bucket}/${key}`,
        "--file",
        filePath,
        "--content-type",
        "application/octet-stream",
        "--remote",
      ],
      {
        cwd: rootDir,
        env: process.env,
        stdio: "inherit",
        windowsHide: true,
      },
    );

    if (result.status !== 0) {
      throw new Error(`Wrangler upload failed with exit code ${result.status ?? "unknown"}`);
    }
  }

  const publicBaseUrl = process.env.R2_PUBLIC_BASE_URL?.trim();
  if (publicBaseUrl) {
    const response = await fetch(
      `${publicBaseUrl.replace(/\/+$/u, "")}/${key}`,
      { method: "HEAD", signal: AbortSignal.timeout(30_000) },
    );
    const uploadedSize = Number(response.headers.get("content-length"));
    if (!response.ok || uploadedSize !== size) {
      throw new Error(
        `R2 upload verification failed for ${key}: HTTP ${response.status}, ${response.headers.get("content-length") ?? "unknown"} bytes`,
      );
    }
  }

  console.log(`Uploaded ${bucket}/${key} (${size} bytes, ${sha256})`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
