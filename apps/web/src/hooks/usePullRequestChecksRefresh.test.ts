import { describe, expect, it, vi } from "vite-plus/test";

const { useLiveRefreshMock } = vi.hoisted(() => ({
  useLiveRefreshMock: vi.fn(),
}));

vi.mock(import("./useLiveRefresh"), () => ({
  useLiveRefresh: useLiveRefreshMock,
}));

import { usePullRequestChecksRefresh } from "./usePullRequestChecksRefresh";

describe("usePullRequestChecksRefresh", () => {
  it("forwards head timing so fresh empty heads use the 45s/90s/120s schedule", () => {
    const now = Date.parse("2026-11-27T19:00:00Z");
    const refresh = vi.fn();

    useLiveRefreshMock.mockClear();
    usePullRequestChecksRefresh({
      refresh,
      enabled: true,
      key: "pr-checks",
      checks: [],
      loaded: true,
      observedAt: now,
      headUpdatedAt: "2026-11-27T18:59:30Z",
    });
    expect(useLiveRefreshMock).toHaveBeenLastCalledWith(
      refresh,
      expect.objectContaining({ intervalMs: 45_000 }),
    );

    usePullRequestChecksRefresh({
      refresh,
      enabled: true,
      key: "pr-checks",
      checks: [],
      loaded: true,
      observedAt: now,
      headUpdatedAt: "2026-11-27T18:58:00Z",
    });
    expect(useLiveRefreshMock).toHaveBeenLastCalledWith(
      refresh,
      expect.objectContaining({ intervalMs: 90_000 }),
    );

    usePullRequestChecksRefresh({
      refresh,
      enabled: true,
      key: "pr-checks",
      checks: [],
      loaded: true,
      observedAt: now,
      headUpdatedAt: "2026-11-27T18:56:00Z",
    });
    expect(useLiveRefreshMock).toHaveBeenLastCalledWith(
      refresh,
      expect.objectContaining({ intervalMs: 120_000 }),
    );
  });
});
