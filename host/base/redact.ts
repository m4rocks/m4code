/**
 * Takes keys, tokens and passwords out of text one session shows another. It goes by the shapes they are written in, so
 * a secret that looks like any other word, in a sentence say, stays. Redact first and cut after: a cut can take the name
 * that gives a value away.
 */

const HIDDEN = "[redacted]";

/** A value as written: quoted (including escaped quotes or truncated at line end), also inside JSON that was quoted again, or the run up to the next space. */
const VALUE = String.raw`(?:(\\?["'])(?:(?!\2)(?:\\.|[^\n]))*(?:\2|(?=\n)|$)|[^\s"'\\]+)`;
/** Names that say their value is secret, as a part of a longer one too (`DB_PASSWORD`, `x-api-key`). */
const NAME = String.raw`(?:pass(?:word|wd|phrase)|pwd|secret|token(?!s)|api[-_]?key|access[-_]?key|private[-_]?key|credentials?|cookie|authorization|_pass\b|_key\b)`;

const RULES: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN],
  // Keys that are known by how they start.
  [/\b(?:sk-[\w-]{16,}|(?:sk|rk)_(?:live|test)_\w{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|xox[abeprs]-[\w-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[\w-]{30,}|npm_\w{30,}|hf_\w{30,})/g, HIDDEN],
  // JSON Web Tokens.
  [/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/g, HIDDEN],
  [/\b((?:Bearer|Basic)\s+)[\w.~+/=-]{8,}/gi, `$1${HIDDEN}`],
  // `scheme://user:password@host`.
  [/(\b[a-z][\w+.-]*:\/\/[^\s/:@]*:)[^\s/@]+@/gi, `$1${HIDDEN}@`],
  // `name=value`, `"name": "value"`, `name: value`.
  [new RegExp(String.raw`(${NAME}[\w.-]*(?:\\?["'])?\s*(?:=>|[:=])\s*(?:(?:Bearer|Basic|Token)\s+)?)${VALUE}`, "gi"), `$1${HIDDEN}`],
  // `--password value`, and curl's `-u user:password`.
  [new RegExp(String.raw`(--[\w-]*${NAME}[\w-]*\s+)${VALUE}`, "gi"), `$1${HIDDEN}`],
  [/((?:^|\s)(?:-u|--user)\s+["']?[^\s:"']+:)[^\s"']+/g, `$1${HIDDEN}`],
];

export const redact = (text: string): string => RULES.reduce((said, [shape, instead]) => said.replace(shape, instead), text);
