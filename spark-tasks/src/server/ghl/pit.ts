/**
 * GHL Private Integration Token (PIT) client — scoped to ONE subaccount.
 *
 * The Marketplace OAuth app doesn't carry the scopes needed to send messages or
 * upload media, so WhatsApp delivery uses a sub-account Private Integration
 * Token instead (same approach as the Soraia metrics app). Today this is wired
 * for Sabrina's location only, via env:
 *   SABRINA_GHL_PIT        — the pit-... token
 *   SABRINA_WA_LOCATION_ID — the location the token belongs to
 *   SABRINA_WA_USER_ID     — the GHL user whose profile phone receives the PDF
 *
 * Nothing here is logged; the token never leaves the server.
 */
const GHL = "https://services.leadconnectorhq.com";
const VERSION = "2021-07-28";

function cfg() {
  return {
    pit: process.env.SABRINA_GHL_PIT ?? "",
    locationId: process.env.SABRINA_WA_LOCATION_ID ?? "",
    userId: process.env.SABRINA_WA_USER_ID ?? "",
  };
}

/** Whether PIT-based WhatsApp is configured for this location. */
export function waConfiguredFor(locationId: string): boolean {
  const c = cfg();
  return !!c.pit && !!c.locationId && locationId === c.locationId;
}

function authHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${cfg().pit}`,
    Version: VERSION,
    Accept: "application/json",
  };
}

async function readError(res: Response): Promise<string> {
  const t = await res.text().catch(() => "");
  return `ghl_${res.status}: ${t.slice(0, 200)}`;
}

// ---------------------------------------------------------------------------
// Contact custom-field enrichment (for the cotação note)
// ---------------------------------------------------------------------------

/** Cache of a location's contact custom-field definitions: field id -> key. */
const fieldDefsCache = new Map<string, { at: number; defs: Map<string, string> }>();
const FIELD_DEFS_TTL = 10 * 60_000;

async function contactFieldKeys(locationId: string): Promise<Map<string, string>> {
  const hit = fieldDefsCache.get(locationId);
  if (hit && Date.now() - hit.at < FIELD_DEFS_TTL) return hit.defs;
  const res = await fetch(
    `${GHL}/locations/${encodeURIComponent(locationId)}/customFields?model=contact`,
    { headers: authHeaders() },
  );
  if (!res.ok) throw new Error(await readError(res));
  const data = (await res.json()) as {
    customFields?: Array<{ id?: string; fieldKey?: string }>;
  };
  const defs = new Map<string, string>();
  for (const f of data.customFields ?? []) {
    if (f.id && f.fieldKey) defs.set(f.id, f.fieldKey);
  }
  fieldDefsCache.set(locationId, { at: Date.now(), defs });
  return defs;
}

function asStr(v: unknown): string | null {
  if (v == null) return null;
  if (Array.isArray(v)) {
    const j = v.map((x) => (typeof x === "string" ? x : String(x))).join(", ");
    return j.trim() || null;
  }
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

/** Normalize a date-ish value to DD/MM/YYYY when possible. */
function fmtDate(v: string | null): string | null {
  if (!v) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
  const d = new Date(v);
  return isNaN(d.getTime()) ? v : d.toLocaleDateString("pt-BR");
}

export type CotacaoContactData = {
  name: string | null;
  clienteEstado: string | null;
  dateOfBirth: string | null;
  fumante: string | null;
  indicacao: string | null;
  estadoCivil: string | null;
  conjuge: string | null;
  medicamentos: string | null;
};

/**
 * Read a contact's cotação-relevant fields straight from GHL (by field key), so
 * the task is filled reliably without depending on fragile merge-field mapping
 * in the webhook body. Values absent on the contact come back null.
 */
export async function getContactCotacaoData(
  locationId: string,
  contactId: string,
): Promise<CotacaoContactData> {
  const defs = await contactFieldKeys(locationId);
  const res = await fetch(`${GHL}/contacts/${encodeURIComponent(contactId)}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error(await readError(res));
  const data = (await res.json()) as { contact?: Record<string, unknown> };
  const c = data.contact ?? {};

  const byKey = new Map<string, string>();
  const cfs = (c.customFields as Array<{ id?: string; value?: unknown }>) ?? [];
  for (const f of cfs) {
    const key = f.id ? defs.get(f.id) : undefined;
    const val = asStr(f.value);
    if (key && val) byKey.set(key, val);
  }
  const find = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = byKey.get(k);
      if (v) return v;
    }
    return null;
  };
  let conjuge: string | null = null;
  for (const [k, v] of byKey) {
    if (/cnjuge|conjuge/.test(k)) {
      conjuge = v;
      break;
    }
  }
  const name =
    asStr(c.contactName) ||
    [asStr(c.firstName), asStr(c.lastName)].filter(Boolean).join(" ").trim() ||
    null;
  const dob = asStr(c.dateOfBirth) || find("contact.date_of_birth");
  return {
    name,
    clienteEstado: find("contact.us_state"),
    dateOfBirth: fmtDate(dob),
    fumante: find("contact.fumante"),
    indicacao: find("contact.indicao", "contact.indicacao"),
    estadoCivil: find("contact.estado_civil"),
    conjuge,
    medicamentos: find("contact.uso_de_medicamentos"),
  };
}

/** The phone saved on a GHL user's profile (E.164), or null. */
export async function getUserPhone(userId: string): Promise<string | null> {
  const res = await fetch(`${GHL}/users/${encodeURIComponent(userId)}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error(await readError(res));
  const data = (await res.json()) as { phone?: string };
  const phone = data.phone?.trim();
  return phone || null;
}

/**
 * Find-or-create a contact for a phone number; returns the contact id. We send
 * only the phone (no name) so an existing contact is matched without its name
 * being overwritten; a brand-new contact is created keyed on the number.
 */
export async function upsertContactByPhone(
  locationId: string,
  phone: string,
): Promise<string> {
  const res = await fetch(`${GHL}/contacts/upsert`, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ locationId, phone }),
  });
  if (!res.ok) throw new Error(await readError(res));
  const data = (await res.json()) as { contact?: { id?: string } };
  const id = data.contact?.id;
  if (!id) throw new Error("ghl_upsert_no_contact_id");
  return id;
}

/** Upload a file to the GHL media library; returns its public URL. */
export async function uploadMedia(
  locationId: string,
  bytes: Uint8Array,
  filename: string,
  contentType = "application/pdf",
): Promise<string> {
  const fd = new FormData();
  fd.append(
    "file",
    new Blob([bytes as unknown as BlobPart], { type: contentType }),
    filename,
  );
  fd.append("locationId", locationId);
  const res = await fetch(`${GHL}/medias/upload-file`, {
    method: "POST",
    headers: authHeaders(), // let fetch set the multipart boundary
    body: fd,
  });
  if (!res.ok) throw new Error(await readError(res));
  const data = (await res.json()) as { url?: string };
  if (!data.url) throw new Error("ghl_upload_no_url");
  return data.url;
}

/**
 * Send a message (optionally with attachment URLs) to a contact.
 *
 * WhatsApp in this account is delivered via SparkZap, which is wired as a custom
 * SMS provider — so we send on the SMS channel (type "SMS"), NOT GHL's native
 * WhatsApp API (that subscription isn't active and would fail with
 * subscriptionNotActiveLocation). SparkZap routes the SMS to WhatsApp and the
 * PDF attachment rides along. Verified: status "delivered".
 */
export async function sendWhatsapp(
  contactId: string,
  message: string,
  attachments: string[],
): Promise<string> {
  const res = await fetch(`${GHL}/conversations/messages`, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ type: "SMS", contactId, message, attachments }),
  });
  if (!res.ok) throw new Error(await readError(res));
  const data = (await res.json()) as { messageId?: string };
  return data.messageId ?? "";
}

/**
 * Deliver a task PDF by WhatsApp to the configured user's own number.
 * Returns the GHL message id. Throws with a safe reason on any failure.
 */
export async function sendTaskPdfToConfiguredUser(opts: {
  locationId: string;
  pdf: Uint8Array;
  filename: string;
  message: string;
}): Promise<string> {
  const c = cfg();
  if (!waConfiguredFor(opts.locationId)) throw new Error("wa_not_configured");
  if (!c.userId) throw new Error("wa_user_not_set");

  const phone = await getUserPhone(c.userId);
  if (!phone) throw new Error("user_has_no_phone");

  const contactId = await upsertContactByPhone(opts.locationId, phone);
  const url = await uploadMedia(opts.locationId, opts.pdf, opts.filename);
  return sendWhatsapp(contactId, opts.message, [url]);
}
