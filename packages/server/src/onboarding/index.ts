/**
 * "Plain controller first" onboarding (Loops doc_cwVVK52hT8): drafts of a Part's process made FOR
 * the person (from a repo scan or their own session) and suggestions offered when they're useful.
 */
export { scanPart, pickSection, parseHeader, summaryOf, type PartScan, type FileDetail } from "./scan.js";
export { draftFromScan, nameTitle } from "./repoDraft.js";
export { probeFileToPlan, probeLinesToPlan } from "./probePlan.js";
export { sessionTimeline, defaultSpan, toSessionItems, type TimelineEntry, type LibraryLookup } from "./timeline.js";
export { draftFromSession } from "./sessionDraft.js";
export { applyAnswer, answerRecommended, draftIssues, toProcess, type Drafted, type DraftCtx } from "./draftModel.js";
export { refineDraft, type RefineResult } from "./refine.js";
export { DraftService, DraftError, journalEvents, libraryLookup } from "./service.js";
export { SuggestionEngine } from "./suggestions.js";
export { createOnboarding, type Onboarding, type OnboardingDeps } from "./plugin.js";
export { copilotDraftTools, draftView, openDraftContext, patchDraft, withDraftContext, type DraftDesk } from "./copilot.js";
