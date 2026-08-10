/**
 * An in-memory `DirectorySource` for tests. See
 * agents/conventions/vendor-adapters.md rule 5: every port needs a fake
 * adapter so callers above it are testable without live credentials.
 */
import type { DirectorySource, RawDirectoryRow } from "../types.js";

export interface FakeDirectorySource extends DirectorySource {
  setRows(rows: readonly RawDirectoryRow[]): void;
}

export function createFakeDirectorySource(
  initialRows: readonly RawDirectoryRow[] = [],
): FakeDirectorySource {
  let rows: readonly RawDirectoryRow[] = initialRows;
  return {
    async fetchRows() {
      return rows;
    },
    setRows(next) {
      rows = next;
    },
  };
}
