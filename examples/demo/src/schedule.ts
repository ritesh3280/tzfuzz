export function isLabClosedToday(holidays: string[]): boolean {
  const today = new Date().toISOString().slice(0, 10);
  return holidays.includes(today);
}

export function tomorrow(from: Date = new Date()): Date {
  return new Date(from.getTime() + 24 * 60 * 60 * 1000);
}

export function dueDay(isoDate: string): number {
  return new Date(isoDate).getDate();
}
