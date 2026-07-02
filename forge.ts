/**
 * Laravel Forge API integration for swamp.
 *
 * Models a Forge organization and exposes operations against the Forge v2
 * JSON:API (https://forge.laravel.com/api, docs at
 * https://forge.laravel.com/docs/api-reference/introduction). All routes are
 * organization-scoped (`/orgs/{organization}/…`), so the org slug is a
 * required global argument alongside the token. Responses are JSON:API
 * (`data[].attributes`) and are flattened before schema parsing; sites are
 * identified by their JSON:API string id.
 *
 * The API token is supplied through `globalArguments.apiToken`, wired to a vault
 * expression at model-creation time — never a literal token.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  type ActualSite,
  auditSites,
  type ExpectedSite,
} from "./_lib/site_audit.ts";

const GlobalArgsSchema = z.object({
  /** Forge API bearer token. Supply via a vault expression, never inline. */
  apiToken: z.string().min(1).meta({ sensitive: true }),
  /** Organization slug (v2 routes are org-scoped), e.g. "goodcraft". */
  organization: z.string().min(1),
  /** API base URL (override only for testing/proxies). */
  baseUrl: z.string().default("https://forge.laravel.com/api"),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Site/server ids: numeric in v1, JSON:API strings in v2 — accept both. */
const IdSchema = z.union([z.string(), z.number()]);
type Id = z.infer<typeof IdSchema>;

/** A single server (flattened from `GET /orgs/{org}/servers` JSON:API). */
const ServerSchema = z.object({
  id: IdSchema,
  name: z.string(),
  region: z.string().default(""),
  ip_address: z.string().default(""),
  php_version: z.string().default(""),
  provider: z.string().default(""),
  size: z.string().default(""),
}).passthrough();

/** Snapshot of every server in the organization at sync time. */
const ServersResourceSchema = z.object({
  count: z.number(),
  fetchedAt: z.iso.datetime(),
  servers: z.array(ServerSchema),
});

/** Per-site readiness entry written by `auditSite`. */
const SiteReadinessItemSchema = z.object({
  server: z.number(),
  domain: z.string(),
  expectedDirectory: z.string(),
  expectedBranch: z.string(),
  status: z.enum(["present", "missing"]),
  id: IdSchema.optional(),
  directoryMatches: z.boolean().optional(),
  branchMatches: z.boolean().optional(),
  drift: z.array(z.string()).optional(),
});

/** Readiness audit of a set of expected sites across servers. */
const SiteReadinessResourceSchema = z.object({
  ready: z.boolean(),
  fetchedAt: z.iso.datetime(),
  sites: z.array(SiteReadinessItemSchema),
  checklist: z.array(z.string()),
});

/** Per-site outcome from a provisioning run. */
const ProvisionActionSchema = z.object({
  server: z.number(),
  domain: z.string(),
  site: z.enum(["exists", "created", "would-create", "error"]),
  siteId: IdSchema.optional(),
  git: z.enum(["connected", "already", "would-connect", "error", "skipped"])
    .optional(),
  script: z.enum(["set", "would-set", "error", "skipped"]).optional(),
  detail: z.string().optional(),
});

/** Result of a provisionSite run. */
const ProvisionResultSchema = z.object({
  dryRun: z.boolean(),
  fetchedAt: z.iso.datetime(),
  actions: z.array(ProvisionActionSchema),
});

/** Non-sensitive result of a setEnv call (never stores the env content). */
const EnvResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  server: z.number(),
  domain: z.string(),
  siteId: IdSchema,
  bytes: z.number(),
  keys: z.array(z.string()),
  status: z.enum(["set", "unchanged"]),
});

/** Result of an installSsl call (LetsEncrypt certificate for the bare domain). */
const SslResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  server: z.number(),
  domain: z.string(),
  siteId: IdSchema,
  domains: z.array(z.string()),
  status: z.enum(["active", "installed", "exists", "would-install", "pending"]),
  active: z.boolean(),
  certificateId: IdSchema.optional(),
});

/** Result of a deploy call (triggers a Forge deployment). */
const DeployResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  server: z.number(),
  domain: z.string(),
  siteId: IdSchema,
  status: z.enum([
    "would-deploy",
    "triggered",
    "deploying",
    "finished",
    "failed",
  ]),
  deploymentId: IdSchema.optional(),
  commitHash: z.string().optional(),
  detail: z.string().optional(),
});

/** Latest deployment log for a site (read-only). */
const DeployLogSchema = z.object({
  fetchedAt: z.iso.datetime(),
  server: z.number(),
  domain: z.string(),
  siteId: IdSchema,
  log: z.string(),
});

/** Non-sensitive result of a setDeployScript call. */
const DeployScriptResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  server: z.number(),
  domain: z.string(),
  siteId: IdSchema,
  status: z.enum(["set", "would-set"]),
  bytes: z.number(),
});

// ---------------------------------------------------------------------------
// v2 JSON:API transport
// ---------------------------------------------------------------------------

/** A JSON:API resource object as returned by the Forge v2 API. */
interface JsonApiItem {
  id?: string;
  type?: string;
  attributes?: Record<string, unknown>;
}

/** Flatten `{id, attributes}` into one record; JSON:API `id` wins. */
function flatten(item: JsonApiItem): Record<string, unknown> {
  return { ...(item.attributes ?? {}), id: item.id ?? item.attributes?.id };
}

async function request(
  base: string,
  token: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  signal: AbortSignal,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `Forge ${method} ${path} failed: ${res.status} ${res.statusText} — ${
        text.slice(0, 300)
      }`,
    );
  }
  return await res.json().catch(() => ({})) as Record<string, unknown>;
}

/** Bound helpers for one org — every v2 route hangs off `/orgs/{slug}`. */
function forgeClient(globalArgs: GlobalArgs, signal: AbortSignal) {
  const { apiToken, baseUrl, organization } = globalArgs;
  const orgBase = `/orgs/${encodeURIComponent(organization)}`;

  const get = (path: string) =>
    request(baseUrl, apiToken, "GET", `${orgBase}${path}`, signal);
  const post = (path: string, body: Record<string, unknown>) =>
    request(baseUrl, apiToken, "POST", `${orgBase}${path}`, signal, body);
  const put = (path: string, body: Record<string, unknown>) =>
    request(baseUrl, apiToken, "PUT", `${orgBase}${path}`, signal, body);

  /** GET a paginated JSON:API collection, following `meta.next_cursor`. */
  const listAll = async (path: string): Promise<Record<string, unknown>[]> => {
    const items: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    do {
      const sep = path.includes("?") ? "&" : "?";
      // v2 cursor pagination param is `page[cursor]` (bracket-encoded).
      const page = await get(
        cursor
          ? `${path}${sep}page%5Bcursor%5D=${encodeURIComponent(cursor)}`
          : path,
      );
      for (const item of (page.data ?? []) as JsonApiItem[]) {
        items.push(flatten(item));
      }
      cursor = (page.meta as { next_cursor?: string | null })?.next_cursor ??
        null;
    } while (cursor);
    return items;
  };

  /** GET a single JSON:API resource, flattened. */
  const getOne = async (path: string): Promise<Record<string, unknown>> => {
    const payload = await get(path);
    return flatten((payload.data ?? {}) as JsonApiItem);
  };

  return { get, post, put, listAll, getOne };
}

type ForgeClient = ReturnType<typeof forgeClient>;

/** A live v2 site, mapped to the flat shape the audit/diff logic expects. */
function toActualSite(site: Record<string, unknown>): ActualSite {
  const repository = site.repository as
    | { url?: string | null; branch?: string | null }
    | null
    | undefined;
  return {
    id: site.id as Id,
    name: String(site.name ?? ""),
    directory: (site.web_directory as string | undefined) ?? undefined,
    repository: repository?.url ?? null,
    repository_branch: repository?.branch ?? null,
  };
}

/** List a server's sites in the flat `ActualSite` shape. */
async function listSites(
  client: ForgeClient,
  server: number,
): Promise<ActualSite[]> {
  const sites = await client.listAll(`/servers/${server}/sites`);
  return sites.map(toActualSite);
}

/** Find a site by domain on a server, throwing when absent. */
async function findSite(
  client: ForgeClient,
  server: number,
  domain: string,
): Promise<ActualSite> {
  const site = (await listSites(client, server)).find(
    (s) => s.name.trim().toLowerCase() === domain.trim().toLowerCase(),
  );
  if (!site) throw new Error(`no site ${domain} on server ${server}`);
  return site;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Execution context passed by swamp to every method. */
interface MethodContext {
  globalArgs: GlobalArgs;
  signal: AbortSignal;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** Laravel Forge organization model (Forge API v2). */
export const model = {
  type: "@goodcraft/forge",
  version: "2026.07.02.4",
  globalArguments: GlobalArgsSchema,
  resources: {
    "servers": {
      description: "Snapshot of the servers in the Forge organization",
      schema: ServersResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "siteReadiness": {
      description: "Readiness audit of a set of expected sites across servers",
      schema: SiteReadinessResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "provisionResult": {
      description: "Outcome of the last provisionSite run",
      schema: ProvisionResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "envResult": {
      description: "Non-sensitive summary of the last setEnv call (no secrets)",
      schema: EnvResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "sslResult": {
      description:
        "Outcome of the last installSsl call (LetsEncrypt certificate)",
      schema: SslResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "deployResult": {
      description: "Outcome of the last deploy call",
      schema: DeployResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "deployLog": {
      description: "Latest deployment log for a site (read-only)",
      schema: DeployLogSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "deployScriptResult": {
      description: "Outcome of the last setDeployScript call",
      schema: DeployScriptResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    sync: {
      description:
        "List all servers in the Forge organization (read-only, v2 API)",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: MethodContext,
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const client = forgeClient(context.globalArgs, context.signal);

        const servers = z.array(ServerSchema).parse(
          await client.listAll("/servers"),
        );

        context.logger.info("Synced {count} Forge servers", {
          count: servers.length,
        });

        const handle = await context.writeResource("servers", "servers", {
          count: servers.length,
          fetchedAt: new Date().toISOString(),
          servers,
        });

        return { dataHandles: [handle] };
      },
    },
    auditSite: {
      description:
        "Detect which expected sites exist across servers (read-only; ready=true means all present)",
      arguments: z.object({
        sites: z.array(z.object({
          server: z.number(),
          domain: z.string(),
          directory: z.string(),
          branch: z.string(),
        })).min(1),
      }),
      execute: async (
        args: { sites: ExpectedSite[] },
        context: MethodContext,
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const client = forgeClient(context.globalArgs, context.signal);

        const serverIds = [...new Set(args.sites.map((s) => s.server))];
        const actualByServer: Record<number, ActualSite[]> = {};
        for (const id of serverIds) {
          actualByServer[id] = await listSites(client, id);
        }

        const readiness = auditSites(args.sites, actualByServer);

        context.logger.info(
          "Site audit: ready={ready}, {missing} item(s) to reconcile",
          { ready: readiness.ready, missing: readiness.checklist.length },
        );

        const handle = await context.writeResource(
          "siteReadiness",
          "site-readiness",
          {
            ...readiness,
            fetchedAt: new Date().toISOString(),
          },
        );

        return { dataHandles: [handle] };
      },
    },
    provisionSite: {
      description:
        "Idempotently provision sites: v2 creates the site with git attached in one call (type laravel, custom domain), then sets the deploy script. composer=false by default (monorepos without a root composer.json). dryRun=true (default) plans without writing. First deploy is out of scope (needs .env + DNS); use installSsl for certificates.",
      arguments: z.object({
        repository: z.string().min(1),
        dryRun: z.boolean().default(true),
        composer: z.boolean().default(false),
        sites: z.array(z.object({
          server: z.number(),
          domain: z.string(),
          directory: z.string(),
          branch: z.string(),
          deployScript: z.string().optional(),
        })).min(1),
      }),
      execute: async (
        args: {
          repository: string;
          dryRun: boolean;
          composer: boolean;
          sites: Array<{
            server: number;
            domain: string;
            directory: string;
            branch: string;
            deployScript?: string;
          }>;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const client = forgeClient(context.globalArgs, context.signal);
        const { repository, dryRun } = args;

        const waitForInstalled = async (
          server: number,
          siteId: Id,
        ): Promise<Record<string, unknown>> => {
          for (let i = 0; i < 60; i++) {
            // v2 has no GET for a single site — list and filter by id.
            const site = (await client.listAll(`/servers/${server}/sites`))
              .find((s) => String(s.id) === String(siteId));
            if (!site) {
              await sleep(5000);
              continue;
            }
            const repo = site.repository as { status?: string | null } | null;
            if (
              site.status === "installed" &&
              (!repo?.status || repo.status === "installed")
            ) {
              return site;
            }
            if (site.status === "failed" || repo?.status === "failed") {
              throw new Error(
                `site ${siteId} install failed (status=${site.status}, repository=${repo?.status})`,
              );
            }
            await sleep(5000);
          }
          throw new Error(`site ${siteId} did not reach 'installed' in time`);
        };

        const serverIds = [...new Set(args.sites.map((s) => s.server))];
        const existing: Record<number, ActualSite[]> = {};
        for (const id of serverIds) {
          existing[id] = await listSites(client, id);
        }

        const actions: Array<z.infer<typeof ProvisionActionSchema>> = [];

        for (const site of args.sites) {
          const live = existing[site.server]?.find(
            (a) =>
              a.name.trim().toLowerCase() === site.domain.trim().toLowerCase(),
          );
          const action: z.infer<typeof ProvisionActionSchema> = {
            server: site.server,
            domain: site.domain,
            site: live ? "exists" : (dryRun ? "would-create" : "created"),
            siteId: live?.id,
          };

          // Plan-only path.
          if (dryRun) {
            action.git = live?.repository ? "already" : "would-connect";
            if (site.deployScript) action.script = "would-set";
            actions.push(action);
            continue;
          }

          let stage: "site" | "script" = "site";
          try {
            if (live) {
              action.git = live.repository ? "already" : "skipped";
            } else {
              // v2 creates the site with the repository attached in one call.
              const created = await client.post(
                `/servers/${site.server}/sites`,
                {
                  type: "laravel",
                  domain_mode: "custom",
                  name: site.domain,
                  www_redirect_type: "none",
                  allow_wildcard_subdomains: false,
                  web_directory: site.directory,
                  php_version: "php84",
                  is_isolated: false,
                  zero_downtime_deployments: false,
                  source_control_provider: "github",
                  repository,
                  branch: site.branch,
                  install_composer_dependencies: args.composer,
                },
              );
              const newId = flatten((created.data ?? {}) as JsonApiItem)
                .id as Id;
              action.siteId = newId;
              await waitForInstalled(site.server, newId);
              action.git = "connected";
            }

            stage = "script";
            if (site.deployScript && action.siteId !== undefined) {
              await client.put(
                `/servers/${site.server}/sites/${action.siteId}/deployments/script`,
                { content: site.deployScript },
              );
              action.script = "set";
            }
          } catch (e) {
            action.detail = e instanceof Error ? e.message : String(e);
            if (stage === "site") action.site = "error";
            else action.script = "error";
          }

          actions.push(action);
        }

        context.logger.info(
          "provisionSite ({mode}): {n} site action(s)",
          { mode: dryRun ? "dry-run" : "LIVE", n: actions.length },
        );

        const handle = await context.writeResource(
          "provisionResult",
          "provision",
          {
            dryRun,
            fetchedAt: new Date().toISOString(),
            actions,
          },
        );

        return { dataHandles: [handle] };
      },
    },
    setEnv: {
      description:
        "Write a site's .env from supplied content (pass `env` as a vault expression so secrets never appear in args/logs). Stores only key names + byte count, never values.",
      arguments: z.object({
        server: z.number(),
        domain: z.string().min(1),
        env: z.string().min(1),
      }),
      execute: async (
        args: { server: number; domain: string; env: string },
        context: MethodContext,
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const client = forgeClient(context.globalArgs, context.signal);
        const site = await findSite(client, args.server, args.domain);

        // v2 env endpoint is JSON:API — content lives in attributes.content.
        const current = String(
          (await client.getOne(
            `/servers/${args.server}/sites/${site.id}/environment`,
          )).content ?? "",
        );

        const status: "set" | "unchanged" = current.trim() === args.env.trim()
          ? "unchanged"
          : "set";
        if (status === "set") {
          await client.put(
            `/servers/${args.server}/sites/${site.id}/environment`,
            { environment: args.env },
          );
        }

        // Extract KEY NAMES only — never persist or log values.
        const keys = args.env
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("#") && l.includes("="))
          .map((l) => l.slice(0, l.indexOf("=")).trim())
          .filter(Boolean);

        context.logger.info(
          "setEnv {domain}: {status}, {n} keys, {bytes} bytes",
          {
            domain: args.domain,
            status,
            n: keys.length,
            bytes: args.env.length,
          },
        );

        const handle = await context.writeResource(
          "envResult",
          `env-${args.domain}`,
          {
            fetchedAt: new Date().toISOString(),
            server: args.server,
            domain: args.domain,
            siteId: site.id,
            bytes: args.env.length,
            keys,
            status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    installSsl: {
      description:
        "Obtain and install a LetsEncrypt SSL certificate for a site's bare (non-www) domain via the v2 domain-record flow. Idempotent (skips when the domain record already has an active certificate). DNS must already point at the server. dryRun=true (default) plans without requesting a certificate.",
      arguments: z.object({
        server: z.number(),
        domain: z.string().min(1),
        domains: z.array(z.string()).default([]),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: {
          server: number;
          domain: string;
          domains: string[];
          dryRun: boolean;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const client = forgeClient(context.globalArgs, context.signal);
        const site = await findSite(client, args.server, args.domain);

        // v2 hangs certificates off the site's domain records.
        const domains = await client.listAll(
          `/servers/${args.server}/sites/${site.id}/domains`,
        );
        const record = domains.find(
          (d) =>
            String(d.name ?? "").trim().toLowerCase() ===
              args.domain.trim().toLowerCase(),
        );
        if (!record) {
          throw new Error(
            `no domain record ${args.domain} on site ${site.id}`,
          );
        }

        const certsPath =
          `/servers/${args.server}/sites/${site.id}/domains/${record.id}/certificates`;

        const listCerts = () => client.listAll(certsPath);
        const isInstalled = (c: Record<string, unknown>) =>
          c.status === "installed" || c.active === true;

        const existing = (await listCerts()).find(isInstalled);

        let status: z.infer<typeof SslResultSchema>["status"];
        let active = false;
        let certificateId: Id | undefined;

        if (existing) {
          status = "exists";
          active = true;
          certificateId = existing.id as Id;
        } else if (args.dryRun) {
          status = "would-install";
        } else {
          const created = await client.post(certsPath, {
            type: "letsencrypt",
            enable: true,
            letsencrypt: {},
          });
          certificateId = flatten((created.data ?? {}) as JsonApiItem).id as
            | Id
            | undefined;

          // LetsEncrypt issuance + install is async — poll until installed.
          status = "pending";
          for (let i = 0; i < 40; i++) {
            await sleep(5000);
            const cert = (await listCerts()).find((c) =>
              certificateId !== undefined
                ? c.id === certificateId
                : isInstalled(c)
            );
            if (cert && isInstalled(cert)) {
              active = true;
              status = "active";
              break;
            }
          }
        }

        context.logger.info("installSsl {domain} (non-www): {status}", {
          domain: args.domain,
          status,
        });

        const handle = await context.writeResource(
          "sslResult",
          `ssl-${args.domain}`,
          {
            fetchedAt: new Date().toISOString(),
            server: args.server,
            domain: args.domain,
            siteId: site.id,
            domains: args.domains.length > 0 ? args.domains : [args.domain],
            status,
            active,
            certificateId,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    deploy: {
      description:
        "Trigger a Forge deployment for a site (runs its deploy script) and optionally poll until it finishes. dryRun=true (default) plans without deploying.",
      arguments: z.object({
        server: z.number(),
        domain: z.string().min(1),
        wait: z.boolean().default(true),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: {
          server: number;
          domain: string;
          wait: boolean;
          dryRun: boolean;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const client = forgeClient(context.globalArgs, context.signal);
        const site = await findSite(client, args.server, args.domain);
        const deploymentsPath =
          `/servers/${args.server}/sites/${site.id}/deployments`;

        let status:
          | "would-deploy"
          | "triggered"
          | "deploying"
          | "finished"
          | "failed";
        let deploymentId: Id | undefined;
        let commitHash: string | undefined;
        let detail: string | undefined;

        if (args.dryRun) {
          status = "would-deploy";
        } else {
          const created = await client.post(deploymentsPath, {});
          const deployment = flatten((created.data ?? {}) as JsonApiItem);
          deploymentId = deployment.id as Id | undefined;
          status = "triggered";

          if (args.wait) {
            // v2 statuses: pending | queued | deploying | finished | failed |
            // failed-build | cancelled.
            for (let i = 0; i < 60; i++) {
              await sleep(5000);
              const current = deploymentId !== undefined
                ? await client.getOne(`${deploymentsPath}/${deploymentId}`)
                : (await client.listAll(deploymentsPath))[0];
              if (!current) continue;

              deploymentId = (current.id as Id | undefined) ?? deploymentId;
              // v2 nests commit info: `commit: { hash, author, message, branch }`.
              commitHash =
                ((current.commit as { hash?: string | null } | null | undefined)
                  ?.hash ?? undefined) ?? commitHash;
              const s = String(current.status ?? "");
              if (["pending", "queued", "deploying"].includes(s)) {
                status = "deploying";
                continue;
              }
              status = s === "finished" ? "finished" : "failed";
              if (status === "failed") {
                detail = `deploy reported ${s} — check the Forge deploy log`;
              }
              break;
            }
          }
        }

        context.logger.info("deploy {domain}: {status}", {
          domain: args.domain,
          status,
        });

        const handle = await context.writeResource(
          "deployResult",
          `deploy-${args.domain}`,
          {
            fetchedAt: new Date().toISOString(),
            server: args.server,
            domain: args.domain,
            siteId: site.id,
            status,
            deploymentId,
            commitHash,
            detail,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    deployLog: {
      description:
        "Fetch the latest deployment log for a site (read-only) — useful for diagnosing a failed deploy.",
      arguments: z.object({
        server: z.number(),
        domain: z.string().min(1),
      }),
      execute: async (
        args: { server: number; domain: string },
        context: MethodContext,
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const client = forgeClient(context.globalArgs, context.signal);
        const site = await findSite(client, args.server, args.domain);
        const deploymentsPath =
          `/servers/${args.server}/sites/${site.id}/deployments`;

        const deployments = await client.listAll(deploymentsPath);
        const latest = deployments[0];

        let log = "(no deployments yet)";
        if (latest?.id !== undefined) {
          const payload = await client.getOne(
            `${deploymentsPath}/${latest.id}/log`,
          );
          log = String(
            payload.content ?? payload.output ?? payload.log ??
              JSON.stringify(payload),
          );
        }

        context.logger.info("deployLog {domain}: {bytes} bytes", {
          domain: args.domain,
          bytes: log.length,
        });

        const handle = await context.writeResource(
          "deployLog",
          `deploylog-${args.domain}`,
          {
            fetchedAt: new Date().toISOString(),
            server: args.server,
            domain: args.domain,
            siteId: site.id,
            log,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    setDeployScript: {
      description:
        "Set a site's deployment script (PUT). dryRun=true (default) plans without writing.",
      arguments: z.object({
        server: z.number(),
        domain: z.string().min(1),
        script: z.string().min(1),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: {
          server: number;
          domain: string;
          script: string;
          dryRun: boolean;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const client = forgeClient(context.globalArgs, context.signal);
        const site = await findSite(client, args.server, args.domain);

        const status: "set" | "would-set" = args.dryRun ? "would-set" : "set";
        if (!args.dryRun) {
          await client.put(
            `/servers/${args.server}/sites/${site.id}/deployments/script`,
            { content: args.script },
          );
        }

        context.logger.info("setDeployScript {domain}: {status}", {
          domain: args.domain,
          status,
        });

        const handle = await context.writeResource(
          "deployScriptResult",
          `deployscript-${args.domain}`,
          {
            fetchedAt: new Date().toISOString(),
            server: args.server,
            domain: args.domain,
            siteId: site.id,
            status,
            bytes: args.script.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
