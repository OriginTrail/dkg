/** Make valid ASCII inventory rows with a known canonical JSON byte length. */
export function paddedInventoryRows<Row extends {
  readonly kaUal: string;
  readonly assertionCoordinate: string;
  readonly shareOperationId: string;
}>(example: Row, byteLength: number): Row[] {
  const count = 80_000;
  const prefix = example.kaUal.slice(0, example.kaUal.lastIndexOf('/') + 1);
  // One starting bracket, then each record and either a comma or the closing bracket.
  const perRow = Math.floor((byteLength - 1) / count);
  const extra = (byteLength - 1) % count;
  return Array.from({ length: count }, (_, index) => {
    const id = String(index + 100);
    const row = {
      ...example,
      kaUal: prefix + id,
      assertionCoordinate: id.padEnd(240, 'a'),
      shareOperationId: id,
    };
    const padding = perRow + (index < extra ? 1 : 0) - 1 - JSON.stringify(row).length;
    if (padding < 0 || padding + id.length > 256) throw new Error('fixture identifier exceeds its budget');
    row.shareOperationId = id + 's'.repeat(padding);
    return row;
  });
}
