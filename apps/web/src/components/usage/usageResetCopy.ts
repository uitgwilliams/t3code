import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export function usageResetLabel(resetsAt: string, resolve: MessageResolver): string {
  return resolve(msg("Resets {resetsAt}", { resetsAt }));
}
