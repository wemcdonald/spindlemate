import type { ProcessDraft } from "@spindlemate/protocol";
import data from "./draftSession.json";
import measured from "./draftSessionMeasured.json";

/**
 * Fixtures: the real session draft (M4) from the server's drafter for the M4 journal in
 * packages/server/test/fixtures/m4-session.ts: before any answer, and after "I measured the part"
 * (a Measure step with ___ blanks, and the Z change worked out from it). Regenerate with
 * `npx tsx packages/server/test/fixtures/dump-web-drafts.ts`.
 */
export const draftSession = data as unknown as ProcessDraft;
export const draftSessionMeasured = measured as unknown as ProcessDraft;
