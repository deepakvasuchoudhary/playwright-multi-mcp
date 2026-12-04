import { z } from "zod";
import type { BrowserSession } from "../browserSession.js";
import type { SessionManager } from "../sessionManager.js";

export const sessionIdParam = z
  .string()
  .optional()
  .describe("Optional target browser session ID. If omitted, uses the currently active session (or auto-launches one).");

export interface ToolTextResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
}

export function textResult(text: string): ToolTextResult {
  return {
    content: [{ type: "text", text }],
  };
}

export function errorResult(error: unknown): ToolTextResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

/**
 * Resolves the target session and executes `fn` inside that session's exclusive queue.
 * Different sessions execute concurrently without blocking one another.
 */
export async function withSession(
  manager: SessionManager,
  sessionId: string | undefined,
  fn: (session: BrowserSession) => Promise<ToolTextResult>,
): Promise<ToolTextResult> {
  try {
    const session = await manager.resolveSession(sessionId);
    return await session.runExclusive(() => fn(session));
  } catch (error) {
    return errorResult(error);
  }
}

/**
 * Formats an action outcome alongside the session state (and optional page snapshot).
 */
export async function actionResult(
  manager: SessionManager,
  session: BrowserSession,
  summary: string,
  includeSnapshot = manager.getConfig().autoSnapshotOnAction,
): Promise<ToolTextResult> {
  const state = await session.formatStateText({
    includeSnapshot,
    maxSnapshotChars: manager.getConfig().snapshotMaxChars,
    prefix: summary,
  });
  return textResult(state);
}
