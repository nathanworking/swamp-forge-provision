/**
 * Pure Forge site-readiness diff logic. No zod / I/O so it unit-tests directly.
 * The model's `auditSite` method fetches live sites and calls {@link auditSites}.
 *
 * @module
 */

/** A site we expect to exist on a given Forge server. */
export interface ExpectedSite {
  server: number;
  domain: string;
  directory: string;
  branch: string;
}

/** Minimal shape the diff needs from a live Forge site (`GET /servers/{id}/sites`). */
export interface ActualSite {
  id: number | string;
  name: string;
  directory?: string;
  repository?: string | null;
  repository_branch?: string | null;
}

/** Per-site readiness entry. */
export interface SiteReadinessItem {
  server: number;
  domain: string;
  expectedDirectory: string;
  expectedBranch: string;
  status: "present" | "missing";
  id?: number | string;
  /** When present, whether the live web directory matches what we expect. */
  directoryMatches?: boolean;
  /** When present, whether the live deploy branch matches what we expect. */
  branchMatches?: boolean;
  drift?: string[];
}

/** Result of auditing a set of expected sites against live server state. */
export interface SiteReadiness {
  ready: boolean;
  sites: SiteReadinessItem[];
  checklist: string[];
}

/** Normalize a domain for comparison. */
export function normalizeDomain(d: string): string {
  return d.trim().toLowerCase();
}

/**
 * Compare expected sites against the live sites on each server. A site is
 * "present" when a live site shares its domain; drift is reported when a
 * present site's web directory or deploy branch differs from expectations.
 */
export function auditSites(
  expected: ExpectedSite[],
  actualByServer: Record<number, ActualSite[]>,
): SiteReadiness {
  const sites: SiteReadinessItem[] = expected.map((e) => {
    const live = (actualByServer[e.server] ?? []).find(
      (a) => normalizeDomain(a.name) === normalizeDomain(e.domain),
    );
    if (!live) {
      return {
        server: e.server,
        domain: e.domain,
        expectedDirectory: e.directory,
        expectedBranch: e.branch,
        status: "missing",
      };
    }
    const directoryMatches = (live.directory ?? "") === e.directory;
    const branchMatches = (live.repository_branch ?? "") === e.branch;
    const drift: string[] = [];
    if (!directoryMatches) {
      drift.push(
        `directory is ${live.directory ?? "(none)"}, expected ${e.directory}`,
      );
    }
    if (!branchMatches) {
      drift.push(
        `branch is ${live.repository_branch ?? "(none)"}, expected ${e.branch}`,
      );
    }
    return {
      server: e.server,
      domain: e.domain,
      expectedDirectory: e.directory,
      expectedBranch: e.branch,
      status: "present",
      id: live.id,
      directoryMatches,
      branchMatches,
      drift: drift.length ? drift : undefined,
    };
  });

  const checklist = [
    ...sites
      .filter((s) => s.status === "missing")
      .map((s) =>
        `Create site "${s.domain}" on server ${s.server} (web dir ${s.expectedDirectory}, branch ${s.expectedBranch}).`
      ),
    ...sites
      .filter((s) => s.status === "present" && s.drift)
      .map((s) => `Reconcile drift on "${s.domain}": ${s.drift!.join("; ")}.`),
  ];

  return { ready: checklist.length === 0, sites, checklist };
}
