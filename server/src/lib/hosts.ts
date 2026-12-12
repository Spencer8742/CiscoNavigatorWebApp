/** Suffixes that only ever name something on the local network. */
const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.internal', '.localdomain', '.localhost', '.home.arpa'];

/**
 * A DNS name that could be on the internet: not an IP literal (`URL` has
 * already normalised the decimal and hex IPv4 spellings to dotted quads), not
 * a single label, not a LAN-only suffix.
 *
 * A name test, not a resolution test: a public name that resolves to a LAN
 * address still passes. What it rules out is every way of naming a LAN device
 * directly, which is how anything upstream would point this backend at one.
 */
export function isPublicName(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  if (name.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return false;
  if (!name.includes('.')) return false;
  return !LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix));
}
