// The Release workflow's version decision and publishing steps (.github/workflows/release.yml).
//
//   node scripts/release.js check     decide the version and confirm it is unreleased; read-only
//   node scripts/release.js publish   the same checks again, then publish the built bundle
//
// The version comes from package.json at the commit the workflow was started on, and is
// never typed in. A version that already has a tag or a Release (drafts included) is left
// exactly as it is: nothing here deletes, force-updates or replaces anything.
//
// Publishing goes draft -> upload -> tag -> publish, so a failure part-way never exposes an
// incomplete Release. Creating the tag is the point that settles a race: GitHub refuses to
// create a ref that already exists.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BUNDLE = "dist/idontlovepdf-engine.js";

/** Returns the title and body of `tag`'s H2 section in docs/release-notes.md. */
export function extractReleaseNotes(markdown, tag) {
  const lines = markdown.split(/\r?\n/);
  const headings = lines.map((line) => /^##\s+(.+?)\s*$/.exec(line)?.[1]);
  const start = headings.findIndex((title) => title === tag || (title?.startsWith(tag) && /^\s+-\s+\S/.test(title.slice(tag.length))));
  if (start === -1) throw new Error(`docs/release-notes.md has no "## ${tag}" section.`);
  const next = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return { title: headings[start], body: lines.slice(start + 1, next === -1 ? undefined : next).join("\n").trim() + "\n" };
}

/** Decides what this run releases, from the checked-out files alone. */
export function resolveRelease({ ref, sha, headSha, readText }) {
  if (ref !== "refs/heads/main") throw new Error(`Releases are made from main only; this run was started on '${ref}'.`);
  if (!/^[0-9a-f]{40}$/.test(sha ?? "") || headSha !== sha) {
    throw new Error(`The checked-out commit '${headSha}' is not the commit this run was started on ('${sha}').`);
  }

  const { version } = JSON.parse(readText("package.json"));
  if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`package.json version ${JSON.stringify(version)} is not in X.Y.Z form.`);
  }
  // Generated from package.json. If it was not committed after a version bump, the tagged
  // source would disagree with the bundle.
  const synced = /ENGINE_VERSION = "([^"]*)"/.exec(readText("src/version.js"))?.[1];
  if (synced !== version) {
    throw new Error(`src/version.js says '${synced}' but package.json says '${version}'. Run \`npm run sync-version\` and commit the result.`);
  }

  const tag = `v${version}`;
  return { version, tag, sha, ...extractReleaseNotes(readText("docs/release-notes.md"), tag) };
}

/** A minimal GitHub REST client for one repository. Any unexpected status is an error. */
export function createGitHub({ repository, token, apiUrl = "https://api.github.com", fetch = globalThis.fetch }) {
  if (!repository || !token) throw new Error("GITHUB_REPOSITORY and GH_TOKEN are required.");
  return async function request(method, target, body) {
    const binary = body instanceof Uint8Array;
    const response = await fetch(target.startsWith("https://") ? target : `${apiUrl}/repos/${repository}/${target}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "release-script",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body && { "Content-Type": binary ? "application/octet-stream" : "application/json" })
      },
      body: body && !binary ? JSON.stringify(body) : body
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`GitHub ${method} ${target} failed with ${response.status}: ${text.slice(0, 500)}`);
    }
    return JSON.parse(text);
  };
}

/** Throws if `tag` exists as a tag or as any Release other than `ownDraftId`. */
export async function assertUnreleased(github, tag, ownDraftId) {
  // matching-refs is a prefix match (v0.1.1 also lists v0.1.10), hence the exact comparison.
  const refs = await github("GET", `git/matching-refs/tags/${tag}`);
  if (refs.some(({ ref }) => ref === `refs/tags/${tag}`)) {
    throw new Error(`Tag ${tag} already exists. An existing version is never replaced; bump package.json's version to release again.`);
  }
  // Looked up by listing, because GitHub's by-tag lookup does not return drafts.
  for (let page = 1; ; page += 1) {
    const releases = await github("GET", `releases?per_page=100&page=${page}`);
    const existing = releases.find((release) => release.tag_name === tag && release.id !== ownDraftId);
    if (existing) {
      throw new Error(`A ${existing.draft ? "draft " : ""}Release for ${tag} already exists (${existing.html_url}). It was left unchanged.`);
    }
    if (releases.length < 100) return;
  }
}

/** Publishes `assets` ([{ name, data }]) as a new Release. */
export async function publishRelease(github, { tag, sha, title, body }, assets, now = new Date()) {
  await assertUnreleased(github, tag);

  const draft = await github("POST", "releases", { tag_name: tag, target_commitish: sha, name: title, body, draft: true });
  let state = `Nothing was published. Draft ${draft.html_url} remains and no tag was created by this run; delete that draft by hand before running the workflow again.`;
  try {
    const uploadUrl = draft.upload_url.replace(/\{.*$/, "");
    for (const { name, data } of assets) {
      const asset = await github("POST", `${uploadUrl}?name=${encodeURIComponent(name)}`, data);
      const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`;
      if (asset.name !== name || asset.state !== "uploaded" || asset.size !== data.length || (asset.digest && asset.digest !== digest)) {
        throw new Error(`Uploaded asset ${name} does not match the local file.`);
      }
    }

    // The tests and the upload take minutes; look again before anything becomes public.
    await assertUnreleased(github, tag, draft.id);
    const tagObject = await github("POST", "git/tags", {
      tag, message: `Release ${tag}`, object: sha, type: "commit",
      tagger: { name: "github-actions[bot]", email: "github-actions[bot]@users.noreply.github.com", date: now.toISOString() }
    });
    state = `Creating tag ${tag} did not succeed or its result is unknown. Draft ${draft.html_url} remains unpublished; check whether the tag exists, and which commit it points to, before doing anything else.`;
    await github("POST", "git/refs", { ref: `refs/tags/${tag}`, sha: tagObject.sha });

    state = `Tag ${tag} was created at ${sha} and draft ${draft.html_url} holds the verified assets. If it is still a draft, publish it by hand; do not recreate the tag.`;
    const published = await github("PATCH", `releases/${draft.id}`, { draft: false });
    if (published.draft !== false || published.tag_name !== tag) throw new Error("GitHub did not report the Release as published.");
    return published;
  } catch (error) {
    throw new Error(`${error.message} -- ${state}`, { cause: error });
  }
}

/** Reads the built bundle and its checksum file, and confirms that they agree. */
export function readAssets(readBytes) {
  const data = readBytes(BUNDLE);
  const checksum = readBytes(`${BUNDLE}.sha256`);
  if (!data.length) throw new Error(`${BUNDLE} is empty.`);
  if (checksum.toString("utf8").trim() !== createHash("sha256").update(data).digest("hex")) {
    throw new Error(`${BUNDLE}.sha256 does not match ${BUNDLE}.`);
  }
  return [
    { name: path.posix.basename(BUNDLE), data },
    { name: `${path.posix.basename(BUNDLE)}.sha256`, data: checksum }
  ];
}

async function main(command) {
  if (command !== "check" && command !== "publish") throw new Error("Usage: node scripts/release.js <check|publish>");
  const readBytes = (file) => readFileSync(path.join(root, file));
  const release = resolveRelease({
    ref: process.env.GITHUB_REF,
    sha: process.env.GITHUB_SHA,
    headSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    readText: (file) => readBytes(file).toString("utf8")
  });
  const github = createGitHub({
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GH_TOKEN,
    apiUrl: process.env.GITHUB_API_URL
  });

  if (command === "check") {
    await assertUnreleased(github, release.tag);
    console.log(`${release.tag} is unreleased; commit ${release.sha}, title "${release.title}"`);
  } else {
    const published = await publishRelease(github, release, readAssets(readBytes));
    console.log(`Published ${published.html_url}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv[2]).catch((error) => {
    // Workflow commands are one line each, with these characters escaped.
    const message = error.message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    console.error(`::error::${message}`);
    process.exitCode = 1;
  });
}
