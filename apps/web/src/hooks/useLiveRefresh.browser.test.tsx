import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { LIVE_REFRESH_MIN_INTERVAL_MS, useLiveRefresh } from "./useLiveRefresh";

function Probe(props: {
  readonly refresh: (() => boolean | void) | null;
  readonly viewKey: string;
  readonly enabled?: boolean;
  readonly intervalMs?: number | null;
  readonly refreshOnShow?: boolean;
  readonly coalesceInterval?: boolean;
}) {
  useLiveRefresh(props.refresh, {
    key: props.viewKey,
    coalesceInterval: props.coalesceInterval ?? false,
    enabled: props.enabled ?? true,
    ...(props.intervalMs !== undefined ? { intervalMs: props.intervalMs } : {}),
    ...(props.refreshOnShow !== undefined ? { refreshOnShow: props.refreshOnShow } : {}),
  });
  return null;
}

describe("useLiveRefresh", () => {
  it("with refreshOnShow, reads on every show unless it read within the floor", async () => {
    const refresh = vi.fn();
    // The first enable reads the clock.
    using _timers = fakeTimers({ now: 1_000_000 });
    const probe = (enabled: boolean) => (
      <Probe refresh={refresh} viewKey="show" enabled={enabled} refreshOnShow intervalMs={null} />
    );
    // A bare hook probe; nothing here navigates.
    await using screen = await render(probe(true), { router: false });
    expect(refresh).toHaveBeenCalledTimes(1);

    await screen.rerender(probe(false));
    await act(() => vi.advanceTimersByTime(LIVE_REFRESH_MIN_INTERVAL_MS - 1));
    await screen.rerender(probe(true));
    expect(refresh).toHaveBeenCalledTimes(1);

    await screen.rerender(probe(false));
    await act(() => vi.advanceTimersByTime(1));
    await screen.rerender(probe(true));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("coalesces overlapping timers without skipping a tick that comes slightly early", async () => {
    const refresh = vi.fn();
    using _timers = fakeTimers({ now: 1_000_000 });
    await using _screen = await render(
      <Probe refresh={refresh} viewKey="coalesced" intervalMs={45_000} coalesceInterval />,
      { router: false },
    );
    vi.setSystemTime(Date.now() - 2);
    await act(() => vi.advanceTimersByTime(45_000));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("reads on the 5 minute tick after a focus refresh only with coalescing off", async () => {
    const plain = vi.fn();
    const coalesced = vi.fn();
    using _timers = fakeTimers({ now: 1_000_000 });
    await using _screen = await render(
      <>
        <Probe refresh={plain} viewKey="focus-plain" intervalMs={300_000} />
        <Probe
          refresh={coalesced}
          viewKey="focus-coalesced"
          intervalMs={300_000}
          coalesceInterval
        />
      </>,
      { router: false },
    );

    await act(() => vi.advanceTimersByTime(20_000));
    await act(() => window.dispatchEvent(new Event("focus")));
    expect(plain).toHaveBeenCalledTimes(1);
    expect(coalesced).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTime(280_000));
    expect(plain).toHaveBeenCalledTimes(2);
    // The control: 280s since the focus read is under the 290s coalescing asks for.
    expect(coalesced).toHaveBeenCalledTimes(1);
  });

  it("with intervalMs null, never refreshes on a timer", async () => {
    const periodic = vi.fn();
    const untimed = vi.fn();
    // The interaction clock starts when the first view mounts.
    using _timers = fakeTimers({ now: 1_000_000 });
    await using _screen = await render(
      <>
        <Probe refresh={periodic} viewKey="periodic" intervalMs={60_000} />
        <Probe refresh={untimed} viewKey="untimed" intervalMs={null} />
      </>,
      // A bare hook probe; nothing here navigates.
      { router: false },
    );

    // Past the default 5 minute interval, but inside the 6 minute idle cutoff.
    await act(() => vi.advanceTimersByTime(5.5 * 60_000));

    expect(periodic).toHaveBeenCalledTimes(5);
    expect(untimed).not.toHaveBeenCalled();
  });

  it("reschedules from the last read without firing immediately when intervalMs changes after a slow response", async () => {
    const refresh = vi.fn();
    using _timers = fakeTimers({ now: 1_000_000 });
    await using screen = await render(
      <Probe refresh={refresh} viewKey="interval-change" intervalMs={120_000} coalesceInterval />,
      { router: false },
    );

    await act(() => vi.advanceTimersByTime(120_000));
    expect(refresh).toHaveBeenCalledTimes(1);

    // Simulate an 11s in-flight response that narrows the cadence from 120s to 45s.
    await act(() => vi.advanceTimersByTime(11_000));
    await screen.rerender(
      <Probe refresh={refresh} viewKey="interval-change" intervalMs={45_000} coalesceInterval />,
    );
    expect(refresh).toHaveBeenCalledTimes(1);

    // Next refresh lands 45s after the 120s read (34s remaining), then every 45s.
    await act(() => vi.advanceTimersByTime(33_999));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTime(1));
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTime(45_000));
    expect(refresh).toHaveBeenCalledTimes(3);
  });
});
