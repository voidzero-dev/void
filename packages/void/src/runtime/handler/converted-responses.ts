/**
 * Tracks responses created by convertReturnValue (as opposed to responses
 * explicitly constructed by user code). Used by handlePageGet to decide
 * whether a Response should be passed through or unwrapped as page props.
 *
 * Kept out of response.ts, whose exports are public as `void/response`.
 */
export const convertedResponses: WeakSet<Response> = new WeakSet();
