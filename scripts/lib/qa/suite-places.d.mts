export interface PlacedSuite { id: string; script?: string; pnpm?: string; starts?: string[] }
export interface SuitePlaces { comprehensive: PlacedSuite[]; networkExtras: PlacedSuite[]; elsewhere: Record<string, string> }
export function isDevnetScript(file: string): boolean;
export function isHarness(name: string): boolean;
export function startedScripts(entries: string[], read: (file: string) => string | undefined): string[];
export function startablePrograms(input: {
  files: string[];
  read: (file: string) => string;
  guidesOf: (folder: string) => string;
  rootScripts: Record<string, string>;
}): string[];
export function harnessTypeChecks(rootScripts: Record<string, string>): string[];
export function uncheckedTsconfigs(input: {
  files: string[];
  rootScripts: Record<string, string>;
  packageScripts: (folder: string) => Record<string, string>;
}): string[];
export function placementProblems(input: {
  list: SuitePlaces;
  suites: string[];
  scripts: string[];
  harnesses: string[];
  programs?: string[];
  rootScripts?: Record<string, string>;
  read: (file: string) => string | undefined;
  readSuite: (id: string) => string;
}): string[];
