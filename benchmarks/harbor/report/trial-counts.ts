import type { Status } from './trial-data.ts';

export interface StatusCounts {
  passed: number;
  failed: number;
  errors: number;
}

export function countStatuses(rows: readonly { status: string }[]): StatusCounts {
  const count = (status: Status): number => rows.filter((row) => row.status === status).length;
  return { passed: count('PASS'), failed: count('FAIL'), errors: count('ERROR') };
}

export function describePassed({ passed, failed, errors }: StatusCounts, noun: string): string {
  const judged = passed + failed;
  const subject = noun === '' ? '' : ` ${noun}${judged === 1 ? '' : 's'}`;
  const apart = errors === 0 ? '' : `, ${errors} ${errors === 1 ? 'error' : 'errors'}`;
  return `${passed} of ${judged}${subject} passed${apart}`;
}
