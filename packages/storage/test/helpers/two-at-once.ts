import { StorePriorityScheduler } from '../../src/store-priority-scheduler.js';

/**
 * A new scheduler that runs two ordinary requests side by side, whatever this
 * machine has. That takes four places: one is kept for acknowledgements and one
 * for health checks.
 */
export const twoAtOnce = () => new StorePriorityScheduler({ maxConcurrent: 4 });
