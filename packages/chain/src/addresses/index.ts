import { BSC, type AddressBook } from './bsc';

export { BSC, type AddressBook };

const BOOKS: Record<number, AddressBook> = { 56: BSC };

export function addressBook(chainId: number): AddressBook {
  const book = BOOKS[chainId];
  if (!book) throw new Error(`No address book for chainId ${chainId}`);
  return book;
}

/** Throws when an address hasn't been sourced yet, so callers fail closed. */
export function requireAddress<T extends string>(value: T | null, name: string): T {
  if (value === null) throw new Error(`Address "${name}" is not verified yet (see docs/addresses.md)`);
  return value;
}
