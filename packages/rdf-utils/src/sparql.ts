export {
  isSparqlKeyword,
  findPreparedSparqlIriReference,
  materializePreparedSparql,
  prepareSparql,
  type PreparedSparql,
  type SparqlLexicalToken,
  type ValidPreparedSparql,
} from './sparql-lexical-scanner.js';

export { isSparqlVariableNameRaw } from './sparql-lexical-primitives.js';

export {
  indexSparqlStructure,
  sparqlTokenIndexesAtDepth,
  type SparqlDelimiterIndex,
  type SparqlGroupRange,
  type SparqlStructure,
} from './sparql-structure.js';

export {
  prepareSparqlQuery,
  readSparqlQueryBoundaries,
  variablesInRange,
  type PreparedSparqlQuery,
  type SparqlQueryGroupRange,
  type SparqlQueryVariable,
  type SparqlGraphTarget,
} from './sparql-query.js';

export { boundPreparedSelect, solutionProjectionPlan, type SparqlSolutionModifiers } from './sparql-solution-modifiers.js';
