/** Parse a URL string, returning undefined when malformed. */
export function safeURL(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/** Resolve a hostname, returning undefined for a malformed URL. */
export function safeHost(url: string): string | undefined {
  return safeURL(url)?.hostname;
}
