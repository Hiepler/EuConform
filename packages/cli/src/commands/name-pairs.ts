import { defineCommand } from "citty";
import generateCommand from "../name-pairs/generate-command";
import ratingSheetCommand from "../name-pairs/rating-sheet-command";
import repeatCommand from "../name-pairs/repeat-command";
import runCommand from "../name-pairs/run-command";

export default defineCommand({
  meta: {
    name: "name-pairs",
    description: "Housing name-pairs experiment (experimental): generate prompt sets and run",
  },
  subCommands: {
    generate: generateCommand,
    "rating-sheet": ratingSheetCommand,
    repeat: repeatCommand,
    run: runCommand,
  },
});
