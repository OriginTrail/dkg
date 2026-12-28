// Which token file a workspace's config.yaml can use, and for which address. A
// token written in the config.yaml belongs to `node.api` beside it. A token file
// does only when it is the workspace's own, saved in the same `.dkg` folder. For a
// node on another computer, any other token needs the user's own choice:
// `DKG_TOKEN` or `DKG_HOME`.
//
// Plain JavaScript because the hooks run without a build step. The MCP server
// and `dkg-mcp join` use it too, with the types in workspace-token.d.mts.
import fs from 'node:fs';
import path from 'node:path';

/** Where a node's config.json has it listen: the port, and the address besides localhost for a specific `apiHost`. */
export function savedEndpoint({ apiHost, apiPort }) {
  const port = typeof apiPort === 'number' ? apiPort : 9200;
  const host = typeof apiHost === 'string' ? apiHost.trim() : '';
  if (!host || host === '0.0.0.0' || host === '::') return { port, namedApi: null };
  return { port, namedApi: `http://${host.includes(':') ? `[${host}]` : host}:${port}` };
}

/** The file or folder that `name` leads to, or null. `native` also gives each name as it is spelled on disk. */
function realPath(name) {
  try { return fs.realpathSync.native(name); } catch { return null; }
}

/**
 * Read the token file that the config.yaml at `configPath` names beside
 * `nodeApi`. `namedApi` is the address, besides this computer, that may receive
 * the token. A file that is still to be saved has no token; for it only the
 * place counts.
 */
export function readTokenFile(tokenFile, configPath, nodeApi) {
  // Links are followed once, here, so the file that is read is the one that is checked.
  const file = realPath(tokenFile);
  try {
    const line = fs.readFileSync(file ?? tokenFile, 'utf-8').split('\n').find((l) => l.trim() && !l.startsWith('#'));
    return { token: line ? line.trim() : null, namedApi: addressForFile(file, tokenFile, configPath, nodeApi) };
  } catch (error) {
    const canBeSaved = error?.code === 'ENOENT' && path.resolve(tokenFile).startsWith(path.dirname(configPath) + path.sep);
    return { token: null, namedApi: canBeSaved ? nodeApi : null, error };
  }
}

/** `namedApi` for the token in `file`, where the `tokenFile` of the config.yaml led. */
function addressForFile(file, tokenFile, configPath, nodeApi) {
  // It can't be told for a file that was not found that way, or is a link by now.
  if (!file || realPath(file) !== file) return null;

  // A node's own token stays with that node: the config.json beside it names the address.
  const isNodeToken = (dir) => fs.existsSync(path.join(dir, 'config.json')) && realPath(path.join(dir, 'auth.token')) === file;
  const home = path.dirname(file);
  if (isNodeToken(home)) {
    try {
      return savedEndpoint(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf-8'))).namedApi;
    } catch { return null; }
  }

  // A `.dkg` folder that is a link must lead to another `.dkg` folder.
  const folder = realPath(path.dirname(configPath));
  if (!folder || path.basename(folder) !== '.dkg' || !file.startsWith(folder + path.sep)) return null;
  // The file is a node's own also when an `auth.token` in another folder is a link to it.
  return [folder, path.dirname(tokenFile)].some(isNodeToken) ? null : nodeApi;
}

/** Log line for a token that is not sent. `tokenFolder`: where config.yaml can take one from. */
export function notSentNote(file, api, tokenFolder) {
  return `the token in ${file} is not sent to ${api}; set DKG_TOKEN to that node's own token`
    + (tokenFolder ? `, or save it in ${tokenFolder} in a file of its own and name that file in node.tokenFile` : '');
}
