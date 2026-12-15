import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSite,
  createSourcePayload,
  joinPublicUrl,
  normalizeBaseUrl,
} from "../src/build.js";
import { loadMetadata, type MetadataBundle } from "../src/metadata.js";
import { signAllSourceSchema } from "../src/schema.js";
import { upsertTrackedVersion } from "../scripts/sync-upstream-release.js";

const tempDirectories: string[] = [];

function latestZhihuRelease(metadata: MetadataBundle) {
  const app = metadata.apps.find((item) => item.id === "zhihu-minus-minus");
  const release = app?.versions[0];
  if (!release) {
    throw new Error("Zhihu release fixture is missing");
  }
  return release;
}

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("SignAll source generation", () => {
  it("creates the observed SignAll field shape", async () => {
    const metadata = await loadMetadata();
    const payload = createSourcePayload(
      metadata,
      "https://source.example.com",
      "https://ipa.example.com",
    );

    expect(payload.sourceURL).toBe("https://source.example.com/appstore");
    expect(payload.sourceicon).toBe(
      "https://source.example.com/icons/source.png",
    );
    expect(payload.apps.length).toBeGreaterThanOrEqual(1);
    const latest = latestZhihuRelease(metadata);
    const zhihu = payload.apps.find((app) => app.name === "知乎--");
    expect(zhihu).toBeDefined();
    expect(zhihu).toMatchObject({
      name: "知乎--",
      type: "1",
      version: latest.version,
      lock: "0",
      isLanZouCloud: "0",
      iconURL: "https://source.example.com/icons/zhihu-minus-minus.png",
      tintColor: "1D9BF0",
      size: String(latest.file.size),
    });
    expect(zhihu?.downloadURL).toBe(
      `https://ipa.example.com/${latest.file.key.split("/").map(encodeURIComponent).join("/")}`,
    );
  });

  it("publishes only each app's newest stored version", async () => {
    const metadata = await loadMetadata();
    const payload = createSourcePayload(
      metadata,
      "https://source.example.com",
      "https://ipa.example.com",
    );
    expect(metadata.apps.some((app) => app.versions.length > 1)).toBe(true);
    for (const app of metadata.apps) {
      const published = payload.apps.filter((item) => item.name === app.name);
      expect(published.map((item) => item.version)).toEqual([app.versions[0]!.version]);
    }
    expect(payload.apps).toHaveLength(metadata.apps.length);
  });

  it("writes an extensionless appstore endpoint and a worker", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "signall-build-"));
    tempDirectories.push(tempRoot);
    const distDir = join(tempRoot, "dist");
    const payload = await buildSite({
      rootDir: process.cwd(),
      distDir,
      publicBaseUrl: "https://source.example.com/",
      r2PublicBaseUrl: "https://ipa.example.com/",
    });

    const extensionless = await readFile(join(distDir, "appstore"), "utf8");
    const withExtension = await readFile(join(distDir, "appstore.json"), "utf8");
    expect(extensionless).toBe(withExtension);
    expect(signAllSourceSchema.parse(JSON.parse(extensionless))).toEqual(payload);
    expect((await stat(join(distDir, "_worker.js"))).isFile()).toBe(true);
    expect((await stat(join(distDir, "icons", "source.png"))).isFile()).toBe(
      true,
    );
  });

  it("keeps established app assertions valid after adding another app", async () => {
    const metadata = await loadMetadata();
    const latest = latestZhihuRelease(metadata);
    const jhentai = metadata.upstreams.find((upstream) => upstream.appId === "jhentai");
    if (!jhentai) {
      throw new Error("JHenTai upstream fixture is missing");
    }

    const existing = metadata.apps.filter((app) => app.id !== jhentai.appId);
    const expanded = upsertTrackedVersion({ apps: existing }, jhentai, {
      version: "8.0.18",
      versionDate: "2026-10-23T15:40:51Z",
      versionDescription: "测试版本",
      file: {
        key: "apps/jhentai/8.0.18/JHenTai_8.0.18+344.ipa",
        size: 13_027_008,
        sha256:
          "9da792f811e7a201adc96d281b5610915c1c9e28adc47d13a9bfef46cc4cc181",
      },
    });
    const payload = createSourcePayload(
      { ...metadata, apps: expanded.apps },
      "https://source.example.com",
      "https://ipa.example.com",
    );

    expect(payload.apps.find((app) => app.name === "知乎--")?.version).toBe(
      latest.version,
    );
    expect(
      payload.apps.find(
        (app) => app.name === "JHenTai" && app.version === "8.0.18",
      ),
    ).toMatchObject({
      type: "1",
      iconURL: "https://source.example.com/icons/jhentai.png",
      size: "13027008",
    });
  });
});

describe("URL handling", () => {
  it("normalizes origins and encodes R2 key segments", () => {
    expect(normalizeBaseUrl("https://example.com/", "base")).toBe(
      "https://example.com",
    );
    expect(
      joinPublicUrl(
        "https://ipa.example.com",
        "apps/demo/1.0+preview/demo 1.ipa",
      ),
    ).toBe(
      "https://ipa.example.com/apps/demo/1.0%2Bpreview/demo%201.ipa",
    );
  });

  it("rejects base URLs with query parameters", () => {
    expect(() =>
      normalizeBaseUrl("https://example.com/?preview=1", "base"),
    ).toThrow("must not include query parameters");
  });
});
