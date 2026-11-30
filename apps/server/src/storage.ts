/**
 * Blob storage: content-addressed, write-once. The filesystem (one directory) or any S3-compatible store (MinIO, AWS
 * S3, the company's own) through Bun's native S3 client. Keys are derived from the SHA-256 only, never from a path a
 * pusher chose.
 */
import { access, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { S3Client } from 'bun';
import type { Config } from './config.ts';

export interface ByteRange {
  start: number;
  /** Inclusive. */
  end: number;
}

export interface Storage {
  /** A directory for in-flight uploads (on the same filesystem as the blobs, for fs storage). */
  tempDir(): Promise<string>;
  /** Moves a fully written, verified temp file into place under `key`. */
  putFile(key: string, tempPath: string, size: number): Promise<void>;
  /** The bytes for a Response body: a lazily read file (sent with its exact length) or an S3 object's stream. */
  get(key: string, range?: ByteRange): Promise<Blob | ReadableStream<Uint8Array>>;
  /** A whole (small, size-checked) object as text. */
  readText(key: string): Promise<string>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  health(): Promise<void>;
}

/** The object a row points at is not in storage (checked before any response header is sent). */
export class MissingObjectError extends Error {}

export function blobKey(sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('not a sha256');
  return `blobs/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
}

export class FsStorage implements Storage {
  private readonly root: string;
  constructor(dir: string) {
    this.root = resolve(dir);
  }
  private path(key: string): string {
    const full = resolve(this.root, key);
    if (!full.startsWith(this.root + '/')) throw new Error('storage key escapes the storage directory');
    return full;
  }
  async tempDir(): Promise<string> {
    const dir = join(this.root, 'tmp');
    await mkdir(dir, { recursive: true });
    return dir;
  }
  async putFile(key: string, tempPath: string): Promise<void> {
    const target = this.path(key);
    await mkdir(dirname(target), { recursive: true });
    await rename(tempPath, target);
  }
  async get(key: string, range?: ByteRange): Promise<Blob | ReadableStream<Uint8Array>> {
    const file = Bun.file(this.path(key));
    if (!(await file.exists())) throw new MissingObjectError(key);
    return range ? file.slice(range.start, range.end + 1) : file;
  }
  async readText(key: string): Promise<string> {
    return Bun.file(this.path(key)).text();
  }
  async exists(key: string): Promise<boolean> {
    try {
      await stat(this.path(key));
      return true;
    } catch {
      return false;
    }
  }
  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }
  async health(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await access(this.root);
  }
}

export class S3Storage implements Storage {
  private readonly client: S3Client;
  private tmp?: string;
  constructor(
    config: Extract<Config['storage'], { kind: 's3' }>['s3'],
    private readonly tempBase: string,
  ) {
    this.client = new S3Client({
      bucket: config.bucket,
      region: config.region,
      endpoint: config.endpoint,
      // VGATE_S3_FORCE_PATH_STYLE=1: `endpoint/bucket/key` (MinIO and most self-hosted stores); otherwise
      // virtual-hosted buckets (`bucket.endpoint/key`), as AWS expects.
      virtualHostedStyle: !config.forcePathStyle,
      ...(config.accessKeyId && config.secretAccessKey
        ? { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey }
        : {}),
    });
  }
  async tempDir(): Promise<string> {
    if (!this.tmp) {
      const base = this.tempBase || tmpdir();
      await mkdir(base, { recursive: true });
      this.tmp = await mkdtemp(join(base, 'vgate-upload-'));
    }
    return this.tmp;
  }
  async putFile(key: string, tempPath: string): Promise<void> {
    try {
      await this.client.write(key, Bun.file(tempPath), { type: 'application/octet-stream' });
    } finally {
      await rm(tempPath, { force: true });
    }
  }
  async get(key: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>> {
    // A Response built from an S3File directly would redirect to a presigned URL; stream the bytes instead.
    const file = this.client.file(key);
    if (!(await file.exists())) throw new MissingObjectError(key);
    return (range ? file.slice(range.start, range.end + 1) : file).stream();
  }
  async readText(key: string): Promise<string> {
    return this.client.file(key).text();
  }
  async exists(key: string): Promise<boolean> {
    try {
      return await this.client.exists(key);
    } catch {
      return false;
    }
  }
  async delete(key: string): Promise<void> {
    await this.client.delete(key);
  }
  async health(): Promise<void> {
    await this.client.list({ maxKeys: 1 });
  }
}

export function createStorage(config: Config): Storage {
  return config.storage.kind === 'fs'
    ? new FsStorage(config.storage.dir)
    : new S3Storage(config.storage.s3, config.storage.tempDir);
}
