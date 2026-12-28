/**
 * What a promote or publish came to: one tone and one message, kept as one
 * value from the action to the line that shows it. A run that went through
 * with something to flag (a partial publish, an unknown on-chain outcome) is
 * a warning, not a success. What the node is still completing by itself is pending.
 */
export type OutcomeTone = 'success' | 'warning' | 'danger' | 'pending';
export interface ActionOutcome { tone: OutcomeTone; text: string }

export const succeeded = (text: string): ActionOutcome => ({ tone: 'success', text });
export const succeededWithWarning = (text: string, warn: boolean): ActionOutcome => ({ tone: warn ? 'warning' : 'success', text });
export const failed = (text: string): ActionOutcome => ({ tone: 'danger', text });
export const pending = (text: string): ActionOutcome => ({ tone: 'pending', text });
