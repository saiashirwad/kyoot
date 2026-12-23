export const withTurn = (
  schedule: number[],
  id: number,
  go: (schedule: number[]) => ReadonlyArray<number>,
): number[] => {
  const next = [...schedule, id];
  return go(next)[schedule.length] === id ? next : schedule;
};
