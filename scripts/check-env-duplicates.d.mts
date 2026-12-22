export function findDuplicateEnvKeys(content: string): Array<{ key: string; lines: number[] }>;
export function formatDuplicateReport(
  duplicates: Array<{ key: string; lines: number[] }>,
): string;
