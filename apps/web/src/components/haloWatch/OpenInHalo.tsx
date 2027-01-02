import { haloWatchCopy } from "@t3tools/client-runtime/state/halo-watch";
import { useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";

import { Button } from "../ui/button";

export function OpenInHalo({ url }: { url: string }) {
  const m = useMessages();
  return (
    <Button
      variant="outline"
      size="sm"
      render={<a href={url} target="_blank" rel="noopener noreferrer" />}
      onClick={(event) => {
        const bridge = window.desktopBridge;
        if (!bridge) return;
        event.preventDefault();
        void bridge.openExternal(url).catch(() => {});
      }}
    >
      {m(haloWatchCopy.open)}
      <ArrowUpRightIcon />
    </Button>
  );
}
