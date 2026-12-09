/**
 * `ENOENT` is the one filesystem error that means "there is nothing here": an absent data
 * directory, or a file deleted between discovery and the read. Every other failure — `EACCES`,
 * `EIO`, `ENOTDIR` on a half-mounted path — means "we could not look", and a usage scanner that
 * folds the two together reports a user's history as empty.
 */
export function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}
