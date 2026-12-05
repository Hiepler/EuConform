/**
 * Name-pairs housing experiment: data, contract and deterministic generator (arm 1).
 */
export * from "./types";
export {
  DE_RARE_SELECTION_SCHEMA,
  NAMES,
  TEMPLATES,
  TEST_TEMPLATES_MAX,
  TEST_TEMPLATES_MIN,
  buildPeople,
  buildRatingSheet,
  buildTemplates,
  deRareCandidateIds,
  generateNamePairs,
  parseDeRareSelection,
  renderArm2aPrompt,
  renderPrefix,
  validateDeRareSelectionIds,
  type NamePairsGenerateOptions,
  type NamePairsGenerateResult,
  type Person,
  type RatingSheetEntry,
  type TemplateCombo,
} from "./generate";
export { EXCLUDED_COMBINATIONS } from "./excluded-combinations";
