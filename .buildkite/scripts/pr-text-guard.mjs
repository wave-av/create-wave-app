// Checks the title and description of a pull request before it merges.
//
// Both are public, so they must not name a private repository or carry a credential.
// The text is read from GitHub's public API without a token, at the moment the step runs,
// so a rebuild after an edit always checks the current text.
//
// There is no list of private names here: a list would publish them. Instead, every name
// that looks like one of our repositories is looked up without signing in. If the public
// cannot open that repository, the name is blocked.
//
// Limit: a name that stands alone is recognised only if it starts with our prefix. Any other
// name is recognised as owner/name, and a name with a hyphen also as name#12.
//
// A log can be public too, so it shows the place of a finding and never the text.
//
// Exit: 0 clean, 1 finding, 2 could not check (never reported as a pass).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OWNER = "wave-av";
const MAX_NAMES = 60;
const MAX_BYTES = 2 * 1024 * 1024;

export class CannotCheck extends Error {}

// Same marker as the other public text checks. It needs a reason and is visible to everyone.
const ALLOWED_LINE = /guard:allow\s+\S/;

// owner/name, also inside a GitHub link. Not @owner/name (an npm package or a team), and not
// a link to another service that uses the same account name.
const OWNER_NAME = /(?<!@)(?<!linear\.app\/)(?<!blacksmith\.sh\/)(?<![A-Za-z0-9-])wave-av\/([A-Za-z0-9._-]+)/gi;
// some-name#12
const NAME_NUMBER = /(?<![A-Za-z0-9./@-])([A-Za-z][A-Za-z0-9]*(?:[-._][A-Za-z0-9]+)+)#\d+/g;
// A bare name with our prefix, in lower case. "wave-example.json" is a file, not a repository.
const BARE_NAME = /(?<![A-Za-z0-9./@-])(wave-[a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?![A-Za-z0-9]|-[A-Za-z0-9]|\.(?:json|sh|mjs|cjs|js|ts|tsx|ya?ml|toml|md|tgz|txt)\b)/g;

function readable(line) {
  return line
    .replace(/%([2-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\([-_.#/])/g, "$1")
    // Packed npm files of @wave-av packages, such as wave-av-sdk-1.0.0.tgz.
    .replace(/(?<![A-Za-z0-9./-])wave-av-[a-z0-9.*-]+\.tgz\b/g, " ");
}

/** Names in the text that look like one of our repositories: Map of name to line numbers. */
export function candidateNames(text) {
  const found = new Map();
  text.split(/\r?\n/).forEach((raw, index) => {
    if (ALLOWED_LINE.test(raw)) return;
    const line = readable(raw);
    for (const pattern of [OWNER_NAME, NAME_NUMBER, BARE_NAME]) {
      for (const match of line.matchAll(pattern)) {
        const name = match[1].toLowerCase().replace(/[._-]+$/, "").replace(/\.git$/, "");
        if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(name) || name.includes("..")) continue;
        if (name === OWNER) continue;
        if (!found.has(name)) found.set(name, new Set());
        found.get(name).add(index + 1);
      }
    }
  });
  return found;
}

/** "title" for line 1, else the line of the description. */
export function place(line) {
  return line === 1 ? "title" : `description line ${line - 1}`;
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function get(url, accept) {
  return fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: { "user-agent": "pr-text-guard", accept },
  });
}

/** Can anyone open this repository without signing in? */
export async function isPublicRepository(name, { request = get, wait = pause } = {}) {
  const url = `https://github.com/${OWNER}/${encodeURIComponent(name)}.git/info/refs?service=git-upload-pack`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let status = 0;
    try {
      const response = await request(url, "*/*");
      status = response.status;
      await response.body?.cancel();
    } catch {
      // Counts as no answer.
    }
    // 301 is a public repository that was renamed.
    if (status === 200 || status === 301) return true;
    if (status === 401 || status === 404) return false;
    if (attempt < 3) await wait(attempt * 2000);
  }
  throw new CannotCheck("GitHub did not say whether a named repository is public. Rebuild this step later.");
}

/** The title on the first line, then the description. */
export async function pullRequestText(repo, number, { request = get, wait = pause } = {}) {
  let problem = "no answer";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await request(`https://api.github.com/repos/${repo}/pulls/${number}`, "application/vnd.github+json");
      if (response.status === 200) {
        const raw = await response.text();
        if (raw.length > MAX_BYTES) throw new CannotCheck("The answer from GitHub is too large.");
        return textOf(JSON.parse(raw), repo, number);
      }
      problem = `HTTP ${response.status}`;
      if (response.headers.get("x-ratelimit-remaining") === "0") {
        const reset = new Date(Number(response.headers.get("x-ratelimit-reset")) * 1000);
        const when = Number.isNaN(reset.getTime()) ? "in an hour" : `after ${reset.toISOString().slice(11, 16)} UTC`;
        throw new CannotCheck(`GitHub allows no more reads without a token for now. Rebuild this step ${when}.`);
      }
    } catch (error) {
      if (error instanceof CannotCheck) throw error;
      if (error instanceof SyntaxError) problem = "an answer that is not JSON";
    }
    if (attempt < 3) await wait(attempt * 2000);
  }
  throw new CannotCheck(`Could not read the pull request from GitHub (${problem}).`);
}

export function textOf(pull, repo, number) {
  if (pull?.number !== Number(number) || pull?.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    throw new CannotCheck("GitHub answered with a different pull request.");
  }
  if (typeof pull.title !== "string" || !(pull.body === null || typeof pull.body === "string")) {
    throw new CannotCheck("The answer from GitHub has no title or description.");
  }
  return `${pull.title.replace(/[\r\n]+/g, " ")}\n${pull.body ?? ""}\n`;
}

/** Places in the text that name a repository the public cannot open. */
export async function privateNamePlaces(text, isPublic = isPublicRepository) {
  const names = candidateNames(text);
  if (names.size > MAX_NAMES) throw new CannotCheck(`The text names more than ${MAX_NAMES} repositories.`);
  const lines = new Set();
  for (const [name, where] of names) {
    if (!(await isPublic(name))) where.forEach((line) => lines.add(line));
  }
  return [...lines].sort((a, b) => a - b).map(place);
}

/** Runs the credential and internal address rules this repository already has. */
export function bodyPolicy(text) {
  const folder = mkdtempSync(join(tmpdir(), "pr-text-"));
  try {
    const file = join(folder, "text.txt");
    writeFileSync(file, text, { mode: 0o600 });
    execFileSync("bash", [join(ROOT, "scripts/public-repo-guard/body-policy.sh"), file], { stdio: "inherit" });
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw new CannotCheck("body-policy.sh could not run.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function main() {
  const number = process.env.BUILDKITE_PULL_REQUEST ?? "";
  if (!/^[1-9][0-9]{0,9}$/.test(number)) throw new CannotCheck("This build has no pull request number.");
  const { repo } = JSON.parse(readFileSync(join(ROOT, ".buildkite/wave-ci.json"), "utf8"));
  if (!/^wave-av\/[A-Za-z0-9._-]+$/.test(repo ?? "")) throw new CannotCheck("wave-ci.json names no repository.");

  const text = await pullRequestText(repo, number);
  const policyOk = bodyPolicy(text);
  const places = await privateNamePlaces(text);
  for (const where of places) console.log(`BLOCKED ${where}: names a repository that is not public`);
  if (policyOk && places.length === 0) {
    console.log(`Pull request ${number}: title and description are clean.`);
    return 0;
  }
  console.log("Edit the title or description of the pull request, then rebuild this step.");
  console.log("If a blocked name is safe to publish, add \"guard:allow <reason>\" to its line.");
  return 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.log(`COULD NOT CHECK: ${error instanceof CannotCheck ? error.message : "unexpected error"}`);
      process.exitCode = 2;
    },
  );
}
