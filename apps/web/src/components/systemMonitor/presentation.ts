export function cpuColor(cpu: number | null | undefined) {
  return cpu != null && cpu >= 90
    ? "var(--destructive)"
    : cpu != null && cpu >= 70
      ? "var(--warning)"
      : "var(--muted-foreground)";
}
export function duration(seconds: number) {
  const n = Math.max(0, Math.floor(seconds));
  return n < 60
    ? n + "s"
    : n < 3600
      ? Math.floor(n / 60) + "m" + (n % 60) + "s"
      : Math.floor(n / 3600) + "h" + Math.floor((n % 3600) / 60) + "m";
}
export function progress(elapsed: number, estimate: number | null) {
  if (!estimate || estimate <= 0) return null;
  const percent = Math.min(100, Math.round((100 * elapsed) / estimate));
  const over = elapsed > estimate;
  return { percent, over, label: over ? "+" + duration(elapsed - estimate) : percent + "%" };
}
