import { msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";

export function formatElapsedSeconds(totalSeconds: number, resolve: MessageResolver): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) {
    return resolve(msg({ context: "elapsed time, seconds" })`${{ seconds }}s`);
  }
  const hours = Math.floor(minutes / 60);
  if (hours === 0) {
    return resolve(
      msg({
        context: "elapsed time, minutes and seconds",
      })`${{ minutes }}m ${{ seconds: String(seconds % 60).padStart(2, "0") }}s`,
    );
  }
  return resolve(
    msg({
      context: "elapsed time, hours and minutes",
    })`${{ hours }}h ${{ minutes: String(minutes % 60).padStart(2, "0") }}m`,
  );
}

/** A configured duration in full: nothing is rounded away, unlike an elapsed age. */
export function formatExactSeconds(totalSeconds: number, resolve: MessageResolver): string {
  const whole = Math.max(0, Math.floor(totalSeconds));
  const text = String(totalSeconds);
  // Exponent form has no decimal fraction to carry over, so it is shown as written.
  const exponent = text.includes("e");
  const fraction = /\.\d+$/.exec(text)?.[0] ?? "";
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  if (exponent || whole < 60) {
    return resolve(
      msg({
        context: "elapsed time, seconds",
      })`${{ seconds: exponent ? text : whole + fraction }}s`,
    );
  }
  const seconds = String(whole % 60).padStart(2, "0") + fraction;
  if (hours === 0) {
    return resolve(
      msg({ context: "elapsed time, minutes and seconds" })`${{ minutes }}m ${{ seconds }}s`,
    );
  }
  return resolve(
    msg({
      context: "duration, hours, minutes and seconds",
    })`${{ hours }}h ${{ minutes: String(minutes).padStart(2, "0") }}m ${{ seconds }}s`,
  );
}
