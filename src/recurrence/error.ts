/** Messages are fixed strings: event content never goes into an error. */
export class ExpandError extends Error {
  override name = "ExpandError";
}
