/**
 * @spindlemate/safety: the deterministic safety classifier. Given a machine snapshot, plan steps (G-code /
 * console lines) and a SafetyConfig, it returns a verdict per step: auto | confirm | blocked, with
 * categories and plain-English reasons. The LLM never decides risk; this does.
 *
 * Pure and fail-closed: never throws; anything it cannot model asks (confirm) or is blocked.
 */
export { classifyPlan, classifyStep, defaultConfirmPrompt } from "./classify.js";
export { resolveConfig } from "./config.js";
export { DEFAULT_REPEAT_TOLERANCE, matchRepeat, REPEATABLE, type PreviousStep, type RepeatResult, type RepeatTolerance } from "./repeat.js";
