// Keep untrusted test and coverage text on one line. Callers choose the field
// length and insert their own line breaks between escaped summary fields.
export const singleLine = value => String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

export const summaryText = value => singleLine(value)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export const annotationData = value => singleLine(value).replaceAll('%', '%25');

export function repositoryUrl(repository) {
  const name = typeof repository === 'string' && /^[\w-]+\/[\w.-]+$/.test(repository)
    && !/^\.{1,2}$/.test(repository.split('/')[1]) ? repository : 'OriginTrail/dkg';
  return 'https://github.com/' + name;
}

export const attemptUrl = (repository, runId, attempt) =>
  repositoryUrl(repository) + '/actions/runs/' + runId + '/attempts/' + attempt;
