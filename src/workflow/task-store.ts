/** @deprecated Import state persistence and schema helpers from `./state/index.js`. */
export { TaskStateConflictError, TaskStore } from "./state/store.js";
export {
  assertValidRequirementDraft,
  hashRequirements,
  sanitizeChangeImpactReport,
  sanitizeRequirementDraft,
  sanitizeTaskState,
  sanitizeText,
} from "./state/schema.js";
