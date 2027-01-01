import { AuthGrantScope, AuthHaloWatchRowsScope } from "@t3tools/contracts/auth";
import * as Flag from "effect/cli/Flag";

export const authScopesFlag = (defaults: ReadonlyArray<AuthGrantScope>, allowWatchRows = false) =>
  Flag.Literals(
    "scope",
    AuthGrantScope.literals.filter((scope) => allowWatchRows || scope !== AuthHaloWatchRowsScope),
  ).pipe(
    Flag.withDescription(
      `Authorization scope to grant. Repeat for multiple scopes; replaces the default set: ${defaults.join(", ")}.`,
    ),
    Flag.atLeast(0),
    Flag.map((scopes) => [...new Set(scopes.length > 0 ? scopes : defaults)]),
  );
