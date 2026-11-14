import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deploymentDecision, publishedVersion, revisionVersion, triggerRevision, workerVersion } from "./pages-deployment.mjs";

const oldVersion = "2026-10-08 22:23:27";
const newVersion = "2026-11-10 23:26:46";
const worker = version => `const Version = '${version}';\n`;
const changelog = version => `## [2.1.${version.replace(/\D/g, "")}] - ${version}\n\n### ADD\n`;

test("ordinary commits with an unchanged version do not deploy", () => {
  assert.equal(deploymentDecision(newVersion, newVersion, false).deploy, false);
});

test("a newer published version deploys but an older one cannot roll production back", () => {
  assert.equal(deploymentDecision(newVersion, oldVersion, false).deploy, true);
  assert.equal(deploymentDecision(oldVersion, newVersion, false).deploy, false);
});

test("missing production metadata skips automatically and allows manual deployment", () => {
  assert.equal(deploymentDecision(newVersion, null, false).deploy, false);
  assert.equal(deploymentDecision(newVersion, null, true).deploy, true);
  assert.equal(deploymentDecision(newVersion, newVersion, true).deploy, true);
});

test("a version bump requires a matching latest changelog entry", () => {
  assert.equal(publishedVersion(worker(newVersion), changelog(newVersion)), newVersion);
  assert.equal(publishedVersion(`\uFEFF${worker(newVersion)}`, `\uFEFF${changelog(newVersion)}`), newVersion);
  assert.throws(() => publishedVersion(worker(newVersion), changelog(oldVersion)), /must match/);
  assert.throws(() => publishedVersion(worker(newVersion), changelog(newVersion).replace("2.1.202611", "2.1.202612")), /must match/);
  assert.throws(() => publishedVersion("", changelog(newVersion)), /must match/);
  assert.equal(workerVersion("// no version"), null);
});

test("the checked out release has matching source and changelog versions", () => {
  const source = readFileSync(new URL("../../_worker.js", import.meta.url), "utf8");
  const history = readFileSync(new URL("../../CHANGELOG", import.meta.url), "utf8");
  assert.equal(publishedVersion(source, history), workerVersion(source));
});

test("the version change baseline is before the sync or push, never the last deployment attempt", () => {
  assert.equal(triggerRevision("workflow_run", { workflow_run: { head_sha: "before-sync" } }), "before-sync");
  assert.equal(triggerRevision("push", { before: "before-push" }), "before-push");
  assert.equal(triggerRevision("schedule", {}), null);
});

test("the version baseline can be read from the actual large worker in Git history", () => {
  const directory = fileURLToPath(new URL("../../", import.meta.url));
  const sha = execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const source = readFileSync(new URL("../../_worker.js", import.meta.url), "utf8");
  assert.equal(revisionVersion(sha, directory), workerVersion(source));
});
