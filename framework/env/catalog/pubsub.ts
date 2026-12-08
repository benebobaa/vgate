/**
 * Google Cloud Pub/Sub emulator (official Google Cloud CLI emulators image).
 *
 * Image note: Google publishes no smaller official image bundling the Java-based Pub/Sub emulator (`-slim`/`-alpine`
 * omit emulator components). `gcr.io/google.com/cloudsdktool/google-cloud-cli:594.0.0-emulators` is multi-arch
 * (amd64 + arm64, ~980 MB unpacked).
 *
 * Options:
 * - `project` (default `vgate-test`): GCP project id passed to `--project`.
 * - `topics`: list of topic names created once healthy via the emulator REST API.
 * - `subscriptions`: list of `{ name, topic }` subscriptions created once healthy (if `topic` is not listed under
 *   `topics`, it is created first).
 * - `heap` (default `-Xms64m -Xmx256m`): `JAVA_TOOL_OPTIONS` heap cap for the Java emulator process.
 *
 * Exports: `emulatorHost` (`host:port`, what `PUBSUB_EMULATOR_HOST` takes), `url` (`http://host:port`), `host`,
 * `port`, `project`.
 */
import type { DependencyKind, KindContext } from './types.ts';

export const PUBSUB_DEFAULT_PROJECT = 'vgate-test';
export const PUBSUB_DEFAULT_HEAP = '-Xms64m -Xmx256m';

const ALLOWED_OPTIONS = new Set(['project', 'topics', 'subscriptions', 'heap']);
const PROJECT_ID = /^[a-z][a-z0-9-]{4,29}$/;
const RESOURCE_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,254}$/;
const HEAP_FLAG = /^-Xm[sx][1-9]\d*[mMgG]$/;

export interface PubSubSubscriptionSpec {
  name: string;
  topic: string;
}

export interface PubSubOptions {
  project: string;
  topics: string[];
  subscriptions: PubSubSubscriptionSpec[];
  heap: string;
}

function assertKnownOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `${ctx.name}: unknown pubsub option(s): ${unknown.join(', ')} (allowed: ${[...ALLOWED_OPTIONS].join(', ')})`,
    );
  }
}

function readProject(ctx: KindContext): string {
  const raw = ctx.options.project;
  if (raw === undefined) return PUBSUB_DEFAULT_PROJECT;
  if (typeof raw !== 'string' || !PROJECT_ID.test(raw)) {
    throw new Error(
      `${ctx.name}.project must be a valid project id (6-30 lowercase letters, digits or hyphens, starting with a letter)`,
    );
  }
  return raw;
}

function readTopics(ctx: KindContext): string[] {
  const raw = ctx.options.topics;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((name) => typeof name === 'string' && RESOURCE_NAME.test(name))) {
    throw new Error(
      `${ctx.name}.topics must be a list of Pub/Sub topic names (letters, digits, . _ - starting with a letter)`,
    );
  }
  const list = raw as string[];
  if (new Set(list).size !== list.length) throw new Error(`${ctx.name}.topics lists a topic twice`);
  return list;
}

function readSubscriptions(ctx: KindContext): PubSubSubscriptionSpec[] {
  const raw = ctx.options.subscriptions;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${ctx.name}.subscriptions must be a list of { name, topic } entries`);
  const seen = new Set<string>();
  const out: PubSubSubscriptionSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${ctx.name}.subscriptions entries must be { name, topic } objects`);
    }
    const obj = item as Record<string, unknown>;
    const badKeys = Object.keys(obj).filter((k) => k !== 'name' && k !== 'topic');
    if (badKeys.length > 0) {
      throw new Error(`${ctx.name}.subscriptions: unknown field(s) ${badKeys.join(', ')} (allowed: name, topic)`);
    }
    if (typeof obj.name !== 'string' || !RESOURCE_NAME.test(obj.name)) {
      throw new Error(`${ctx.name}.subscriptions: invalid subscription name ${JSON.stringify(obj.name)}`);
    }
    if (typeof obj.topic !== 'string' || !RESOURCE_NAME.test(obj.topic)) {
      throw new Error(`${ctx.name}.subscriptions (${obj.name}): invalid topic name ${JSON.stringify(obj.topic)}`);
    }
    if (seen.has(obj.name)) {
      throw new Error(`${ctx.name}.subscriptions: duplicate subscription ${JSON.stringify(obj.name)}`);
    }
    seen.add(obj.name);
    out.push({ name: obj.name, topic: obj.topic });
  }
  return out;
}

function readHeap(ctx: KindContext): string {
  const raw = ctx.options.heap;
  if (raw === undefined) return PUBSUB_DEFAULT_HEAP;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`${ctx.name}: heap must be JVM memory flags such as "-Xms64m -Xmx256m"`);
  }
  const parts = raw.trim().split(/\s+/);
  if (!parts.every((part) => HEAP_FLAG.test(part))) {
    throw new Error(
      `${ctx.name}: heap ${JSON.stringify(raw)} may contain only -Xms/-Xmx flags (e.g. "-Xms64m -Xmx256m")`,
    );
  }
  return parts.join(' ');
}

/** Validates and resolves `pubsub` options. */
export function pubsubOptions(ctx: KindContext): PubSubOptions {
  assertKnownOptions(ctx);
  return {
    project: readProject(ctx),
    topics: readTopics(ctx),
    subscriptions: readSubscriptions(ctx),
    heap: readHeap(ctx),
  };
}

export const pubsub: DependencyKind = {
  kind: 'pubsub',
  defaultImage: 'gcr.io/google.com/cloudsdktool/google-cloud-cli:594.0.0-emulators',
  ports: { main: 8085 },
  environment: (ctx) => {
    const opts = pubsubOptions(ctx);
    return {
      // Cap the Java Pub/Sub emulator's heap so it stays lightweight alongside other containers on a 7 GB CI runner.
      JAVA_TOOL_OPTIONS: opts.heap,
    };
  },
  command: (ctx) => {
    const opts = pubsubOptions(ctx);
    return ['gcloud', 'beta', 'emulators', 'pubsub', 'start', '--host-port=0.0.0.0:8085', `--project=${opts.project}`];
  },
  // Proves the Pub/Sub emulator's HTTP REST API itself is accepting requests (GET / returns 200 "Ok").
  health: {
    exec: ['curl', '-sf', 'http://127.0.0.1:8085/'],
  },
  healthTimeout: 90,
  setup: (ctx) => {
    const opts = pubsubOptions(ctx);
    const allTopics = [...new Set([...opts.topics, ...opts.subscriptions.map((sub) => sub.topic)])];
    const topicCmds = allTopics.map((topic) => [
      'sh',
      '-c',
      'status=$(curl -s -o /dev/null -w "%{http_code}" -X PUT "$1") && (test "$status" = 200 || test "$status" = 409)',
      'sh',
      `http://127.0.0.1:8085/v1/projects/${opts.project}/topics/${topic}`,
    ]);
    const subCmds = opts.subscriptions.map((sub) => [
      'sh',
      '-c',
      'status=$(curl -s -o /dev/null -w "%{http_code}" -X PUT -H "Content-Type: application/json" -d "$2" "$1") && (test "$status" = 200 || test "$status" = 409)',
      'sh',
      `http://127.0.0.1:8085/v1/projects/${opts.project}/subscriptions/${sub.name}`,
      JSON.stringify({ topic: `projects/${opts.project}/topics/${sub.topic}` }),
    ]);
    return [...topicCmds, ...subCmds];
  },
  exports: (endpoint, ctx) => {
    const opts = pubsubOptions(ctx);
    const emulatorHost = `${endpoint.host}:${endpoint.ports.main}`;
    return {
      emulatorHost,
      url: `http://${emulatorHost}`,
      host: endpoint.host,
      port: String(endpoint.ports.main),
      project: opts.project,
    };
  },
};
