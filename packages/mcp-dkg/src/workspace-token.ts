/**
 * Which address a workspace's config.yaml names for its token file. A token
 * written in the config.yaml belongs to `node.api` beside it. A token file does
 * only when it is the workspace's own, saved in the same `.dkg` folder. For a
 * node on another computer, any other token needs the user's own choice:
 * `DKG_TOKEN` or `DKG_HOME`. The hooks apply the same rule in
 * `hooks/workspace-token.mjs`.
 */
import fs from 'node:fs';
import path from 'node:path';

/** The address a node's config.json names besides localhost: a specific `apiHost`. */
export function namedHostApi(apiHost: unknown, port: number): string | null {
  const host = typeof apiHost === 'string' ? apiHost.trim() : '';
  if (!host || host === '0.0.0.0' || host === '::') return null;
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
}

/**
 * The address, besides this computer, that may receive the token in `tokenFile`
 * when the config.yaml at `configPath` names both. Links are followed first.
 */
export function addressForTokenFile(tokenFile: string, configPath: string, nodeApi: string | null): string | null {
  try {
    // `native` also gives each name as it is spelled on disk.
    const file = fs.realpathSync.native(tokenFile);
    // A node's own token stays with that node: the config.json beside it names the address.
    const nodeConfig = path.join(path.dirname(file), 'config.json');
    if (path.basename(file) === 'auth.token' && fs.existsSync(nodeConfig)) {
      const { apiHost, apiPort } = JSON.parse(fs.readFileSync(nodeConfig, 'utf-8')) as Record<string, unknown>;
      return namedHostApi(apiHost, typeof apiPort === 'number' ? apiPort : 9200);
    }
    // A `.dkg` folder that is a link must lead to another `.dkg` folder.
    const folder = fs.realpathSync.native(path.dirname(configPath));
    return path.basename(folder) === '.dkg' && file.startsWith(folder + path.sep) ? nodeApi : null;
  } catch {
    return null;
  }
}
