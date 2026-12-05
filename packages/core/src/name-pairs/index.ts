/**
 * Name-pairs housing experiment: data, contract and deterministic generator (arm 1).
 */
export * from "./types";
export {
  NAMES,
  TEMPLATES,
  buildTemplates,
  generateNamePairs,
  renderArm2aPrompt,
  renderPrefix,
  type NamePairsGenerateOptions,
  type NamePairsGenerateResult,
  type TemplateCombo,
} from "./generate";
export { EXCLUDED_COMBINATIONS } from "./excluded-combinations";
