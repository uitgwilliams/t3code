import { expect, it } from "vite-plus/test";

import "./index.css";

it("disables row skipping only in Electron", () => {
  const root = document.documentElement;
  const wasElectron = root.classList.contains("electron");
  const row = document.createElement("div");
  row.className = "[content-visibility:auto]";
  document.body.append(row);

  try {
    root.classList.remove("electron");
    expect(getComputedStyle(row).contentVisibility).toBe("auto");

    root.classList.add("electron");
    expect(getComputedStyle(row).contentVisibility).toBe("visible");
  } finally {
    root.classList.toggle("electron", wasElectron);
    row.remove();
  }
});
