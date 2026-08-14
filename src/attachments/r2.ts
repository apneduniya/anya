/**
 * The only file that may import `@aws-sdk/client-s3` (`.oxlintrc.json`-
 * enforced, agents/conventions/vendor-adapters.md rule 1). R2 is S3-API-
 * compatible (confirmed against Cloudflare's own docs — the chat archive
 * plan's R2-pricing research), so the standard AWS SDK is the correct,
 * boring way to talk to it — verified against the installed package's own
 * type declarations while writing this, not assumed from general AWS
 * familiarity: `NoSuchKey` is the real error class `get()` catches, and a
 * `GetObjectCommandOutput.Body` is a Node `Readable` with an SDK-mixed-in
 * `transformToByteArray()` method, not something requiring manual stream
 * plumbing.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { AttachmentStore, StoredAttachment } from "./types.js";

export interface R2Config {
  readonly accountId: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucketName: string;
  readonly endpoint: string;
}

/** `false` when any field is blank — same "absent means disabled" posture
 * as `tools/pipedream/index.ts`'s client-id check, so a deployment without R2
 * configured doesn't fail boot, it just doesn't get attachment storage. */
export function isR2Configured(config: R2Config): boolean {
  return (
    config.accountId.length > 0 &&
    config.accessKeyId.length > 0 &&
    config.secretAccessKey.length > 0 &&
    config.bucketName.length > 0 &&
    config.endpoint.length > 0
  );
}

export function createR2AttachmentStore(config: R2Config): AttachmentStore {
  const client = new S3Client({
    region: "auto",
    endpoint: config.endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });

  return {
    async put(key: string, body: Buffer, contentType: string): Promise<void> {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucketName,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
    },

    async get(key: string): Promise<StoredAttachment | null> {
      try {
        const result = await client.send(
          new GetObjectCommand({ Bucket: config.bucketName, Key: key }),
        );
        if (!result.Body) return null;
        const bytes = await result.Body.transformToByteArray();
        return {
          key,
          body: Buffer.from(bytes),
          contentType: result.ContentType ?? "application/octet-stream",
        };
      } catch (cause) {
        if (cause instanceof NoSuchKey) return null;
        throw cause;
      }
    },

    async delete(key: string): Promise<void> {
      // R2/S3 delete is already idempotent server-side — a missing key is
      // not an error response, so there is no NoSuchKey case to swallow
      // here the way `get()` has to.
      await client.send(
        new DeleteObjectCommand({ Bucket: config.bucketName, Key: key }),
      );
    },
  };
}
