import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    createReadStream: vi.fn(() => ({ mockReadStream: true })),
  };
});

const uploadDone = vi.fn();
const uploadOptions: Array<Record<string, unknown>> = [];

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    constructor(options: Record<string, unknown>) {
      uploadOptions.push({ client: options });
    }
  },
}));

vi.mock("@aws-sdk/lib-storage", () => ({
  Upload: class {
    constructor(options: Record<string, unknown>) {
      uploadOptions.push({ upload: options });
    }

    on() {
      return this;
    }

    done() {
      return uploadDone();
    }
  },
}));

const { shouldUseMultipartUpload, uploadToR2 } = await import(
  "../scripts/upload-ipa.js"
);

describe("R2 multipart upload", () => {
  afterEach(() => {
    uploadOptions.length = 0;
    uploadDone.mockReset();
  });

  it("configures a path-style S3 client and multipart upload", async () => {
    uploadDone.mockResolvedValue({});

    await uploadToR2({
      accountId: "account-id",
      accessKeyId: "access-key",
      secretAccessKey: "secret-key",
      bucket: "signall-ipa",
      key: "apps/twoyi/1.2.6/twoyi.ipa",
      filePath: "fixtures/twoyi.ipa",
    });

    expect(uploadOptions).toHaveLength(2);
    expect(uploadOptions[0]?.client).toMatchObject({
      region: "auto",
      endpoint: "https://account-id.r2.cloudflarestorage.com",
      forcePathStyle: true,
      credentials: {
        accessKeyId: "access-key",
        secretAccessKey: "secret-key",
      },
    });
    expect(uploadOptions[1]?.upload).toMatchObject({
      params: {
        Bucket: "signall-ipa",
        Key: "apps/twoyi/1.2.6/twoyi.ipa",
        Body: { mockReadStream: true },
        ContentType: "application/octet-stream",
      },
      partSize: 16 * 1024 * 1024,
      queueSize: 4,
      leavePartsOnError: false,
    });
    expect(uploadDone).toHaveBeenCalledOnce();
  });

  it("switches to multipart only above the Wrangler limit", () => {
    expect(shouldUseMultipartUpload(300 * 1024 * 1024)).toBe(false);
    expect(shouldUseMultipartUpload(300 * 1024 * 1024 + 1)).toBe(true);
    expect(shouldUseMultipartUpload(612_990_792)).toBe(true);
  });
});
