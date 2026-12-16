import { describe, expect, it } from "bun:test";
import { nativeError, retryAfterMsFromHeader } from "../src/native-errors.js";

describe("OpenCode error conversion", () => {
  it("maps the structured OpenCode error tags", () => {
    const cases = [
      ["provider.auth", "auth"],
      ["provider.timeout", "provider_unavailable"],
      ["provider.transport", "provider_unavailable"],
      ["provider.invalid-request", "invalid_request"],
      ["provider.internal", "provider_error"],
      ["context.overflow", "context_overflow"],
      ["permission.rejected", "permission_denied"],
      ["provider.quota", "rate_limit"],
    ] as const;

    for (const [type, code] of cases) {
      expect(nativeError({ type, message: "private provider detail" }).code).toBe(code);
    }
    expect(nativeError({ type: "provider.quota" }).retryable).toBe(true);
  });

  it("keeps messages safe and preserves retry delays from response headers", () => {
    const mapped = nativeError({ status: 429, message: "private quota and credential detail" }, 1_250);

    expect(mapped).toMatchObject({ code: "rate_limit", retryable: true, retryAfterMs: 1_250 });
    expect(JSON.stringify(mapped)).not.toContain("private quota");
    expect(retryAfterMsFromHeader("3", 1_000)).toBe(3_000);
    expect(retryAfterMsFromHeader("Thu, 01 Jan 1970 00:00:05 GMT", 1_000)).toBe(4_000);
    expect(retryAfterMsFromHeader("not-a-date", 1_000)).toBeUndefined();
  });

  it("recognizes the SDK's tagged missing-session error", () => {
    const error = { _tag: "SessionNotFoundError", sessionID: "ses_missing", message: "not found" };
    expect(nativeError(error).code).toBe("provider_error");
    expect(error._tag).toBe("SessionNotFoundError");
  });
});
