/** Defaults shared by the server, the CLI and the LaunchAgent; kept apart to avoid import cycles. */
export const defaultDashboardHost = "127.0.0.1";
export const defaultDashboardPort = 7788;
/** Header every state-changing request must carry; browsers cannot add it cross-origin without a preflight we never grant. */
export const dashboardWriteHeader = "x-memstore-dashboard";
