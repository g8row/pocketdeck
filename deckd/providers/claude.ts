// Backwards-compatible re-export of providers/agents.ts.
// Existing callers and unit tests importing from `./providers/claude.ts` keep
// working seamlessly while new code imports from `./providers/agents.ts`.
export * from "./agents.ts";
