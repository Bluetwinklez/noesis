/** Pure approval policy shared by the in-app MCP host and the Node sidecar (no app or Node imports). */

/** How much of what connected AI agents change needs the user's approval. */
export type McpApprovalLevel = 'all' | 'risky' | 'none';
export type McpRisk = 'low' | 'high';

export const MCP_APPROVAL_LEVELS: readonly McpApprovalLevel[] = ['all', 'risky', 'none'];

/**
 * Reads the approval level from stored prefs. Older databases only have the boolean `mcpAutoApprove`
 * (true = never ask). Anything unknown falls back to 'all', so a level is never looser than what the user chose.
 */
export function resolveMcpApproval(prefs: { mcpApproval?: unknown; mcpAutoApprove?: unknown } | null | undefined): McpApprovalLevel {
  const level = prefs?.mcpApproval;
  // An older app version may have switched asking back on after 'none' was stored: the stricter value wins.
  if (level === 'none' && prefs?.mcpAutoApprove === false) return 'all';
  if (level === 'all' || level === 'risky' || level === 'none') return level;
  if (level === undefined && prefs?.mcpAutoApprove === true) return 'none';
  return 'all';
}

/** The legacy boolean kept in step for older sidecar builds: true only when nothing is asked. */
export function legacyAutoApprove(level: McpApprovalLevel): boolean {
  return level === 'none';
}

/** True when the user must be asked before a change of this risk is applied. */
export function needsApproval(level: McpApprovalLevel, risk: McpRisk): boolean {
  if (level === 'none') return false;
  if (level === 'risky') return risk === 'high';
  return true;
}
