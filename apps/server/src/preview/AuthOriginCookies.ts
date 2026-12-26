export interface AuthCookieCandidate {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly expires: number;
  readonly secure?: boolean;
}

/**
 * Filters allowlisted `Path=/` cookies for `origin` under RFC 6265 (rejecting parent host-only and
 * `Secure`-over-HTTP cookies, preferring exact host then longer domain/path).
 */
export function selectAuthOriginCookies(
  rawCookies: ReadonlyArray<AuthCookieCandidate>,
  origin: string,
  requestedNames: ReadonlySet<string>,
  nowMs: number,
): Record<string, string> {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return {};
  }
  const host = parsedOrigin.hostname.toLowerCase();
  const isHttps = parsedOrigin.protocol === "https:";
  const originPath = parsedOrigin.pathname || "/";
  const pathMatches = (cookiePath: string | undefined): boolean => {
    const normalized = !cookiePath ? "/" : cookiePath;
    if (originPath === normalized) return true;
    if (!originPath.startsWith(normalized)) return false;
    return normalized.endsWith("/") || originPath.charAt(normalized.length) === "/";
  };
  const bestByName = new Map<
    string,
    {
      readonly value: string;
      readonly exactHost: boolean;
      readonly domainLen: number;
      readonly pathLen: number;
    }
  >();

  for (const cookie of rawCookies) {
    if (
      cookie.name === "__proto__" ||
      cookie.name === "constructor" ||
      cookie.name === "prototype"
    ) {
      continue;
    }
    if (!requestedNames.has(cookie.name) || !cookie.value) continue;
    if (cookie.expires !== -1 && cookie.expires * 1000 <= nowMs) continue;
    if (cookie.secure && !isHttps) continue;
    if (!pathMatches(cookie.path)) continue;

    const rawDomain = cookie.domain.toLowerCase();
    const isDomainCookie = rawDomain.startsWith(".");
    const normalizedDomain = isDomainCookie ? rawDomain.slice(1) : rawDomain;
    const exactHost = !isDomainCookie && normalizedDomain === host;
    const domainMatches =
      exactHost || (isDomainCookie && (host === normalizedDomain || host.endsWith(rawDomain)));
    if (!domainMatches) continue;

    const pathLen = cookie.path?.length ?? 0;
    const candidate = {
      value: cookie.value,
      exactHost,
      domainLen: normalizedDomain.length,
      pathLen,
    };
    const prev = bestByName.get(cookie.name);
    if (
      !prev ||
      (candidate.exactHost && !prev.exactHost) ||
      (candidate.exactHost === prev.exactHost &&
        (candidate.domainLen > prev.domainLen ||
          (candidate.domainLen === prev.domainLen && candidate.pathLen >= prev.pathLen)))
    ) {
      bestByName.set(cookie.name, candidate);
    }
  }

  const matched: Record<string, string> = {};
  for (const [name, entry] of bestByName) {
    matched[name] = entry.value;
  }
  return matched;
}
