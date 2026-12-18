/**
 * Runs uploads with at most `limit` in flight. The first failure stops new uploads from
 * starting and is the one reported; uploads already running finish first, so nothing is
 * left writing after the caller sees the error.
 */
export async function runCloudflareUploads<Item, Output>(
  items: ReadonlyArray<Item>,
  limit: number,
  upload: (item: Item, index: number) => Promise<Output>,
): Promise<Array<Output>> {
  const outputs: Array<Output> = Array.from({ length: items.length });
  const queue = items.entries();
  let failure: { error: unknown } | undefined;
  async function lane(): Promise<void> {
    // Lanes share one iterator, so each item is taken exactly once.
    for (const [index, item] of queue) {
      if (failure) {
        return;
      }
      try {
        outputs[index] = await upload(item, index);
      } catch (error) {
        failure ??= { error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  if (failure) {
    throw failure.error;
  }
  return outputs;
}
