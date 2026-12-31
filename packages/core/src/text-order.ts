/**
 * Compare two texts in one order on every node: the order of `en-US`, whatever
 * language the system uses. `localeCompare` without a language follows `LANG`,
 * so two nodes, or one node started in two ways, can sort the same texts
 * differently (`aa` comes last in Danish, `č` has a place of its own in
 * Croatian). Use this for every order that ends up in a hash, or that another
 * node or a later start has to reproduce. An order that is only shown can
 * follow the system.
 */
export function compareInOneLanguage(left: string, right: string): number {
  return left.localeCompare(right, 'en-US');
}
