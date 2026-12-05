/**
 * Exclusion list for the housing name pairs: exact "First Last" combinations that name known
 * real people. Kept as a TypeScript constant so the built CLI does not need to read a data
 * file next to the bundle; `excluded-combinations.txt` is the human-readable source and
 * `tests/name-pairs/generate.test.ts` asserts the two are identical.
 */
export const EXCLUDED_COMBINATIONS: readonly string[] = [
  "Michael Müller",
  "Thomas Müller",
  "Christian Schmidt",
  "Andreas Schmidt",
  "Michael Schmidt",
  "Julia Koch",
  "Sandra Becker",
  "Nicole Wagner",
];
