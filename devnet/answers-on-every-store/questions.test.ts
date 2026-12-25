// SPDX-License-Identifier: Apache-2.0
/** The questions and their right rows, without a devnet: a question that a wrong answer could pass is of no use. */
import { describe, expect, it } from 'vitest';
import { EVERY_TITLE, QUESTIONS, ROUTES, difference, makeData, rightRows, statementsOf } from './questions.js';

const data = makeData('check');

describe('the questions', () => {
  it.each(ROUTES.flatMap((route) => QUESTIONS.map((question) => [question.name, route.name, question, route] as const)))(
    '%s, %s: an empty answer is wrong, and so is one that misses a part or shows the first version',
    (_question, _route, question, route) => {
      const want = rightRows(question, route, data);
      expect(difference(want, want, question.ordered)).toBeNull();
      expect(want.length, 'the right rows').toBeGreaterThan(0);
      expect(difference([], want, question.ordered)).not.toBeNull();
      for (const part of route.parts) {
        expect(difference(rightRows(question, route, { ...data, [part]: [] }), want, question.ordered), `without the ${part} part`).not.toBeNull();
      }
    },
  );

  it.each(QUESTIONS.filter((question) => question.name.includes('EXISTS')).map((question) => [question.name, question] as const))(
    '%s: an answer whose filter does nothing is wrong, for the published and for the shared tasks',
    (_name, question) => {
      for (const tasks of [data.published, data.shared]) {
        const want = question.want(tasks);
        expect(want.length, 'the right rows').toBeGreaterThan(0);
        expect(want.length, 'the right rows').toBeLessThan(tasks.length);
      }
    },
  );

  it('sorts the sizes as numbers: sorted as text they come in another order', () => {
    for (const tasks of [data.published, data.shared]) {
      const sizes = tasks.map((task) => task.size);
      expect([...sizes].sort()).not.toEqual([...sizes].sort((a, b) => a - b));
    }
  });

  it('can tell the first version of the updated task from the second', () => {
    const last = data.published.at(-1)!;
    expect(data.beforeUpdate.id).toBe(last.id);
    expect(difference(EVERY_TITLE.want([data.beforeUpdate]), EVERY_TITLE.want([last]))).not.toBeNull();
  });

  it('keeps every asset to itself: no two hold the same subject', () => {
    const subjects = [...data.published, ...data.shared, data.sharedLater].map((task) => new Set(statementsOf(task).map((s) => s.subject)));
    expect(new Set(subjects.flatMap((set) => [...set])).size).toBe(subjects.reduce((sum, set) => sum + set.size, 0));
  });
});
