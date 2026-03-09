/**
 * Integration tests for @scoutscore/plugin-eliza
 *
 * These tests hit the LIVE ScoutScore API at https://scoutscore.ai
 * They verify that the plugin components work end-to-end with real data.
 *
 * Skipped by default. Set SCOUT_INTEGRATION=1 to run:
 *   SCOUT_INTEGRATION=1 npx vitest run src/integration.test.ts --timeout 30000
 */

import { describe, it, expect, beforeAll, beforeEach } from "vitest";

const SKIP = !process.env.SCOUT_INTEGRATION;
const describeIntegration = SKIP ? describe.skip : describe;
import type { IAgentRuntime, Memory, State, HandlerCallback } from "@elizaos/core";
import { ScoutClient, ScoutApiError } from "./client/scout-client.js";
import { ScoutCache } from "./client/cache.js";
import { transactionGuardEvaluator } from "./evaluators/transaction-guard.js";
import { trustContextProvider } from "./providers/trust-context.js";
import { trustPolicyProvider } from "./providers/trust-policy.js";
import { TrustMonitorService } from "./services/trust-monitor.js";
import { checkServiceAction } from "./actions/check-service.js";
import { checkFidelityAction } from "./actions/check-fidelity.js";
import { browseLeaderboardAction } from "./actions/browse-leaderboard.js";
import { batchScoreAction } from "./actions/batch-score.js";
import { setScoutClient, setScoutConfig } from "./runtime-store.js";
import type { ScoutPluginConfig } from "./config.js";
import type { ServiceScoreResponse } from "./client/types.js";

// ─── Test Constants ──────────────────────────────────────────────────────────

const API_BASE = "https://scoutscore.ai";

// Known domains from live data
const HIGH_TRUST_DOMAIN = "402-server.pinata-marketing-enterprise.workers.dev"; // score=100, HIGH
const ENDPOINT_DOWN_DOMAIN = "recoup-api.vercel.app"; // has ENDPOINT_DOWN flag (auto-reject)
const SCHEMA_PHANTOM_DOMAIN = "minifetch.com"; // has SCHEMA_PHANTOM flag
const MID_SCORE_DOMAIN = "ainalyst-api.xyz"; // score=100, HIGH (for batch)
const THIRD_DOMAIN = "api-dev.agents.skillfulai.io"; // score=100 (for batch)

// ─── Helpers ─────────────────────────────────────────────────────────────────

function createCache(): ScoutCache {
  return new ScoutCache({ ttlMinutes: 5, maxEntries: 100 });
}

function createClient(cache?: ScoutCache): ScoutClient {
  return new ScoutClient(
    { baseUrl: API_BASE, agentId: "integration-test", agentName: "IntegrationTestAgent" },
    cache ?? createCache()
  );
}

function createConfig(overrides: Partial<ScoutPluginConfig> = {}): ScoutPluginConfig {
  return {
    apiUrl: API_BASE,
    apiKey: "",
    minServiceScore: 50,
    autoRejectFlags: ["WALLET_SPAM_FARM", "TEMPLATE_SPAM", "ENDPOINT_DOWN"],
    cacheTtl: 5,
    watchedDomains: [],
    watchInterval: 60,
    ...overrides,
  };
}

function createMockRuntime(client: ScoutClient, config: ScoutPluginConfig): IAgentRuntime {
  // Minimal mock that satisfies WeakMap key requirement + logger
  const runtime = {
    agentId: "integration-test-agent",
    logger: {
      info: (...args: any[]) => console.log("[RUNTIME]", ...args),
      warn: (...args: any[]) => console.warn("[RUNTIME]", ...args),
      error: (...args: any[]) => console.error("[RUNTIME]", ...args),
    },
    getSetting: (_key: string) => null,
  } as unknown as IAgentRuntime;

  setScoutClient(runtime, client);
  setScoutConfig(runtime, config);
  return runtime;
}

function createMessage(text: string): Memory {
  return {
    content: { text },
    userId: "test-user",
    roomId: "test-room",
    agentId: "test-agent",
  } as unknown as Memory;
}

function createCallbackCapture(): { callback: HandlerCallback; messages: string[] } {
  const messages: string[] = [];
  const callback: HandlerCallback = async (response: any) => {
    messages.push(response.text || "");
  };
  return { callback, messages };
}

// ─── FLOW 1: Transaction Guard ───────────────────────────────────────────────

describeIntegration("FLOW 1: Transaction Guard (Live API)", () => {
  let runtime: IAgentRuntime;
  let client: ScoutClient;

  beforeAll(() => {
    client = createClient();
    runtime = createMockRuntime(client, createConfig());
  });

  it("should BLOCK payment to a domain with ENDPOINT_DOWN flag (auto-reject)", async () => {
    const message = createMessage(`Pay $100 to ${ENDPOINT_DOWN_DOMAIN}`);

    // First verify validate triggers
    const shouldTrigger = await transactionGuardEvaluator.validate!(runtime, message);
    expect(shouldTrigger).toBe(true);

    // Run the handler
    const { callback, messages } = createCallbackCapture();
    const result = await transactionGuardEvaluator.handler(runtime, message, undefined, undefined, callback);

    console.log("  [TX Guard - BLOCK] Callback message:", messages[0]);
    console.log("  [TX Guard - BLOCK] Result:", JSON.stringify(result));

    // Should be blocked due to ENDPOINT_DOWN in autoRejectFlags
    expect(result).toHaveProperty("data");
    const data = (result as any).data;
    expect(data.blocked).toBe(true);
    expect(data.reason).toBe("auto_reject_flags");
    expect(messages[0]).toContain("BLOCKED");
    expect(messages[0]).toContain("ENDPOINT_DOWN");
  });

  it("should ALLOW payment to a high-trust domain", async () => {
    const message = createMessage(`Pay $50 to ${HIGH_TRUST_DOMAIN}`);

    const shouldTrigger = await transactionGuardEvaluator.validate!(runtime, message);
    expect(shouldTrigger).toBe(true);

    const { callback, messages } = createCallbackCapture();
    const result = await transactionGuardEvaluator.handler(runtime, message, undefined, undefined, callback);

    console.log("  [TX Guard - ALLOW] Callback message:", messages[0]);
    console.log("  [TX Guard - ALLOW] Result:", JSON.stringify(result));

    const data = (result as any).data;
    expect(data.blocked).toBe(false);
    expect(data.warning).toBe(false);
  });

  it("should WARN when payment amount exceeds max transaction for a CAUTION domain", async () => {
    // We need a domain with score 25-49 (CAUTION verdict, max $100)
    // Use SCHEMA_PHANTOM_DOMAIN but override config to set minServiceScore low
    const lowThresholdConfig = createConfig({ minServiceScore: 10 });
    const lowThresholdRuntime = createMockRuntime(client, lowThresholdConfig);

    // Try with a huge amount on the high-trust domain (max is $5000)
    const message = createMessage(`Pay $10000 to ${HIGH_TRUST_DOMAIN}`);
    const { callback, messages } = createCallbackCapture();
    const result = await transactionGuardEvaluator.handler(lowThresholdRuntime, message, undefined, undefined, callback);

    console.log("  [TX Guard - AMOUNT] Callback message:", messages[0]);
    console.log("  [TX Guard - AMOUNT] Result:", JSON.stringify(result));

    const data = (result as any).data;
    // $10000 exceeds even RECOMMENDED's $5000 max
    expect(data.warning).toBe(true);
    expect(data.reason).toBe("exceeds_max_transaction");
  });

  it("should not trigger on non-payment messages", async () => {
    const message = createMessage("What is the weather today?");
    const shouldTrigger = await transactionGuardEvaluator.validate!(runtime, message);
    expect(shouldTrigger).toBe(false);
  });

  it("should handle SCHEMA_PHANTOM domain (not in auto-reject list by default)", async () => {
    // SCHEMA_PHANTOM is medium severity, not in default auto-reject list
    const message = createMessage(`Pay $10 to ${SCHEMA_PHANTOM_DOMAIN}`);
    const { callback, messages } = createCallbackCapture();
    const result = await transactionGuardEvaluator.handler(runtime, message, undefined, undefined, callback);

    console.log("  [TX Guard - PHANTOM] Callback message:", messages[0]);
    console.log("  [TX Guard - PHANTOM] Result:", JSON.stringify(result));

    const data = (result as any).data;
    // SCHEMA_PHANTOM is NOT in default autoRejectFlags, so should not be blocked
    expect(data.blocked).toBe(false);
  });

  it("should BLOCK SCHEMA_PHANTOM when added to auto-reject list", async () => {
    const strictConfig = createConfig({
      autoRejectFlags: ["WALLET_SPAM_FARM", "TEMPLATE_SPAM", "ENDPOINT_DOWN", "SCHEMA_PHANTOM"],
    });
    const strictRuntime = createMockRuntime(client, strictConfig);

    const message = createMessage(`Pay $10 to ${SCHEMA_PHANTOM_DOMAIN}`);
    const { callback, messages } = createCallbackCapture();
    const result = await transactionGuardEvaluator.handler(strictRuntime, message, undefined, undefined, callback);

    console.log("  [TX Guard - PHANTOM STRICT] Callback message:", messages[0]);
    console.log("  [TX Guard - PHANTOM STRICT] Result:", JSON.stringify(result));

    const data = (result as any).data;
    expect(data.blocked).toBe(true);
    expect(data.reason).toBe("auto_reject_flags");
  });
});

// ─── FLOW 2: Trust Context Provider ─────────────────────────────────────────

describeIntegration("FLOW 2: Trust Context Provider (Live API)", () => {
  let runtime: IAgentRuntime;
  let client: ScoutClient;

  beforeAll(() => {
    client = createClient();
    runtime = createMockRuntime(client, createConfig());
  });

  it("should return trust data for a known domain", async () => {
    const message = createMessage(`Tell me about ${HIGH_TRUST_DOMAIN}`);
    const result = await trustContextProvider.get!(runtime, message, {} as State);

    console.log("  [Trust Context] Text:", result.text);
    console.log("  [Trust Context] Values:", JSON.stringify(result.values));

    expect(result.text).toContain(HIGH_TRUST_DOMAIN);
    expect(result.text).toContain("Score");
    expect(result.text).toContain("Verdict");

    // Verify values match
    expect(result.values).toHaveProperty("scoutTrustData");
    const trustData = (result.values as any).scoutTrustData[HIGH_TRUST_DOMAIN];
    expect(trustData).toBeDefined();
    expect(trustData.score).toBeGreaterThanOrEqual(75);
    expect(trustData.level).toBe("HIGH");

    // Cross-verify: call API directly and compare
    const directResult = await client.getServiceScore(HIGH_TRUST_DOMAIN);
    expect(trustData.score).toBe(directResult.score);
    expect(trustData.level).toBe(directResult.level);
    expect(trustData.verdict).toBe(directResult.recommendation.verdict);
  });

  it("should handle message with no domains", async () => {
    const message = createMessage("Hello, how are you?");
    const result = await trustContextProvider.get!(runtime, message, {} as State);

    expect(result.text).toBe("");
  });

  it("should handle message with unknown domain gracefully", async () => {
    const message = createMessage("Check totally-fake-nonexistent-domain-xyz123.com");
    const result = await trustContextProvider.get!(runtime, message, {} as State);

    console.log("  [Trust Context - Unknown] Text:", result.text);

    expect(result.text).toContain("Unable to fetch");
  });
});

// ─── FLOW 3: Trust Monitor Service ──────────────────────────────────────────

describeIntegration("FLOW 3: Trust Monitor Service (Live API)", () => {
  it("should initialize and perform initial check for watched domains", async () => {
    const cache = createCache();
    const client = createClient(cache);
    const config = createConfig({
      watchedDomains: [HIGH_TRUST_DOMAIN, SCHEMA_PHANTOM_DOMAIN],
      watchInterval: 60,
    });
    const runtime = createMockRuntime(client, config);

    const logMessages: string[] = [];
    (runtime as any).logger = {
      info: (...args: any[]) => {
        const msg = args.join(" ");
        logMessages.push(msg);
        console.log("  [Monitor]", msg);
      },
    };

    const service = await TrustMonitorService.start(runtime);

    // Initial check should populate previousScores without emitting changes
    // (no previous data to compare against on first run)
    console.log("  [Monitor] Log messages after init:", logMessages);

    // No changes on first run (no baseline to compare against)
    expect(logMessages.filter((m) => m.includes("[Scout Monitor]"))).toHaveLength(0);

    // Stop the service
    await service.stop();
  });

  it("should detect score change if we simulate a degradation scenario", async () => {
    const cache = createCache();
    const client = createClient(cache);
    const config = createConfig({
      watchedDomains: [HIGH_TRUST_DOMAIN],
      watchInterval: 60,
    });
    const runtime = createMockRuntime(client, config);

    const logMessages: string[] = [];
    (runtime as any).logger = {
      info: (...args: any[]) => {
        logMessages.push(args.join(" "));
      },
    };

    const service = await TrustMonitorService.start(runtime);

    // After initial check, the service has baseline scores
    // A second check with same data should NOT emit changes
    // (scores haven't changed between two live API calls)
    await (service as any).checkWatchedDomains();
    console.log("  [Monitor - 2nd check] Log messages:", logMessages);
    expect(logMessages.filter((m) => m.includes("[Scout Monitor]"))).toHaveLength(0);

    // Simulate what a degradation WOULD look like by manually setting previousScores
    // to a value that differs by >= 10 points from the current API response
    const currentScore = await client.getServiceScore(HIGH_TRUST_DOMAIN);
    (service as any).previousScores.set(HIGH_TRUST_DOMAIN, {
      score: currentScore.score - 15,
      level: "MEDIUM",
    });

    // Now check again - should detect the "increase" from our fake baseline
    logMessages.length = 0;
    await (service as any).checkWatchedDomains();
    console.log("  [Monitor - Simulated change] Log messages:", logMessages);

    const changeMessages = logMessages.filter((m) => m.includes("[Scout Monitor]"));
    expect(changeMessages.length).toBeGreaterThan(0);
    expect(changeMessages[0]).toContain(HIGH_TRUST_DOMAIN);
    expect(changeMessages[0]).toContain("increased");

    await service.stop();
  });
});

// ─── FLOW 4: Actions ────────────────────────────────────────────────────────

describeIntegration("FLOW 4: Actions (Live API)", () => {
  let runtime: IAgentRuntime;
  let client: ScoutClient;

  beforeAll(() => {
    client = createClient();
    runtime = createMockRuntime(client, createConfig());
  });

  describe("CHECK_SERVICE_TRUST", () => {
    it("should return full trust score for a real domain", async () => {
      const message = createMessage(`Is ${HIGH_TRUST_DOMAIN} trustworthy?`);

      const valid = await checkServiceAction.validate!(runtime, message);
      expect(valid).toBe(true);

      const { callback, messages } = createCallbackCapture();
      const result = await checkServiceAction.handler(runtime, message, undefined, undefined, callback);

      console.log("  [CHECK_SERVICE] Response:\n", messages[0]?.substring(0, 500));
      console.log("  [CHECK_SERVICE] Result success:", (result as any).success);

      expect((result as any).success).toBe(true);
      expect(messages[0]).toContain("Scout Trust Score");
      expect(messages[0]).toContain("100");
      expect(messages[0]).toContain("Contract Clarity");
      expect(messages[0]).toContain("Availability");
      expect(messages[0]).toContain("Response Fidelity");
      expect(messages[0]).toContain("Identity Safety");
      expect(messages[0]).toContain("Verdict");
    });

    it("should handle nonexistent domain with 404", async () => {
      const message = createMessage("Check totally-fake-nonexistent-xyz.com");
      const { callback, messages } = createCallbackCapture();
      const result = await checkServiceAction.handler(runtime, message, undefined, undefined, callback);

      console.log("  [CHECK_SERVICE - 404] Response:", messages[0]);

      expect((result as any).success).toBe(false);
      expect(messages[0]).toContain("not found");
    });
  });

  describe("CHECK_FIDELITY", () => {
    it("should validate on 'fidelity' keyword", async () => {
      const message = createMessage(`Check the fidelity of ${HIGH_TRUST_DOMAIN}`);
      const valid = await checkFidelityAction.validate!(runtime, message);
      console.log("  [CHECK_FIDELITY] validate('fidelity'):", valid);
      expect(valid).toBe(true);

      // Other keywords should also work
      const verifyMessage = createMessage(`Verify protocol compliance of ${HIGH_TRUST_DOMAIN}`);
      expect(await checkFidelityAction.validate!(runtime, verifyMessage)).toBe(true);
    });

    it("should return fidelity report for a real domain", async () => {
      const message = createMessage(`Check the fidelity of ${HIGH_TRUST_DOMAIN}`);

      const { callback, messages } = createCallbackCapture();
      const result = await checkFidelityAction.handler(runtime, message, undefined, undefined, callback);

      console.log("  [CHECK_FIDELITY] Response:\n", messages[0]?.substring(0, 500));

      expect((result as any).success).toBe(true);
      expect(messages[0]).toContain("Fidelity Report");
      expect(messages[0]).toContain("Protocol Compliance");
      expect(messages[0]).toContain("Contract Consistency");
      expect(messages[0]).toContain("Response Structure");
      expect(messages[0]).toContain("100"); // This domain has 100% fidelity
    });

    it("should handle nonexistent domain", async () => {
      const message = createMessage("Check fidelity of nonexistent-fake-xyz.com");
      const { callback, messages } = createCallbackCapture();
      const result = await checkFidelityAction.handler(runtime, message, undefined, undefined, callback);

      console.log("  [CHECK_FIDELITY - 404] Response:", messages[0]);

      expect((result as any).success).toBe(false);
    });
  });

  describe("BROWSE_LEADERBOARD", () => {
    it("should return leaderboard results", async () => {
      const message = createMessage("Show me the top 5 trusted services on the leaderboard");

      const valid = await browseLeaderboardAction.validate!(runtime, message);
      expect(valid).toBe(true);

      const { callback, messages } = createCallbackCapture();
      const result = await browseLeaderboardAction.handler(runtime, message, undefined, undefined, callback);

      console.log("  [LEADERBOARD] Response:\n", messages[0]?.substring(0, 800));

      expect((result as any).success).toBe(true);
      expect(messages[0]).toContain("Scout Service Leaderboard");
      expect(messages[0]).toContain("total services");
      // Should have numbered entries
      expect(messages[0]).toMatch(/1\.\s+\*\*/);
    });

    it("should filter by category", async () => {
      const message = createMessage("Show me AI services on the leaderboard");

      const { callback, messages } = createCallbackCapture();
      const result = await browseLeaderboardAction.handler(runtime, message, undefined, undefined, callback);

      console.log("  [LEADERBOARD - AI] Response:\n", messages[0]?.substring(0, 500));

      expect((result as any).success).toBe(true);
      expect(messages[0]).toContain("AI & ML");
    });
  });

  describe("BATCH_SCORE_SERVICES", () => {
    it("should batch score 3 real domains", async () => {
      const message = createMessage(
        `Compare ${HIGH_TRUST_DOMAIN} and ${SCHEMA_PHANTOM_DOMAIN} and ${THIRD_DOMAIN}`
      );

      const valid = await batchScoreAction.validate!(runtime, message);
      expect(valid).toBe(true);

      const { callback, messages } = createCallbackCapture();
      const result = await batchScoreAction.handler(runtime, message, undefined, undefined, callback);

      console.log("  [BATCH_SCORE] Response:\n", messages[0]?.substring(0, 800));

      expect((result as any).success).toBe(true);
      expect(messages[0]).toContain("Batch Trust Scores");
      expect(messages[0]).toContain(HIGH_TRUST_DOMAIN);
      expect(messages[0]).toContain(SCHEMA_PHANTOM_DOMAIN);
      expect(messages[0]).toContain(THIRD_DOMAIN);
      // Should show distribution
      expect(messages[0]).toContain("Distribution");
    });

    it("should handle mix of real and nonexistent domains", async () => {
      const message = createMessage(
        `Compare ${HIGH_TRUST_DOMAIN} and totally-fake-nonexistent-xyz.com`
      );

      const { callback, messages } = createCallbackCapture();
      const result = await batchScoreAction.handler(runtime, message, undefined, undefined, callback);

      console.log("  [BATCH_SCORE - Mixed] Response:\n", messages[0]);

      expect((result as any).success).toBe(true);
      // Should show "Not found" for the fake domain
      expect(messages[0]).toContain("Not found");
    });
  });
});

// ─── FLOW 5: Edge Cases ─────────────────────────────────────────────────────

describeIntegration("FLOW 5: Edge Cases (Live API)", () => {
  let client: ScoutClient;

  beforeEach(() => {
    client = createClient();
  });

  it("should return 404 error for nonexistent domain", async () => {
    try {
      await client.getServiceScore("totally-fake-nonexistent-domain-xyz123.com");
      expect.fail("Expected ScoutApiError");
    } catch (err) {
      expect(err).toBeInstanceOf(ScoutApiError);
      const apiErr = err as ScoutApiError;
      console.log("  [Edge - 404] Status:", apiErr.statusCode, "Message:", apiErr.message);
      expect(apiErr.statusCode).toBe(404);
    }
  });

  it("should handle empty string domain", async () => {
    try {
      await client.getServiceScore("");
      // The API might return 404 or 400
      expect.fail("Expected ScoutApiError");
    } catch (err) {
      expect(err).toBeInstanceOf(ScoutApiError);
      const apiErr = err as ScoutApiError;
      console.log("  [Edge - Empty] Status:", apiErr.statusCode, "Message:", apiErr.message);
      // Accept 404 or 400 - both are valid responses
      expect([400, 404]).toContain(apiErr.statusCode);
    }
  });

  it("should use LRU cache - second call returns cached result", async () => {
    const cache = createCache();
    const cachedClient = createClient(cache);

    // First call - should hit API
    expect(cache.size).toBe(0);
    const result1 = await cachedClient.getServiceScore(HIGH_TRUST_DOMAIN);
    expect(cache.size).toBeGreaterThan(0);
    console.log("  [Edge - Cache] After first call, cache size:", cache.size);

    // Second call - should return from cache (same data)
    const startTime = Date.now();
    const result2 = await cachedClient.getServiceScore(HIGH_TRUST_DOMAIN);
    const cacheTime = Date.now() - startTime;
    console.log("  [Edge - Cache] Second call took:", cacheTime, "ms (should be < 5ms if cached)");

    // Results should be identical (same object reference from cache)
    expect(result2).toBe(result1); // Strict reference equality = same cached object
    expect(cacheTime).toBeLessThan(50); // Cached call should be near-instant
  });

  it("should cache fidelity results separately", async () => {
    const cache = createCache();
    const cachedClient = createClient(cache);

    const result1 = await cachedClient.getServiceFidelity(HIGH_TRUST_DOMAIN);
    const sizeBefore = cache.size;

    // Different domain should add a new cache entry
    const result2 = await cachedClient.getServiceScore(HIGH_TRUST_DOMAIN);
    const sizeAfter = cache.size;
    console.log("  [Edge - Cache separation] Cache size: fidelity only =", sizeBefore, ", + score =", sizeAfter);

    expect(sizeAfter).toBeGreaterThan(sizeBefore);
  });

  it("should handle batch with all nonexistent domains", async () => {
    const result = await client.batchScore([
      "nonexistent-abc123.com",
      "nonexistent-xyz789.com",
    ]);

    console.log("  [Edge - Batch empty] Result:", JSON.stringify(result.batch));

    expect(result.success).toBe(true);
    expect(result.batch.scored).toBe(0);
    expect(result.batch.notFound).toBe(2);
  });

  it("should respect cache TTL (entries expire)", async () => {
    // Create cache with very short TTL (just to verify the mechanism)
    const shortCache = new ScoutCache({ ttlMinutes: 0.001, maxEntries: 100 }); // ~60ms
    const shortClient = createClient(shortCache);

    const result1 = await shortClient.getServiceScore(HIGH_TRUST_DOMAIN);
    expect(shortCache.has(`service:${HIGH_TRUST_DOMAIN}`)).toBe(true);

    // Wait for TTL to expire
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Cache entry should now be expired
    expect(shortCache.has(`service:${HIGH_TRUST_DOMAIN}`)).toBe(false);
    console.log("  [Edge - TTL] Cache expired after 100ms as expected");
  });
});

// ─── FLOW 6: Trust Policy Provider ──────────────────────────────────────────

describeIntegration("FLOW 6: Trust Policy Provider", () => {
  it("should return policy with default settings", async () => {
    const client = createClient();
    const config = createConfig();
    const runtime = createMockRuntime(client, config);
    const message = createMessage("What is the trust policy?");

    const result = await trustPolicyProvider.get!(runtime, message, {} as State);

    console.log("  [Policy - Default] Text:", result.text);
    console.log("  [Policy - Default] Values:", JSON.stringify(result.values));

    expect(result.text).toContain("Minimum service trust score 50/100");
    expect(result.text).toContain("WALLET_SPAM_FARM");
    expect(result.text).toContain("TEMPLATE_SPAM");
    expect(result.text).toContain("ENDPOINT_DOWN");
    expect((result.values as any).scoutMinScore).toBe(50);
    expect((result.values as any).scoutAutoRejectFlags).toContain("WALLET_SPAM_FARM");
  });

  it("should reflect low risk tolerance (high threshold)", async () => {
    const client = createClient();
    const config = createConfig({
      minServiceScore: 80,
      autoRejectFlags: [
        "WALLET_SPAM_FARM", "TEMPLATE_SPAM", "ENDPOINT_DOWN",
        "SCHEMA_PHANTOM", "MISSING_SCHEMA", "PRICE_MISMATCH",
      ],
    });
    const runtime = createMockRuntime(client, config);
    const message = createMessage("What risks do you accept?");

    const result = await trustPolicyProvider.get!(runtime, message, {} as State);

    console.log("  [Policy - Low Risk] Text:", result.text);

    expect(result.text).toContain("Minimum service trust score 80/100");
    expect(result.text).toContain("SCHEMA_PHANTOM");
    expect(result.text).toContain("PRICE_MISMATCH");
    expect((result.values as any).scoutMinScore).toBe(80);

    // Verify that with this policy, a domain scoring 75 would be below threshold
    const domainScore = await client.getServiceScore(ENDPOINT_DOWN_DOMAIN);
    console.log("  [Policy - Low Risk] Domain score:", domainScore.score, "Threshold: 80");
    console.log("  [Policy - Low Risk] Would be blocked by min-score:", domainScore.score < 80);
  });

  it("should reflect high risk tolerance (low threshold)", async () => {
    const client = createClient();
    const config = createConfig({
      minServiceScore: 20,
      autoRejectFlags: ["WALLET_SPAM_FARM"], // Only the most critical
    });
    const runtime = createMockRuntime(client, config);
    const message = createMessage("Show my trust policy");

    const result = await trustPolicyProvider.get!(runtime, message, {} as State);

    console.log("  [Policy - High Risk] Text:", result.text);

    expect(result.text).toContain("Minimum service trust score 20/100");
    expect((result.values as any).scoutMinScore).toBe(20);
    expect((result.values as any).scoutAutoRejectFlags).toEqual(["WALLET_SPAM_FARM"]);
    // ENDPOINT_DOWN is NOT in the reject list anymore
    expect((result.values as any).scoutAutoRejectFlags).not.toContain("ENDPOINT_DOWN");
  });

  it("should correctly classify services based on actual scores with different policies", async () => {
    const cache = createCache();
    const client = createClient(cache);

    // Get actual scores for test domains
    const highScore = await client.getServiceScore(HIGH_TRUST_DOMAIN);
    const downScore = await client.getServiceScore(ENDPOINT_DOWN_DOMAIN);

    console.log("  [Policy - Classification]");
    console.log(`    ${HIGH_TRUST_DOMAIN}: score=${highScore.score} level=${highScore.level}`);
    console.log(`    ${ENDPOINT_DOWN_DOMAIN}: score=${downScore.score} level=${downScore.level}`);

    // With minServiceScore=50 (medium tolerance)
    const mediumPolicy = createConfig({ minServiceScore: 50 });
    console.log(`    Medium policy (min=50): HIGH_TRUST passes=${highScore.score >= 50}, DOWN passes=${downScore.score >= 50}`);
    expect(highScore.score >= 50).toBe(true);
    // ENDPOINT_DOWN domain may still have a high score, but would be caught by flags

    // With minServiceScore=90 (strict tolerance)
    const strictPolicy = createConfig({ minServiceScore: 90 });
    console.log(`    Strict policy (min=90): HIGH_TRUST passes=${highScore.score >= 90}, DOWN passes=${downScore.score >= 90}`);
    expect(highScore.score >= 90).toBe(true); // 100 >= 90
    expect(downScore.score >= 90).toBe(false); // 79 < 90
  });
});

// ─── FLOW 7: Direct API Client Methods ──────────────────────────────────────

describeIntegration("FLOW 7: Direct API Client Verification", () => {
  let client: ScoutClient;

  beforeAll(() => {
    client = createClient();
  });

  it("should fetch API health", async () => {
    const health = await client.getHealth();
    console.log("  [API Health] Status:", health.status, "Version:", health.version);

    expect(health.status).toBe("ok");
    expect(health.version).toBeDefined();
    expect(health.endpoints).toBeDefined();
  });

  it("should fetch bazaar stats", async () => {
    const stats = await client.getStats();
    console.log("  [Stats] Total services:", stats.stats.services.total);
    console.log("  [Stats] With schema:", stats.stats.schemas.withSchema, `(${stats.stats.schemas.coveragePercent}%)`);

    expect(stats.success).toBe(true);
    expect(stats.stats.services.total).toBeGreaterThan(0);
  });

  it("should return proper response structure from getServiceScore", async () => {
    const result = await client.getServiceScore(HIGH_TRUST_DOMAIN);

    // Verify all expected fields exist per the type definition
    expect(result.success).toBe(true);
    expect(result.domain).toBe(HIGH_TRUST_DOMAIN);
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(100);
    expect(["HIGH", "MEDIUM", "LOW", "VERY_LOW"]).toContain(result.level);

    // Dimensions
    expect(result.dimensions).toBeDefined();
    expect(result.dimensions.contractClarity).toBeDefined();
    expect(result.dimensions.availability).toBeDefined();
    expect(result.dimensions.responseFidelity).toBeDefined();
    expect(result.dimensions.identitySafety).toBeDefined();

    // Recommendation
    expect(result.recommendation).toBeDefined();
    expect(["RECOMMENDED", "USABLE", "CAUTION", "NOT_RECOMMENDED"]).toContain(result.recommendation.verdict);
    expect(result.recommendation.maxTransaction).toBeDefined();

    // Flags
    expect(Array.isArray(result.flags)).toBe(true);

    // Meta
    expect(result._meta).toBeDefined();
    expect(result._meta.scoredAt).toBeDefined();

    console.log("  [Structure] All ServiceScoreResponse fields present and valid");
  });

  it("should return proper FidelityResponse structure", async () => {
    const result = await client.getServiceFidelity(HIGH_TRUST_DOMAIN);

    expect(result.success).toBe(true);
    expect(result.domain).toBe(HIGH_TRUST_DOMAIN);
    expect(result.fidelityScore).toBeGreaterThanOrEqual(0);
    expect(["HIGH", "MEDIUM", "LOW", "VERY_LOW"]).toContain(result.level);
    expect(result.layers).toBeDefined();
    expect(result.layers.protocolCompliance.score).toBeDefined();
    expect(result.layers.contractConsistency.score).toBeDefined();
    expect(result.layers.responseStructure.score).toBeDefined();
    // checksTotal is now returned by the API after the db.js fix;
    // tolerate undefined for pre-deploy runs
    if (result.checksTotal != null) {
      expect(result.checksTotal).toBeGreaterThanOrEqual(0);
    }
    expect(result.lastChecked).toBeDefined();
    // endpointUrl is optional (only present on fresh probes, not cached)
    console.log("  [Structure] checksTotal:", result.checksTotal ?? "(not yet deployed)");
    console.log("  [Structure] endpointUrl:", result.endpointUrl ?? "(cached, not present)");
    console.log("  [Structure] All FidelityResponse fields present and valid");
  });

  it("should return proper LeaderboardResponse structure", async () => {
    const result = await client.getLeaderboard({ limit: 3 });

    expect(result.success).toBe(true);
    expect(result.stats).toBeDefined();
    expect(result.stats.totalServices).toBeGreaterThan(0);
    expect(result.services).toBeDefined();
    expect(result.services.length).toBeGreaterThan(0);
    expect(result.services.length).toBeLessThanOrEqual(3);

    // Verify entry structure
    const entry = result.services[0];
    expect(entry.rank).toBe(1);
    expect(entry.domain).toBeDefined();
    expect(entry.score).toBeDefined();
    expect(["HIGH", "MEDIUM", "LOW", "VERY_LOW"]).toContain(entry.level);
    expect(entry.category).toBeDefined();
    expect(Array.isArray(entry.flags)).toBe(true);

    console.log("  [Structure] All LeaderboardResponse fields present and valid");
  });
});
