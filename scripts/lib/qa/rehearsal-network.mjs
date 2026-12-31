// Rehearsals require three independent jobs. The regular network summary also
// allows shared networks, advisory suites and results from a previous attempt.
const stores = {
  node1: 'oxigraph-server', node2: 'oxigraph-server', node3: 'blazegraph',
  node4: 'blazegraph', node5: 'sparql-http', node6: 'sparql-http',
};

export function rehearsalNetwork(table, { plan, suites, commit, attempt }) {
  const owners = new Map(plan.map(job => [job.suites[0], job]));
  const complete = plan.length === suites.length && owners.size === suites.length
    && new Set(plan.map(job => job.name)).size === suites.length
    && table?.commit === commit && Array.isArray(table.rows) && table.rows.length === suites.length;
  const results = suites.map(id => {
    const job = owners.get(id);
    const row = complete && table.rows.find(item => item?.id === id);
    const passed = Boolean(row && job && job.suites.length === 1 && job.advisory === false && job.network !== 'none'
      && row.job === job.name && row.commit === commit && row.attempt === attempt
      && row.advisory === false && row.passed === true && row.notRun === 0
      && row.problem === null && row.result === 'PASS'
      && Object.keys(row.stores ?? {}).length === 6
      && Object.entries(stores).every(([node, backend]) => row.stores[node] === backend));
    return [id, passed];
  });
  return { results, passed: complete && table.passed === true && table.networkResult === 'success' && results.every(([, ok]) => ok) };
}
