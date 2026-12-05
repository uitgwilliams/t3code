import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

const captures = vi.hoisted(() => ({
  linkPresses: [] as Array<() => void>,
  buttons: [] as Array<{ label: string; onPress: () => void }>,
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: () => null,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    onPress,
    accessibilityRole,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityRole?: string;
  }) => {
    if (onPress || accessibilityRole === "link") {
      if (onPress) captures.linkPresses.push(onPress);
      return <a href="#lead">{children}</a>;
    }
    return <span>{children}</span>;
  },
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => {
    captures.buttons.push({ label, onPress });
    return <button type="button">{label}</button>;
  },
}));

import { ThreadLeadDirectNotice, ThreadLeadRunBanner } from "./ThreadLeadRunBanner";

function plainText(markup: string): string {
  return markup.replace(/<[^>]+>/g, "");
}

describe("ThreadLeadRunBanner", () => {
  it("renders the Run by <PM> banner and invokes lead, unlock, and message callbacks", () => {
    captures.linkPresses.length = 0;
    captures.buttons.length = 0;
    const onOpenLead = vi.fn();
    const onUnlock = vi.fn();
    const onMessageLead = vi.fn();

    const text = plainText(
      renderToStaticMarkup(
        <ThreadLeadRunBanner
          title="Server PM"
          onOpenLead={onOpenLead}
          onUnlock={onUnlock}
          onMessageLead={onMessageLead}
        />,
      ),
    );

    expect(text).toContain("Run by Server PM");
    expect(text).toContain("Messages here go to the lead.");
    expect(captures.buttons.map((button) => button.label)).toEqual(["Send here", "Message lead"]);
    expect(captures.linkPresses).toHaveLength(1);

    captures.linkPresses[0]!();
    expect(onOpenLead).toHaveBeenCalledOnce();

    captures.buttons[0]!.onPress();
    expect(onUnlock).toHaveBeenCalledOnce();

    captures.buttons[1]!.onPress();
    expect(onMessageLead).toHaveBeenCalledOnce();
  });

  it("renders the unavailable state without a lead link or message lead button", () => {
    captures.linkPresses.length = 0;
    captures.buttons.length = 0;
    const onUnlock = vi.fn();

    const text = plainText(
      renderToStaticMarkup(<ThreadLeadRunBanner title="Deleted PM" onUnlock={onUnlock} />),
    );

    expect(text).toContain("Run by Deleted PM");
    expect(text).toContain("Lead thread is unavailable.");
    expect(captures.linkPresses).toHaveLength(0);
    expect(captures.buttons.map((button) => button.label)).toEqual(["Send here"]);

    captures.buttons[0]!.onPress();
    expect(onUnlock).toHaveBeenCalledOnce();
  });

  it("renders the direct notice and locks back to the lead", () => {
    captures.linkPresses.length = 0;
    captures.buttons.length = 0;
    const onLock = vi.fn();

    const text = plainText(renderToStaticMarkup(<ThreadLeadDirectNotice onLock={onLock} />));

    expect(text).toContain(
      "Direct to this thread: typed and dictated messages go here with !direct.",
    );
    expect(captures.buttons.map((button) => button.label)).toEqual(["Back to lead"]);

    captures.buttons[0]!.onPress();
    expect(onLock).toHaveBeenCalledOnce();
  });
});
