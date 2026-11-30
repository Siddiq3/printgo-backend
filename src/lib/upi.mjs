// Direct UPI payments to the shop's own UPI ID (no payment gateway, no fees).
// The customer's UPI app opens with the amount + job reference pre-filled.
// Payment cannot be verified automatically, so the shop approves the job
// (or turns on auto-print) — see routes/public.mjs and routes/owner.mjs.

const VPA_RE = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/;

export function isValidVpa(vpa) {
  return typeof vpa === 'string' && VPA_RE.test(vpa.trim());
}

/**
 * Build a upi://pay deep link.
 * @param {{vpa:string, payeeName:string, amountPaise:number, note?:string, ref?:string}} p
 */
export function buildUpiLink({ vpa, payeeName, amountPaise, note, ref }) {
  if (!isValidVpa(vpa)) throw new Error('Invalid UPI ID');
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) throw new Error('Amount must be positive');
  const params = new URLSearchParams();
  params.set('pa', vpa.trim());
  params.set('pn', (payeeName || 'Print Shop').slice(0, 50));
  params.set('am', (amountPaise / 100).toFixed(2));
  params.set('cu', 'INR');
  if (note) params.set('tn', note.slice(0, 50));
  if (ref) params.set('tr', ref.slice(0, 35));
  // URLSearchParams encodes spaces as "+", which some UPI apps show literally.
  return `upi://pay?${params.toString().replace(/\+/g, '%20')}`;
}
