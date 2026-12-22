import {
  computeNextFireAt,
  validateCronExpression,
} from 'src/lib/triggerValidation';

const FROM = new Date('2026-01-01T00:00:00Z');

const firstDays = (args: { cron: string; count: number }) => {
  const days: string[] = [];
  let from = FROM;
  while (days.length < args.count) {
    const next = computeNextFireAt(args.cron, from);
    if (!next) break;
    days.push(next.toISOString().slice(0, 10));
    from = next;
  }
  return days;
};

describe('cron grammar of a schedule trigger', () => {
  test.each([
    ['0 0 15 * ?', ['2026-01-15', '2026-02-15', '2026-03-15']],
    ['0 0 ? * MON', ['2026-01-05', '2026-01-12', '2026-01-19']],
    ['0 0 1 * 1#5', ['2026-02-01', '2026-03-01', '2026-03-30']],
    ['0 0 L * *', ['2026-01-31', '2026-02-28', '2026-03-31']],
    ['0 0 L,LW * *', ['2026-01-30', '2026-01-31', '2026-02-27']],
  ])('%s fires on %j', (cron, days) => {
    expect(() => {
      validateCronExpression(cron);
    }).not.toThrow();
    expect(firstDays({ cron, count: 3 })).toEqual(days);
  });

  test('L joined to a day of month is refused', () => {
    expect(() => {
      validateCronExpression('0 0 5L * *');
    }).toThrow("Invalid cron expression: '0 0 5L * *'.");
  });
});
