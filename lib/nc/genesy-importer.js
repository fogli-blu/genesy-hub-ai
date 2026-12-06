const WORKING_RULES = [
  { code: 'graffiatura', rx: /\bgraffiat/i },
  { code: 'primer', rx: /\bprimer/i },
  { code: 'colore_campione', rx: /\b(campione|coordinat)/i },
  { code: 'scala', rx: /\b(scal[ae]|gradin[io]|pedat[ae]|alzat[ae])\b/i },
  { code: 'tori', rx: /\btor[io]\b/i },
  { code: 'lamelle_scivoli', rx: /\b(lamell|scivol)/i },
  {
    code: 'battiscopa_ord',
    rx: /(battiscop|\bbatt\b)[\s\S]{0,100}(da ordinare|fuori misura|\bfm\b|a campione|in coordinat)|(da ordinare|fuori misura|\bfm\b|a campione|in coordinat)[\s\S]{0,100}(battiscop|\bbatt\b)/i
  },
  {
    code: 'battiscopa_definire',
    rx: /(battiscop|\bbatt\b)[\s\S]{0,80}(da definire|da concordare|d\.d\.)|(da definire|da concordare|d\.d\.)[\s\S]{0,80}(battiscop|\bbatt\b)/i
  }
];

export function buildClientInfo(q) {
  const snap = q.customer_snapshot_json || {};
  const first = String(snap.name || '').trim();
  const last = String(snap.surname || '').trim();

  let display = first;
  if (last && !first.toLowerCase().includes(last.toLowerCase())) {
    display = `${first} ${last}`.trim();
  }
  if (!display) {
    const ref = String(q.extra_fields?.reference || '');
    display = ref.split(' - ')[0].trim() || `Cliente #${q.client_id || q.number || q.id}`;
  }

  const aliases = new Set([display.toLowerCase()]);
  if (first && last) {
    aliases.add(`${first} ${last}`.toLowerCase());
    aliases.add(`${last} ${first}`.toLowerCase());
  } else if (first) {
    aliases.add(first.toLowerCase());
  }

  const clientAddress = String(snap.address || '').trim();
  const siteAddress = String(snap.siteAddress || '').trim();
  const city = String(snap.city || '').trim();
  const zip = String(snap.zip || '').trim();

  return {
    client_name: display,
    client_aliases: Array.from(aliases),
    client_address: clientAddress,
    site_address: siteAddress,
    city,
    zip
  };
}

export function detectWorkingsFromQuote(q) {
  const texts = [
    q.notes || '',
    q.internal_notes || '',
    q.extra_fields?.jobType || '',
    q.extra_fields?.material || '',
    ...(Array.isArray(q.items_json) ? q.items_json.map(i => `${i.code || ''} ${i.description || ''}`) : [])
  ].join(' ');

  return WORKING_RULES.map(rule => ({
    code: rule.code,
    is_required: rule.rx.test(texts),
    status: 'pending',
    detected_auto: rule.rx.test(texts)
  })).filter(w => w.is_required);
}

export function extractMaterialsFromQuote(q) {
  const items = Array.isArray(q.items_json) ? q.items_json : [];
  const wh = String(q.extra_fields?.warehouse || '').toLowerCase();
  const defaultSource = wh.includes('magazzino') ? 'warehouse' : 'to_order';

  return items
    .filter(it => it && (it.description || it.code))
    .map((it, idx) => ({
      id: `${q.id}-M-${idx + 1}`,
      item_code: String(it.code || '').trim(),
      description: String(it.description || it.code || 'Articolo').trim(),
      qty_oc: it.quantity !== undefined && it.quantity !== null ? Number(it.quantity) : null,
      qty_of: null,
      qty_em: null,
      uom: String(it.uom || '').trim(),
      source_type: defaultSource,
      receipt_status: defaultSource === 'warehouse' ? 'in_stock' : 'da_ordinare',
      linked_of_id: null,
      linked_em_id: null,
      physical_verified: false,
      is_ready: false,
      is_excluded: false,
      needs_verification: false
    }));
}

export async function fetchClosedQuotesReadOnly(env, sedeCode = 'romagna') {
  const isBo = sedeCode === 'bologna';
  const baseUrl = (isBo ? (env.GENESY_BO_SUPABASE_URL || 'https://lviuhctdvblwqggxnzao.supabase.co') : (env.GENESY_SUPABASE_URL || '')).replace(/\/$/, '');
  const anonKey = isBo ? (env.GENESY_BO_SUPABASE_ANON_KEY || 'sb_publishable_roaUOQtrSeBGfqs4fNA1QA_rZ-nROeV') : (env.GENESY_SUPABASE_ANON_KEY || '');
  const serviceKey = isBo ? (env.GENESY_BO_SUPABASE_SERVICE_ROLE_KEY || '') : (env.GENESY_SUPABASE_SERVICE_ROLE_KEY || '');
  const email = isBo ? (env.GENESY_BO_EMAIL || env.GENESY_EMAIL || '') : (env.GENESY_EMAIL || '');
  const password = isBo ? (env.GENESY_BO_PASSWORD || env.GENESY_PASSWORD || '') : (env.GENESY_PASSWORD || '');

  if (!baseUrl || (!serviceKey && (!anonKey || !email || !password))) {
    throw new Error(
      `Configura in ".env.local" le credenziali per Genesy ${isBo ? 'Bologna (GENESY_BO_...)' : 'Romagna (GENESY_...)'}.`
    );
  }

  let apiKey = serviceKey || anonKey;
  let bearer = serviceKey;

  if (!serviceKey) {
    const authRes = await fetch(`${baseUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        email,
        password
      })
    });
    if (!authRes.ok) {
      const txt = await authRes.text();
      throw new Error(`Autenticazione Genesy ${isBo ? 'Bologna' : 'Romagna'} fallita (${authRes.status}): ${txt.slice(0, 180)}`);
    }
    const authJson = await authRes.json();
    bearer = authJson.access_token;
  }

  const selectCols = [
    'id',
    'number',
    'date',
    'status',
    'client_id',
    'owner_id',
    'agent',
    'delivery_date',
    'notes',
    'internal_notes',
    'items_json',
    'customer_snapshot_json',
    'extra_fields',
    'deleted'
  ].join(',');

  const allQuotes = [];
  const pageSize = 500;
  for (let offset = 0; offset < 5000; offset += pageSize) {
    const url = `${baseUrl}/rest/v1/quotes?select=${encodeURIComponent(selectCols)}&status=eq.Chiuso&or=(deleted.is.null,deleted.eq.false)&order=date.desc.nullslast&limit=${pageSize}&offset=${offset}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${bearer}`
      }
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Lettura Genesy quotes fallita (${res.status}): ${txt.slice(0, 180)}`);
    }
    const chunk = await res.json();
    allQuotes.push(...chunk);
    if (chunk.length < pageSize) break;
  }

  return allQuotes;
}

export function mergeGenesysIntoLocalStore(rawQuotes = [], existingCommesse = [], targetSedeCode = 'romagna') {
  // Vincolo assoluto: importa ESCLUSIVAMENTE preventivi Genesy con status === 'Chiuso' e non eliminati
  const eligibleQuotes = rawQuotes.filter(
    q => q && String(q.status || '').trim() === 'Chiuso' && q.deleted !== true
  );

  const existingByQuoteId = new Map(existingCommesse.map(c => [String(c.genesy_quote_id), c]));

  // Conta occorrenze quoteCode per rilevare duplicati
  const codeCounts = new Map();
  for (const q of eligibleQuotes) {
    const code = String(q.extra_fields?.quoteCode || '').trim().toUpperCase();
    if (code) codeCounts.set(code, (codeCounts.get(code) || 0) + 1);
  }

  let created = 0;
  let updated = 0;
  let duplicateCodes = 0;

  const merged = eligibleQuotes.map(q => {
    const prev = existingByQuoteId.get(String(q.id));
    const code = String(q.extra_fields?.quoteCode || '').trim().toUpperCase() || `Q-${q.number || q.id}`;
    const isDuplicate = (codeCounts.get(code) || 0) > 1;
    if (isDuplicate) duplicateCodes += 1;

    const { client_name, client_aliases, client_address, site_address, city, zip } = buildClientInfo(q);
    const freshMaterials = extractMaterialsFromQuote(q);
    const freshWorkings = detectWorkingsFromQuote(q);

    // Risoluzione sede specifica per garantire distinzione assoluta
    const isBolognaQuote =
      targetSedeCode === 'bologna' ||
      q.agent === 'Mondello Filippo' ||
      (q.extra_fields?.reference && String(q.extra_fields.reference).includes('BO-'));

    const resolvedSedeCode = isBolognaQuote ? 'bologna' : (targetSedeCode || 'romagna');

    if (prev) {
      updated += 1;
      // Preserva spunte, note operative, promemoria, associazioni manuali e lavorazioni già modificate
      const prevMatMap = new Map((prev.materials || []).map(m => [`${m.item_code}::${m.description}`, m]));
      const mergedMaterials = freshMaterials.map(fm => {
        const old = prevMatMap.get(`${fm.item_code}::${fm.description}`);
        return old
          ? {
              ...fm,
              source_type: old.source_type,
              receipt_status: old.receipt_status,
              linked_of_id: old.linked_of_id,
              linked_em_id: old.linked_em_id,
              qty_of: old.qty_of,
              qty_em: old.qty_em,
              physical_verified: old.physical_verified,
              is_ready: old.is_ready,
              is_excluded: old.is_excluded,
              needs_verification: old.needs_verification,
              supplier_name: old.supplier_name || '',
              manual_linked_of_id: old.manual_linked_of_id || null
            }
          : fm;
      });

      const prevWorkMap = new Map((prev.workings || []).map(w => [w.code, w]));
      for (const fw of freshWorkings) {
        if (!prevWorkMap.has(fw.code)) prevWorkMap.set(fw.code, fw);
      }

      return {
        ...prev,
        sede_code: resolvedSedeCode,
        quote_code: code,
        genesy_quote_number: q.number,
        genesy_reference: q.extra_fields?.reference || '',
        genesy_giobby_doc_id: q.extra_fields?.giobbyDocumentId || null,
        genesy_owner_id: q.owner_id || '',
        agent_name: q.agent || 'Non assegnato',
        client_name,
        client_aliases,
        client_address: client_address || prev.client_address || '',
        site_address: site_address || prev.site_address || '',
        city: city || prev.city || '',
        zip: zip || prev.zip || '',
        quote_date: q.date ? String(q.date).slice(0, 10) : (prev.quote_date || null),
        deadline_date: q.delivery_date || null,
        genesy_notes: [q.notes, q.internal_notes].filter(Boolean).join(' · '),
        materials: mergedMaterials,
        workings: Array.from(prevWorkMap.values())
      };
    }

    created += 1;
    const queueReason = isDuplicate
      ? `Codice ${code} duplicato su ${codeCounts.get(code)} ordini chiusi Genesy: verifica manuale richiesta.`
      : !q.extra_fields?.giobbyDocumentId
        ? `Codice ${code} importato da Genesy senza giobbyDocumentId: in attesa di associazione Giobby.`
        : null;

    const commessaId = resolvedSedeCode === 'bologna' ? `GEN-BO-${q.id}` : `GEN-${q.id}`;

    return {
      id: commessaId,
      sede_code: resolvedSedeCode,
      quote_code: code,
      genesy_quote_id: String(q.id),
      genesy_quote_number: q.number,
      genesy_reference: q.extra_fields?.reference || '',
      genesy_giobby_doc_id: q.extra_fields?.giobbyDocumentId || null,
      genesy_owner_id: q.owner_id || '',
      agent_name: q.agent || 'Non assegnato',
      client_name,
      client_aliases,
      client_address,
      site_address,
      city,
      zip,
      quote_date: q.date ? String(q.date).slice(0, 10) : null,
      deadline_date: q.delivery_date || null,
      purchase_type: freshMaterials.some(m => m.source_type === 'warehouse')
        ? (freshMaterials.every(m => m.source_type === 'warehouse') ? 'warehouse' : 'mixed')
        : 'external',
      operational_status: 'to_verify',
      association_status: isDuplicate ? 'ambiguous' : 'pending',
      queue_reason: queueReason,
      materials_verified_none: false,
      is_new: true,
      reviewed: false,
      genesy_notes: [q.notes, q.internal_notes].filter(Boolean).join(' · '),
      operational_notes: '',
      reminders: [],
      version: 1,
      docs: [],
      materials: freshMaterials,
      workings: freshWorkings
    };
  });

  const mergedQuoteIds = new Set(eligibleQuotes.map(q => String(q.id)));
  const untouchedExisting = existingCommesse.filter(c => !mergedQuoteIds.has(String(c.genesy_quote_id)));

  return {
    commesse: [...untouchedExisting, ...merged],
    stats: {
      total_closed_genesy: rawQuotes.length,
      created,
      updated,
      duplicate_codes: duplicateCodes
    }
  };
}
