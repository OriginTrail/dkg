/**
 * What one Vitest process leaves in the file `BLAZEGRAPH_TESTS_REPORT`: every case with its state and what it says. Vitest's
 * own JSON report leaves out which case ran into its time limit, why the preparation of a group failed, and every error
 * outside of the cases. When Vitest doesn't know the file of such an error, it goes to the first one that ran here. The
 * file gets its name when it is complete.
 */
import { renameSync, writeFileSync } from 'node:fs';

/** The message names a long value as `Array(2)`, and only the comparison behind it says what is in there. */
const said = ({ name, message, diff }) => `${name || 'Error'}: ${message}${diff ? `\n${diff}` : ''}`;

export default class Report {
  onTestRunEnd(modules, unhandled) {
    const ofNobody = unhandled.filter(({ VITEST_TEST_PATH: file }) => !modules.some(({ moduleId }) => moduleId === file))
      .map((error) => `${modules.length > 1 ? 'Here or in a file that ran beside this one: ' : ''}${said(error)}`);
    const report = process.env.BLAZEGRAPH_TESTS_REPORT;
    writeFileSync(`${report}.part`, JSON.stringify(Object.fromEntries(modules.map((module, index) => [module.moduleId, {
      state: module.state(),
      seconds: Math.round(module.diagnostic().duration / 100) / 10,
      cases: Array.from(module.children.allTests(), (test) => {
        const { state, errors } = test.result();
        return { name: test.fullName, state, ...(errors?.length ? { message: errors.map(said).join('\n') } : {}) };
      }),
      errors: module.errors().map(said),
      groups: Array.from(module.children.allSuites(), (suite) => ({ name: suite.fullName, errors: suite.errors().map(said) })).filter(({ errors }) => errors.length),
      strays: [...unhandled.filter((error) => error.VITEST_TEST_PATH === module.moduleId).map(said), ...(index ? [] : ofNobody)],
    }]))));
    renameSync(`${report}.part`, report);
  }
}
