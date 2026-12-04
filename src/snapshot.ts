import type { Locator, Page } from "playwright";
import type { SnapshotRefTarget, SnapshotResult } from "./types.js";

interface PageWithSnapshotForAI extends Page {
  _snapshotForAI?: (options?: { track?: string }) => Promise<{ full: string } | string>;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "spinbutton",
  "treeitem",
  "gridcell",
  "row",
  "heading",
  "img",
]);

const LINE_RE = /^(\s*-\s+)([a-zA-Z0-9_-]+)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/;

/**
 * Captures a structured accessibility snapshot with unique element refs (e.g. [ref=e1]).
 * Prefers Playwright's built-in `_snapshotForAI` when available (supports iframes & aria-ref),
 * and falls back cleanly to standard `locator('body').ariaSnapshot()` with deterministic role+nth refs.
 */
export async function captureSnapshot(page: Page, maxChars?: number): Promise<SnapshotResult> {
  const url = page.url();
  let title = "";
  try {
    title = await page.title();
  } catch {
    title = "";
  }

  const refMap = new Map<string, SnapshotRefTarget>();
  const internalPage = page as PageWithSnapshotForAI;

  if (typeof internalPage._snapshotForAI === "function") {
    try {
      const raw = await internalPage._snapshotForAI();
      const text = typeof raw === "string" ? raw : raw?.full ?? "";
      if (text) {
        // Parse [ref=...] tags emitted by _snapshotForAI so we can provide helpful error messages & metadata
        const refRegex = /\[ref=([a-zA-Z0-9_-]+)\]/g;
        let match: RegExpExecArray | null;
        while ((match = refRegex.exec(text)) !== null) {
          const ref = match[1];
          refMap.set(ref, {
            ref,
            role: "element",
            name: "",
            nth: 0,
            nativeAriaRef: ref,
          });
        }
        return {
          snapshot: truncateSnapshot(text, maxChars),
          refMap,
          url,
          title,
        };
      }
    } catch {
      // Fall back to public ariaSnapshot below
    }
  }

  let rawTree = "";
  try {
    rawTree = await page.locator("body").ariaSnapshot();
  } catch {
    rawTree = "- document (empty or unavailable)";
  }

  const lines = rawTree.split("\n");
  const annotatedLines: string[] = [];
  const occurrenceCounts = new Map<string, number>();
  let refCounter = 0;

  for (const line of lines) {
    const match = line.match(LINE_RE);
    if (!match) {
      annotatedLines.push(line);
      continue;
    }

    const [, prefix, role, rawName, rest] = match;
    const name = rawName !== undefined ? unescapeYamlString(rawName) : "";
    const shouldAssignRef = INTERACTIVE_ROLES.has(role) || name.length > 0;

    if (!shouldAssignRef) {
      annotatedLines.push(line);
      continue;
    }

    const key = `${role}::${name}`;
    const nth = occurrenceCounts.get(key) ?? 0;
    occurrenceCounts.set(key, nth + 1);

    refCounter += 1;
    const ref = `e${refCounter}`;

    refMap.set(ref, {
      ref,
      role,
      name,
      nth,
    });

    const namePart = rawName !== undefined ? ` "${rawName}"` : "";
    // Insert [ref=eN] before any trailing colon or attributes
    if (rest.startsWith(":")) {
      annotatedLines.push(`${prefix}${role}${namePart} [ref=${ref}]${rest}`);
    } else {
      annotatedLines.push(`${prefix}${role}${namePart}${rest} [ref=${ref}]`);
    }
  }

  const snapshot = truncateSnapshot(annotatedLines.join("\n"), maxChars);
  return {
    snapshot,
    refMap,
    url,
    title,
  };
}

/**
 * Resolves a snapshot `ref` (e.g. "e5") into a Playwright Locator on the target page.
 */
export function resolveRefLocator(page: Page, lastSnapshot: SnapshotResult | null, ref: string, elementDescription?: string): Locator {
  const normalizedRef = ref.startsWith("ref=") ? ref.slice(4) : ref;

  if (!lastSnapshot) {
    throw new Error(
      `No snapshot has been captured for this page yet (requested ref "${normalizedRef}"${elementDescription ? ` for "${elementDescription}"` : ""}). Call browser_snapshot first.`,
    );
  }

  const target = lastSnapshot.refMap.get(normalizedRef);
  if (!target) {
    throw new Error(
      `Ref "${normalizedRef}"${elementDescription ? ` (${elementDescription})` : ""} was not found in the current page snapshot. Call browser_snapshot to obtain fresh element refs.`,
    );
  }

  if (target.nativeAriaRef) {
    return page.locator(`aria-ref=${target.nativeAriaRef}`);
  }

  const roleArg = target.role as Parameters<Page["getByRole"]>[0];
  const base = target.name
    ? page.getByRole(roleArg, { name: target.name, exact: true })
    : page.getByRole(roleArg);

  return base.nth(target.nth);
}

function unescapeYamlString(str: string): string {
  return str.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function truncateSnapshot(text: string, maxChars?: number): string {
  if (!maxChars || text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n... [snapshot truncated at ${maxChars} chars]`;
}
