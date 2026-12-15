// SPDX-License-Identifier: Apache-2.0

/**
 * The seller's results and receipts as it answers them (seller.ts): a served call's answer from its ledger entry, a
 * model's completion cut to the units a request pays for, the frozen prices a file holds, and the check of a
 * receipt's signer, which buyers use.
 */
import { ethers } from 'ethers';
import { hashQueryInferenceReceipt, type MarketplaceDomain, type QueryInferenceReceipt } from '@origintrail-official/dkg-chain';
import type { Completion } from './connector.js';
import type { ServedCall } from './ledger.js';
import type { ServeAnswer, ServeResult } from './wire.js';

/** A served model call's answer, as its ledger entry keeps it. */
export function answerOf(call: ServedCall & { result: ServeResult }): ServeAnswer {
  return {
    ok: true, result: call.result, receipt: call.receipt, receiptSignature: call.receiptSignature, budgetIndex: call.budgetIndex,
    ...(call.usage ? { usage: call.usage } : {}),
  };
}

/** Why a backend stopped before it finished: an answer stopped so is its text alone. */
const CUT_SHORT: ReadonlySet<string> = new Set(['length', 'content_filter']);

/**
 * A completion as a served call's result, its output cut to `allowed` tokens: text, or the tools the model called.
 * A completion cut short is its text alone, as a tool call cut short is no call: cut here to the units the request
 * pays for, or stopped by its backend before the end (`length`, or `content_filter`), whose reason it keeps. A
 * completion its backend finished (`stop`, `tool_calls`, or no reason) returns its tool calls.
 */
export function resultOf(completion: Completion, allowed: number): ServeResult {
  if (allowed < completion.completionTokens) {
    return { content: cutTo(completion.content ?? '', completion.completionTokens, allowed), finish_reason: 'length' };
  }
  const reason = completion.finishReason;
  if (reason && CUT_SHORT.has(reason)) return { content: completion.content ?? '', finish_reason: reason };
  if (completion.tool_calls) return { content: completion.content, tool_calls: completion.tool_calls, finish_reason: 'tool_calls' };
  return { content: completion.content };
}

/** The frozen prices a prices file holds: service id => epoch => wei per unit. `null` when it holds anything else. */
export function pricesFrom(text: string): Record<string, Record<string, string>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isRecord(parsed)) return null;
  for (const byEpoch of Object.values(parsed)) {
    if (!isRecord(byEpoch)) return null;
    for (const [epoch, price] of Object.entries(byEpoch)) {
      if (!/^\d+$/.test(epoch) || typeof price !== 'string' || !/^\d+$/.test(price)) return null;
    }
  }
  const prices = parsed as Record<string, Record<string, string>>;
  const canonical = new Map<string, Record<string, string>>();
  for (const [serviceId, byEpoch] of Object.entries(prices)) {
    const id = serviceId.toLowerCase();
    // A canonical key wins if a legacy file has both spellings.
    const previous = canonical.get(id);
    canonical.set(id, serviceId === id ? { ...previous, ...byEpoch } : { ...byEpoch, ...previous });
  }
  return Object.fromEntries(canonical);
}

export const minBig = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * The completion cut to `allowed` of its `counted` output tokens: the same
 * share of its characters, on character boundaries. A backend that kept to the
 * limit is not cut.
 */
export function cutTo(content: string, counted: number, allowed: number): string {
  if (allowed >= counted) return content;
  const chars = Array.from(content);
  return chars.slice(0, Math.floor((chars.length * allowed) / counted)).join('');
}

/** Whether a receipt is the one its signer signed for this request domain. Used by buyers. */
export function receiptSignerOf(domain: MarketplaceDomain, receipt: QueryInferenceReceipt, signature: string): string | null {
  try {
    return ethers.recoverAddress(hashQueryInferenceReceipt(domain, receipt), signature);
  } catch {
    return null;
  }
}
