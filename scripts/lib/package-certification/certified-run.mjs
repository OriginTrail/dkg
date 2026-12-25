// The packages package-certification.yml certified for a release commit: found
// through GitHub's API and downloaded with `gh`, by the staging workflow and by
// the maintainer who prepares the release decision, so both hold the same bytes.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readJson } from './bundle.mjs';

const REPOSITORY = 'OriginTrail/dkg', WORKFLOW = 'package-certification.yml';

export function githubApi(endpoint, fields = {}) {
  return JSON.parse(execFileSync('gh', ['api', '-X', 'GET', `repos/${REPOSITORY}/${endpoint}`, ...Object.entries(fields).flatMap(([key, value]) => ['-f', `${key}=${value}`])],
    { encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }));
}

// Two runs for one commit hold different bytes (each build records its time),
// so this never picks between them: `runId` names the run the release decision
// is about. A run counts only if GitHub took its workflow file from the release
// commit itself (`head_sha`), which leaves out runs of any changed copy of it.
export function certifiedPackages({ commit, runId, github = githubApi }) {
  assert.match(commit ?? '', /^[a-f0-9]{40}$/, 'full release commit required');
  assert.ok(runId === undefined || /^[1-9]\d*$/.test(runId), 'a certification run is named by its numeric ID');
  const certify = `gh workflow run ${WORKFLOW} --repo ${REPOSITORY} --ref <a branch or tag at that commit> -f candidate=${commit}`;
  const runs = github(`actions/workflows/${WORKFLOW}/runs`, { head_sha: commit, per_page: 100 }).workflow_runs
    .filter(run => run.head_sha === commit && run.head_repository?.full_name === REPOSITORY && ['push', 'workflow_dispatch'].includes(run.event))
    .filter(run => runId === undefined || String(run.id) === runId);
  assert.ok(runs.length > 0, `${runId === undefined ? 'No certification run' : `Run ${runId} is no certification run`} of ${commit}. Start one, and continue once it has passed: ${certify}`);
  const sets = runs.filter(run => run.status === 'completed' && run.conclusion === 'success').flatMap(run => {
    // The name holds the commit the run certified, its candidate input.
    const name = `installed-packages-${commit}-${run.id}-${run.run_attempt}`;
    return github(`actions/runs/${run.id}/artifacts`, { name }).artifacts.filter(artifact => artifact.name === name).map(({ expired }) => ({ run, name, expired }));
  });
  const kept = sets.filter(set => !set.expired);
  const list = items => items.map(({ html_url: url, status, conclusion }) => `${url} (${conclusion ?? status})`).join(', ');
  assert.ok(sets.length > 0, `No certification run of ${commit} has passed: ${list(runs)}. Continue once one has, or start another: ${certify}`);
  assert.ok(kept.length > 0, `GitHub no longer keeps the packages of ${list(sets.map(set => set.run))}. Certify the commit again: ${certify}`);
  assert.ok(kept.length === 1, `${kept.length} certification runs hold packages of ${commit}, and their bytes differ: ${list(kept.map(set => set.run))}. Name the one the release decision is about by its run ID`);
  const [{ run, name }] = kept;
  return { runId: String(run.id), url: run.html_url, name };
}

// Downloads them into a new directory, as the run uploaded them. A download that
// fails leaves no directory, so the same command can run again.
export function fetchCertifiedPackages({ commit, runId, output, github = githubApi,
  download = (id, name, directory) => execFileSync('gh', ['run', 'download', id, '--repo', REPOSITORY, '--name', name, '--dir', directory], { timeout: 10 * 60_000, stdio: 'pipe' }),
}) {
  const certified = certifiedPackages({ commit, runId, github });
  fs.mkdirSync(output);
  try { download(certified.runId, certified.name, output); }
  catch (error) { fs.rmSync(output, { recursive: true, force: true }); throw error; }
  const bundle = path.join(output, 'package-set'), receiptFile = path.join(output, 'package-attempt', 'receipt.json');
  return { ...certified, bundle, receiptFile, packageSetDigest: readJson(path.join(bundle, 'manifest.json')).packageSetDigest };
}

// GitHub checks a tag's signature against the signing keys of the tagger's
// account. release-policy.mjs, without the network, sees only that there is one.
// The signed tag object holds its own name, which the ref can differ from.
export function githubTagProblems(tag, object, github = githubApi) {
  const { tag: signed, verification } = github(`git/tags/${object}`);
  if (signed !== tag) return [`tag ${tag} points to the signed tag object of ${signed}`];
  return verification?.verified === true ? []
    : [`GitHub does not verify the signature of ${tag} (${verification?.reason ?? 'no answer'}) — it must be signed with a signing key of the tagger's GitHub account`];
}
