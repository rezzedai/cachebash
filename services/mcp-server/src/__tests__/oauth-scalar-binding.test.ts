/**
 * OAuth → SCALAR program binding — unit tests (no emulator required).
 *
 * Covers the pure logic behind the claude.ai web/mobile connector enablement:
 * 1. Consent-screen program allowlist (scalar | oauth only, never Grid "*"-roles)
 * 2. SCALAR's explicit capability set (no keys.*, no admin, no wildcard)
 * 3. OAuth scope enforcement on canonical (domain-prefixed) tool names
 */

import { OAUTH_PROGRAM_OPTIONS, DEFAULT_OAUTH_PROGRAM, isAllowedOAuthProgram } from "../oauth/consent";
import { isAllowedPrincipal, getAllowedEmails, getAllowedUids } from "../oauth/callback";
import { checkToolScope } from "../oauth/scopes";
import { DEFAULT_CAPABILITIES, getDefaultCapabilities } from "../middleware/capabilities";
import { isRegisteredProgram, isValidProgram, PROGRAM_REGISTRY } from "../config/programs";

describe("OAuth program binding allowlist", () => {
  it("allows only the scalar identity (generic oauth removed — SARK gate)", () => {
    expect(OAUTH_PROGRAM_OPTIONS.map((p) => p.id)).toEqual(["scalar"]);
    expect(isAllowedOAuthProgram("scalar")).toBe(true);
    expect(isAllowedOAuthProgram("oauth")).toBe(false);
  });

  it("rejects privileged Grid identities and unknowns", () => {
    for (const id of ["basher", "iso", "vector", "sark", "admin", "legacy", "dispatcher", "", "oauth", "oauth-service"]) {
      expect(isAllowedOAuthProgram(id)).toBe(false);
    }
  });

  it("pre-selects SCALAR on the consent screen", () => {
    expect(DEFAULT_OAUTH_PROGRAM).toBe("scalar");
    expect(isAllowedOAuthProgram(DEFAULT_OAUTH_PROGRAM)).toBe(true);
  });
});

describe("Owner-only principal allowlist (callback)", () => {
  const ENV_KEYS = ["OAUTH_ALLOWED_EMAILS", "OAUTH_ALLOWED_UIDS"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("both env lists unset: lists are empty and every principal is denied", () => {
    expect(getAllowedEmails()).toEqual([]);
    expect(getAllowedUids()).toEqual([]);
    expect(isAllowedPrincipal({ uid: "uid-test-owner", email: "owner@example.test", email_verified: true })).toBe(false);
    expect(isAllowedPrincipal({ uid: "uid-test-owner" })).toBe(false);
  });

  it("both env lists whitespace-only: every principal is denied", () => {
    process.env.OAUTH_ALLOWED_EMAILS = "   ";
    process.env.OAUTH_ALLOWED_UIDS = " , ";
    expect(getAllowedEmails()).toEqual([]);
    expect(getAllowedUids()).toEqual([]);
    expect(isAllowedPrincipal({ uid: "uid-test-owner", email: "owner@example.test", email_verified: true })).toBe(false);
  });

  it("uid env set: allows that uid regardless of email claims, denies others", () => {
    process.env.OAUTH_ALLOWED_UIDS = "uid-test-owner";
    expect(isAllowedPrincipal({ uid: "uid-test-owner" })).toBe(true);
    expect(isAllowedPrincipal({ uid: "uid-test-owner", email: "other@example.test", email_verified: false })).toBe(true);
    expect(isAllowedPrincipal({ uid: "uid-test-other" })).toBe(false);
  });

  it("email env set: allows a verified email (case-insensitive), denies an unverified one", () => {
    process.env.OAUTH_ALLOWED_EMAILS = "owner@example.test";
    expect(isAllowedPrincipal({ uid: "x", email: "owner@example.test", email_verified: true })).toBe(true);
    expect(isAllowedPrincipal({ uid: "x", email: "Owner@Example.Test", email_verified: true })).toBe(true);
    expect(isAllowedPrincipal({ uid: "x", email: "owner@example.test", email_verified: false })).toBe(false);
    expect(isAllowedPrincipal({ uid: "x", email: "owner@example.test" })).toBe(false);
  });

  it("rejects non-allowlisted accounts when a list is set", () => {
    process.env.OAUTH_ALLOWED_EMAILS = "owner@example.test";
    process.env.OAUTH_ALLOWED_UIDS = "uid-test-owner";
    expect(isAllowedPrincipal({ uid: "attacker", email: "evil@example.test", email_verified: true })).toBe(false);
    expect(isAllowedPrincipal({ uid: "attacker" })).toBe(false);
    expect(isAllowedPrincipal({ uid: "attacker", email: "", email_verified: true })).toBe(false);
  });

  it("parses comma lists with whitespace and case", () => {
    process.env.OAUTH_ALLOWED_EMAILS = " Alice@Example.test , bob@example.test ";
    process.env.OAUTH_ALLOWED_UIDS = "uid-1, uid-2";
    expect(getAllowedEmails()).toEqual(["alice@example.test", "bob@example.test"]);
    expect(getAllowedUids()).toEqual(["uid-1", "uid-2"]);
    expect(isAllowedPrincipal({ uid: "uid-1" })).toBe(true);
    expect(isAllowedPrincipal({ uid: "x", email: "alice@example.test", email_verified: true })).toBe(true);
  });
});

describe("SCALAR program registration", () => {
  it("is a registered program with display metadata", () => {
    expect(isRegisteredProgram("scalar")).toBe(true);
    expect(isValidProgram("scalar")).toBe(true);
    expect(PROGRAM_REGISTRY.scalar?.displayName).toBe("SCALAR");
  });
});

describe("SCALAR capability set", () => {
  const caps = getDefaultCapabilities("scalar");

  it("grants the minted operational read+write set", () => {
    for (const cap of [
      "dispatch.read", "dispatch.write",
      "relay.read", "relay.write",
      "pulse.read", "pulse.write",
      "signal.read", "signal.write",
      "gsp.read", "gsp.write",
      "state.read", "state.write",
      "sprint.read", "metrics.read", "fleet.read", "programs.read",
    ]) {
      expect(caps).toContain(cap);
    }
  });

  it("never grants wildcard, keys, audit, or programs.write", () => {
    expect(caps).not.toContain("*");
    expect(caps).not.toContain("keys.read");
    expect(caps).not.toContain("keys.write");
    expect(caps).not.toContain("audit.read");
    expect(caps).not.toContain("programs.write");
    expect(caps).not.toContain("sprint.write");
  });

  it("is strictly narrower than the WILDCARD_EQUIVALENT of the full Grid programs", () => {
    expect(DEFAULT_CAPABILITIES.orchestrator.length).toBeGreaterThan(DEFAULT_CAPABILITIES.scalar.length);
    expect(DEFAULT_CAPABILITIES.scalar).not.toContain("*");
  });
});

describe("OAuth scope enforcement on canonical tool names", () => {
  it("requires mcp:write for canonical write tools", () => {
    expect(checkToolScope("dispatch_create_task", ["mcp:read"])).toMatch(/mcp:write/);
    expect(checkToolScope("relay_send_message", ["mcp:read"])).toMatch(/mcp:write/);
    expect(checkToolScope("dispatch_create_task", ["mcp:write"])).toBeNull();
    expect(checkToolScope("dispatch_create_task", ["mcp:full"])).toBeNull();
  });

  it("allows canonical read tools with mcp:read", () => {
    expect(checkToolScope("dispatch_get_tasks", ["mcp:read"])).toBeNull();
    expect(checkToolScope("pulse_get_fleet_health", ["mcp:read"])).toBeNull();
  });

  it("requires mcp:admin for key management", () => {
    expect(checkToolScope("keys_create_key", ["mcp:full"])).toMatch(/mcp:admin/);
    expect(checkToolScope("keys_rotate_key", ["mcp:full"])).toMatch(/mcp:admin/);
    expect(checkToolScope("keys_create_key", ["mcp:admin"])).toBeNull();
  });

  it("still enforces legacy flat aliases via the explicit map", () => {
    expect(checkToolScope("create_task", ["mcp:read"])).toMatch(/mcp:write/);
    expect(checkToolScope("get_tasks", ["mcp:read"])).toBeNull();
    expect(checkToolScope("create_key", ["mcp:full"])).toMatch(/mcp:admin/);
  });

  it("permits unknown tools (capability gate still applies)", () => {
    expect(checkToolScope("totally_unknown_tool", ["mcp:read"])).toBeNull();
  });
});
