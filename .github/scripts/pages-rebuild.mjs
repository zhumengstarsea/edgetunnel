import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const projectName = "edgetunnel";

export function projectConfiguration(project) {
  if (project.name !== projectName || project.source) {
    throw new Error("Rebuild requires the edgetunnel Direct Upload project.");
  }
  if (!project.production_branch || !project.deployment_configs?.production) {
    throw new Error("Project production configuration is incomplete.");
  }
  for (const [environment, config] of Object.entries(project.deployment_configs)) {
    for (const [name, variable] of Object.entries(config.env_vars ?? {})) {
      if (typeof variable.value !== "string" || /^(?:\*+|\[redacted\])$/i.test(variable.value)) {
        throw new Error(`Cannot back up ${environment} variable ${name}; deletion aborted.`);
      }
    }
  }
  return {
    name: projectName,
    production_branch: project.production_branch,
    build_config: project.build_config,
    deployment_configs: project.deployment_configs,
  };
}

export function encryptBackup(snapshot, token) {
  const key = createHash("sha256").update(`pages-rebuild-v1:${token}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(snapshot)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

export function decryptBackup(buffer, token) {
  const key = createHash("sha256").update(`pages-rebuild-v1:${token}`).digest();
  const decipher = createDecipheriv("aes-256-gcm", key, buffer.subarray(0, 12));
  decipher.setAuthTag(buffer.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString());
}

export function cloudflare(token, account, fetchRequest = fetch) {
  const root = account === null
    ? "https://api.cloudflare.com/client/v4"
    : `https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects`;
  return async (path, method = "GET", data) => {
    const response = await fetchRequest(`${root}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(30000),
    });
    const body = await response.json();
    if (!response.ok || !body.success) {
      // Error messages can echo environment values. Log only codes and HTTP status.
      const error = new Error(`Pages ${method} failed: HTTP ${response.status}, codes ${(body.errors ?? []).map(e => e.code).join(",")}`);
      error.status = response.status;
      throw error;
    }
    return body.result;
  };
}

export async function backupDns(api, account, domains) {
  if (!domains.length) return [];
  const zones = [];
  for (let page = 1; ; page++) {
    const batch = await api(`/zones?account.id=${account}&per_page=50&page=${page}`);
    zones.push(...batch);
    if (batch.length < 50) break;
  }
  const records = [];
  for (const domain of domains) {
    const zone = zones.filter(item => domain.name === item.name || domain.name.endsWith(`.${item.name}`))
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (!zone) throw new Error(`Cannot back up DNS for ${domain.name}; deletion aborted.`);
    const matches = await api(`/zones/${zone.id}/dns_records?type=CNAME&name=${encodeURIComponent(domain.name)}`);
    if (matches.length !== 1 || !matches[0].content.replace(/\.$/, "").endsWith(".pages.dev")) {
      throw new Error(`Expected one Pages CNAME for ${domain.name}; deletion aborted.`);
    }
    records.push({ zoneId: zone.id, record: matches[0] });
  }
  return records;
}

export async function restoreDns(api, records, target) {
  if (!/^[a-z0-9-]+\.pages\.dev$/.test(target ?? "")) throw new Error("Invalid Pages DNS target.");
  for (const { zoneId, record } of records) {
    const path = `/zones/${zoneId}/dns_records/${record.id}`;
    const current = await api(path);
    if (current.name !== record.name || current.type !== "CNAME") throw new Error("DNS record changed; update aborted.");
    if (![record.content.replace(/\.$/, ""), target].includes(current.content.replace(/\.$/, ""))) {
      throw new Error("DNS target changed since backup; update aborted.");
    }
    // PATCH preserves TTL, proxy status, comments, tags and other DNS settings.
    const updated = await api(path, "PATCH", { content: target });
    if (updated.content.replace(/\.$/, "") !== target) throw new Error(`DNS update failed for ${record.name}.`);
  }
}

export async function restoreDomains(api, snapshot) {
  const path = `/${projectName}/domains`;
  const existing = await api(path);
  for (const domain of snapshot.domains) {
    if (!existing.some(item => item.name === domain.name)) {
      await api(path, "POST", { name: domain.name });
    }
  }
}

export async function recreate(api, snapshot, pause = delay) {
  const path = `/${projectName}`;
  const current = await api(path);
  if (current.id !== snapshot.id) throw new Error("Project changed since backup; deletion aborted.");
  // Revalidate the saved configuration before the first destructive request.
  projectConfiguration(snapshot.configuration);
  try {
    for (const domain of snapshot.domains) {
      await api(`${path}/domains/${encodeURIComponent(domain.name)}`, "DELETE");
    }
    await api(path, "DELETE");
  } catch (error) {
    // A failed delete may still have taken effect. Inspect before recovering.
    try {
      await api(path);
      await restoreDomains(api, snapshot);
    } catch (recoveryError) {
      if (recoveryError.status !== 404) throw recoveryError;
    }
    throw error;
  }
  let replacement;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      replacement = await api("", "POST", snapshot.configuration);
      break;
    } catch (error) {
      // Never repeat deletion. Only retry name availability after confirmed deletion.
      if (error.status !== 409 || attempt === 5) throw error;
      await pause(5000);
    }
  }
  if (!replacement?.id || replacement.id === snapshot.id) throw new Error("Cloudflare did not create a replacement project.");
  const restored = await api(path);
  const expected = snapshot.configuration.deployment_configs;
  for (const [environment, config] of Object.entries(expected)) {
    for (const [name, binding] of Object.entries(config.kv_namespaces ?? {})) {
      if (restored.deployment_configs?.[environment]?.kv_namespaces?.[name]?.namespace_id !== binding.namespace_id) {
        throw new Error(`KV binding ${environment}/${name} was not restored.`);
      }
    }
    for (const name of Object.keys(config.env_vars ?? {})) {
      if (!restored.deployment_configs?.[environment]?.env_vars?.[name]) throw new Error(`Variable ${environment}/${name} was not restored.`);
    }
  }
  console.log("Created replacement edgetunnel project and restored configuration.");
}

export async function main() {
  const [command, backupPath] = process.argv.slice(2);
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !/^[a-f0-9]{32}$/i.test(account ?? "") || !backupPath) throw new Error("Missing Cloudflare credentials or backup path.");
  const api = cloudflare(token, account);
  const dns = cloudflare(token, null);
  if (command === "backup") {
    const project = await api(`/${projectName}`);
    const configuration = projectConfiguration(project);
    const domains = await api(`/${projectName}/domains`);
    const dnsRecords = await backupDns(dns, account, domains);
    const snapshot = { account, id: project.id, configuration, domains, dnsRecords, subdomain: project.subdomain };
    const encrypted = encryptBackup(snapshot, token);
    decryptBackup(encrypted, token);
    writeFileSync(backupPath, encrypted, { mode: 0o600, flag: "wx" });
    console.log(`Encrypted configuration backup created; ${domains.length} domain(s). Keep the current API token to decrypt it.`);
    return;
  }
  const snapshot = decryptBackup(readFileSync(backupPath), token);
  if (snapshot.account !== account) throw new Error("Backup belongs to another account.");
  projectConfiguration(snapshot.configuration);
  if (!snapshot.dnsRecords) throw new Error("Backup lacks DNS records; take a new backup first.");
  if (command === "recreate") {
    // Verify DNS write permission with the existing target before deleting Pages.
    for (const entry of snapshot.dnsRecords) {
      await restoreDns(dns, [entry], entry.record.content.replace(/\.$/, ""));
    }
    return recreate(api, snapshot);
  }
  if (command === "restore-domains" || command === "repair-dns") {
    const project = await api(`/${projectName}`);
    await restoreDns(dns, snapshot.dnsRecords, project.subdomain);
    return restoreDomains(api, snapshot);
  }
  throw new Error("Expected backup, recreate, restore-domains, or repair-dns.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
