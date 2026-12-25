// Which address a workspace's config.yaml names for its token file: `node.api`,
// but only for a file in the same `.dkg` folder. The hooks run without a build
// step, so this repeats src/workspace-token.ts; the tests run both on the same
// files.
import fs from 'node:fs';
import path from 'node:path';

/** The address a node's config.json names besides localhost: a specific `apiHost`. */
export function namedHostApi(apiHost, port) {
  const host = typeof apiHost === 'string' ? apiHost.trim() : '';
  if (!host || host === '0.0.0.0' || host === '::') return null;
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
}

/**
 * The address, besides this computer, that may receive the token in `tokenFile`
 * when the config.yaml at `configPath` names both. Links are followed first.
 */
export function addressForTokenFile(tokenFile, configPath, nodeApi) {
  try {
    // `native` also gives each name as it is spelled on disk.
    const file = fs.realpathSync.native(tokenFile);
    // A node's own token stays with that node: the config.json beside it names the address.
    const nodeConfig = path.join(path.dirname(file), 'config.json');
    if (path.basename(file) === 'auth.token' && fs.existsSync(nodeConfig)) {
      const { apiHost, apiPort } = JSON.parse(fs.readFileSync(nodeConfig, 'utf-8'));
      return namedHostApi(apiHost, typeof apiPort === 'number' ? apiPort : 9200);
    }
    // A `.dkg` folder that is a link must lead to another `.dkg` folder.
    const folder = fs.realpathSync.native(path.dirname(configPath));
    return path.basename(folder) === '.dkg' && file.startsWith(folder + path.sep) ? nodeApi : null;
  } catch {
    return null;
  }
}

/** Log line for a token that is not sent. `tokenFolder`: where config.yaml can take one from. */
export function notSentNote(file, api, tokenFolder) {
  return `the token in ${file} is not sent to ${api}; set DKG_TOKEN to that node's own token`
    + (tokenFolder ? `, or save it in ${tokenFolder} in a file of its own and name that file in node.tokenFile` : '');
}
