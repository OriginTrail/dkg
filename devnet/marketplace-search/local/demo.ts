import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatEther } from 'ethers';
import { executeSearchQuery } from '../query.js';
import { read, price } from './approve.js';
import { BuyerSearch, discover } from './coordinator.js';
import { countCalls, subscription } from './funding.js';
import { active, offerIri } from './market.js';
import { chain, home, marketGraph, save } from './network.js';
import { land, participants, verifySettlement } from './proof.js';
import { exampleQuery, performSearch, replaySearch, runInvoice } from './session.js';

const plan = [
  'invoice',
  'network',
  'offers',
  'query',
  'search',
  'rank',
  'retry',
  'run 1',
  'settle',
  'verify',
];
const pad = (s: unknown, n: number) => String(s).padEnd(n);
const short = (id: string) => id.slice(0, 10) + '...' + id.slice(-6);
const method = (key: string) => (key === 'bm25' ? 'BM25' : 'TF-IDF cosine');
const write = (s: string) => process.stdout.write(s);
const color = (n: number, s: string) => (process.stdout.isTTY ? '\x1b[' + n + 'm' + s + '\x1b[0m' : s);
const ok = (s: string) => color(32, s);
const heading = (s: string) => color(36, s);
const line = (s = '') => console.log(s);
const divider = () => line(color(90, '─'.repeat(63)));

async function walkthrough(app: BuyerSearch, interactive: boolean) {
  const c = app.chain;
  const d = app.deployment;
  const source = exampleQuery();
  const invoice = read('local/invoice.txt');
  const funding = await subscription(c, d);
  const result = {
    source,
    invoice,
    funding,
    coordinator: d.coordinator,
    marketGraph,
    profile: d.profile,
    snapshot: d.data.ref,
    assets: [d.proof, d.searchProof],
    providers: d.providers,
    documents: d.data.documents.map(({ label, seller, serviceId, offerIri, facets }) => ({
      label,
      seller,
      serviceId,
      offerIri,
      facets,
    })),
  };
  let network: Awaited<ReturnType<typeof participants>>;
  let search: Awaited<ReturnType<typeof performSearch>>;
  let document: Awaited<ReturnType<typeof runInvoice>>;
  let step = 0;
  async function command(cmd: string) {
    if (cmd === 'help') {
      line(plan.join('  '));
      return;
    }
    if (cmd !== plan[step]) {
      line('Next command  ' + plan[step]);
      return;
    }
    line();
    switch (cmd) {
      case 'invoice':
        line(heading('local/invoice.txt   /   Serbian text'));
        divider();
        line(invoice.trim());
        divider();
        line('Task     Extract quantities, unit prices and line totals.');
        line('Privacy  Search sends the description and filters only.');
        line('         Sending the invoice needs a separate command.');
        break;
      case 'network': {
        network = await participants(c);
        line(heading('Hardhat  /  chain ' + network.chainId + '  /  block ' + network.block));
        line('Hub   ' + network.hub);
        divider();
        line('NODE   ROLE     PEER ID       PEERS   API     MARKETPLACE');
        for (const n of network.nodes)
          line(
            pad(n.num, 7) +
              pad(n.role, 9) +
              pad(n.peerId.slice(-10), 14) +
              pad(n.connectedPeers, 8) +
              pad(new URL(n.api).port, 8) +
              (n.role === 'core' ? 'seller #' + n.identityId : 'buyer'),
          );
        divider();
        line(ok('Verified four Core identities in ShardingTableStorage.'));
        line(
          'Subscription    ' +
            funding.valueTrac +
            ' test TRAC   /   ' +
            funding.budgets.length +
            ' service budgets',
        );
        line('Funding tx      ' + short(funding.tx) + '   /   block ' + funding.block);
        break;
      }
      case 'offers': {
        const [listings, providers] = await Promise.all([active(c), discover(app.edge, d)]);
        line(heading('Marketplace graph   /   ' + marketGraph));
        line('Published assets   blocks ' + d.proof.block + ' and ' + d.searchProof.block);
        divider();
        line('SELLER    DOCUMENT SERVICE              LANG     SERVICE ID');
        for (const doc of result.documents) {
          if (
            !listings.some(
              (o) =>
                offerIri(o) === doc.offerIri &&
                o.serviceId === doc.serviceId &&
                String(o.seller) === doc.seller,
            )
          )
            throw new Error('Document offer expired');
          line(
            pad('Core ' + doc.seller, 10) +
              pad(doc.label, 30) +
              pad(doc.facets.languages.join(','), 9) +
              doc.serviceId.slice(0, 12),
          );
        }
        divider();
        line('SELLER    SEARCH PROGRAM                SNAPSHOT');
        for (const p of providers) {
          const offer = listings.find((o) => o.serviceId === p.serviceId && offerIri(o) === p.offerIri);
          if (!offer || p.snapshotRef !== d.data.ref) throw new Error('Provider changed');
          line(pad('Core ' + offer.seller, 10) + pad(method(p.method), 30) + p.snapshotRef.slice(-12));
        }
        line();
        line(
          ok(
            listings.length +
              ' signed offers   /   ' +
              providers.length +
              ' search providers   /   1 catalog',
          ),
        );
        break;
      }
      case 'query':
        for (const row of source.trim().split('\n'))
          line(/SERVICE|search:text|languageTag/.test(row) ? heading(row) : row);
        break;
      case 'search': {
        line(heading('Edge buyer  /  invoking the registered Wasm coordinator'));
        line('Source   ' + short(d.coordinator.sourceHash) + '   /   Working Memory');
        search = await performSearch(app, source);
        if (search.replayed) throw new Error('Expected a fresh search');
        divider();
        for (const { method: m, receipt: r, hits } of search.channels) {
          line(
            pad('Core ' + r.seller, 10) +
              pad(method(m), 17) +
              hits.length +
              ' hits    ' +
              r.valueTrac +
              ' TRAC    ' +
              ok(r.status),
          );
          line('          ' + r.execution);
        }
        divider();
        line('RANK  SELLER    SERVICE                        RRF');
        for (const [i, b] of search.bindings.entries()) {
          const row =
            pad(i + 1, 6) + pad('Core ' + b.seller, 10) + pad(b.label, 31) + Number(b.score).toFixed(6);
          line(i === 0 ? ok(row) : row);
        }
        line();
        line(
          'Partial   ' + search.result.partial + '     /     Paid calls   ' + (search.after - search.before),
        );
        break;
      }
      case 'rank': {
        line(heading('Reciprocal Rank Fusion  /  k = ' + d.profile.rrfK));
        line('Each provider orders the eligible services independently.');
        divider();
        line('SERVICE                        BM25       COSINE     RRF');
        for (const hit of search.result.hits) {
          const raw = (m: string) =>
            search.channels.find((ch) => ch.method === m)?.hits.find((x) => x.serviceId === hit.serviceId)
              ?.score;
          line(
            pad(hit.label, 31) +
              pad(raw('bm25')?.toFixed(4) ?? '-', 11) +
              pad(raw('vector')?.toFixed(4) ?? '-', 11) +
              hit.score.toFixed(6),
          );
        }
        divider();
        const top = search.result.hits[0];
        line(heading('Winning service   /   ' + top.label));
        for (const part of top.contributions)
          line(
            pad(method(part.channel), 18) +
              'rank ' +
              part.rank +
              '     1 / (' +
              d.profile.rrfK +
              ' + ' +
              part.rank +
              ')    ' +
              part.value.toFixed(8),
          );
        line(ok('Fused score                                 ' + top.score.toFixed(8)));
        break;
      }
      case 'retry': {
        const replay = await replaySearch(app, search);
        Object.assign(result, { replay });
        line(heading('Invocation   ' + search.requestId));
        divider();
        line('First request          ' + (search.after - search.before) + ' marketplace calls');
        line('Same ID, same input    ' + ok('replayed identical bindings'));
        line('Same ID, new input     ' + color(33, replay.conflict));
        divider();
        line('Buyer statement        ' + replay.before + ' calls before, ' + replay.after + ' after');
        line(ok('Additional calls       ' + (replay.after - replay.before)));
        break;
      }
      case 'run 1': {
        const top = search.bindings[0];
        line(heading('Send local/invoice.txt to the first result'));
        line('Core ' + top.seller + '    ' + top.label + '    ' + formatEther(price) + ' test TRAC');
        line('Service   ' + short(top.serviceId));
        document = await runInvoice(app, search, invoice);
        divider();
        line('INVOICE ' + document.output.invoice + '       QTY       UNIT RSD       LINE RSD');
        for (const item of document.output.items)
          line(
            pad(item.description, 22) +
              pad(item.quantity, 10) +
              pad(item.unitRsd.toFixed(2), 15) +
              item.lineRsd.toFixed(2),
          );
        divider();
        line('Extracted total       ' + document.output.totalRsd.toFixed(2) + ' RSD');
        line('Printed total         ' + document.stated.toFixed(2) + ' RSD    ' + ok('matched'));
        line();
        line('Call      ' + short(document.receipt.callId));
        line('Program   ' + document.receipt.execution);
        break;
      }
      case 'settle': {
        const calls = [...search.channels.map((ch) => ch.receipt), document.receipt];
        line(heading('Submit seller receipts to QueryInferenceSettlement'));
        line('Contract   ' + network.settlement);
        line('Budget     ' + short(funding.id) + '   /   epoch ' + funding.epoch);
        divider();
        await land(calls.map((r) => r.seller));
        const settlement = await verifySettlement(c, funding, calls, network.block + 1);
        Object.assign(result, { settlement });
        line('SELLER    BLOCK     TRANSACTION            TRAC     TX STATUS');
        for (const r of settlement.groups)
          line(
            pad('Core ' + r.seller, 10) +
              pad(r.block, 10) +
              pad(short(r.tx), 23) +
              pad(r.valueTrac, 9) +
              ok(r.txStatus === 1 ? 'success' : 'failed'),
          );
        divider();
        line('ReceiptsLanded         ' + settlement.matched + ' matching groups');
        line(ok('Settled value          ' + settlement.totalTrac + ' local test TRAC'));
        line('Buyer reconciliation   All receipt digests matched');
        break;
      }
      case 'verify': {
        const after = await countCalls(funding.epoch);
        const calls = [...search.channels.map((ch) => ch.receipt), document.receipt];
        const settlement = await verifySettlement(c, funding, calls, network.block + 1);
        if (after - search.before !== settlement.matched || settlement.matched !== 3)
          throw new Error('Unexpected buyer statement');
        line(heading('Cross-check   /   buyer, sellers and local chain'));
        divider();
        for (const r of settlement.groups) {
          line('Core ' + r.seller + '    ' + short(r.callId) + '    receipt ' + short(r.receiptDigest));
          line('          ' + ok('completed') + '    block ' + r.block + '    group ' + short(r.groupDigest));
        }
        divider();
        line('Buyer calls this run   ' + (after - search.before));
        line(
          'Extracted invoice      ' +
            document.output.invoice +
            '    ' +
            document.output.totalRsd.toFixed(2) +
            ' RSD',
        );
        line(
          ok(
            'Verified               ' +
              settlement.matched +
              ' executions and ' +
              settlement.totalTrac +
              ' test TRAC',
          ),
        );
        Object.assign(result, { network, search, document, after, settlement });
        const dir = join(home, 'runs');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, search.requestId + '.json');
        save(path, result);
        if (!interactive) line('Report   ' + path);
        break;
      }
    }
    step++;
  }

  if (!interactive) {
    for (const cmd of plan) {
      line('\ndkg › ' + cmd);
      await command(cmd);
    }
    return;
  }
  if (!process.stdin.isTTY) throw new Error('Use demo without --interactive for a batch run');
  const screen = () => write('\x1b[2J\x1b[H' + heading('dkg › '));
  process.stdin.setEncoding('utf8');
  process.stdin.setRawMode(true);
  screen();
  let cmd = '',
    clear = false;
  try {
    for await (const data of process.stdin)
      for (const key of data) {
        if (key === '\x03' || key === '\x04') return;
        if (clear) {
          screen();
          clear = false;
        }
        if (key === '\r' || key === '\n') {
          write('\r\n');
          if (cmd === 'exit') return;
          await command(cmd);
          if (step < plan.length) write('\r\n' + color(90, 'Next  ' + plan[step]) + '\r\n');
          write('\x1b[?25l');
          if (step === plan.length) return;
          cmd = '';
          clear = true;
        } else if (key === '\x7f' && cmd) {
          cmd = cmd.slice(0, -1);
          write('\b \b');
        } else if (/^[a-z0-9 ]$/.test(key) && cmd.length < 40) {
          if (!cmd) write('\x1b[?25h');
          cmd += key;
          write(key);
        }
      }
  } finally {
    process.stdin.setRawMode(false);
    write('\x1b[?25h');
  }
}

const [option, path] = process.argv.slice(2);
if (option && !['--interactive', '--query', '--settle'].includes(option))
  throw new Error('Unknown demo option');
const c = await chain();
try {
  const app = new BuyerSearch(c);
  try {
    if (option === '--query') {
      const source = path ? readFileSync(path, 'utf8') : read('search.rq');
      const response = await executeSearchQuery(app, source);
      line(JSON.stringify(response, null, 2));
    } else if (option === '--settle') {
      const net = await participants(c);
      await land(net.nodes.flatMap((n) => (n.role === 'core' && n.identityId ? [n.identityId] : [])));
      line('Submitted pending receipts from the local sellers.');
    } else {
      await walkthrough(app, option === '--interactive');
    }
  } finally {
    await app.close();
  }
} finally {
  c.rpc.destroy();
}
