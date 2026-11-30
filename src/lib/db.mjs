// D1 row ⇄ object mapping and small query helpers.

export const parseJson = (v, fallback) => {
  if (v === null || v === undefined) return fallback;
  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
};

export function shopFromRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    ownerName: r.owner_name,
    email: r.email,
    phone: r.phone,
    address: r.address || '',
    passwordHash: r.password_hash,
    shopKey: r.shop_key,
    upiId: r.upi_id || '',
    payeeName: r.payee_name,
    pricing: parseJson(r.pricing, null),
    settings: parseJson(r.settings, {}),
    printers: parseJson(r.printers, { enabled: [], bw: null, color: null }),
    plan: parseJson(r.plan, null),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function jobFromRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    shopId: r.shop_id,
    code: r.code,
    status: r.status,
    customerName: r.customer_name,
    customerPhone: r.customer_phone,
    files: parseJson(r.files, []),
    totalPages: r.total_pages,
    totalSheets: r.total_sheets,
    totalPaise: r.total_paise,
    payment: parseJson(r.payment, {}),
    usageCounted: Boolean(r.usage_counted),
    history: parseJson(r.history, []),
    agentId: r.agent_id,
    printer: r.printer,
    error: r.error,
    rejectReason: r.reject_reason,
    actualPages: r.actual_pages,
    pageMismatch: Boolean(r.page_mismatch),
    clientIp: r.client_ip,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    submittedAt: r.submitted_at,
    queuedAt: r.queued_at,
    claimedAt: r.claimed_at,
    completedAt: r.completed_at,
  };
}

export function agentFromRow(r) {
  if (!r) return null;
  return {
    agentId: r.id,
    shopId: r.shop_id,
    deviceName: r.device_name,
    version: r.version,
    tokenHash: r.token_hash,
    printers: parseJson(r.printers, []),
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
  };
}

const JOB_COLUMNS = {
  status: 'status',
  payment: 'payment',
  history: 'history',
  agentId: 'agent_id',
  printer: 'printer',
  error: 'error',
  rejectReason: 'reject_reason',
  actualPages: 'actual_pages',
  pageMismatch: 'page_mismatch',
  usageCounted: 'usage_counted',
  updatedAt: 'updated_at',
  submittedAt: 'submitted_at',
  queuedAt: 'queued_at',
  claimedAt: 'claimed_at',
  completedAt: 'completed_at',
};
const JSON_COLUMNS = new Set(['payment', 'history']);

/** Build "col = ?, ..." and values for a partial job update. */
export function jobSet(fields) {
  const cols = [];
  const values = [];
  for (const [k, v] of Object.entries(fields)) {
    const col = JOB_COLUMNS[k];
    if (!col) throw new Error(`Unknown job field ${k}`);
    if (v === undefined) continue;
    cols.push(`${col} = ?`);
    values.push(JSON_COLUMNS.has(k) ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? 1 : 0) : v);
  }
  return { sql: cols.join(', '), values };
}

export const placeholders = (n) => Array.from({ length: n }, () => '?').join(', ');

export const changes = (result) => result?.meta?.changes ?? 0;
