// Rehearsals require three independent jobs. The regular network summary also
// allows shared networks, advisory suites and results from a previous attempt.
const stores = {
  node1: 'oxigraph-server', node2: 'oxigraph-server', node3: 'blazegraph',
  node4: 'blazegraph', node5: 'sparql-http', node6: 'sparql-http',
};

export function rehearsalNetwork(table, { plan, suites, commit, attempt }) {
  // A missing or duplicated row blocks the overall result. Keep independent
  // evidence visible only when both the owner and the row are unambiguous.
  const rows = table?.commit === commit && Array.isArray(table.rows) ? table.rows : [];
  const owners = Map.groupBy(plan, job => job.suites[0]);
  const byName = Map.groupBy(plan, job => job.name);
  const bySuite = Map.groupBy(rows, row => row?.id);
  const complete = suites.length > 0 && new Set(suites).size === suites.length
    && plan.length === suites.length && rows.length === suites.length;
  const results = suites.map(id => {
    const jobs = owners.get(id);
    const job = jobs?.length === 1 && byName.get(jobs[0].name).length === 1 ? jobs[0] : null;
    const matches = bySuite.get(id);
    const row = matches?.length === 1 ? matches[0] : null;
    const passed = Boolean(row && job && job.suites.length === 1 && job.advisory === false && job.network !== 'none'
      && row.job === job.name && row.commit === commit && row.attempt === attempt
      && row.advisory === false && row.passed === true && row.notRun === 0
      && row.problem === null && row.result === 'PASS'
      && Object.keys(row.stores ?? {}).length === Object.keys(stores).length
      && Object.entries(stores).every(([node, backend]) => row.stores[node] === backend));
    return [id, passed];
  });
  return { results, passed: complete && table.passed === true && table.networkResult === 'success' && results.every(([, ok]) => ok) };
}
