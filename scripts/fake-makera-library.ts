// Write a stand-in for Makera Studio's makera_library.db (made-up cutters) to the path given.
// Used by the e2e stack: MAKERA_LIBRARY_DB points the server at it.
import { writeFakeMakeraLibrary } from "../packages/server/test/support/makeraLibrary.js";

const out = process.argv[2];
if (!out) throw new Error("usage: fake-makera-library.ts <out.db>");
writeFakeMakeraLibrary(out);
