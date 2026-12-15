export type AuthorCatalogDirectoryErrorCode =
  | 'catalog-directory-schema'
  | 'catalog-directory-scalar'
  | 'catalog-directory-type'
  | 'catalog-directory-array'
  | 'catalog-directory-layout'
  | 'catalog-directory-descriptor'
  | 'catalog-directory-scope-mismatch'
  | 'catalog-directory-payload-too-large'
  | 'catalog-directory-path';

export class AuthorCatalogDirectoryError extends Error {
  constructor(
    readonly code: AuthorCatalogDirectoryErrorCode,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(`[${code}] ${message}`, options);
    this.name = 'AuthorCatalogDirectoryError';
  }
}

