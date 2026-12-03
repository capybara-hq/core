/**
 * The token the extension host finds `ExternalConversationsService` by at the time of use
 * (`ModuleRef`, `ctx.conversations`' external methods): a symbol in a file of its own, so the
 * host never imports the service's module graph.
 */
export const EXTERNAL_CONVERSATIONS_BACKEND = Symbol("EXTERNAL_CONVERSATIONS_BACKEND");
