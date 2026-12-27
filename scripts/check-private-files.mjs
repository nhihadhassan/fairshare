// Stops a real ledger, a downloaded backup or a key from being published with the code.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const NAMES = /(?:^|\/)(?:\.env(?!\.example$)[^/]*|fairshare-backup[^/]*|EXPENSES_EXPORT\.md|[^/]*\.(?:pem|p12))$/i;
const TEXT = [
  ["a saved ledger", /"version"\s*:\s*3\b[\s\S]{0,400}"ownerPersonId"\s*:/],
  ["a sign-in key", /\bsk_(?:live|test)_[A-Za-z0-9]{20,}/],
  ["a storage key", /\bvercel_blob_rw_[A-Za-z0-9_]{20,}/],
  ["a database address with a password", /\bpostgres(?:ql)?:\/\/[^\s:@"'`]+:[^\s@"'`$]+@(?!127\.0\.0\.1|localhost)[^\s"'`]+/],
];

/** What is wrong with a file, or null. Never repeats what it found. */
export function problemWith(path, text) {
  if (NAMES.test(path)) return `${path}: this kind of file is private`;
  const found = TEXT.find(([, pattern]) => pattern.test(text));
  return found ? `${path}: looks like it holds ${found[0]}` : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const problems = files.map((path) => problemWith(path, readFileSync(path, "latin1"))).filter(Boolean);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log(`Checked ${files.length} files.`);
}
