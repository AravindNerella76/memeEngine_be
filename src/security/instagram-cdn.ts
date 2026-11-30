/**
 * Instagram serves post pictures from its own image servers (cdninstagram.com, fbcdn.net). Only those addresses are
 * ever downloaded for "use this Instagram post" and for Insights pictures: https, no credentials in the address.
 */
export function isInstagramImageUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 4000) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i.test(u.hostname);
  } catch {
    return false;
  }
}
