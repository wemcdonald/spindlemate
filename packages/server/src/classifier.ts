import { classifyPlan, classifyStep, defaultConfirmPrompt } from "@mc/safety";
import type { Classifier } from "./plans.js";

/** The deterministic safety classifier wired into the plan executor. */
export const safetyClassifier: Classifier = {
  plan: classifyPlan,
  step: classifyStep,
  prompt: defaultConfirmPrompt,
};
