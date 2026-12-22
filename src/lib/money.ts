/** Money is stored as integer minor units (1/100) and exposed as a decimal amount. */
export const toMinor = (amount: number): number => Math.round(amount * 100);
export const fromMinor = (minor: number): number => minor / 100;
