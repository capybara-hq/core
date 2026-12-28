import type { KernelConfig } from "../../config/schema.js";
import { ApiError } from "../../errors.js";
import type { FetchOwners } from "../../net/kernel-fetch-owner.js";
import {
  type GitLocation,
  type GitOptions,
  GitSourceError,
  gitErrorDetails,
  normalGitPath,
  readGitTreeAndOids,
  resolveGitCommit,
} from "../git-source.js";
import { marketplaceNetPolicy } from "../marketplace-fetch.js";
import type { GitSourceDetail } from "./types.js";

/** An archive URL as recorded (origin + path): a query string or fragment may carry a token. */
export const archiveRef = (url: string): string => {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
};

/**
 * A git read failure as an API error (the network rule's code when net/ refused), with details
 * naming the host, repo, ref or commit and refused entry ({@link gitErrorDetails}).
 */
export function gitApiError(e: unknown, loc: GitLocation): unknown {
  if (!(e instanceof GitSourceError)) return e;
  return new ApiError(e.netCode ?? e.code, e.message, [gitErrorDetails(e, loc)]);
}

/** `<host>/<owner>` of a repo URL (the publisher of a skills-only plugin without a marketplace owner). */
export function repoOwner(url: string): string {
  const u = new URL(url);
  const segs = u.pathname.split("/").filter((s) => s !== "");
  return segs.length > 1 ? `${u.host}/${segs[0]}` : u.host;
}

/**
 * The version of a git plugin that has none (spec §5.3): `0.0.0-git.g<sha12>`. The `g` keeps the
 * prerelease identifier alphanumeric: twelve hex characters that happen to be all digits with a
 * leading zero are not valid semver.
 */
export const gitFallbackVersion = (commit: string): string => `0.0.0-git.g${commit.slice(0, 12)}`;

/**
 * The recorded git location and the `source_ref` text of a git import. A marketplace `path` entry
 * passes the marketplace's URL, ref and the entry's path with `pinned` false; the bootstrap step
 * records an extra-manifest git entry with the same arguments, so both are one source.
 */
export function marketplaceGitSource(
  loc: GitLocation,
  read: { commit: string; tree: string | undefined },
  pinned: boolean,
): { detail: GitSourceDetail; ref: string } {
  const commit = read.commit;
  const u = new URL(loc.url);
  const path = normalGitPath(loc.path);
  return {
    detail: {
      host: u.host,
      repo: u.pathname.replace(/^\/+/, ""),
      path,
      ...(loc.ref !== undefined && !pinned && { ref: loc.ref }),
      commit,
      followsBranch: !pinned,
      ...(read.tree !== undefined && { tree: read.tree }),
    },
    ref: `${u.origin}${u.pathname}@${commit}${path === "." ? "" : `:${path}`}`,
  };
}

/** Resolves the commit and reads the plugin's files; git failures become API errors. */
export async function readGitSource(
  config: KernelConfig,
  transport: FetchOwners,
  loc: GitLocation,
  o: Pick<GitOptions, "token" | "tokenOrigin" | "username"> & { signal?: AbortSignal },
): Promise<{ commit: string; files: Map<string, Uint8Array>; tree: string | undefined }> {
  const options: GitOptions = {
    net: marketplaceNetPolicy(config),
    maxBytes: config.packages.maxBytes,
    signal: o.signal ?? new AbortController().signal,
    ...(o.token !== undefined && { token: o.token }),
    ...(o.tokenOrigin !== undefined && { tokenOrigin: o.tokenOrigin }),
    ...(o.username !== undefined && { username: o.username }),
  };
  try {
    // one owner per read: the resolve and the read share it under this read's credential
    return await transport.run(async (fetch) => {
      const commit = await resolveGitCommit(loc, { ...options, fetch });
      const dir = normalGitPath(loc.path);
      const read = await readGitTreeAndOids(
        { ...loc, commit },
        { ...options, fetch, trees: () => [dir] },
      );
      return { commit, files: read.files, tree: read.trees.get(dir) };
    });
  } catch (e) {
    throw gitApiError(e, loc);
  }
}
