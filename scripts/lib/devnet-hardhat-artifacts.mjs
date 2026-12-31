import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

// Hash the actual devnet compiler outputs. Ignore paths in debug records,
// build-info timestamps and production artifacts. Include both creation
// and runtime templates, constructor ABI and link slots, before deployment.
export function deploymentKey(root, config) {
  const hash = createHash('sha256');
  const add = value => hash.update(JSON.stringify(value) + '\n');
  for (const file of [config, 'hardhat.node.config.ts']) {
    add([file, readFileSync(join(root, file), 'utf8')]);
  }
  const base = join(root, 'artifacts-devnet', 'contracts');
  let count = 0;
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.name.endsWith('.json') && !entry.name.endsWith('.dbg.json')) {
        const artifact = JSON.parse(readFileSync(path, 'utf8'));
        if (typeof artifact.bytecode !== 'string' || typeof artifact.deployedBytecode !== 'string') {
          throw new Error(`Incomplete contract artifact ${path}`);
        }
        if (artifact.bytecode === '0x') continue;
        add([relative(base, path), artifact.abi, artifact.bytecode, artifact.deployedBytecode,
          artifact.linkReferences, artifact.deployedLinkReferences]);
        count++;
      }
    }
  }
  visit(base);
  if (!count) throw new Error('No deployable devnet artifacts');
  return hash.digest('hex');
}

// The checkout may be reached through a link: Node gives this module its real address.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  console.log(deploymentKey(process.argv[2], process.argv[3]));
}
