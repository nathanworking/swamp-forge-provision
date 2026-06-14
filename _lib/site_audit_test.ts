/**
 * Unit tests for the pure Forge site-readiness diff. No external deps.
 *
 * @module
 */
import { auditSites, type ExpectedSite } from "./site_audit.ts";

function assertEquals(actual: unknown, expected: unknown, msg?: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`${msg ?? "assertEquals"}\n  actual:   ${a}\n  expected: ${e}`);
  }
}

const expected: ExpectedSite[] = [
  { server: 10, domain: "winnowpress.dev", directory: "/site/public", branch: "staging" },
  { server: 10, domain: "app.winnowpress.dev", directory: "/app/public", branch: "staging" },
];

Deno.test("no sites exist → not ready, full checklist", () => {
  const r = auditSites(expected, { 10: [] });
  assertEquals(r.ready, false);
  assertEquals(r.checklist.length, 2);
  assertEquals(r.sites.every((s) => s.status === "missing"), true);
});

Deno.test("all present and matching → ready, ids captured", () => {
  const r = auditSites(expected, {
    10: [
      { id: 1, name: "winnowpress.dev", directory: "/site/public", repository_branch: "staging" },
      { id: 2, name: "app.winnowpress.dev", directory: "/app/public", repository_branch: "staging" },
    ],
  });
  assertEquals(r.ready, true);
  assertEquals(r.checklist.length, 0);
  assertEquals(r.sites[0].id, 1);
  assertEquals(r.sites[1].id, 2);
  assertEquals(r.sites[0].directoryMatches, true);
});

Deno.test("present but wrong directory/branch → drift reported, not ready", () => {
  const r = auditSites(expected, {
    10: [
      { id: 1, name: "winnowpress.dev", directory: "/public", repository_branch: "develop" },
      { id: 2, name: "app.winnowpress.dev", directory: "/app/public", repository_branch: "staging" },
    ],
  });
  assertEquals(r.ready, false, "drift should block readiness");
  assertEquals(r.sites[0].status, "present");
  assertEquals(r.sites[0].directoryMatches, false);
  assertEquals(r.sites[0].branchMatches, false);
  assertEquals(r.checklist.length, 1, "one drift item");
  assertEquals(r.checklist[0].includes("Reconcile drift"), true);
});

Deno.test("domain match is case-insensitive", () => {
  const r = auditSites(
    [{ server: 10, domain: "App.WinnowPress.Dev", directory: "/app/public", branch: "staging" }],
    { 10: [{ id: 9, name: "app.winnowpress.dev", directory: "/app/public", repository_branch: "staging" }] },
  );
  assertEquals(r.ready, true);
  assertEquals(r.sites[0].id, 9);
});
