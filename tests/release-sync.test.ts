import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  downloadReleaseAsset,
  normalizeR2PublicBaseUrl,
  parseDirectDownloadHead,
  parseDirectDownloadPage,
  releaseDescription,
  selectIpaAsset,
  sha256FromDigest,
  upsertAppVersion,
  upsertTrackedVersion,
  versionFromTag,
  type GitHubRelease,
} from "../scripts/sync-upstream-release.js";
import {
  appsMetadataSchema,
  upstreamsMetadataSchema,
} from "../src/schema.js";

const digest =
  "adc704a5dbe41e80c3a11946d79cef9c16a9bfaee01834beeebe21a1672b32ae";
const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

function releaseFixture(): GitHubRelease {
  return {
    tag_name: "v0.9.10",
    name: "v0.9.10",
    body: "修复若干问题。\r\n优化启动速度。",
    draft: false,
    prerelease: false,
    published_at: "2026-11-07T12:00:00Z",
    created_at: "2026-11-07T11:50:00Z",
    assets: [
      {
        name: "zhihu-minus-minus-v0.9.10.apk",
        size: 100,
        digest: null,
        browser_download_url: "https://example.com/app.apk",
      },
      {
        name: "zhihu-minus-minus-v0.9.10-unsigned.ipa",
        size: 200,
        digest: `sha256:${digest}`,
        browser_download_url: "https://example.com/app.ipa",
      },
    ],
  };
}

describe("upstream release parsing", () => {
  it("extracts a versioned IPA from a direct download page", () => {
    const page = '<a href="https://dl.twoyi.ai/twoyi_1.2.6_940.ipa">download</a>';
    const parsed = parseDirectDownloadPage(
      page,
      "https://twoyi.app/ios/",
      "https://dl\\.twoyi\\.ai/twoyi_[0-9.]+_[0-9]+\\.ipa",
      "(twoyi_[0-9.]+_[0-9]+\\.ipa)",
    );

    expect(parsed).toMatchObject({
      downloadURL: "http://dl.twoyi.ai/twoyi_1.2.6_940.ipa",
      fileName: "twoyi_1.2.6_940.ipa",
      version: "1.2.6",
      build: "940",
    });
  });

  it("rejects a direct page without the expected IPA", () => {
    expect(() =>
      parseDirectDownloadPage(
        "<h1>Coming soon</h1>",
        "https://example.com/ios/",
        "https://cdn\\.example\\.com/[^\"]+\\.ipa",
        "[^\"]+\\.ipa",
      ),
    ).toThrow("direct IPA URL was not found");
  });

  it("reads size and a stable timestamp from direct IPA headers", () => {
    const headers = new Headers({
      "Content-Length": "612990792",
      "Last-Modified": "Wed, 25 Nov 2026 14:30:11 GMT",
    });

    expect(parseDirectDownloadHead(headers, "https://example.com/app.ipa")).toEqual({
      size: 612990792,
      modifiedAt: "2026-11-25T14:30:11.000Z",
    });
  });

  it("requires a clean HTTPS R2 public base URL", () => {
    expect(
      normalizeR2PublicBaseUrl(
        "https://pub-example.r2.dev/",
      ),
    ).toBe("https://pub-example.r2.dev");
    expect(() =>
      normalizeR2PublicBaseUrl("http://pub-example.r2.dev"),
    ).toThrow("must use HTTPS");
    expect(() =>
      normalizeR2PublicBaseUrl("https://pub-example.r2.dev/?token=secret"),
    ).toThrow("must not include query parameters");
  });

  it("normalizes version tags and prefers the unsigned IPA", () => {
    const release = releaseFixture();
    expect(versionFromTag(release.tag_name)).toBe("0.9.10");
    expect(selectIpaAsset(release)?.name).toBe(
      "zhihu-minus-minus-v0.9.10-unsigned.ipa",
    );
    expect(sha256FromDigest(`sha256:${digest.toUpperCase()}`)).toBe(digest);
  });

  it("normalizes release notes", () => {
    expect(releaseDescription(releaseFixture())).toBe(
      "修复若干问题。\n优化启动速度。",
    );
  });

  it("prepends and replaces version metadata", async () => {
    const metadata = appsMetadataSchema.parse(
      JSON.parse(
        await readFile(join(process.cwd(), "data", "apps.json"), "utf8"),
      ),
    );
    const nextEntry = {
      version: "0.9.10",
      versionDate: "2026-11-07T12:00:00Z",
      versionDescription: "新版本",
      file: {
        key: "apps/zhihu-minus-minus/0.9.10/zhihu-minus-minus-v0.9.10-unsigned.ipa",
        size: 200,
        sha256: digest,
      },
    };

    const added = upsertAppVersion(metadata, "zhihu-minus-minus", nextEntry);
    expect(
      added.apps
        .find((app) => app.id === "zhihu-minus-minus")
        ?.versions.map((entry) => entry.version),
    ).toEqual(["0.9.10", "0.9.9"]);

    const replaced = upsertAppVersion(added, "zhihu-minus-minus", {
      ...nextEntry,
      versionDescription: "修订说明",
    });
    const replacedZhihu = replaced.apps.find(
      (app) => app.id === "zhihu-minus-minus",
    );
    expect(replacedZhihu?.versions).toHaveLength(2);
    expect(replacedZhihu?.versions[0]?.versionDescription).toBe("修订说明");
  });

  it("creates a missing app from upstream defaults", async () => {
    const metadata = appsMetadataSchema.parse(
      JSON.parse(
        await readFile(join(process.cwd(), "data", "apps.json"), "utf8"),
      ),
    );
    const upstreams = upstreamsMetadataSchema.parse(
      JSON.parse(
        await readFile(join(process.cwd(), "data", "upstreams.json"), "utf8"),
      ),
    ).upstreams;
    const jhentai = upstreams.find((upstream) => upstream.appId === "jhentai");
    if (!jhentai) {
      throw new Error("JHenTai upstream fixture is missing");
    }

    const updated = upsertTrackedVersion(metadata, jhentai, {
      version: "8.0.18",
      versionDate: "2026-10-23T15:40:51Z",
      versionDescription: "修复归档解锁解析异常。",
      file: {
        key: "apps/jhentai/8.0.18/JHenTai_8.0.18+344.ipa",
        size: 13_027_008,
        sha256:
          "9da792f811e7a201adc96d281b5610915c1c9e28adc47d13a9bfef46cc4cc181",
      },
    });

    expect(updated.apps.find((app) => app.id === "jhentai")).toMatchObject({
      name: "JHenTai",
      bundleIdentifier: "top.jtmonster.jhentai",
      icon: "icons/jhentai.png",
      type: 1,
      tintColor: "E6E623",
    });
    expect(
      updated.apps.find((app) => app.id === "jhentai")?.versions[0]?.version,
    ).toBe("8.0.18");
  });
});

describe("upstream IPA download", () => {
  it("streams an asset and computes its SHA-256", async () => {
    const body = Buffer.from("fake ipa content");
    const expectedHash = createHash("sha256").update(body).digest("hex");
    const server = createServer((_request, response) => {
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": body.length,
      });
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Test server did not expose a port");
      }

      const tempRoot = await mkdtemp(join(tmpdir(), "signall-release-test-"));
      tempDirectories.push(tempRoot);
      const outputPath = join(tempRoot, "test.ipa");
      const sha256 = await downloadReleaseAsset(
        {
          name: "test.ipa",
          size: body.length,
          digest: `sha256:${expectedHash}`,
          browser_download_url: `http://127.0.0.1:${address.port}/test.ipa`,
        },
        outputPath,
      );

      expect(await readFile(outputPath)).toEqual(body);
      expect(sha256).toBe(expectedHash);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
