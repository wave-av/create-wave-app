// Every private name in this file is made up. Keep it that way: this file is public.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CannotCheck, bodyPolicy, candidateNames, isPublicRepository, privateNamePlaces, pullRequestText, textOf,
} from "../.buildkite/scripts/pr-text-guard.mjs";

const PUBLIC = new Set(["create-wave-app", "sdk", "wave-agent"]);
const places = (text) => privateNamePlaces(text, async (name) => PUBLIC.has(name));
const noWait = { wait: async () => {} };
const answer = (status, body = "", headers = {}) => async () =>
  new Response(body, { status, headers });

const blocked = {
  "owner and name": "See wave-av/example-private-a for the rest.",
  "a GitHub link": "https://github.com/wave-av/example-private-a/pull/7",
  "a link in another service": "https://example.com/gh/wave-av/example-private-a/-/trails/1",
  "a git address": "git@github.com:wave-av/example-private-a.git",
  "an encoded link": "https://example.com/?to=wave-av%2Fexample-private-a",
  "name and number": "Follow-up to example-private-a#12.",
  "a bare name": "Same change as in wave-example-private.",
  "a bare name in Markdown": "Same as _wave-example-private_ and **wave-example-private**",
  "an escaped name": "Same as wave\\-example\\-private",
  "a longer name that starts like a public one": "Moved to wave-agent-example-private",
  "a one-word name": "wave-av/exampleprivate",
  "a name that starts with the account": "Same as wave-av-example-private",
};
for (const [name, line] of Object.entries(blocked)) {
  test(`blocks ${name}`, async () => {
    assert.deepEqual(await places(`Fix the build\n\n${line}\n`), ["description line 2"]);
  });
}

test("blocks a private name in the title", async () => {
  assert.deepEqual(await places("Copy from wave-example-private\n\nClean text.\n"), ["title"]);
});

const clean = {
  "plain text": "Fixes the help text of the scaffolder.",
  "public repositories": "Like wave-av/sdk#12, wave-agent and https://github.com/wave-av/create-wave-app/pull/3",
  "npm packages and teams": "Bumps @wave-av/example-package, cc @wave-av/example-team",
  "a tracker link": "https://linear.app/wave-av/issue/WAVE-123/some-title",
  "a ticket number": "WAVE-123",
  "a file name": "Edits .buildkite/wave-ci.json and wave-example.sh",
  "a packed npm file": "Installs wave-av-example-1.0.0.tgz",
  "an adjective": "A WAVE-managed setting",
  "another owner": "See example-org/example-private-a#12",
  "a build number": "PR #12 and build#55",
  "a marked line": "wave-av/example-private-a guard:allow made-up name",
};
for (const [name, line] of Object.entries(clean)) {
  test(`passes ${name}`, async () => {
    assert.deepEqual(await places(`Fix the build\n\n${line}\n`), []);
  });
}

test("a marker without a reason does not count", async () => {
  assert.deepEqual(await places("Title\nwave-av/example-private-a guard:allow\n"), ["description line 1"]);
});

test("asks GitHub once for each name", async () => {
  let asked = 0;
  await privateNamePlaces("wave-example-private\nwave-example-private\n", async () => { asked++; return true; });
  assert.equal(asked, 1);
  assert.equal(candidateNames("wave-example-private wave-av/wave-example-private").size, 1);
});

test("a repository is public only if anyone can open it", async () => {
  assert.equal(await isPublicRepository("x", { request: answer(200), ...noWait }), true);
  assert.equal(await isPublicRepository("x", { request: answer(301), ...noWait }), true);
  assert.equal(await isPublicRepository("x", { request: answer(401), ...noWait }), false);
  assert.equal(await isPublicRepository("x", { request: answer(404), ...noWait }), false);
});

test("no clear answer is never a pass", async () => {
  const offline = async () => { throw new Error("offline"); };
  await assert.rejects(isPublicRepository("x", { request: answer(503), ...noWait }), CannotCheck);
  await assert.rejects(isPublicRepository("x", { request: offline, ...noWait }), CannotCheck);
  await assert.rejects(pullRequestText("wave-av/sdk", "3", { request: offline, ...noWait }), CannotCheck);
  await assert.rejects(pullRequestText("wave-av/sdk", "3", { request: answer(200, "<html>"), ...noWait }), CannotCheck);
  const limited = answer(403, "", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000000" });
  await assert.rejects(pullRequestText("wave-av/sdk", "3", { request: limited, ...noWait }), /after 22:13 UTC/);
});

test("reads the title and description of the right pull request", async () => {
  const pull = { number: 3, title: "A title", body: null, base: { repo: { full_name: "wave-av/sdk" } } };
  assert.equal(await pullRequestText("wave-av/sdk", "3", { request: answer(200, JSON.stringify(pull)), ...noWait }), "A title\n\n");
  assert.throws(() => textOf(pull, "wave-av/sdk", "4"), CannotCheck);
  assert.throws(() => textOf(pull, "wave-av/examples", "3"), CannotCheck);
  assert.throws(() => textOf({ ...pull, body: undefined }, "wave-av/sdk", "3"), CannotCheck);
});

test("also runs the credential rules", () => {
  assert.equal(bodyPolicy("A title\nClean text.\n"), true);
  assert.equal(bodyPolicy(`A title\nkey ${"AKI"}${"A1234567890ABCDEF"}\n`), false);
});
