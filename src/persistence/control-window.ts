/** how long a control request waits by default; a host answering one request at a time can fall seconds behind under heavy load. */
export const controlWindow = 30_000;
/** how long a validated reply waits for its mailbox removals. */
export const removalWindow = 1000;
/** how long an opencode familiar waits for its usage record to save after its final report. */
export const usageWaitMs = 500;
