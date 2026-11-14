import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function workerVersion(source) {
  return source.replace(/^\uFEFF/, "").match(/^const Version = ['"](\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})['"];?/m)?.[1] ?? null;
}

export function publishedVersion(source, changelog) {
  const version = workerVersion(source);
  const release = changelog.replace(/^\uFEFF/, "").match(/^## \[2\.1\.(\d{14})\] - (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s*$/m);
  if (!version || !release || release[2] !== version || release[1] !== version.replace(/\D/g, "")) {
    throw new Error("_worker.js Version and the latest CHANGELOG release must match before deployment.");
  }
  return version;
}

export function deploymentDecision(candidate, deployed, manual) {
  if (manual) return { deploy: true, reason: `Manual deployment of ${candidate}.` };
  if (!deployed) {
    return { deploy: false, reason: "Production version is unknown; skipping automatic deployment. Use Run workflow to establish a version baseline." };
  }
  return candidate > deployed
    ? { deploy: true, reason: `New published version: ${deployed} -> ${candidate}.` }
    : { deploy: false, reason: `No newer published version (${candidate}; production ${deployed}); skipping.` };
}

export function triggerRevision(eventName, event) {
  if (eventName === "workflow_run") return event.workflow_run?.head_sha;
  if (eventName === "push") return event.before;
  return null;
}

export function revisionVersion(sha, directory) {
  if (!/^[a-f0-9]{40}$/i.test(sha ?? "")) return null;
  // The upstream worker is over 5 MB, beyond Node's default 1 MiB output buffer.
  const git = (...args) => execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
  try {
    try {
      git("cat-file", "-e", `${sha}^{commit}`);
    } catch {
      git("fetch", "--no-tags", "--depth=1", "origin", sha);
    }
    return workerVersion(git("show", `${sha}:_worker.js`));
  } catch (error) {
    console.log(`Could not read a baseline commit's Version (${error.code ?? "unavailable"}); automatic deployment will be skipped.`);
    return null;
  }
}

export async function main() {
  const directory = process.env.SOURCE_DIRECTORY ?? "source";
  const version = publishedVersion(
    readFileSync(join(directory, "_worker.js"), "utf8"),
    readFileSync(join(directory, "CHANGELOG"), "utf8"),
  );
  const manual = process.env.GITHUB_EVENT_NAME === "workflow_dispatch";
  if (!manual) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const previous = revisionVersion(triggerRevision(process.env.GITHUB_EVENT_NAME, event), directory);
    if (!previous || version <= previous) {
      const reason = previous
        ? `No version increase in this update (${previous} -> ${version}); skipping deployment.`
        : "Cannot confirm a version increase in this update; skipping automatic deployment. Use Run workflow if needed.";
      appendFileSync(process.env.GITHUB_OUTPUT, "should_deploy=false\n");
      console.log(reason);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${reason}\n`);
      return;
    }
  }
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) {
    throw new Error("Add CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in repository Settings > Secrets and variables > Actions.");
  }
  if (!/^[a-f0-9]{32}$/i.test(account)) throw new Error("CLOUDFLARE_ACCOUNT_ID must be the 32-character account ID.");
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/edgetunnel`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30000),
  });
  const body = await response.json();
  if (!response.ok || !body.success || !body.result) {
    const details = (body.errors ?? []).map(error => `${error.code}: ${error.message}`).join("; ");
    throw new Error(`Cannot read Pages project edgetunnel (HTTP ${response.status}). Check the account ID, project name and token's Cloudflare Pages Edit permission. ${details}`);
  }
  const project = body.result;
  const branch = project.production_branch;
  if (typeof branch !== "string" || !/^[A-Za-z0-9._/-]+$/.test(branch)) {
    throw new Error("The production branch is missing or unsupported. Check the Pages project settings.");
  }
  const deployed = project.canonical_deployment;
  const successful = deployed?.environment === "production" && deployed.latest_stage?.status === "success";
  const baseline = !manual && successful
    ? revisionVersion(deployed.deployment_trigger?.metadata?.commit_hash, directory)
    : null;
  const decision = deploymentDecision(version, baseline, manual);
  appendFileSync(process.env.GITHUB_OUTPUT, `branch=${branch}\nshould_deploy=${decision.deploy}\n`);
  console.log(decision.reason);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${decision.reason}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
