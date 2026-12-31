// The release decision and publishing steps, run against an in-memory GitHub: no test here
// reaches the network or publishes anything.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { assertUnreleased, createGitHub, extractReleaseNotes, publishRelease, readAssets, resolveRelease } from "../scripts/release.js";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const RELEASE = { tag: "v1.2.3", sha: SHA, title: "v1.2.3 - Title", body: "Body\n" };
const ASSETS = [{ name: "engine.js", data: Buffer.from("bundle") }, { name: "engine.js.sha256", data: Buffer.from("digest\n") }];

function files(overrides = {}) {
  const contents = {
    "package.json": JSON.stringify({ version: "1.2.3" }),
    "src/version.js": 'export const ENGINE_VERSION = "1.2.3";\n',
    "docs/release-notes.md": "# Notes\n\n## v1.2.3 - Title\n\n- new\n\n## v1.2.2 - Old\n\n- old\n",
    ...overrides
  };
  return (file) => contents[file];
}
const resolve = (options = {}) => resolveRelease({ ref: "refs/heads/main", sha: SHA, headSha: SHA, readText: files(), ...options });

/**
 * A stateful stand-in for the GitHub API. `before(method, path, state)` may change the state,
 * or return { status, body } to fail the call.
 */
function fakeGitHub({ tags = {}, releases = [], before = () => {} } = {}) {
  const state = { tags: new Map(Object.entries(tags)), releases: structuredClone(releases), calls: [] };
  const tagObjects = new Map();
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  async function fetch(url, { method, body, headers }) {
    assert.equal(headers.Authorization, "Bearer token");
    const { hostname, pathname, searchParams } = new URL(url);
    const path = pathname.replace("/repos/o/r/", "");
    state.calls.push(`${method} ${path}`);
    const failure = before(method, path, state);
    if (failure) return reply(failure.status, failure.body ?? { message: "injected" });
    const json = hostname === "api.github.com" && body ? JSON.parse(body) : undefined;

    if (method === "GET" && path.startsWith("git/matching-refs/")) {
      const prefix = `refs/${path.slice("git/matching-refs/".length)}`;
      return reply(200, [...state.tags.keys()].map((tag) => ({ ref: `refs/tags/${tag}` })).filter(({ ref }) => ref.startsWith(prefix)));
    }
    if (method === "GET" && path === "releases") {
      const end = Number(searchParams.get("page")) * 100;
      return reply(200, state.releases.slice(end - 100, end));
    }
    if (method === "POST" && path === "releases") {
      const release = { id: 9000, html_url: "https://example.test/draft", upload_url: "https://uploads.github.com/repos/o/r/releases/9000/assets{?name,label}", assets: [], ...json };
      state.releases.unshift(release);
      return reply(201, release);
    }
    if (method === "POST" && hostname === "uploads.github.com") {
      const asset = { name: searchParams.get("name"), state: "uploaded", size: body.length, digest: `sha256:${createHash("sha256").update(body).digest("hex")}` };
      state.releases.find(({ id }) => id === 9000).assets.push(asset);
      return reply(201, asset);
    }
    if (method === "POST" && path === "git/tags") {
      tagObjects.set("tag-object", json.object);
      return reply(201, { sha: "tag-object" });
    }
    if (method === "POST" && path === "git/refs") {
      const tag = json.ref.replace("refs/tags/", "");
      if (state.tags.has(tag)) return reply(422, { message: "Reference already exists" });
      state.tags.set(tag, tagObjects.get(json.sha));
      return reply(201, json);
    }
    if (method === "PATCH" && path === "releases/9000") {
      return reply(200, Object.assign(state.releases.find(({ id }) => id === 9000), json));
    }
    // Deletes, forced ref updates and edits of any other Release all end up here.
    throw new Error(`Unexpected call: ${method} ${path}`);
  }
  return { state, github: createGitHub({ repository: "o/r", token: "token", fetch }) };
}
const writes = (state) => state.calls.filter((call) => !call.startsWith("GET "));

test("the version, tag and notes all come from the checked-out commit", () => {
  assert.deepEqual(resolve(), { version: "1.2.3", tag: "v1.2.3", sha: SHA, title: "v1.2.3 - Title", body: "- new\n" });
});

test("a run that is not on main, or not on its own commit, is refused", () => {
  for (const ref of ["refs/heads/feature", "refs/tags/main", "refs/heads/main2", undefined]) {
    assert.throws(() => resolve({ ref }), /from main only/);
  }
  assert.throws(() => resolve({ headSha: OTHER }), /not the commit this run was started on/);
  assert.throws(() => resolve({ sha: undefined, headSha: undefined }), /not the commit/);
});

test("a malformed version is refused", () => {
  for (const version of ["", "v1.2.3", "1.2", "01.2.3", "1.2.3-rc.1", "1.2.3\nX=1", undefined, 1]) {
    assert.throws(() => resolve({ readText: files({ "package.json": JSON.stringify({ version }) }) }), /not in X\.Y\.Z form/);
  }
});

test("a stale src/version.js is refused", () => {
  assert.throws(() => resolve({ readText: files({ "src/version.js": 'export const ENGINE_VERSION = "1.2.2";' }) }), /src\/version\.js says '1\.2\.2'/);
});

test("release notes are matched on the exact version", () => {
  assert.throws(() => resolve({ readText: files({ "docs/release-notes.md": "## v1.2.2 - Old\n" }) }), /no "## v1\.2\.3" section/);
  assert.throws(() => extractReleaseNotes("## v1.2.30 - Other\n## v1x2.3\n### v1.2.3\n", "v1.2.3"), /no "## v1\.2\.3" section/);
  assert.deepEqual(extractReleaseNotes("## v1.2.3\r\n\r\n- last\r\n### Sub\r\n", "v1.2.3"), { title: "v1.2.3", body: "- last\n### Sub\n" });
});

test("the repository's own files resolve to a release", () => {
  const readText = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  assert.equal(resolve({ readText }).version, JSON.parse(readText("package.json")).version);
});

test("a new version is published on the fixed commit, public only once complete", async () => {
  const old = { id: 1, tag_name: "v1.2.30", draft: false };
  const { github, state } = fakeGitHub({ tags: { "v1.2.30": OTHER }, releases: [old] });
  await publishRelease(github, RELEASE, ASSETS);
  assert.deepEqual(writes(state), [
    "POST releases", "POST releases/9000/assets", "POST releases/9000/assets", "POST git/tags", "POST git/refs", "PATCH releases/9000"
  ]);
  assert.equal(state.tags.get("v1.2.3"), SHA);
  assert.equal(state.tags.get("v1.2.30"), OTHER);
  const [release, untouched] = state.releases;
  assert.deepEqual([release.draft, release.name, release.body, release.target_commitish], [false, RELEASE.title, RELEASE.body, SHA]);
  assert.deepEqual(release.assets.map(({ name }) => name), ["engine.js", "engine.js.sha256"]);
  assert.deepEqual(untouched, old);
});

const others = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, tag_name: `v0.0.${index}`, draft: false }));
for (const [name, existing, message] of [
  ["a tag alone", { tags: { "v1.2.3": OTHER } }, /Tag v1\.2\.3 already exists/],
  ["a published Release", { tags: { "v1.2.3": OTHER }, releases: [{ id: 1, tag_name: "v1.2.3", draft: false }] }, /already exists/],
  ["a Release whose tag is gone", { releases: [{ id: 1, tag_name: "v1.2.3", draft: false }] }, /A Release for v1\.2\.3 already exists/],
  ["a draft", { releases: [{ id: 1, tag_name: "v1.2.3", draft: true }] }, /A draft Release for v1\.2\.3 already exists/],
  ["a draft on the second page", { releases: [...others, { id: 999, tag_name: "v1.2.3", draft: true }] }, /A draft Release/]
]) {
  test(`an existing version is left untouched: ${name}`, async () => {
    const { github, state } = fakeGitHub(existing);
    await assert.rejects(assertUnreleased(github, "v1.2.3"), message);
    await assert.rejects(publishRelease(github, RELEASE, ASSETS), message);
    assert.deepEqual(writes(state), []);
  });
}

test("a failed existence check stops the release instead of reading as 'absent'", async () => {
  for (const failing of ["git/matching-refs/tags/v1.2.3", "releases"]) {
    for (const status of [403, 404, 500]) {
      const { github, state } = fakeGitHub({ before: (method, path) => (method === "GET" && path === failing ? { status } : undefined) });
      await assert.rejects(publishRelease(github, RELEASE, ASSETS), new RegExp(`failed with ${status}`));
      assert.deepEqual(writes(state), []);
    }
  }
});

test("a competing Release that appears during the upload stops the run before tagging", async () => {
  const { github, state } = fakeGitHub({
    before(method, path, current) {
      if (path.endsWith("/assets") && current.releases.length === 1) current.releases.push({ id: 2, tag_name: "v1.2.3", draft: true });
    }
  });
  await assert.rejects(publishRelease(github, RELEASE, ASSETS), /A draft Release for v1\.2\.3 already exists/);
  assert.equal(state.tags.size, 0);
  assert.equal(state.releases.find(({ id }) => id === 9000).draft, true);
});

test("a tag created after the last check wins, and is not moved", async () => {
  const { github, state } = fakeGitHub({
    before(method, path, current) {
      if (path === "git/refs") current.tags.set("v1.2.3", OTHER);
    }
  });
  await assert.rejects(publishRelease(github, RELEASE, ASSETS), /422.*Reference already exists.*remains unpublished/);
  assert.equal(state.tags.get("v1.2.3"), OTHER);
  assert.equal(state.releases[0].draft, true);
});

test("a failure part-way publishes nothing and says what is left behind", async () => {
  for (const [failing, tagged, message] of [
    ["POST releases", false, /failed with 500/],
    ["POST releases/9000/assets", false, /no tag was created by this run; delete that draft by hand/],
    ["POST git/tags", false, /no tag was created by this run/],
    ["POST git/refs", false, /check whether the tag exists/],
    ["PATCH releases/9000", true, /publish it by hand; do not recreate the tag/]
  ]) {
    const old = { id: 1, tag_name: "v1.2.2", draft: false };
    const { github, state } = fakeGitHub({
      tags: { "v1.2.2": OTHER }, releases: [old],
      before: (method, path) => (`${method} ${path}` === failing ? { status: 500 } : undefined)
    });
    await assert.rejects(publishRelease(github, RELEASE, ASSETS), message, failing);
    assert.equal(state.tags.has("v1.2.3"), tagged, failing);
    assert.equal(state.tags.get("v1.2.2"), OTHER);
    assert.deepEqual(state.releases.filter(({ draft }) => !draft), [old], failing);

    // Whatever was left behind also stops a plain re-run, rather than being replaced.
    if (failing !== "POST releases") await assert.rejects(assertUnreleased(github, "v1.2.3"), /already exists/);
  }
});

test("an asset that GitHub stored differently is not published", async () => {
  const { github, state } = fakeGitHub({
    before: (method, path) => (path.endsWith("/assets") ? { status: 201, body: { name: "engine.js", state: "uploaded", size: 6, digest: "sha256:0" } } : undefined)
  });
  await assert.rejects(publishRelease(github, RELEASE, ASSETS), /does not match the local file/);
  assert.equal(state.tags.size, 0);
});

test("the bundle must be non-empty and match its checksum file", () => {
  const read = (bundle, checksum) => (file) => Buffer.from(file.endsWith(".sha256") ? checksum : bundle);
  const digest = createHash("sha256").update("x").digest("hex");
  assert.deepEqual(readAssets(read("x", `${digest}\n`)).map(({ name }) => name), ["idontlovepdf-engine.js", "idontlovepdf-engine.js.sha256"]);
  assert.throws(() => readAssets(read("y", digest)), /does not match/);
  assert.throws(() => readAssets(read("", digest)), /is empty/);
});

test("the workflow takes no input, builds the triggering commit and never overwrites", () => {
  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n\n/m);
  assert.match(workflow, /ref: \$\{\{ github\.sha \}\}/);
  assert.doesNotMatch(workflow, /inputs\.|release delete|--clobber|git push|git tag/);
  assert.ok(workflow.indexOf("release.js check") < workflow.indexOf("npm ci"));
  assert.ok(workflow.indexOf("release.js publish") > workflow.indexOf("sha256sum"));
});
