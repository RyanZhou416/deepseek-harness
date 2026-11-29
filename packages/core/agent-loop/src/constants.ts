/** Shared agent-loop scheduler defaults.
 * @module dsh-agent-loop/constants
 */

/** Default maximum in-flight parallel-safe calls per agent step. */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10

/** Default stored log length from which a resume may load only its checkpoint's trailing window; 0 disables it. */
export const DEFAULT_WINDOW_RESUME_MIN_EVENTS = 5000
