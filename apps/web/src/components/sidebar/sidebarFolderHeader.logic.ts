import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { isGeneralFolderGroup } from "./generalFolder.logic";

/**
 * Show the horizontal divider rule on project-folder headers unless General is
 * the only folder group listed in the sidebar.
 */
export function shouldShowFolderHeaderRule(
  groups: readonly Pick<SidebarProjectSnapshot, "displayName" | "isScratch">[],
): boolean {
  return groups.some((group) => !isGeneralFolderGroup(group));
}
