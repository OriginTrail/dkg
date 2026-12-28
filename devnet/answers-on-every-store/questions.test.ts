// SPDX-License-Identifier: Apache-2.0
/** The questions and their right rows, without a devnet: a question that a wrong answer could pass is of no use. */
import { describe, expect, it } from 'vitest';
import { EVERY_TITLE, QUESTIONS, ROUTES, difference, makeData, plainValue, rightRows, statementsOf } from './questions.js';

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

  it('compares the datatype of a value: a number that comes back as text, or as another kind of number, is wrong', () => {
    const type = 'http://www.w3.org/2001/XMLSchema#';
    const want = QUESTIONS.find(({ name }) => name === 'COUNT')!.want(data.shared);
    for (const cell of [`"3"^^<${type}integer>`, { type: 'literal', value: '3', datatype: `${type}integer` }]) {
      expect(difference([{ n: plainValue(cell) }], want)).toBeNull();
    }
    for (const cell of ['"3"', '3', `"3"^^<${type}decimal>`, { type: 'literal', value: '3' }]) {
      expect(difference([{ n: plainValue(cell) }], want), JSON.stringify(cell)).not.toBeNull();
    }
    const texts = ['"Task 1"', `"Task 1"^^<${type}string>`, { type: 'literal', value: 'Task 1' }];
    expect(texts.map(plainValue)).toEqual(['Task 1', 'Task 1', 'Task 1']);
    expect([plainValue('"Task 1"@en'), plainValue('<urn:a>'), plainValue({ type: 'uri', value: 'urn:a' })]).toEqual(['Task 1@en', 'urn:a', 'urn:a']);
  });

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
