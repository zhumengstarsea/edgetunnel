import assert from "node:assert/strict";
import test from "node:test";
import { backupDns, cloudflare, decryptBackup, encryptBackup, projectConfiguration, recreate, restoreDns, restoreDomains } from "./pages-rebuild.mjs";

function fixture() {
  const configuration = {
    name: "edgetunnel",
    production_branch: "main",
    deployment_configs: { production: {
      env_vars: { HOST: { type: "plain_text", value: "example.org" } },
      kv_namespaces: { KV: { namespace_id: "existing-kv" } },
    } },
  };
  return { id: "old", account: "account", configuration, domains: [{ name: "example.org" }] };
}

function fakeApi(snapshot, fail = () => {}) {
  let project = { ...structuredClone(snapshot.configuration), id: snapshot.id };
  let domains = structuredClone(snapshot.domains);
  const calls = [];
  const api = async (path, method = "GET", data) => {
    calls.push([path, method]);
    fail(path, method, calls);
    if (path === "/edgetunnel/domains") {
      if (method === "POST") domains.push(data);
      return structuredClone(domains);
    }
    if (path.startsWith("/edgetunnel/domains/") && method === "DELETE") {
      domains = domains.filter(item => !path.endsWith(item.name));
      return {};
    }
    if (method === "DELETE") { project = null; return {}; }
    if (method === "POST") project = { ...structuredClone(data), id: "new" };
    if (!project) throw Object.assign(new Error("Missing"), { status: 404 });
    return structuredClone(project);
  };
  return { api, calls, domains: () => domains };
}

test("encrypted backups round-trip and reject wrong tokens and corruption", () => {
  const snapshot = fixture();
  const encrypted = encryptBackup(snapshot, "token");
  assert.deepEqual(decryptBackup(encrypted, "token"), snapshot);
  assert.ok(!encrypted.includes(Buffer.from("example.org")));
  assert.throws(() => decryptBackup(encrypted, "wrong-token"));
  encrypted[30] ^= 1;
  assert.throws(() => decryptBackup(encrypted, "token"));
});

test("missing or redacted variables abort backup", () => {
  for (const value of [undefined, "*****", "[REDACTED]"]) {
    const snapshot = fixture();
    snapshot.configuration.deployment_configs.production.env_vars.HOST.value = value;
    assert.throws(() => projectConfiguration(snapshot.configuration), /Cannot back up/);
  }
});

test("replacement restores KV and variables and domain restoration is idempotent", async () => {
  const snapshot = fixture();
  const { api, calls, domains } = fakeApi(snapshot);
  await recreate(api, snapshot);
  await restoreDomains(api, snapshot);
  await restoreDomains(api, snapshot);
  assert.equal(calls.filter(([p, m]) => p === "/edgetunnel" && m === "DELETE").length, 1);
  assert.deepEqual(domains(), snapshot.domains);
  assert.equal((await api("/edgetunnel")).deployment_configs.production.kv_namespaces.KV.namespace_id, "existing-kv");
});

test("a concurrent project replacement aborts before deletion", async () => {
  const snapshot = fixture();
  const { api, calls } = fakeApi({ ...snapshot, id: "concurrent" });
  await assert.rejects(recreate(api, snapshot), /changed since backup/);
  assert.ok(!calls.some(([, method]) => method === "DELETE"));
});

test("failed project deletion recovers detached domains", async () => {
  const snapshot = fixture();
  const { api, domains } = fakeApi(snapshot, (p, m) => {
    if (p === "/edgetunnel" && m === "DELETE") throw new Error("Delete denied");
  });
  await assert.rejects(recreate(api, snapshot), /Delete denied/);
  assert.deepEqual(domains(), snapshot.domains);
});

test("a name conflict only retries creation, never deletion", async () => {
  const snapshot = fixture();
  let attempts = 0;
  const { api, calls } = fakeApi(snapshot, (p, m) => {
    if (p === "" && m === "POST" && ++attempts === 1) throw Object.assign(new Error("Conflict"), { status: 409 });
  });
  await recreate(api, snapshot, async () => {});
  assert.equal(attempts, 2);
  assert.equal(calls.filter(([p, m]) => p === "/edgetunnel" && m === "DELETE").length, 1);
});

test("API failures do not include potentially sensitive response messages", async () => {
  const api = cloudflare("token", "account", async () => ({
    ok: false, status: 403,
    json: async () => ({ success: false, errors: [{ code: 8000119, message: "secret-value" }] }),
  }));
  await assert.rejects(api("/edgetunnel"), error => error.message.includes("8000119") && !error.message.includes("secret-value"));
});

test("DNS repair uses the replacement hostname and preserves other record settings", async () => {
  const record = { id: "dns", name: "edgetunnel.example.org", type: "CNAME", content: "edgetunnel-old.pages.dev", ttl: 1, proxied: true };
  let patch;
  await restoreDns(async (path, method, body) => {
    assert.equal(path, "/zones/zone/dns_records/dns");
    if (method === "PATCH") { patch = body; return { ...record, ...body }; }
    return record;
  }, [{ zoneId: "zone", record }], "edgetunnel-new.pages.dev");
  assert.deepEqual(patch, { content: "edgetunnel-new.pages.dev" });
});

test("missing DNS zone aborts before a project can be replaced", async () => {
  await assert.rejects(backupDns(async () => [], "account", [{ name: "example.org" }]), /Cannot back up DNS/);
});

test("DNS backup chooses the longest matching zone", async () => {
  const records = await backupDns(async path => {
    if (path.startsWith("/zones?")) return [{ id: "parent", name: "example.org" }, { id: "child", name: "sub.example.org" }];
    assert.ok(path.startsWith("/zones/child/dns_records?"));
    return [{ id: "dns", content: "edgetunnel.pages.dev" }];
  }, "account", [{ name: "edge.sub.example.org" }]);
  assert.equal(records[0].zoneId, "child");
});

test("DNS repair refuses a record that was repurposed", async () => {
  const record = { id: "dns", name: "expected.example.org" };
  await assert.rejects(restoreDns(async () => ({ name: "other.example.org", type: "CNAME" }), [{ zoneId: "zone", record }], "edgetunnel.pages.dev"), /changed/);
});
