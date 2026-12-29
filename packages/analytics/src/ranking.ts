/**
 * Lower bound of the Wilson score interval at 95% confidence: the approval rate we can be
 * reasonably sure of, so 90 likes out of 100 outranks 2 out of 2.
 */
export function wilsonLowerBound(likes: number, dislikes: number, z = 1.96): number {
  const n = likes + dislikes;
  if (n <= 0 || likes <= 0) return 0;
  const p = likes / n;
  const z2 = z * z;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return Math.max(0, (centre - margin) / (1 + z2 / n));
}
