// Types for manifest.mjs, which stays plain JavaScript so the publish job
// runs it with no build or install.
export interface ListingPackage {
  registryType: string;
  identifier: string;
  version?: string;
  [key: string]: unknown;
}
export interface Listing {
  name: string;
  version?: string;
  packages?: ListingPackage[];
  [key: string]: unknown;
}
export declare const PROMOTED_DIST_TAG: 'latest';
export declare function npmPackageSpec(server: Listing): string;
export declare function renderServerJson(server: Listing, version: string): { listing: Listing; npmSpec: string };
export declare function assertRenderedFor(listing: Listing, version: string): string;
export declare function assertPromoted(distTags: Record<string, string> | undefined, packageName: string, version: string): void;
