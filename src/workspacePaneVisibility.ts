// At wide sizes both panes may be visible. Compact navigation deliberately
// does not override the independent desktop sidebar preference.
export function workspacePaneVisibility(
  compact: boolean,
  mobilePane: "list" | "detail",
  settingsOpen: boolean,
  desktopSidebarCollapsed: boolean,
) {
  const detailVisible = !compact || settingsOpen || mobilePane === "detail";
  return {
    detailVisible,
    listVisible: compact ? !detailVisible : !desktopSidebarCollapsed,
  };
}
