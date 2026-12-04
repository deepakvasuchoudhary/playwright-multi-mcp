import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { BrowserContext } from "playwright";

export interface SecurityPolicy {
  /** Allowed root directories for filesystem reads/writes, or null if unrestricted. */
  allowedRoots: string[] | null;
  /** Whether file:// URLs are permitted for navigation. */
  allowFileUrls: boolean;
  /** Whether private/loopback/link-local networks should be blocked (SSRF protection). */
  blockPrivateNetworks: boolean;
}

export function createDefaultAllowedRoots(): string[] {
  return [process.cwd(), os.tmpdir()];
}

const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "fd00:ec2::254",
]);

/**
 * Resolves `inputPath` and ensures it stays inside `policy.allowedRoots` (following symlinks
 * on the nearest existing ancestor so symlink escapes cannot bypass confinement).
 */
export async function resolveSafePath(
  inputPath: string,
  policy: SecurityPolicy,
): Promise<string> {
  if (!inputPath || !inputPath.trim()) {
    throw new Error("File path must not be empty.");
  }
  const resolved = path.resolve(inputPath);
  if (policy.allowedRoots === null) {
    return resolved;
  }
  if (policy.allowedRoots.length === 0) {
    throw new Error("Filesystem access is disabled because no allowed root directories are configured.");
  }

  const canonicalTarget = await canonicalizeWithMissingTail(resolved);
  for (const root of policy.allowedRoots) {
    const resolvedRoot = path.resolve(root);
    const canonicalRoot = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);
    if (
      canonicalTarget === canonicalRoot ||
      canonicalTarget.startsWith(canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`)
    ) {
      return canonicalTarget;
    }
  }

  throw new Error(
    `Access denied for path "${inputPath}" (resolved: "${canonicalTarget}"). Allowed roots: ${policy.allowedRoots.join(", ")}. Pass --allowed-roots or --allow-any-path to expand access.`,
  );
}

async function canonicalizeWithMissingTail(targetPath: string): Promise<string> {
  const missingSegments: string[] = [];
  let cursor = targetPath;

  while (true) {
    try {
      const real = await fs.realpath(cursor);
      return missingSegments.length > 0 ? path.join(real, ...missingSegments) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return targetPath;
      }
      missingSegments.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

export async function writeFileSafe(
  inputPath: string,
  data: string | Uint8Array,
  policy: SecurityPolicy,
): Promise<string> {
  const safePath = await resolveSafePath(inputPath, policy);
  await fs.mkdir(path.dirname(safePath), { recursive: true });
  await fs.writeFile(safePath, data, typeof data === "string" ? "utf8" : undefined);
  return safePath;
}

export function normalizeHostname(host: string): string {
  return host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = normalizeHostname(ip);
  const version = net.isIP(normalized);
  if (version === 4) {
    return isPrivateIpv4(normalized);
  }
  if (version === 6) {
    // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (normalized.startsWith("::ffff:")) {
      const tail = normalized.slice(7);
      if (net.isIPv4(tail)) {
        return isPrivateIpv4(tail);
      }
      const parts = tail.split(":");
      if (parts.length === 2) {
        const hi = parseInt(parts[0], 16);
        const lo = parseInt(parts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isPrivateIpv4(ipv4);
        }
      }
    }
    return (
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb") ||
      normalized.startsWith("ff")
    );
  }
  return false;
}

function isPrivateIpv4(ip: string): boolean {
  const octets = ip.split(".").map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isCloudMetadataHost(hostname: string): boolean {
  const clean = normalizeHostname(hostname);
  if (METADATA_HOSTS.has(clean)) {
    return true;
  }
  if (clean.startsWith("::ffff:")) {
    const tail = clean.slice(7);
    if (tail === "169.254.169.254" || tail === "a9fe:a9fe") {
      return true;
    }
  }
  return false;
}

export async function validateNavigationUrl(
  rawUrl: string,
  policy: SecurityPolicy,
  lookup: typeof dns.lookup = dns.lookup,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.href === "about:blank" || parsed.protocol === "data:") {
    return parsed;
  }

  if (parsed.protocol === "file:") {
    if (!policy.allowFileUrls) {
      throw new Error(`file:// URLs are blocked by security policy ("${rawUrl}"). Pass --allow-file-urls to permit.`);
    }
    return parsed;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`URL scheme "${parsed.protocol}" is not permitted ("${rawUrl}"). Only http:// and https:// are allowed.`);
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new Error(`URL "${rawUrl}" is missing a hostname.`);
  }

  if (isCloudMetadataHost(host)) {
    throw new Error(`Cloud metadata endpoint "${host}" is blocked by security policy.`);
  }

  if (policy.blockPrivateNetworks) {
    if (parsed.username || parsed.password) {
      throw new Error("URLs with embedded credentials are blocked when private-network protection is active.");
    }
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
      throw new Error(`Local hostname "${host}" is blocked by private-network SSRF policy.`);
    }
    if (net.isIP(host)) {
      if (isPrivateOrReservedIp(host)) {
        throw new Error(`Private or reserved IP "${host}" is blocked by SSRF policy.`);
      }
      return parsed;
    }

    const records = await lookup(host, { all: true, verbatim: true });
    if (records.length === 0 || records.some((r) => isPrivateOrReservedIp(r.address) || isCloudMetadataHost(r.address))) {
      throw new Error(`Target host "${host}" resolved to a private or blocked IP address.`);
    }
  }

  return parsed;
}

/**
 * Installs a context-level route interceptor blocking cloud metadata endpoints (always) and
 * private/loopback networks (when `policy.blockPrivateNetworks` is enabled) across redirects and subresources.
 */
export async function installNetworkPolicyRoute(context: BrowserContext, policy: SecurityPolicy): Promise<void> {
  await context.route("**/*", async (route) => {
    const reqUrl = route.request().url();
    if (reqUrl === "about:blank" || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
      await route.continue();
      return;
    }
    try {
      await validateNavigationUrl(reqUrl, policy);
      await route.continue();
    } catch {
      await route.abort("accessdenied");
    }
  });
}

export function isLoopbackHost(host: string): boolean {
  const clean = normalizeHostname(host);
  return clean === "127.0.0.1" || clean === "::1" || clean === "localhost";
}
