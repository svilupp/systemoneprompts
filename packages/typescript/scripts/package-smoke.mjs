#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = await mkdtemp(join(tmpdir(), "systemoneprompts-package-"));
const packDir = join(temp, "pack");
const env = { ...process.env, TYPESAFE_API_KEY: "" };

const SMOKE = `
import { realpathSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, sep, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDefinition, createFactorEvaluator, TypeSafeClient, OpenAIDecisionsClient, GeminiDecisionsClient, CloudflareDecisionsClient } from "systemoneprompts";
import { createCachingFetch, createCachedOpenAIDecisionsClient, createCachedGeminiDecisionsClient, createCachedCloudflareDecisionsClient } from "systemoneprompts/dev";
import { runMany } from "systemoneprompts/patterns";
const def = parseDefinition('[questions.ok]\\ntype = "noul"\\ninstructions = "ok?"\\n[factors]\\nyes = { all = ["ok"] }');
if (def.questions.ok.type !== "noul") throw new Error("root export failed");
if (typeof TypeSafeClient !== "function") throw new Error("TypeSafeClient export failed");
if (!createCachingFetch || !runMany) throw new Error("subpath export failed");
if (!createFactorEvaluator(def.factorDefinitions)({ ok: { type: "noul", noul: 0.9 } }).yes) {
  throw new Error("evaluator failed");
}
const resolved = realpathSync(fileURLToPath(import.meta.resolve("systemoneprompts")));
const consumerRoot = realpathSync(dirname(fileURLToPath(import.meta.url)));
if (resolved !== consumerRoot && !resolved.startsWith(consumerRoot + sep)) {
  throw new Error(\`import resolved outside consumer: \${resolved}\`);
}
for (const Client of [TypeSafeClient, OpenAIDecisionsClient]) {
  const client = new Client({ apiKey: "consumer-test", fetch: async (url) => {
    const openai = Client === OpenAIDecisionsClient;
    if (!url.endsWith(openai ? "/v1/decisions" : "/v1/systemone")) throw new Error("wrong provider route");
    return Response.json({ model: "mock", usage: { input_tokens: 1, output_tokens: 0 }, answers: openai
      ? [{ name: "q0", type: "predicate", probability: 0.9 }]
      : { ok: { type: "noul", noul: 0.9 } } });
  } });
  const result = await client.systemOne({ state: "ok", questions: def.questions });
  if (!createFactorEvaluator(def.factorDefinitions)(result.answers).yes) throw new Error("provider normalization failed");
}
for (const [Client, factory, options] of [
  [OpenAIDecisionsClient, createCachedOpenAIDecisionsClient, {}],
  [CloudflareDecisionsClient, createCachedCloudflareDecisionsClient, { accountId: "consumer-account", defaultModel: "clef-2" }],
  [GeminiDecisionsClient, createCachedGeminiDecisionsClient, {}],
]) {
  const dir = mkdtempSync(join(tmpdir(), "decisions-consumer-cache-"));
  try {
    let calls = 0;
    const raw = new Client({ ...options, apiKey: "consumer-test", fetch: async (url, init) => {
      calls++;
      if (Client === CloudflareDecisionsClient && !url.endsWith("/@cf/cloudflare/clef-2"))
        throw new Error("wrong Clef 2 route");
      const answers = { q0: { type: "noul", noul: 0.9 } };
      if (Client === GeminiDecisionsClient) {
        if (!url.endsWith("/v1beta/decisions") || JSON.parse(init.body).model !== "gemini-decision-2")
          throw new Error("wrong Gemini route or model");
        return Response.json({ usage: { total_input_tokens: 1, total_output_tokens: 0 }, answers });
      }
      return Response.json({ model: "mock", usage: { input_tokens: 1, output_tokens: 0 }, answers:
        Client === OpenAIDecisionsClient ? [{ name: "q0", type: "predicate", probability: 0.9 }] : answers });
    } });
    const { client } = factory({ client: raw, dir });
    const request = { state: "ok", questions: def.questions };
    await client.systemOne(request);
    const hit = await client.systemOne(request);
    if (calls !== 1 || hit.usage.input_tokens !== 0 || hit.answers.ok.noul !== 0.9)
      throw new Error("packed Decisions cache factory failed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
console.log("installed consumer: ok");
`;

function run(command, args, cwd = packageRoot) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  }
  return result.stdout;
}

function exportTargets(exports) {
  const targets = [];
  for (const conditions of Object.values(exports)) {
    if (typeof conditions === "string") targets.push(conditions);
    else {
      for (const target of Object.values(conditions)) {
        if (typeof target === "string") targets.push(target);
      }
    }
  }
  return [...new Set(targets)];
}

function packPaths(record) {
  if (!Array.isArray(record.files)) throw new Error("npm pack json missing files");
  return new Set(record.files.map((file) => String(file.path).replaceAll("\\", "/")));
}

async function writeConsumer(directory) {
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "package.json"),
    `${JSON.stringify({ name: "systemoneprompts-smoke", private: true, type: "module" }, null, 2)}\n`,
  );
  await writeFile(join(directory, "smoke.mjs"), SMOKE);
  await writeFile(
    join(directory, "ok.toml"),
    '[questions.ok]\ntype = "noul"\ninstructions = "ok?"\n',
  );
  return {
    cwd: directory,
    script: join(directory, "smoke.mjs"),
    cli: join(directory, "node_modules", "systemoneprompts", "dist", "cli", "index.js"),
    bin: join(directory, "node_modules", ".bin", "systemoneprompts"),
  };
}

async function smokeInstalled(label, consumer) {
  const { script, cli, bin } = consumer;
  run("node", [script], consumer.cwd);
  run("bun", [script], consumer.cwd);
  run(bin, ["--help"], consumer.cwd);
  run("node", [cli, "check", "ok.toml"], consumer.cwd);
  run("bun", [cli, "check", "ok.toml"], consumer.cwd);
  const source = join(consumer.cwd, "source-images");
  await mkdir(source);
  const fixture = JSON.parse(
    await readFile(join(packageRoot, "examples", "13-native-images", "assets.json"), "utf8"),
  );
  const first = Object.values(fixture)[0];
  await writeFile(join(source, "photo.png"), Buffer.from(first.data_base64, "base64"));
  await writeFile(
    join(source, "vision.toml"),
    '[assets.photo]\npath="./photo.png"\n[questions.box]\ntype="box"\ninstructions="Find <asset:photo>"\n',
  );
  const generated = join(consumer.cwd, "generated");
  const cascade = join(packageRoot, "examples", "14-model-cascade", "ticket.toml");
  run("node", [cli, "generate", cascade, "--out", generated], consumer.cwd);
  await writeFile(
    join(generated, "cascade-smoke.ts"),
    `import { CascadeClient, type CascadeModels } from "systemoneprompts";
import { providerPlan, questions, evaluateFactors } from "./ticket.generated.js";

if (providerPlan.timeoutMs !== 1000 || providerPlan.cascade.length !== 3 || providerPlan.cascade[0].model !== "jev-1.16.0" || providerPlan.cascade[1].name !== "openrouter") {
  throw new Error("Generated cascade changed");
}
export const literal: CascadeModels = {
  timeoutMs: 1000,
  models: [{ provider: "typesafe", model: "jev-1.16.0" }, { provider: "openai" }],
};
export const fromLiteral = () => new CascadeClient(literal);
export async function decide(client = new CascadeClient(providerPlan)) {
  const result = await client.systemOne({ state: { ticket: { message: "help" } }, questions });
  return evaluateFactors(result.answers).escalate;
}
`,
  );
  run("node", [cli, "generate", join(source, "vision.toml"), "--out", generated], consumer.cwd);
  run(
    join(packageRoot, "node_modules", ".bin", "tsc"),
    [
      join(generated, "vision.generated.ts"),
      join(generated, "cascade-smoke.ts"),
      "--outDir",
      join(consumer.cwd, "dist"),
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--target",
      "ES2022",
      "--skipLibCheck",
    ],
    consumer.cwd,
  );
  await cp(
    join(generated, "vision.generated.assets"),
    join(consumer.cwd, "dist", "vision.generated.assets"),
    { recursive: true },
  );
  await rm(source, { recursive: true });
  await rm(generated, { recursive: true });
  for (const runtime of ["node", "bun"]) {
    run(runtime, [join(consumer.cwd, "dist", "cascade-smoke.js")], consumer.cwd);
  }
  await writeFile(
    join(consumer.cwd, "vision-smoke.mjs"),
    'import {loadAssets} from "./dist/vision.generated.js"; const assets=await loadAssets(); if(assets["<asset:photo>"].type!=="image") throw new Error("relocated image failed"); console.log("relocated vision: ok");',
  );
  run("node", [join(consumer.cwd, "vision-smoke.mjs")], consumer.cwd);
  run("bun", [join(consumer.cwd, "vision-smoke.mjs")], consumer.cwd);
  console.error(`${label}: Node and Bun consumers OK (including relocated generated image bundle)`);
}

try {
  run("bun", ["run", "build"]);
  const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  const cliSource = await readFile(join(packageRoot, "dist", "cli", "index.js"), "utf8");
  if (!cliSource.startsWith("#!/usr/bin/env node\n")) {
    throw new Error("published CLI shebang must be #!/usr/bin/env node for npm/npx and bunx");
  }

  await mkdir(packDir, { recursive: true });
  const packJson = run("npm", [
    "pack",
    "--ignore-scripts",
    "--json",
    "--pack-destination",
    packDir,
  ]);
  const records = JSON.parse(packJson);
  if (!Array.isArray(records) || records.length !== 1 || typeof records[0]?.filename !== "string") {
    throw new Error(`unexpected npm pack output: ${packJson}`);
  }
  const record = records[0];
  const tarball = join(packDir, record.filename);
  if (record.name !== packageJson.name || record.version !== packageJson.version) {
    throw new Error("packed metadata does not match package.json");
  }

  const packed = packPaths(record);
  const required = new Set(
    exportTargets(packageJson.exports)
      .concat(Object.values(packageJson.bin ?? {}))
      .map((target) => target.replace(/^\.\//, "")),
  );
  const missing = [...required].filter((path) => !packed.has(path));
  if (missing.length) throw new Error(`packed tarball missing: ${missing.join(", ")}`);
  const leaked = [...packed].filter(
    (path) => path.startsWith("src/") || path.startsWith("tests/") || path.startsWith("scripts/"),
  );
  if (leaked.length)
    throw new Error(`packed tarball leaked development paths: ${leaked.join(", ")}`);

  const npmConsumer = await writeConsumer(join(temp, "npm-consumer"));
  const bunConsumer = await writeConsumer(join(temp, "bun-consumer"));

  run("npm", ["install", "--ignore-scripts", "--silent", tarball], npmConsumer.cwd);
  await smokeInstalled("npm pack + npm install", npmConsumer);

  run("bun", ["add", "--ignore-scripts", tarball], bunConsumer.cwd);
  await smokeInstalled("npm pack + bun add", bunConsumer);

  console.log(`Package smoke: ${record.filename} (Node and Bun)`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
