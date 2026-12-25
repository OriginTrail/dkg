// SPDX-License-Identifier: Apache-2.0

/**
 * Keeps a line that a repeated attempt would log every time, such as an owner
 * that is offline while a node goes on sharing, from filling the log: the first
 * one is logged, then only a different one, or the same again after an hour.
 */

import { rememberBounded } from '../bounded-map.js';

export const SAME_MESSAGE_AGAIN_AFTER_MS = 60 * 60_000;
const SUBJECTS_MAX = 1_024;
/** An attempt can fail in a few ways that take turns, such as one per address tried. */
const MESSAGES_PER_SUBJECT_MAX = 8;

const loggedByAgent = new WeakMap<object, Map<string, Map<string, number>>>();

/** Whether to log the message about the subject now; true counts as logged. */
export function isNewLogMessage(agent: object, subject: string, message: string): boolean {
  let logged = loggedByAgent.get(agent);
  if (logged === undefined) loggedByAgent.set(agent, logged = new Map());
  const messages = logged.get(subject) ?? new Map<string, number>();
  const at = messages.get(message);
  if (at !== undefined && Date.now() - at < SAME_MESSAGE_AGAIN_AFTER_MS) return false;
  rememberBounded(messages, message, Date.now(), MESSAGES_PER_SUBJECT_MAX);
  rememberBounded(logged, subject, messages, SUBJECTS_MAX);
  return true;
}

/** The subject is well again: the next message about it is news. */
export function forgetLogMessages(agent: object, subject: string): void {
  loggedByAgent.get(agent)?.delete(subject);
}
