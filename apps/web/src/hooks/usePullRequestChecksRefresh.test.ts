import { describe, expect, it, vi } from "vite-plus/test";

const { useLiveRefreshMock } = vi.hoisted(() => ({
  useLiveRefreshMock: vi.fn(),
}));

vi.mock(import("./useLiveRefresh"), () => ({
  useLiveRefresh: useLiveRefreshMock,
}));

import { usePullRequestChecksRefresh } from "./usePullRequestChecksRefresh";

describe("usePullRequestChecksRefresh", () => {
  it("forwards head timing and resets from slow 120s back to 45s when a new head lands", () => {
    const now = Date.parse("2026-11-27T19:00:00Z");
    const refresh = vi.fn();

    const shaA = "a".repeat(40);
    const shaB = "b".repeat(40);

    useLiveRefreshMock.mockClear();
    // Old empty head settles to the 120s background poll when checks report headSha + updatedAt + observedAt.
    usePullRequestChecksRefresh({
      refresh,
      enabled: true,
      key: "pr-checks",
      checks: [],
      provider: "github",
      checksObservedAt: now,
      headUpdatedAt: "2026-11-27T18:50:00Z",
      checksHeadSha: shaA,
      checksUpdatedAt: "2026-11-27T18:50:00Z",
    });
    expect(useLiveRefreshMock).toHaveBeenLastCalledWith(
      refresh,
      expect.objectContaining({ intervalMs: 120_000 }),
    );

    // An external push updates checksHeadSha / checksUpdatedAt -> resets immediately to 45s.
    usePullRequestChecksRefresh({
      refresh,
      enabled: true,
      key: "pr-checks",
      checks: [],
      provider: "github",
      checksObservedAt: now,
      headUpdatedAt: "2026-11-27T18:59:30Z",
      checksHeadSha: shaB,
      checksUpdatedAt: "2026-11-27T18:59:30Z",
      headObservedAt: now,
    });
    expect(useLiveRefreshMock).toHaveBeenLastCalledWith(
      refresh,
      expect.objectContaining({ intervalMs: 45_000 }),
    );

    // Past 1m within the 3m grace window backs off to 90s.
    usePullRequestChecksRefresh({
      refresh,
      enabled: true,
      key: "pr-checks",
      checks: [],
      provider: "github",
      checksObservedAt: now,
      headUpdatedAt: "2026-11-27T18:58:00Z",
      checksHeadSha: shaA,
      checksUpdatedAt: "2026-11-27T18:58:00Z",
    });
    expect(useLiveRefreshMock).toHaveBeenLastCalledWith(
      refresh,
      expect.objectContaining({ intervalMs: 90_000 }),
    );

    // Partial metadata (headSha without checksUpdatedAt) stays at 45s.
    usePullRequestChecksRefresh({
      refresh,
      enabled: true,
      key: "pr-checks",
      checks: [],
      provider: "github",
      checksObservedAt: now,
      headUpdatedAt: "2026-11-27T18:50:00Z",
      checksHeadSha: shaB,
    });
    expect(useLiveRefreshMock).toHaveBeenLastCalledWith(
      refresh,
      expect.objectContaining({ intervalMs: 45_000 }),
    );

    // Providers where updatedAt does not track pushes stay on the 45s cadence.
    usePullRequestChecksRefresh({
      refresh,
      enabled: true,
      key: "pr-checks",
      checks: [],
      provider: "azure-devops",
      checksObservedAt: now,
      headUpdatedAt: "2026-11-27T18:50:00Z",
      checksHeadSha: shaA,
      checksUpdatedAt: "2026-11-27T18:50:00Z",
    });
    expect(useLiveRefreshMock).toHaveBeenLastCalledWith(
      refresh,
      expect.objectContaining({ intervalMs: 45_000 }),
    );

    // Without checksHeadSha (older servers / non-GitHub adapters), keep the 45s fallback.
    usePullRequestChecksRefresh({
      refresh,
      enabled: true,
      key: "pr-checks",
      checks: [],
      provider: "github",
      checksObservedAt: now,
      headUpdatedAt: "2026-11-27T18:50:00Z",
    });
    expect(useLiveRefreshMock).toHaveBeenLastCalledWith(
      refresh,
      expect.objectContaining({ intervalMs: 45_000 }),
    );
  });
});
