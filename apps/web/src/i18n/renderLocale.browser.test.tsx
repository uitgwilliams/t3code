import { getMessages, msg } from "gt-react";
import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";

it("restores English messages and the locale cookie after disposing a Japanese render", async () => {
  const message = msg("The captured window could not be saved to the draft.");
  {
    await using _screen = await render(<div />, { locale: "ja" });
    expect((await getMessages())(message)).toBe(
      "キャプチャしたウィンドウを下書きに保存できませんでした。",
    );
    expect(document.cookie.split("; ")).toContain("generaltranslation.locale=ja");
  }

  expect((await getMessages())(message)).toBe(
    "The captured window could not be saved to the draft.",
  );
  expect(document.cookie.split("; ")).toContain("generaltranslation.locale=en");
});
