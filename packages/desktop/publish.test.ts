import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { packTarGz, writeDescriptor } from "./layers.ts";
import { allArtifacts, parseManifest, type System, SYSTEMS } from "./manifest.ts";

/**
 * A release as its workflow makes one, each step a process of its own
 * (publish.ts): planned against the release that is live, its layers packed
 * and uploaded, and named in a manifest that is signed and goes live last;
 * against a stand-in for the bucket, which serves what it is given as the
 * downloads host does.
 */

const LAYERS = ["shell", "node", "engine", "deps"] as const;
/** When a layer's files were last changed, in seconds. */
const ONCE = 1_000_000_000;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** An app's release module, a bucket, and a machine to release from. */
async function releases() {
  const root = mkdtempSync(join(tmpdir(), "publish-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const bucket = new Map<string, Buffer>();
  const put: string[] = [];
  let down = false;
  const server = createServer(async (request, response) => {
    const key = decodeURIComponent(new URL(request.url!, "http://bucket").pathname).slice("/downloads/".length);
    if (down) return void response.writeHead(500).end();
    if (request.method === "PUT") {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part as Buffer);
      bucket.set(key, Buffer.concat(parts));
      put.push(key);
      return void response.writeHead(200).end();
    }
    const kept = bucket.get(key);
    if (!kept) return void response.writeHead(404).end();
    response.writeHead(200, { "content-length": kept.length }).end(request.method === "HEAD" ? undefined : kept);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (server.closeAllConnections(), server.close()));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  writeFileSync(join(root, "logo.svg"), '<svg viewBox="0 0 1 1"><path d="M0 0h1"/></svg>');
  writeFileSync(join(root, "brand.json"), JSON.stringify({ name: "Demo", id: "demo", domain: "demo.example", logo: "logo.svg", icon: "logo.svg" }));
  const module = join(root, "release.mjs");
  const releasing = (version: string, hash: string) =>
    writeFileSync(module, `export const SOURCE = { root: ${JSON.stringify(root)}, app: "." };\nexport const VERSION = "${version}";\nexport const computeSystemHashes = async () => ({ shell: "${hash}", node: "${hash}", engine: "${hash}", deps: "${hash}" });\nexport const stageSources = async () => [];\n`);

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const env = {
    ...process.env,
    S3_ENDPOINT: at,
    S3_ACCESS_KEY_ID: "key",
    S3_SECRET_ACCESS_KEY: "secret",
    R2_BUCKET: "downloads",
    DEMO_UPDATES: `${at}/downloads/app/`,
    RUNTIME_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    RUNTIME_SIGNING_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
  const stage = join(root, "stage");
  const plan = join(stage, "plan.json");
  const publish = (...args: string[]) =>
    new Promise<{ exit: number | null; said: string }>((resolve) => {
      const child = spawn(process.execPath, [join(import.meta.dirname, "publish.ts"), module, ...args], { env });
      let said = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => (said += part));
      child.once("close", (exit) => resolve({ exit, said }));
    });
  const step = async (...args: string[]) => {
    const { exit, said } = await publish(...args);
    if (exit !== 0) throw new Error(said);
  };
  /** A layer of the same files, last changed at `second`. */
  const packed = (second: number, out: string, layer: string, hash: string) => {
    const files = join(root, "files");
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, "program"), "the same program");
    for (const path of [join(files, "program"), files]) utimesSync(path, second, second);
    return packTarGz(files, out, layer, hash);
  };
  /** Packs what the plan says to. */
  const pack = (second: number) => {
    const { build } = JSON.parse(readFileSync(plan, "utf8")) as { build: Record<System, Record<(typeof LAYERS)[number], boolean>> };
    for (const system of SYSTEMS) for (const kind of LAYERS) if (build[system][kind]) writeDescriptor(stage, { kind, system, artifact: packed(second, stage, `${kind}-${system}`, "111111111111") });
    writeDescriptor(stage, { kind: "app", artifact: packed(second, stage, "app", "222222222222") });
  };
  return {
    bucket,
    put,
    plan,
    releasing,
    down: (is: boolean) => (down = is),
    /** Another time than `ONCE` that makes a layer as long as it: its size says nothing of its bytes. */
    asLong: () => {
      const size = (second: number) => packed(second, join(root, "tried"), "tried", "0").size;
      const long = size(ONCE);
      for (let second = ONCE + 1; ; second += 1) if (size(second) === long) return second;
    },
    planned: () => publish("plan", plan),
    /** Up to its files uploaded, as a release that then fails gets. */
    upload: async (second: number) => {
      rmSync(stage, { recursive: true, force: true });
      await step("plan", plan);
      pack(second);
      await step("upload-blobs", stage);
    },
    finish: () => step("finalize", plan, join(stage, "descriptors"), join(root, "out"), "--no-sources"),
    live: () => parseManifest(JSON.parse(bucket.get("app/manifest.json")!.toString("utf8"))),
  };
}

it("a release made again after one that failed names the files it uploaded itself, and the next takes the layers that did not change as they are", async () => {
  const { releasing, upload, asLong, finish, live, bucket, put } = await releases();
  releasing("1.0.0", "111111111111");
  await upload(ONCE);
  const first = [...bucket.keys()];
  expect(first).toHaveLength(13);
  await upload(asLong());
  await finish();
  const wrong = () => allArtifacts(live()).filter((a) => { const kept = bucket.get(`app/${a.file}`); return !kept || kept.length !== a.size || sha256(kept) !== a.sha256; });
  expect(allArtifacts(live())).toHaveLength(13);
  expect(wrong()).toEqual([]);
  expect(first.map((key) => bucket.get(key)!.length)).toEqual(allArtifacts(live()).map((a) => a.size));

  const before = live();
  put.length = 0;
  releasing("1.0.1", "111111111111");
  await upload(ONCE - 1);
  await finish();
  expect(live()).toMatchObject({ version: "1.0.1", systems: before.systems });
  expect(put.filter((key) => key.startsWith("app/blobs/"))).toEqual([`app/${live().app.file}`]);
  expect(wrong()).toEqual([]);
});

it("a release whose live one cannot be read stops at its plan, and builds nothing again that people have", async () => {
  const { releasing, down, planned, plan } = await releases();
  releasing("1.0.1", "111111111111");
  down(true);
  const { exit, said } = await planned();
  expect(exit).toBe(1);
  expect(said).toContain("answered 500 for manifest.json");
  expect(existsSync(plan)).toBe(false);
});

it("plans, publishes, and reuses optional fea layers across an app-only release", async () => {
  const root = mkdtempSync(join(tmpdir(), "publish-fea-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const bucket = new Map<string, Buffer>();
  const put: string[] = [];
  const server = createServer(async (request, response) => {
    const key = decodeURIComponent(new URL(request.url!, "http://bucket").pathname).slice("/downloads/".length);
    if (request.method === "PUT") {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part as Buffer);
      bucket.set(key, Buffer.concat(parts));
      put.push(key);
      return void response.writeHead(200).end();
    }
    const kept = bucket.get(key);
    if (!kept) return void response.writeHead(404).end();
    response.writeHead(200, { "content-length": kept.length }).end(request.method === "HEAD" ? undefined : kept);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (server.closeAllConnections(), server.close()));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  writeFileSync(join(root, "logo.svg"), '<svg viewBox="0 0 1 1"><path d="M0 0h1"/></svg>');
  writeFileSync(join(root, "brand.json"), JSON.stringify({ name: "Demo", id: "demo", domain: "demo.example", logo: "logo.svg", icon: "logo.svg" }));
  const module = join(root, "release.mjs");
  const writeMod = (version: string, feaHash = "333333333333") =>
    writeFileSync(
      module,
      `export const SOURCE = { root: ${JSON.stringify(root)}, app: "." };\nexport const VERSION = "${version}";\nexport const computeSystemHashes = async () => ({ shell: "111111111111", node: "111111111111", engine: "111111111111", deps: "111111111111" });\nexport const computeOptionalHashes = async () => ({ fea: "${feaHash}" });\nexport const stageSources = async () => [];\n`,
    );
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const env = {
    ...process.env,
    S3_ENDPOINT: at,
    S3_ACCESS_KEY_ID: "key",
    S3_SECRET_ACCESS_KEY: "secret",
    R2_BUCKET: "downloads",
    DEMO_UPDATES: `${at}/downloads/app/`,
    RUNTIME_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    RUNTIME_SIGNING_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
  const stage = join(root, "stage");
  const plan = join(stage, "plan.json");
  const runPublish = (...args: string[]) =>
    new Promise<{ exit: number | null; said: string }>((resolve) => {
      const child = spawn(process.execPath, [join(import.meta.dirname, "publish.ts"), module, ...args], { env });
      let said = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => (said += part));
      child.once("close", (exit) => resolve({ exit, said }));
    });
  const step = async (...args: string[]) => {
    const res = await runPublish(...args);
    if (res.exit !== 0) throw new Error(res.said);
  };
  const files = join(root, "files");
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, "program"), "the same program");
  for (const path of [join(files, "program"), files]) utimesSync(path, ONCE, ONCE);

  writeMod("1.0.0");
  await step("plan", plan);
  const plan1 = JSON.parse(readFileSync(plan, "utf8")) as { build: Record<System, Record<string, boolean>> };
  for (const system of SYSTEMS) {
    for (const kind of LAYERS) writeDescriptor(stage, { kind, system, artifact: packTarGz(files, stage, `${kind}-${system}`, "111111111111") });
    expect(plan1.build[system].fea).toBe(true);
    writeDescriptor(stage, { kind: "fea", system, artifact: packTarGz(files, stage, `fea-${system}`, "333333333333") });
  }
  writeDescriptor(stage, { kind: "app", artifact: packTarGz(files, stage, "app", "222222222222") });
  await step("upload-blobs", stage);
  await step("finalize", plan, join(stage, "descriptors"), join(root, "out"), "--no-sources");

  const live1 = parseManifest(JSON.parse(bucket.get("app/manifest.json")!.toString("utf8")));
  for (const system of SYSTEMS) expect(live1.systems[system]?.fea?.hash).toBe("333333333333");

  // Second release updates only app: fea layers must be reused automatically without re-uploading.
  rmSync(stage, { recursive: true, force: true });
  put.length = 0;
  writeMod("1.0.1");
  await step("plan", plan);
  const plan2 = JSON.parse(readFileSync(plan, "utf8")) as {
    build: Record<System, Record<string, boolean>>;
    needLinuxWin: boolean;
    needMac: boolean;
  };
  for (const system of SYSTEMS) expect(plan2.build[system].fea).toBe(false);
  expect(plan2.needLinuxWin).toBe(false);
  expect(plan2.needMac).toBe(false);
  writeDescriptor(stage, { kind: "app", artifact: packTarGz(files, stage, "app", "444444444444") });
  await step("upload-blobs", stage);
  await step("finalize", plan, join(stage, "descriptors"), join(root, "out"), "--no-sources");

  const live2 = parseManifest(JSON.parse(bucket.get("app/manifest.json")!.toString("utf8")));
  for (const system of SYSTEMS) expect(live2.systems[system]?.fea).toEqual(live1.systems[system]?.fea);
  expect(put.filter((key) => key.startsWith("app/blobs/"))).toEqual([`app/${live2.app.file}`]);

  // Third release changes ONLY the optional fea layer: both runner flags must be true, and omitting fea fails unless --skip-optional-fea is passed.
  rmSync(stage, { recursive: true, force: true });
  writeMod("1.0.2", "555555555555");
  await step("plan", plan);
  const plan3 = JSON.parse(readFileSync(plan, "utf8")) as {
    build: Record<System, Record<string, boolean>>;
    needLinuxWin: boolean;
    needMac: boolean;
  };
  for (const system of SYSTEMS) {
    for (const kind of LAYERS) expect(plan3.build[system][kind]).toBe(false);
    expect(plan3.build[system].fea).toBe(true);
  }
  expect(plan3.needLinuxWin).toBe(true);
  expect(plan3.needMac).toBe(true);

  writeDescriptor(stage, { kind: "app", artifact: packTarGz(files, stage, "app", "666666666666") });
  await step("upload-blobs", stage);
  const missingFea = await runPublish("finalize", plan, join(stage, "descriptors"), join(root, "out"), "--no-sources");
  expect(missingFea.exit).toBe(1);
  expect(missingFea.said).toContain("fea artifact (neither reused nor built); pass --skip-optional-fea to omit it");

  // Explicit --skip-optional-fea allows omitting the planned fea layer intentionally.
  await step("finalize", plan, join(stage, "descriptors"), join(root, "out"), "--no-sources", "--skip-optional-fea");
  const live3 = parseManifest(JSON.parse(bucket.get("app/manifest.json")!.toString("utf8")));
  expect(live3.version).toBe("1.0.2");
  for (const system of SYSTEMS) expect(live3.systems[system]?.fea).toBeUndefined();

  // plan --skip-optional-fea omits fea from the plan so JS-only releases skip native runners.
  rmSync(stage, { recursive: true, force: true });
  writeMod("1.0.3", "555555555555");
  await step("plan", plan, "--skip-optional-fea");
  const plan4 = JSON.parse(readFileSync(plan, "utf8")) as { needLinuxWin: boolean; needMac: boolean; hashes: Record<System, Record<string, string>> };
  expect(plan4.needLinuxWin).toBe(false);
  expect(plan4.needMac).toBe(false);
  for (const system of SYSTEMS) expect(plan4.hashes[system].fea).toBeUndefined();

  // finalize rejects a locally staged blob tampered after descriptor generation, and fails dry runs when a staged blob is missing.
  const tampered = packTarGz(files, stage, "app", "777777777777");
  writeDescriptor(stage, { kind: "app", artifact: tampered });
  writeFileSync(join(stage, tampered.file), Buffer.from("corrupted"));
  const badBlob = await runPublish("finalize", plan, join(stage, "descriptors"), join(root, "out"), "--no-sources", "--skip-upload");
  expect(badBlob.exit).toBe(1);
  expect(badBlob.said).toContain("does not match its descriptor");

  rmSync(join(stage, tampered.file), { force: true });
  const missingBlob = await runPublish("finalize", plan, join(stage, "descriptors"), join(root, "out"), "--no-sources", "--skip-upload");
  expect(missingBlob.exit).toBe(1);
  expect(missingBlob.said).toContain("is missing from");

  // plan succeeds without RUNTIME_SIGNING_KEY on a clean runner (falls back to FEED_PUBLIC_KEY when no manifest is live yet).
  const noKeyEnv = { ...env, DEMO_UPDATES: `${at}/empty/app/`, HOME: join(root, "clean-home") };
  delete (noKeyEnv as Record<string, string | undefined>).RUNTIME_SIGNING_KEY;
  delete (noKeyEnv as Record<string, string | undefined>).RUNTIME_SIGNING_PUBLIC_KEY;
  const cleanPlan = await new Promise<{ exit: number | null; said: string }>((resolve) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "publish.ts"), module, "plan", join(root, "clean-plan.json")], { env: noKeyEnv });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => (said += part));
    child.once("close", (exit) => resolve({ exit, said }));
  });
  expect(cleanPlan.exit, cleanPlan.said).toBe(0);
});
