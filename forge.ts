/**
 * Laravel Forge API integration for swamp.
 *
 * Models a Forge account and exposes operations against the Forge v1 JSON API
 * (https://forge.laravel.com/api/v1). v1 of this model ships a read-only `sync`
 * that lists the account's servers so other models/workflows can reference them
 * via CEL. Provisioning methods (create site, deploy, etc.) come next, built
 * idempotently (detect-then-create-or-skip).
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
  /** API base URL (override only for testing/proxies). */
  baseUrl: z.string().default("https://forge.laravel.com/api/v1"),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** A single server as returned by `GET /servers`. */
const ServerSchema = z.object({
  id: z.number(),
  name: z.string(),
  region: z.string().default(""),
  ip_address: z.string().default(""),
  php_version: z.string().default(""),
  provider: z.string().default(""),
  size: z.string().default(""),
  is_ready: z.boolean().default(false),
}).passthrough();

/** Snapshot of every server in the account at sync time. */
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
  id: z.number().optional(),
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
  siteId: z.number().optional(),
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
  siteId: z.number(),
  bytes: z.number(),
  keys: z.array(z.string()),
  status: z.enum(["set", "unchanged"]),
});

/** Result of an installSsl call (LetsEncrypt certificate for the bare domain). */
const SslResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  server: z.number(),
  domain: z.string(),
  siteId: z.number(),
  domains: z.array(z.string()),
  status: z.enum(["active", "installed", "exists", "would-install", "pending"]),
  active: z.boolean(),
  certificateId: z.number().optional(),
});

/** Result of a deploy call (triggers a Forge deployment). */
const DeployResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  server: z.number(),
  domain: z.string(),
  siteId: z.number(),
  status: z.enum([
    "would-deploy",
    "triggered",
    "deploying",
    "finished",
    "failed",
  ]),
  deploymentId: z.number().optional(),
  commitHash: z.string().optional(),
  detail: z.string().optional(),
});

/** Latest deployment log for a site (read-only). */
const DeployLogSchema = z.object({
  fetchedAt: z.iso.datetime(),
  server: z.number(),
  domain: z.string(),
  siteId: z.number(),
  log: z.string(),
});

/** Non-sensitive result of a setDeployScript call. */
const DeployScriptResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  server: z.number(),
  domain: z.string(),
  siteId: z.number(),
  status: z.enum(["set", "would-set"]),
  bytes: z.number(),
});

/** GET a JSON path from the Forge API, throwing on any non-2xx response. */
async function forgeGet(
  base: string,
  token: string,
  path: string,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${path}`, {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/json",
    },
    signal,
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(
      `Forge GET ${path} failed: ${res.status} ${res.statusText} — ${
        body.slice(0, 200)
      }`,
    );
  }
  return await res.json() as Record<string, unknown>;
}

/** POST a JSON body to the Forge API, throwing on any non-2xx response. */
async function forgePost(
  base: string,
  token: string,
  path: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `Forge POST ${path} failed: ${res.status} ${res.statusText} — ${
        text.slice(0, 300)
      }`,
    );
  }
  return await res.json().catch(() => ({})) as Record<string, unknown>;
}

/** PUT a JSON body to the Forge API, throwing on any non-2xx response. */
async function forgePut(
  base: string,
  token: string,
  path: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${path}`, {
    method: "PUT",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `Forge PUT ${path} failed: ${res.status} ${res.statusText} — ${
        text.slice(0, 300)
      }`,
    );
  }
  return await res.json().catch(() => ({})) as Record<string, unknown>;
}

/** Laravel Forge account model. */
export const model = {
  type: "@goodcraft/forge",
  version: "2026.06.14.3",
  globalArguments: GlobalArgsSchema,
  resources: {
    "servers": {
      description: "Snapshot of the servers in the Forge account",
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
      description: "List all servers in the Forge account (read-only)",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: {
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
        },
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const { apiToken, baseUrl } = context.globalArgs;

        const payload = await forgeGet(
          baseUrl,
          apiToken,
          "/servers",
          context.signal,
        );
        const servers = z.array(ServerSchema).parse(payload.servers ?? []);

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
        context: {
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
        },
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const { apiToken, baseUrl } = context.globalArgs;

        const serverIds = [...new Set(args.sites.map((s) => s.server))];
        const actualByServer: Record<number, ActualSite[]> = {};
        for (const id of serverIds) {
          const payload = await forgeGet(
            baseUrl,
            apiToken,
            `/servers/${id}/sites`,
            context.signal,
          );
          actualByServer[id] = (payload.sites ?? []) as ActualSite[];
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
        "Idempotently provision sites for a git monorepo: create site (project_type php), connect git with composer=false, and set the deploy script. dryRun=true (default) plans without writing. First deploy is intentionally out of scope (needs .env + DNS); use installSsl for certificates.",
      arguments: z.object({
        repository: z.string().min(1),
        dryRun: z.boolean().default(true),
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
          sites: Array<{
            server: number;
            domain: string;
            directory: string;
            branch: string;
            deployScript?: string;
          }>;
        },
        context: {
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
        },
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const { apiToken, baseUrl } = context.globalArgs;
        const { repository, dryRun } = args;
        const sleep = (ms: number) =>
          new Promise<void>((r) => setTimeout(r, ms));

        type SiteObj = {
          id: number;
          status?: string;
          repository?: string | null;
          repository_branch?: string | null;
          repository_status?: string | null;
        };
        const getSite = async (
          server: number,
          siteId: number,
        ): Promise<SiteObj> =>
          (await forgeGet(
            baseUrl,
            apiToken,
            `/servers/${server}/sites/${siteId}`,
            context.signal,
          ))
            .site as SiteObj;

        const waitForStatus = async (server: number, siteId: number) => {
          for (let i = 0; i < 30; i++) {
            const s = await getSite(server, siteId);
            if (s.status === "installed") return s;
            await sleep(3000);
          }
          throw new Error(`site ${siteId} did not reach 'installed' in time`);
        };

        // Connect git with composer=false (monorepo has no root composer.json),
        // then verify the repository sticks (a failed clone reverts it to null).
        const connectGit = async (
          server: number,
          siteId: number,
          branch: string,
        ) => {
          await forgePost(
            baseUrl,
            apiToken,
            `/servers/${server}/sites/${siteId}/git`,
            { provider: "github", repository, branch, composer: false },
            context.signal,
          );
          for (let i = 0; i < 20; i++) {
            await sleep(3000);
            const s = await getSite(server, siteId);
            if (s.repository && s.repository_status === "installed") return;
            if (!s.repository && i >= 4) {
              throw new Error(
                "git install reverted (repository cleared) — clone failed",
              );
            }
          }
          throw new Error("git install did not settle in time");
        };

        const serverIds = [...new Set(args.sites.map((s) => s.server))];
        const existing: Record<number, ActualSite[]> = {};
        for (const id of serverIds) {
          existing[id] = (await forgeGet(
            baseUrl,
            apiToken,
            `/servers/${id}/sites`,
            context.signal,
          )
            .then((p) => p.sites)) as ActualSite[] ?? [];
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

          let stage: "site" | "git" | "script" = "site";
          try {
            let siteObj: SiteObj | undefined = live
              ? await getSite(site.server, live.id)
              : undefined;

            if (!siteObj) {
              const created = await forgePost(
                baseUrl,
                apiToken,
                `/servers/${site.server}/sites`,
                {
                  domain: site.domain,
                  project_type: "php",
                  directory: site.directory,
                  php_version: "php84",
                  isolated: false,
                },
                context.signal,
              );
              const newId = (created.site as { id: number }).id;
              action.siteId = newId;
              siteObj = await waitForStatus(site.server, newId);
            }
            const siteId = action.siteId!;

            stage = "git";
            if (
              siteObj.repository && siteObj.repository_branch === site.branch
            ) {
              action.git = "already";
            } else {
              await connectGit(site.server, siteId, site.branch);
              action.git = "connected";
            }

            stage = "script";
            if (site.deployScript) {
              await forgePut(
                baseUrl,
                apiToken,
                `/servers/${site.server}/sites/${siteId}/deployment/script`,
                { content: site.deployScript },
                context.signal,
              );
              action.script = "set";
            }
          } catch (e) {
            action.detail = e instanceof Error ? e.message : String(e);
            if (stage === "site") action.site = "error";
            else if (stage === "git") action.git = "error";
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
        context: {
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
        },
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const { apiToken, baseUrl } = context.globalArgs;

        const sites = (await forgeGet(
          baseUrl,
          apiToken,
          `/servers/${args.server}/sites`,
          context.signal,
        ).then((p) => p.sites)) as ActualSite[] ?? [];
        const site = sites.find(
          (s) =>
            s.name.trim().toLowerCase() === args.domain.trim().toLowerCase(),
        );
        if (!site) {
          throw new Error(`no site ${args.domain} on server ${args.server}`);
        }

        // Raw text GET to compare; the env endpoint returns text/plain, not JSON.
        const cur = await fetch(
          `${baseUrl}/servers/${args.server}/sites/${site.id}/env`,
          {
            headers: {
              "Authorization": `Bearer ${apiToken}`,
              "Accept": "text/plain",
            },
            signal: context.signal,
          },
        );
        const current = cur.ok ? await cur.text() : "";

        const status: "set" | "unchanged" = current.trim() === args.env.trim()
          ? "unchanged"
          : "set";
        if (status === "set") {
          await forgePut(
            baseUrl,
            apiToken,
            `/servers/${args.server}/sites/${site.id}/env`,
            { content: args.env },
            context.signal,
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
        "Obtain and install a LetsEncrypt SSL certificate for a site's bare (non-www) domain. Requests the cert for the domain only — no www variant and no www redirect — and is idempotent (skips when an active installed cert already covers the domain). dryRun=true (default) plans without requesting a certificate.",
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
        context: {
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
        },
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const { apiToken, baseUrl } = context.globalArgs;
        const sleep = (ms: number) =>
          new Promise<void>((r) => setTimeout(r, ms));

        // Resolve the site by domain on the given server.
        const sites = (await forgeGet(
          baseUrl,
          apiToken,
          `/servers/${args.server}/sites`,
          context.signal,
        ).then((p) => p.sites)) as ActualSite[] ?? [];
        const site = sites.find(
          (s) =>
            s.name.trim().toLowerCase() === args.domain.trim().toLowerCase(),
        );
        if (!site) {
          throw new Error(`no site ${args.domain} on server ${args.server}`);
        }

        // Non-www by design: the cert covers the bare domain only unless the
        // caller explicitly overrides `domains`. No www.* entry is added and no
        // redirect is created.
        const certDomains = args.domains.length > 0
          ? args.domains
          : [args.domain];

        type Cert = {
          id: number;
          domain: string;
          active: boolean;
          status: string;
        };
        const listCerts = async (): Promise<Cert[]> =>
          (await forgeGet(
            baseUrl,
            apiToken,
            `/servers/${args.server}/sites/${site.id}/certificates`,
            context.signal,
          ).then((p) => p.certificates)) as Cert[] ?? [];

        // Idempotency: an active, installed cert already covering the domain.
        const covers = (c: Cert): boolean =>
          c.domain.split(",").map((d) => d.trim()).includes(args.domain);
        const existing = (await listCerts()).find(
          (c) => c.active && c.status === "installed" && covers(c),
        );

        let status: z.infer<typeof SslResultSchema>["status"];
        let active = false;
        let certificateId: number | undefined;

        if (existing) {
          status = "exists";
          active = true;
          certificateId = existing.id;
        } else if (args.dryRun) {
          status = "would-install";
        } else {
          const created = await forgePost(
            baseUrl,
            apiToken,
            `/servers/${args.server}/sites/${site.id}/certificates/letsencrypt`,
            { domains: certDomains },
            context.signal,
          );
          const cert = (created.certificate ?? {}) as Partial<Cert>;
          certificateId = cert.id;

          // LetsEncrypt issuance + install is async — poll until installed.
          status = "pending";
          if (certificateId !== undefined) {
            for (let i = 0; i < 40; i++) {
              await sleep(5000);
              const c = (await listCerts()).find((x) => x.id === certificateId);
              if (c && c.status === "installed") {
                active = c.active;
                status = c.active ? "active" : "installed";
                break;
              }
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
            domains: certDomains,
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
        context: {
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
        },
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const { apiToken, baseUrl } = context.globalArgs;
        const sleep = (ms: number) =>
          new Promise<void>((r) => setTimeout(r, ms));

        const sites = (await forgeGet(
          baseUrl,
          apiToken,
          `/servers/${args.server}/sites`,
          context.signal,
        ).then((p) => p.sites)) as ActualSite[] ?? [];
        const site = sites.find(
          (s) =>
            s.name.trim().toLowerCase() === args.domain.trim().toLowerCase(),
        );
        if (!site) {
          throw new Error(`no site ${args.domain} on server ${args.server}`);
        }

        type Deployment = {
          id: number;
          status: string;
          commit_hash?: string | null;
        };
        const latestDeployment = async (): Promise<Deployment | undefined> => {
          const history = (await forgeGet(
            baseUrl,
            apiToken,
            `/servers/${args.server}/sites/${site.id}/deployment-history`,
            context.signal,
          ).then((p) => p.deployments)) as Deployment[] ?? [];
          return [...history].sort((a, b) => b.id - a.id)[0];
        };

        let status:
          | "would-deploy"
          | "triggered"
          | "deploying"
          | "finished"
          | "failed";
        let deploymentId: number | undefined;
        let commitHash: string | undefined;
        let detail: string | undefined;

        if (args.dryRun) {
          status = "would-deploy";
        } else {
          await forgePost(
            baseUrl,
            apiToken,
            `/servers/${args.server}/sites/${site.id}/deployment/deploy`,
            {},
            context.signal,
          );
          status = "triggered";

          if (args.wait) {
            for (let i = 0; i < 60; i++) {
              await sleep(5000);
              const d = await latestDeployment();
              if (d) {
                deploymentId = d.id;
                commitHash = d.commit_hash ?? undefined;
                if (d.status !== "deploying") {
                  status = d.status === "finished" ? "finished" : "failed";
                  if (status === "failed") {
                    detail =
                      "deploy reported failed — check the Forge deploy log";
                  }
                  break;
                }
                status = "deploying";
              }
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
        context: {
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
        },
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const { apiToken, baseUrl } = context.globalArgs;

        const sites = (await forgeGet(
          baseUrl,
          apiToken,
          `/servers/${args.server}/sites`,
          context.signal,
        ).then((p) => p.sites)) as ActualSite[] ?? [];
        const site = sites.find(
          (s) =>
            s.name.trim().toLowerCase() === args.domain.trim().toLowerCase(),
        );
        if (!site) {
          throw new Error(`no site ${args.domain} on server ${args.server}`);
        }

        // The deploy-log endpoint returns text/plain, not JSON.
        const res = await fetch(
          `${baseUrl}/servers/${args.server}/sites/${site.id}/deployment/log`,
          {
            headers: {
              "Authorization": `Bearer ${apiToken}`,
              "Accept": "text/plain",
            },
            signal: context.signal,
          },
        );
        const log = res.ok
          ? await res.text()
          : `(failed to fetch deploy log: ${res.status} ${res.statusText})`;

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
        context: {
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
        },
      ): Promise<{ dataHandles: Array<{ name: string }> }> => {
        const { apiToken, baseUrl } = context.globalArgs;

        const sites = (await forgeGet(
          baseUrl,
          apiToken,
          `/servers/${args.server}/sites`,
          context.signal,
        ).then((p) => p.sites)) as ActualSite[] ?? [];
        const site = sites.find(
          (s) =>
            s.name.trim().toLowerCase() === args.domain.trim().toLowerCase(),
        );
        if (!site) {
          throw new Error(`no site ${args.domain} on server ${args.server}`);
        }

        const status: "set" | "would-set" = args.dryRun ? "would-set" : "set";
        if (!args.dryRun) {
          await forgePut(
            baseUrl,
            apiToken,
            `/servers/${args.server}/sites/${site.id}/deployment/script`,
            { content: args.script },
            context.signal,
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
