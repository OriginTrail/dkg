/**
 * What one Vitest process leaves in the file `BLAZEGRAPH_TESTS_REPORT`: every case with its state and what it says. Vitest's
 * own JSON report leaves out which case ran into its time limit, why the preparation of a group failed, and every error
 * outside of the cases.
 */
import { writeFileSync } from 'node:fs';

const said = ({ name, message }) => `${name || 'Error'}: ${message}`;

export default class Report {
  onTestRunEnd(modules, unhandled) {
    writeFileSync(process.env.BLAZEGRAPH_TESTS_REPORT, JSON.stringify(Object.fromEntries(modules.map((module) => [module.moduleId, {
      state: module.state(),
      seconds: Math.round(module.diagnostic().duration / 100) / 10,
      cases: Array.from(module.children.allTests(), (test) => {
        const { state, errors } = test.result();
        return { name: test.fullName, state, ...(errors?.length ? { message: said(errors[0]) } : {}) };
      }),
      errors: module.errors().map(said),
      groups: Array.from(module.children.allSuites(), (suite) => ({ name: suite.fullName, errors: suite.errors().map(said) })).filter(({ errors }) => errors.length),
      strays: unhandled.filter((error) => error.VITEST_TEST_PATH === module.moduleId).map(said),
    }]))));
  }
}
