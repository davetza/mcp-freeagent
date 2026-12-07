import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { warmTokens } from "../worker/src/upstream/warmth.js";
import type { Env } from "../worker/src/env.js";

/** In-memory fake of the subset of KVNamespace that warmTokens touches. */
class FakeKV {
  store = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

function makeEnv(kv: FakeKV): Env {
  return {
    FREEAGENT_KV: kv as unknown as KVNamespace,
    OAUTH_KV: new FakeKV() as unknown as KVNamespace,
    FREEAGENT_CLIENT_ID: "test-client-id",
    FREEAGENT_CLIENT_SECRET: "test-client-secret",
    ADMIN_SECRET: "test-admin",
    STATE_SIGNING_SECRET: "test-state",
    WORKER_PUBLIC_HOST: "freeagent-mcp.test",
    DCR_RATELIMIT: { limit: async () => ({ success: true }) },
  } as Env;
}

const TOKENS_KEY = "freeagent:tokens";
const WARMTH_KEY = "freeagent:warmth";

function seedTokens(kv: FakeKV, expiresAtMs: number): void {
  kv.store.set(
    TOKENS_KEY,
    JSON.stringify({
      access_token: "old-access",
      refresh_token: "old-refresh",
      expires_at_ms: expiresAtMs,
    }),
  );
}

function readWarmth(kv: FakeKV): { lastStatus: string; detail?: string } | null {
  const raw = kv.store.get(WARMTH_KEY);
  return raw ? JSON.parse(raw) : null;
}

describe("warmTokens (scheduled cron logic)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("records no_tokens and does NOT call FreeAgent when KV is empty", async () => {
    const kv = new FakeKV();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await warmTokens(makeEnv(kv));

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readWarmth(kv)?.lastStatus).toBe("no_tokens");
  });

  it("records skipped_fresh and does NOT refresh when token is well within validity", async () => {
    const kv = new FakeKV();
    seedTokens(kv, Date.now() + 7 * 24 * 3600 * 1000); // 7 days out
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await warmTokens(makeEnv(kv));

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readWarmth(kv)?.lastStatus).toBe("skipped_fresh");
    // tokens untouched
    expect(JSON.parse(kv.store.get(TOKENS_KEY)!).access_token).toBe("old-access");
  });

  it("refreshes and persists the rotated pair when token is near expiry (<48h)", async () => {
    const kv = new FakeKV();
    seedTokens(kv, Date.now() + 1 * 3600 * 1000); // 1h out → within 48h window
    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 604800 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    await warmTokens(makeEnv(kv));

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(readWarmth(kv)?.lastStatus).toBe("refreshed");
    const saved = JSON.parse(kv.store.get(TOKENS_KEY)!);
    expect(saved.access_token).toBe("new-access");
    expect(saved.refresh_token).toBe("new-refresh"); // rotation persisted
    expect(saved.expires_at_ms).toBeGreaterThan(Date.now());
  });

  it("records invalid_grant and does NOT clear tokens when FreeAgent rejects the refresh", async () => {
    const kv = new FakeKV();
    seedTokens(kv, Date.now() + 1 * 3600 * 1000); // near expiry → triggers refresh
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    await warmTokens(makeEnv(kv));

    expect(readWarmth(kv)?.lastStatus).toBe("invalid_grant");
    // tokens left intact for the on-demand path to handle
    expect(kv.store.get(TOKENS_KEY)).toBeDefined();
    expect(JSON.parse(kv.store.get(TOKENS_KEY)!).refresh_token).toBe("old-refresh");
  });

  it("boundary: just OUTSIDE 48h (+1min) is 'fresh' (skips refresh)", async () => {
    const kv = new FakeKV();
    // +1 minute past the 48h threshold — comfortably outside even after the
    // few ms that elapse before warmTokens reads `now` (avoids a flaky
    // exact-millisecond boundary).
    seedTokens(kv, Date.now() + 48 * 3600 * 1000 + 60_000);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await warmTokens(makeEnv(kv));

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readWarmth(kv)?.lastStatus).toBe("skipped_fresh");
  });

  it("boundary: just INSIDE 48h (-1min) triggers a refresh", async () => {
    const kv = new FakeKV();
    seedTokens(kv, Date.now() + 48 * 3600 * 1000 - 60_000); // 1 min inside the window
    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 604800 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    await warmTokens(makeEnv(kv));

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(readWarmth(kv)?.lastStatus).toBe("refreshed");
  });

  it("never throws — records error status on transient failure", async () => {
    const kv = new FakeKV();
    seedTokens(kv, Date.now() + 1 * 3600 * 1000);
    const fetchSpy = vi.fn(async () =>
      new Response("upstream boom", { status: 503, headers: { "Content-Type": "text/plain" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    await expect(warmTokens(makeEnv(kv))).resolves.toBeUndefined();
    expect(readWarmth(kv)?.lastStatus).toBe("error");
  });
});
