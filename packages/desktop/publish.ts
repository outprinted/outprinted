import { createHash, createHmac } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

import { brandOf } from "@platform/shared/brand.ts";
import { appRelease } from "./release.ts";
import { FEED_PUBLIC_KEY, feedOf, notThere, readManifest } from "./feed.ts";
import { envValue } from "./home.ts";
import { installerBrand, writeInstallers } from "./installers.ts";
import type { Descriptor } from "./layers.ts";
import { type Artifact, type ReleaseManifest, type RequiredSystemLayer, sha256File, type System, type SystemArtifacts, SYSTEMS, allArtifacts } from "./manifest.ts";
import { checkManifestDir, KEYS, PRIVATE_KEY, PUBLIC_KEY, signManifestDir } from "./signing.ts";

/**
 * Incremental content-addressed desktop release planner and S3/R2 publisher, for the
 * app whose release module (release.ts `AppRelease`) it is given first:
 *
 *   node publish.ts <release-module> plan <plan.json> [--force] [--bucket <name>] [--skip-optional-fea]
 *     Computes deterministic hashes for all systems, checks live R2 blobs via HEAD,
 *     and emits which layers must be built vs reused from R2.
 *
 *   node publish.ts <release-module> upload-blobs <stage-dir> [--bucket <name>]
 *     Uploads every file under `<stage-dir>/blobs/` to `app/blobs/...` (multipart > 32 MiB),
 *     skipping those already there.
 *
 *   node publish.ts <release-module> finalize <plan.json> <descriptors-dir> <out-dir> [--bucket <name>] [--skip-upload] [--no-sources] [--skip-optional-fea]
 *     Merges reused + newly built descriptors into `app/manifest.json`, verifies every
 *     referenced blob exists in R2, signs `manifest.json` -> `manifest.json.sig`, writes
 *     `app/SHA256SUMS` + `install.sh` + `install.ps1`, and uploads pointers atomically.
 */

const { SOURCE, VERSION, computeSystemHashes, computeOptionalHashes, stageSources } = await appRelease(process.argv[2]);
const APP = join(SOURCE.root, SOURCE.app);
const S3_CONFIG = join(KEYS, "s3.json");
const PART_SIZE = 32 * 1024 * 1024;

type LayerSlot = RequiredSystemLayer;
type OptionalLayerSlot = "fea";
type AnySystemLayerSlot = LayerSlot | OptionalLayerSlot;
const SLOTS: readonly LayerSlot[] = ["shell", "node", "engine", "deps"];
const OPTIONAL_SLOTS: readonly OptionalLayerSlot[] = ["fea"];
const ALL_SLOTS: readonly AnySystemLayerSlot[] = [...SLOTS, ...OPTIONAL_SLOTS];

interface ReleasePlan {
  readonly version: string;
  readonly hashes: Record<System, Record<LayerSlot, string> & Partial<Record<OptionalLayerSlot, string>>>;
  readonly reused: Record<System, Partial<Record<AnySystemLayerSlot, Artifact>>>;
  readonly build: Record<System, Record<LayerSlot, boolean> & Partial<Record<OptionalLayerSlot, boolean>>>;
  readonly needLinuxWin: boolean;
  readonly needMac: boolean;
}

const say = (line: string) => console.log(`publish: ${line}`);
function fail(line: string): never {
  console.error(`publish: ${line}`);
  process.exit(1);
}

function defaultBucket(): string {
  const { brand } = brandOf(APP);
  return process.env.R2_BUCKET || `${brand.id}-downloads`;
}

function defaultFeedUrl(): string {
  const { brand } = brandOf(APP);
  const named = envValue(process.env, "UPDATES", brand.id);
  if (!named && !brand.domain) fail("brand.json has no domain");
  return feedOf(named, brand.domain);
}

function privateKeyPem(): string {
  if (process.env.RUNTIME_SIGNING_KEY?.trim()) return process.env.RUNTIME_SIGNING_KEY;
  if (existsSync(PRIVATE_KEY)) return readFileSync(PRIVATE_KEY, "utf8");
  fail(`no signing key: set RUNTIME_SIGNING_KEY or create ${PRIVATE_KEY} with pnpm pack:runtime key`);
}

function publicKeyPem(): string {
  if (process.env.RUNTIME_SIGNING_PUBLIC_KEY?.trim()) return process.env.RUNTIME_SIGNING_PUBLIC_KEY;
  if (existsSync(PUBLIC_KEY)) return readFileSync(PUBLIC_KEY, "utf8");
  return FEED_PUBLIC_KEY;
}

interface S3Config {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

/** The upload credentials, from the environment or `S3_CONFIG`; none where neither has them. */
function s3Credentials(): S3Config | undefined {
  const envEndpoint = process.env.S3_ENDPOINT?.trim();
  const envKey = process.env.S3_ACCESS_KEY_ID?.trim();
  const envSecret = process.env.S3_SECRET_ACCESS_KEY?.trim();
  if (envEndpoint && envKey && envSecret) {
    return { endpoint: envEndpoint.replace(/\/+$/, ""), accessKeyId: envKey, secretAccessKey: envSecret, region: process.env.S3_REGION?.trim() || "auto" };
  }
  if (existsSync(S3_CONFIG)) {
    const parsed = JSON.parse(readFileSync(S3_CONFIG, "utf8")) as Partial<S3Config>;
    if (parsed.endpoint && parsed.accessKeyId && parsed.secretAccessKey) {
      return {
        endpoint: parsed.endpoint.replace(/\/+$/, ""),
        accessKeyId: parsed.accessKeyId,
        secretAccessKey: parsed.secretAccessKey,
        region: parsed.region || "auto",
      };
    }
  }
  return undefined;
}

function s3Config(): S3Config {
  return s3Credentials() ?? fail(`no S3 upload credentials: set S3_ENDPOINT/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY or create ${S3_CONFIG}`);
}

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const hmacSha256 = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
const encodeRfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function contentTypeFor(key: string): string {
  if (key.endsWith(".json")) return "application/json; charset=utf-8";
  if (key.endsWith(".sig") || key.endsWith("SHA256SUMS")) return "text/plain; charset=utf-8";
  if (key.endsWith(".sh")) return "text/x-shellscript; charset=utf-8";
  if (key.endsWith(".ps1")) return "text/plain; charset=utf-8";
  if (key.endsWith(".dmg")) return "application/x-apple-diskimage";
  if (extname(key) === ".xz") return "application/x-xz";
  if (extname(key) === ".gz") return "application/gzip";
  return "application/octet-stream";
}

function cacheControlFor(key: string): string {
  if (key.startsWith("app/blobs/")) return "public, max-age=31536000, immutable";
  // Mutable pointers and installers must revalidate so manifest.json and manifest.json.sig never skew across a publish.
  return "public, max-age=0, must-revalidate";
}

async function s3Request(
  cfg: S3Config,
  method: string,
  bucket: string,
  key: string,
  query: Record<string, string>,
  extraHeaders: Record<string, string>,
  body: Buffer | string,
): Promise<Response> {
  const payload = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const payloadHash = sha256Hex(payload);
  const baseUrl = new URL(cfg.endpoint);
  const host = baseUrl.host;
  const canonicalUri = `/${encodeRfc3986(bucket)}/${key.split("/").map(encodeRfc3986).join("/")}`;
  const queryEntries = Object.entries(query)
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalQs = queryEntries.map(([k, v]) => `${k}=${v}`).join("&");

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);

  const lowerHeaders: Record<string, string> = { host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  for (const [k, v] of Object.entries(extraHeaders)) lowerHeaders[k.toLowerCase()] = v.trim();
  const headerKeys = Object.keys(lowerHeaders).sort();
  const canonicalHeaders = headerKeys.map((k) => `${k}:${lowerHeaders[k]}\n`).join("");
  const signedHeaders = headerKeys.join(";");

  const canonicalRequest = [method, canonicalUri, canonicalQs, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmacSha256(`AWS4${cfg.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, cfg.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  const headers: Record<string, string> = {
    ...extraHeaders,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  const qs = canonicalQs ? `?${canonicalQs}` : "";
  return fetch(`${cfg.endpoint}${canonicalUri}${qs}`, {
    method,
    headers,
    body: payload.length ? new Uint8Array(payload.buffer as ArrayBuffer, payload.byteOffset, payload.byteLength) : undefined,
  });
}

// Retried as an upload is: a lookup of R2's name fails now and then on the release runner, alone too.
async function headObject(cfg: S3Config, bucket: string, key: string): Promise<{ size: number } | null> {
  return withRetry(`HEAD ${key}`, async () => {
    const res = await s3Request(cfg, "HEAD", bucket, key, {}, {}, Buffer.alloc(0));
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HEAD ${bucket}/${key} failed (${res.status})`);
    const len = Number(res.headers.get("content-length"));
    return { size: Number.isFinite(len) ? len : -1 };
  });
}

async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (attempt < 3) {
        say(`  retrying ${label} (attempt ${attempt + 1}/3): ${err instanceof Error ? err.message : String(err)}`);
        await new Promise((r) => setTimeout(r, attempt * 1500));
      }
    }
  }
  throw last;
}

function readSlice(file: string, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(file, "r");
  try {
    let done = 0;
    while (done < length) {
      const n = readSync(fd, buf, done, length - done, offset + done);
      if (n <= 0) throw new Error(`unexpected EOF reading ${file} at ${offset + done}`);
      done += n;
    }
  } finally {
    closeSync(fd);
  }
  return buf;
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
}

async function putObject(cfg: S3Config, bucket: string, key: string, file: string): Promise<void> {
  const size = statSync(file).size;
  const metaHeaders = { "Content-Type": contentTypeFor(key), "Cache-Control": cacheControlFor(key) };

  if (size <= PART_SIZE) {
    const body = readFileSync(file);
    await withRetry(key, async () => {
      const res = await s3Request(cfg, "PUT", bucket, key, {}, metaHeaders, body);
      if (!res.ok) throw new Error(`PUT ${bucket}/${key} failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
    });
    return;
  }

  const initRes = await s3Request(cfg, "POST", bucket, key, { uploads: "" }, metaHeaders, Buffer.alloc(0));
  const initXml = await initRes.text();
  if (!initRes.ok) throw new Error(`CreateMultipartUpload ${bucket}/${key} failed (${initRes.status}): ${initXml.slice(0, 500)}`);
  const match = /<UploadId>([^<]+)<\/UploadId>/.exec(initXml);
  if (!match?.[1]) throw new Error(`CreateMultipartUpload ${bucket}/${key} returned no UploadId: ${initXml.slice(0, 500)}`);
  const uploadId = match[1];

  const partCount = Math.ceil(size / PART_SIZE);
  const etags = new Array<string>(partCount);
  try {
    const indices = Array.from({ length: partCount }, (_, i) => i);
    await runPool(indices, 4, async (idx) => {
      const partNumber = idx + 1;
      const offset = idx * PART_SIZE;
      const len = Math.min(PART_SIZE, size - offset);
      const chunk = readSlice(file, offset, len);
      const etag = await withRetry(`${key} part ${partNumber}/${partCount}`, async () => {
        const res = await s3Request(cfg, "PUT", bucket, key, { partNumber: String(partNumber), uploadId }, {}, chunk);
        if (!res.ok) throw new Error(`UploadPart ${bucket}/${key}#${partNumber} failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
        const tag = res.headers.get("etag");
        if (!tag) throw new Error(`UploadPart ${bucket}/${key}#${partNumber} returned no ETag`);
        return tag;
      });
      etags[idx] = etag;
    });

    const xml = `<CompleteMultipartUpload>${etags.map((tag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${tag}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
    const doneRes = await s3Request(cfg, "POST", bucket, key, { uploadId }, { "Content-Type": "application/xml" }, xml);
    const doneXml = await doneRes.text();
    if (!doneRes.ok || doneXml.includes("<Error>")) {
      throw new Error(`CompleteMultipartUpload ${bucket}/${key} failed (${doneRes.status}): ${doneXml.slice(0, 500)}`);
    }
  } catch (err) {
    await s3Request(cfg, "DELETE", bucket, key, { uploadId }, {}, Buffer.alloc(0)).catch(() => {});
    throw err;
  }
}

async function planRelease(outFile: string, bucket: string, force: boolean, skipOptionalFea: boolean): Promise<void> {
  const version = VERSION;
  let live: ReleaseManifest | undefined;
  if (!force) {
    try {
      const signed = await readManifest(defaultFeedUrl(), publicKeyPem());
      live = signed.manifest;
      say(`loaded live manifest ${live.version} for incremental reuse`);
    } catch (error) {
      // One that is there and was not read ends the release: every layer built again is every person's to download again.
      if (!notThere(error)) throw error;
      say("no release is live yet; planning full build");
    }
  }

  const cfg = live ? s3Credentials() : undefined;
  if (live && !cfg) say("no S3 credentials available during plan; verifying reuse against live manifest only");

  const hashes = {} as Record<System, Record<LayerSlot, string> & Partial<Record<OptionalLayerSlot, string>>>;
  const reused = {} as Record<System, Partial<Record<AnySystemLayerSlot, Artifact>>>;
  const build = {} as Record<System, Record<LayerSlot, boolean> & Partial<Record<OptionalLayerSlot, boolean>>>;

  for (const sys of SYSTEMS) {
    const reqHashes = await computeSystemHashes(sys);
    const optHashes = !skipOptionalFea && computeOptionalHashes ? await computeOptionalHashes(sys) : {};
    hashes[sys] = { ...reqHashes, ...optHashes };
    reused[sys] = {};
    build[sys] = { shell: true, node: true, engine: true, deps: true };
    const prevSys = live?.systems[sys];
    for (const slot of SLOTS) {
      const targetHash = hashes[sys][slot];
      const candidate = prevSys?.[slot];
      let ok = Boolean(!force && candidate && candidate.hash === targetHash);
      if (ok && candidate && cfg) {
        const head = await headObject(cfg, bucket, `app/${candidate.file}`);
        ok = head !== null && head.size === candidate.size;
      }
      if (ok && candidate) {
        reused[sys][slot] = candidate;
        build[sys][slot] = false;
        say(`  ${sys.padEnd(13)} ${slot.padEnd(7)} REUSE ${targetHash} (${(candidate.size / 1e6).toFixed(1)} MB)`);
      } else {
        say(`  ${sys.padEnd(13)} ${slot.padEnd(7)} BUILD ${targetHash}`);
      }
    }
    for (const slot of OPTIONAL_SLOTS) {
      const targetHash = optHashes[slot];
      if (!targetHash) continue;
      const candidate = prevSys?.[slot];
      let ok = Boolean(!force && candidate && candidate.hash === targetHash);
      if (ok && candidate && cfg) {
        const head = await headObject(cfg, bucket, `app/${candidate.file}`);
        ok = head !== null && head.size === candidate.size;
      }
      if (ok && candidate) {
        reused[sys][slot] = candidate;
        build[sys][slot] = false;
        say(`  ${sys.padEnd(13)} ${slot.padEnd(7)} REUSE ${targetHash} (${(candidate.size / 1e6).toFixed(1)} MB)`);
      } else {
        build[sys][slot] = true;
        say(`  ${sys.padEnd(13)} ${slot.padEnd(7)} BUILD ${targetHash} (optional)`);
      }
    }
  }

  const needLinuxWin = ALL_SLOTS.some((s) => Boolean(build["linux-x64"][s] || build["win32-x64"][s]));
  const needMac = ALL_SLOTS.some((s) => Boolean(build["darwin-arm64"][s]));
  const plan: ReleasePlan = { version, hashes, reused, build, needLinuxWin, needMac };
  mkdirSync(resolve(outFile, ".."), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  say(`wrote plan to ${outFile} (needLinuxWin=${needLinuxWin}, needMac=${needMac})`);
}

async function uploadBlobsDir(stageDir: string, bucket: string): Promise<void> {
  const blobsDir = join(stageDir, "blobs");
  if (!existsSync(blobsDir)) return;
  const files = readdirSync(blobsDir).filter((f) => statSync(join(blobsDir, f)).isFile()).sort();
  if (files.length === 0) return;
  const cfg = s3Config();
  for (const name of files) {
    const file = join(blobsDir, name);
    const key = `app/blobs/${name}`;
    const size = statSync(file).size;
    const existing = await headObject(cfg, bucket, key);
    if (existing && existing.size === size) {
      say(`  skip ${key} (already in ${bucket}, ${(size / 1e6).toFixed(1)} MB)`);
      continue;
    }
    const parts = size > PART_SIZE ? `, ${Math.ceil(size / PART_SIZE)} parts` : "";
    say(`  put ${key} (${(size / 1e6).toFixed(1)} MB${parts})`);
    await putObject(cfg, bucket, key, file);
  }
}

function loadDescriptors(dir: string): Descriptor[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Descriptor);
}

async function finalize(
  planFile: string,
  descriptorsDir: string,
  outDir: string,
  bucket: string,
  skipUpload: boolean,
  skipSources: boolean,
  skipOptionalFea: boolean,
): Promise<void> {
  const plan = JSON.parse(readFileSync(planFile, "utf8")) as ReleasePlan;
  const descriptors = loadDescriptors(descriptorsDir);

  let appArtifact: Artifact | undefined;
  const systems: Partial<Record<System, Partial<Record<AnySystemLayerSlot, Artifact>>>> = {};
  for (const sys of SYSTEMS) systems[sys] = { ...plan.reused[sys] };

  for (const d of descriptors) {
    if (d.kind === "app") appArtifact = d.artifact;
    else if (d.system) systems[d.system]![d.kind] = d.artifact;
  }

  if (!appArtifact) fail(`missing app descriptor in ${descriptorsDir}`);
  const completeSystems: Partial<Record<System, SystemArtifacts>> = {};
  for (const sys of SYSTEMS) {
    const entry = systems[sys]!;
    for (const slot of SLOTS) {
      if (!entry[slot]) fail(`missing ${sys} ${slot} artifact (neither reused nor built)`);
    }
    if (plan.hashes[sys]?.fea && !entry.fea && !skipOptionalFea) {
      fail(`missing ${sys} fea artifact (neither reused nor built); pass --skip-optional-fea to omit it`);
    }
    completeSystems[sys] = entry as SystemArtifacts;
  }

  const manifest: ReleaseManifest = {
    schema: 1,
    version: plan.version,
    publishedAt: new Date().toISOString(),
    app: appArtifact,
    systems: completeSystems,
  };

  const appOut = join(outDir, "app");
  rmSync(appOut, { recursive: true, force: true });
  rmSync(join(outDir, "install.sh"), { force: true });
  rmSync(join(outDir, "install.ps1"), { force: true });
  mkdirSync(appOut, { recursive: true });
  writeFileSync(join(appOut, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  signManifestDir(appOut, privateKeyPem());
  say("signed app/manifest.json");

  const problems = checkManifestDir(appOut, publicKeyPem(), false);
  if (problems.length) fail(`manifest verification failed:\n  ${problems.join("\n  ")}`);

  const stageRoot = resolve(descriptorsDir, "..");
  // Verify every newly built blob matches its descriptor (and require local presence on dry runs where R2 isn't checked).
  for (const d of descriptors) {
    const file = join(stageRoot, d.artifact.file);
    if (!existsSync(file)) {
      if (skipUpload) fail(`staged blob ${d.artifact.file} is missing from ${stageRoot}`);
      continue;
    }
    const size = statSync(file).size;
    if (size !== d.artifact.size || sha256File(file) !== d.artifact.sha256) {
      fail(`staged blob ${d.artifact.file} does not match its descriptor (size or SHA-256 mismatch)`);
    }
  }
  const dmgDir = join(stageRoot, "dmg");
  const dmgFiles = existsSync(dmgDir)
    ? readdirSync(dmgDir)
        .filter((f) => f.endsWith(".dmg") && statSync(join(dmgDir, f)).isFile())
        .sort()
    : [];

  const sumLines: Array<[string, string]> = [
    ["manifest.json", sha256File(join(appOut, "manifest.json"))] as [string, string],
    ["manifest.json.sig", sha256File(join(appOut, "manifest.json.sig"))] as [string, string],
    ...allArtifacts(manifest).map((a): [string, string] => [a.file, a.sha256]),
    ...dmgFiles.map((name): [string, string] => [name, sha256File(join(dmgDir, name))]),
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  writeFileSync(join(appOut, "SHA256SUMS"), `${sumLines.map(([f, h]) => `${h}  ${f}`).join("\n")}\n`, "utf8");
  say(`wrote app/SHA256SUMS (${sumLines.length} entries)`);

  const info = installerBrand(APP);
  const pinnedNodes = Object.fromEntries(SYSTEMS.map((sys) => [sys, completeSystems[sys]!.node])) as NonNullable<Parameters<typeof writeInstallers>[1]["pinnedNodes"]>;
  writeInstallers(outDir, { ...info, pinnedNodes });
  say(`wrote install.sh and install.ps1 for ${info.baseUrl}`);

  if (!skipSources) {
    rmSync(join(outDir, "source"), { recursive: true, force: true });
    const sources = await stageSources(outDir, plan.version);
    say(`staged ${sources.length} AGPL/GPL/LGPL source file(s) under source/ for v${plan.version} (published to GitHub Releases, not R2)`);
  }

  if (skipUpload) {
    say(`skip-upload set; staged release ready in ${relative(SOURCE.root, outDir) || outDir}`);
    return;
  }

  const cfg = s3Config();
  await uploadBlobsDir(stageRoot, bucket);

  for (const name of dmgFiles) {
    const file = join(dmgDir, name);
    const size = statSync(file).size;
    say(`  put app/${name} (${(size / 1e6).toFixed(1)} MB)`);
    await putObject(cfg, bucket, `app/${name}`, file);
    if (name.endsWith("-arm64.dmg")) {
      say(`  put app/latest-arm64.dmg (${(size / 1e6).toFixed(1)} MB)`);
      await putObject(cfg, bucket, "app/latest-arm64.dmg", file);
    }
  }

  // Every blob manifest.json names is in R2 before a pointer names it.
  const artifacts = allArtifacts(manifest);
  say(`verifying ${artifacts.length} referenced blob(s) in ${bucket}`);
  // Verify sequentially: concurrent HEAD requests have triggered transient DNS timeouts on WSL runners.
  for (const a of artifacts) {
    const key = `app/${a.file}`;
    const head = await headObject(cfg, bucket, key);
    if (!head || head.size !== a.size) {
      throw new Error(`blob ${key} missing or wrong size in ${bucket} (expected ${a.size}, got ${head?.size ?? "404"})`);
    }
  }

  // Upload pointers in atomic order: SHA256SUMS -> manifest.json.sig -> manifest.json -> installers.
  const pointers = ["app/SHA256SUMS", "app/manifest.json.sig", "app/manifest.json", "install.sh", "install.ps1"];
  say(`uploading ${pointers.length} pointer/installer file(s) to ${bucket}`);
  for (const key of pointers) {
    say(`  put ${key}`);
    await putObject(cfg, bucket, key, join(outDir, key));
  }
  say(`published release ${manifest.version} to ${bucket}`);
}

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function main([command, ...args]: string[]) {
  const cwd = process.env.INIT_CWD ?? process.cwd();
  const bucket = flagValue(args, "--bucket") ?? defaultBucket();
  if (command === "plan") {
    const out = args[0];
    if (!out) fail("usage: publish.ts plan <plan.json> [--force] [--bucket <name>] [--skip-optional-fea]");
    await planRelease(resolve(cwd, out), bucket, args.includes("--force"), args.includes("--skip-optional-fea"));
    return;
  }
  if (command === "upload-blobs") {
    const dir = args[0];
    if (!dir) fail("usage: publish.ts upload-blobs <stage-dir> [--bucket <name>]");
    await uploadBlobsDir(resolve(cwd, dir), bucket);
    return;
  }
  if (command === "finalize") {
    const [planFile, descDir, outDir] = args;
    if (!planFile || !descDir || !outDir) {
      fail("usage: publish.ts finalize <plan.json> <descriptors-dir> <out-dir> [--bucket <name>] [--skip-upload] [--no-sources] [--skip-optional-fea]");
    }
    await finalize(
      resolve(cwd, planFile),
      resolve(cwd, descDir),
      resolve(cwd, outDir),
      bucket,
      args.includes("--skip-upload"),
      args.includes("--no-sources"),
      args.includes("--skip-optional-fea"),
    );
    return;
  }
  fail("usage: publish.ts <plan | upload-blobs | finalize> ...");
}

if (import.meta.main) {
  await main(process.argv.slice(3)).catch((e: unknown) => {
    console.error(`publish: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
