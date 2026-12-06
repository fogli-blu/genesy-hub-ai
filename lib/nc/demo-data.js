export const SEDI_CONFIG = [
  { sede_code: 'romagna', short: 'RO', label: 'Parquet Romagna', is_active: true },
  { sede_code: 'bologna', short: 'BO', label: 'Parquet Bologna', is_active: true }
];

export const WORKINGS_CATALOG = [
  { code: 'graffiatura', category: 'internal', label: 'Graffiatura (in posa)', short: 'G' },
  { code: 'primer', category: 'internal', label: 'Primer (in posa)', short: 'P' },
  { code: 'colore_campione', category: 'external', label: 'Colore a campione' },
  { code: 'scala', category: 'external', label: 'Scala / Gradini' },
  { code: 'tori', category: 'external', label: 'Tori' },
  { code: 'lamelle_scivoli', category: 'external', label: 'Lamelle / Scivoli' },
  { code: 'battiscopa_ord', category: 'external', label: 'Battiscopa da ordinare' },
  { code: 'battiscopa_definire', category: 'to_define', label: 'Battiscopa da definire', short: 'BD' },
  { code: 'altro_definire', category: 'to_define', label: 'Altro da definire', short: 'AD', is_custom: true }
];

export const INITIAL_GIOBBY_DOCS = [
  // Commessa J2F6
  { id: 'DOC-OC-2014', sede_code: 'romagna', doc_type: 'OC', giobby_id: '2014', doc_number: 'OC 2026/418', doc_date: '2026-11-02', contact_name: 'FRER srl', reference: 'FRER srl - J2F6', doc_status: 'CONFIRMED', evasion_confirmed: false },
  { id: 'DOC-OF-901', sede_code: 'romagna', doc_type: 'OF', giobby_id: '901', doc_number: 'OF 2026/812', doc_date: '2026-11-03', expected_date: '2026-11-12', actual_receipt_date: null, contact_name: 'WoodFloor Italia Srl', reference: 'FRER srl - J2F6', doc_status: 'SENT' },
  { id: 'DOC-OF-902', sede_code: 'romagna', doc_type: 'OF', giobby_id: '902', doc_number: 'OF 2026/815', doc_date: '2026-11-03', expected_date: '2026-11-10', actual_receipt_date: '2026-11-09', contact_name: 'Vernici & Colle Spa', reference: 'FRER srl - J2F6', doc_status: 'GOOD_RECEIVED' },
  { id: 'DOC-EM-310', sede_code: 'romagna', doc_type: 'EM', giobby_id: '310', doc_number: 'EM 2026/509', doc_date: '2026-11-09', contact_name: 'Vernici & Colle Spa', reference: 'OF 815 - J2F6', doc_status: 'CONFIRMED' },

  // Commessa 30E2 (discrepanza quantità EM 80 mq su OC/OF 95 mq + EM non ancora verificata fisicamente)
  { id: 'DOC-OC-2013', sede_code: 'romagna', doc_type: 'OC', giobby_id: '2013', doc_number: 'OC 2026/415', doc_date: '2026-10-29', contact_name: 'UGO CAPARINI', reference: 'UGO CAPARINI - 30E2', doc_status: 'PARTIAL', evasion_confirmed: false },
  { id: 'DOC-OF-895', sede_code: 'romagna', doc_type: 'OF', giobby_id: '895', doc_number: 'OF 2026/799', doc_date: '2026-10-30', expected_date: '2026-11-14', actual_receipt_date: '2026-11-13', contact_name: 'Parquet Estero Srl', reference: '30E2 - Caparini', doc_status: 'GOOD_RECEIVED' },
  { id: 'DOC-EM-318', sede_code: 'romagna', doc_type: 'EM', giobby_id: '318', doc_number: 'EM 2026/522', doc_date: '2026-11-13', contact_name: 'Parquet Estero Srl', reference: '30E2', doc_status: 'CONFIRMED' },
  { id: 'DOC-DDT-701', sede_code: 'romagna', doc_type: 'DDT', giobby_id: '701', doc_number: 'DDT 2026/1104', doc_date: '2026-11-14', contact_name: 'UGO CAPARINI', reference: '30E2 (Acconto colla)', doc_status: 'ISSUED' },

  // Commessa P1SF (solo magazzino, 100% pronta)
  { id: 'DOC-OC-2011', sede_code: 'romagna', doc_type: 'OC', giobby_id: '2011', doc_number: 'OC 2026/409', doc_date: '2026-10-25', contact_name: 'ROBERTO ERRANI', reference: 'ROBERTO ERRANI - P1SF', doc_status: 'CONFIRMED', evasion_confirmed: false },

  // Commessa Z0BL (multi-fornitore, bloccata per materiale da ordinare + ritardo)
  { id: 'DOC-OC-2008', sede_code: 'romagna', doc_type: 'OC', giobby_id: '2008', doc_number: 'OC 2026/401', doc_date: '2026-10-20', contact_name: 'ANNARITA RINGRESSI', reference: 'ANNARITA RINGRESSI - Z0BL', doc_status: 'CONFIRMED', evasion_confirmed: false },
  { id: 'DOC-OF-880', sede_code: 'romagna', doc_type: 'OF', giobby_id: '880', doc_number: 'OF 2026/774', doc_date: '2026-10-22', expected_date: '2026-11-21', actual_receipt_date: null, contact_name: 'Scale Artigianali Snc', reference: 'Z0BL Ringressi', doc_status: 'CONFIRMED' },
  { id: 'DOC-OF-881', sede_code: 'romagna', doc_type: 'OF', giobby_id: '881', doc_date: '2026-10-22', doc_number: 'OF 2026/775', expected_date: '2026-11-14', actual_receipt_date: null, contact_name: 'Profili Romagna Srl', reference: 'Z0BL Ringressi', doc_status: 'SENT' },

  // Commessa K4V9 (Storico)
  { id: 'DOC-OC-1960', sede_code: 'romagna', doc_type: 'OC', giobby_id: '1960', doc_number: 'OC 2026/352', doc_date: '2026-10-02', contact_name: 'STUDIO ARCH. BELLINI', reference: 'STUDIO BELLINI - K4V9', doc_status: 'PROCESSED', evasion_confirmed: true },
  { id: 'DOC-OF-840', sede_code: 'romagna', doc_type: 'OF', giobby_id: '840', doc_number: 'OF 2026/710', doc_date: '2026-10-03', expected_date: '2026-10-14', actual_receipt_date: '2026-10-13', contact_name: 'WoodFloor Italia Srl', reference: 'K4V9', doc_status: 'GOOD_RECEIVED' },
  { id: 'DOC-EM-280', sede_code: 'romagna', doc_type: 'EM', giobby_id: '280', doc_number: 'EM 2026/460', doc_date: '2026-10-13', contact_name: 'WoodFloor Italia Srl', reference: 'K4V9', doc_status: 'CONFIRMED' },
  { id: 'DOC-DDT-655', sede_code: 'romagna', doc_type: 'DDT', giobby_id: '655', doc_number: 'DDT 2026/1018', doc_date: '2026-10-24', contact_name: 'STUDIO ARCH. BELLINI', reference: 'K4V9 saldo', doc_status: 'ISSUED' },

  // Documenti liberi ricercabili per associazioni manuali
  { id: 'DOC-OC-2019', sede_code: 'romagna', doc_type: 'OC', giobby_id: '2019', doc_number: 'OC 2026/422', doc_date: '2026-11-09', contact_name: 'PALESTRA SAN MARTINO ASD', reference: 'Palestra San Martino', doc_status: 'CONFIRMED', evasion_confirmed: false },
  { id: 'DOC-OF-910', sede_code: 'romagna', doc_type: 'OF', giobby_id: '910', doc_number: 'OF 2026/824', doc_date: '2026-11-10', expected_date: '2026-11-19', actual_receipt_date: null, contact_name: 'SportFloor Pro Srl', reference: 'Palestra S. Martino', doc_status: 'CONFIRMED' },
  { id: 'DOC-OC-2002', sede_code: 'romagna', doc_type: 'OC', giobby_id: '2002', doc_number: 'OC 2026/390', doc_date: '2026-10-18', contact_name: 'HOTEL ADRIATICO SRL', reference: '92TD Hotel Adriatico', doc_status: 'CONFIRMED', evasion_confirmed: false },
  { id: 'DOC-OF-870', sede_code: 'romagna', doc_type: 'OF', giobby_id: '870', doc_number: 'OF 2026/762', doc_date: '2026-10-19', expected_date: '2026-11-11', actual_receipt_date: null, contact_name: 'Battiscopa Design Srl', reference: '92TD', doc_status: 'SENT' }
];

export const INITIAL_COMMESSE = [
  {
    id: 'C-1',
    sede_code: 'romagna',
    quote_code: 'J2F6',
    genesy_quote_id: 'Q-1794502966825',
    client_name: 'FRER srl',
    agent_name: 'Russo Francesco',
    deadline_date: '2026-11-18',
    purchase_type: 'mixed',
    operational_status: 'active',
    association_status: 'auto_ok',
    queue_reason: null,
    materials_verified_none: false,
    genesy_notes: 'Rovere spazzolato con graffiatura leggera e campione colore approvato in cantiere.',
    operational_notes: 'Sollecitato WoodFloor Italia per consegna urgente entro mercoledì.',
    reminders: [
      { id: 'REM-101', text: 'Richiamare WoodFloor Italia per conferma targa camion', due_date: '2026-11-17', assignee: 'Russo Francesco', done: false },
      { id: 'REM-102', text: 'Inviare foto campione colore al cliente', due_date: '2026-11-16', assignee: 'Magazzino', done: false }
    ],
    version: 3,
    docs: [
      { doc_id: 'DOC-OC-2014', link_source: 'auto_giobby_id' },
      { doc_id: 'DOC-OF-901', link_source: 'auto_ref' },
      { doc_id: 'DOC-OF-902', link_source: 'auto_ref' },
      { doc_id: 'DOC-EM-310', link_source: 'auto_ref' }
    ],
    materials: [
      { id: 'M1', item_code: 'ROV-NAT-190', description: 'Rovere Naturale Plancia 190x15mm', qty_oc: 140, qty_of: 140, qty_em: 0, uom: 'mq', source_type: 'purchase', receipt_status: 'in_ritardo', linked_of_id: 'DOC-OF-901', linked_em_id: null, physical_verified: false, is_ready: false, is_excluded: false, needs_verification: false },
      { id: 'M2', item_code: 'PRI-PU-10', description: 'Primer poliuretanico consolidante 10L', qty_oc: 6, qty_of: 6, qty_em: 6, uom: 'pz', source_type: 'purchase', receipt_status: 'ricevuto_doc', linked_of_id: 'DOC-OF-902', linked_em_id: 'DOC-EM-310', physical_verified: true, is_ready: true, is_excluded: false, needs_verification: false },
      { id: 'M3', item_code: 'COL-SIL-15', description: 'Colla silanica monocomponente 15kg', qty_oc: 12, qty_of: null, qty_em: null, uom: 'pz', source_type: 'warehouse', receipt_status: 'in_stock', linked_of_id: null, linked_em_id: null, physical_verified: true, is_ready: true, is_excluded: false, needs_verification: false }
    ],
    workings: [
      { code: 'graffiatura', is_required: true, status: 'in_progress', detected_auto: true },
      { code: 'primer', is_required: true, status: 'completed', detected_auto: true },
      { code: 'colore_campione', is_required: true, status: 'pending', detected_auto: true },
      { code: 'scala', is_required: true, status: 'completed', detected_auto: false }
    ]
  },
  {
    id: 'C-2',
    sede_code: 'romagna',
    quote_code: '30E2',
    genesy_quote_id: 'Q-1791466425531',
    client_name: 'UGO CAPARINI',
    agent_name: 'Russo Edoardo',
    deadline_date: '2026-11-23',
    purchase_type: 'mixed',
    operational_status: 'active',
    association_status: 'auto_ok',
    queue_reason: null,
    materials_verified_none: false,
    is_new: true,
    genesy_notes: 'Consegna colla anticipata con primo DDT; parquet da controllare al banco.',
    operational_notes: 'ATTENZIONE: EM 522 indica 80 mq ricevuti su 95 mq ordinati in OC/OF. Verificare fisicamente colli mancanti.',
    reminders: [
      { id: 'REM-103', text: 'Contare pacchi Rovere Spina in corsia B (mancano 15 mq su EM)', due_date: '2026-11-16', assignee: 'Magazzino', done: false },
      { id: 'REM-104', text: 'Confermare ricezione acconto colla', due_date: '2026-11-14', assignee: 'Russo Edoardo', done: true }
    ],
    version: 2,
    docs: [
      { doc_id: 'DOC-OC-2013', link_source: 'auto_giobby_id' },
      { doc_id: 'DOC-OF-895', link_source: 'auto_ref' },
      { doc_id: 'DOC-EM-318', link_source: 'auto_ref' },
      { doc_id: 'DOC-DDT-701', link_source: 'auto_ref' }
    ],
    materials: [
      { id: 'M4', item_code: 'ROV-SPU-14', description: 'Rovere Prefinito Spina Ungherese', qty_oc: 95, qty_of: 95, qty_em: 80, uom: 'mq', source_type: 'purchase', receipt_status: 'ricevuto_doc', linked_of_id: 'DOC-OF-895', linked_em_id: 'DOC-EM-318', physical_verified: false, is_ready: false, is_excluded: false, needs_verification: true },
      { id: 'M5', item_code: 'COL-2K-10', description: 'Colla bicomponente (acconto già consegnato)', qty_oc: 8, qty_of: null, qty_em: null, uom: 'pz', source_type: 'warehouse', receipt_status: 'in_stock', linked_of_id: null, linked_em_id: null, physical_verified: true, is_ready: true, is_excluded: false, needs_verification: false }
    ],
    workings: [
      { code: 'battiscopa_ord', is_required: true, status: 'pending', detected_auto: true }
    ]
  },
  {
    id: 'C-3',
    sede_code: 'romagna',
    quote_code: 'P1SF',
    genesy_quote_id: 'Q-1793106009222',
    client_name: 'ROBERTO ERRANI',
    agent_name: 'Russo Edoardo',
    deadline_date: '2026-11-20',
    purchase_type: 'warehouse',
    operational_status: 'active',
    association_status: 'auto_ok',
    queue_reason: null,
    materials_verified_none: false,
    genesy_notes: 'Materiale tutto in giacenza a Faenza. Richiesti 4 tori sagomati.',
    operational_notes: 'Bancale chiuso, verificato fisicamente e pronto in baia 2.',
    version: 4,
    docs: [
      { doc_id: 'DOC-OC-2011', link_source: 'auto_giobby_id' }
    ],
    materials: [
      { id: 'M6', item_code: 'ROV-TER-14', description: 'Listone Rovere Termotrattato 14mm', qty_oc: 62, qty_of: null, qty_em: null, uom: 'mq', source_type: 'warehouse', receipt_status: 'in_stock', linked_of_id: null, linked_em_id: null, physical_verified: true, is_ready: true, is_excluded: false, needs_verification: false },
      { id: 'M7', item_code: 'MAT-FONO-3', description: 'Materassino fonoassorbente 3mm', qty_oc: 70, qty_of: null, qty_em: null, uom: 'mq', source_type: 'warehouse', receipt_status: 'in_stock', linked_of_id: null, linked_em_id: null, physical_verified: true, is_ready: true, is_excluded: false, needs_verification: false }
    ],
    workings: [
      { code: 'tori', is_required: true, status: 'completed', detected_auto: true }
    ]
  },
  {
    id: 'C-4',
    sede_code: 'romagna',
    quote_code: 'Z0BL',
    genesy_quote_id: 'Q-1793895974562',
    client_name: 'ANNARITA RINGRESSI',
    agent_name: 'Fagioli Daniel',
    deadline_date: '2026-11-15',
    purchase_type: 'external',
    operational_status: 'active',
    association_status: 'auto_ok',
    queue_reason: null,
    materials_verified_none: false,
    genesy_notes: 'Scala su misura + profili ottone. Scadenza tassativa.',
    operational_notes: 'Bloccata: manca OF per lamelle e Profili Romagna è in ritardo dal 14/11.',
    reminders: [
      { id: 'REM-105', text: 'Emettere OF urgente per kit lamelle riparazione', due_date: '2026-11-15', assignee: 'Fagioli Daniel', done: false }
    ],
    version: 1,
    docs: [
      { doc_id: 'DOC-OC-2008', link_source: 'auto_giobby_id' },
      { doc_id: 'DOC-OF-880', link_source: 'auto_ref' },
      { doc_id: 'DOC-OF-881', link_source: 'auto_ref' }
    ],
    materials: [
      { id: 'M8', item_code: 'SCA-PED-12', description: 'Rivestimento Scala Rovere 12 pedate', qty_oc: 12, qty_of: 12, qty_em: 0, uom: 'pz', source_type: 'purchase', receipt_status: 'in_attesa', linked_of_id: 'DOC-OF-880', linked_em_id: null, physical_verified: false, is_ready: false, is_excluded: false, needs_verification: false },
      { id: 'M9', item_code: 'PRO-OTT-270', description: 'Profili terminali ottone spazzolato', qty_oc: 10, qty_of: 8, qty_em: 0, uom: 'pz', source_type: 'purchase', receipt_status: 'in_ritardo', linked_of_id: 'DOC-OF-881', linked_em_id: null, physical_verified: false, is_ready: false, is_excluded: false, needs_verification: false },
      { id: 'M10', item_code: 'LAM-KIT-01', description: 'Lamelle riparazione coordinate', qty_oc: 1, qty_of: 0, qty_em: 0, uom: 'kit', source_type: 'to_order', receipt_status: 'da_ordinare', linked_of_id: null, linked_em_id: null, physical_verified: false, is_ready: false, is_excluded: false, needs_verification: false }
    ],
    workings: [
      { code: 'scala', is_required: true, status: 'in_progress', detected_auto: true },
      { code: 'lamelle_scivoli', is_required: true, status: 'pending', detected_auto: true }
    ]
  },
  {
    id: 'C-5',
    sede_code: 'romagna',
    quote_code: 'K4V9',
    genesy_quote_id: 'Q-1790001122334',
    client_name: 'STUDIO ARCH. BELLINI',
    agent_name: 'Fagioli Daniel',
    deadline_date: '2026-10-25',
    purchase_type: 'external',
    operational_status: 'history',
    association_status: 'auto_ok',
    queue_reason: null,
    materials_verified_none: false,
    genesy_notes: 'Fornitura completa consegnata e saldata.',
    operational_notes: 'Evasione completa confermata da OC Giobby.',
    version: 5,
    docs: [
      { doc_id: 'DOC-OC-1960', link_source: 'auto_giobby_id' },
      { doc_id: 'DOC-OF-840', link_source: 'auto_ref' },
      { doc_id: 'DOC-EM-280', link_source: 'auto_ref' },
      { doc_id: 'DOC-DDT-655', link_source: 'auto_ref' }
    ],
    materials: [
      { id: 'M11', item_code: 'NOC-CAN-15', description: 'Noce Canaletto Spina Italiana', qty_oc: 110, qty_of: 110, qty_em: 110, uom: 'mq', source_type: 'purchase', receipt_status: 'ricevuto_doc', linked_of_id: 'DOC-OF-840', linked_em_id: 'DOC-EM-280', physical_verified: true, is_ready: true, is_excluded: false, needs_verification: false }
    ],
    workings: [
      { code: 'graffiatura', is_required: true, status: 'completed', detected_auto: true }
    ]
  },
  {
    id: 'C-6',
    sede_code: 'romagna',
    quote_code: 'T76Y',
    genesy_quote_id: 'Q-1794240568170',
    client_name: 'PALESTRA SAN MARTINO ASD',
    agent_name: 'Fagioli Daniel',
    deadline_date: '2026-11-22',
    purchase_type: 'external',
    operational_status: 'to_verify',
    association_status: 'missing_giobby',
    queue_reason: 'Codice commessa T76Y non trovato nel campo Riferimento di Giobby (manca giobbyDocumentId).',
    materials_verified_none: false,
    genesy_notes: 'Pavimentazione sportiva omologata FIBA.',
    operational_notes: '',
    version: 1,
    docs: [],
    materials: [
      { id: 'M12', item_code: 'SPO-ACE-22', description: 'Sistema Parquet Sportivo Acero 22mm', qty_oc: 320, qty_of: 0, qty_em: 0, uom: 'mq', source_type: 'to_order', receipt_status: 'da_ordinare', linked_of_id: null, linked_em_id: null, physical_verified: false, is_ready: false, is_excluded: false, needs_verification: false }
    ],
    workings: [
      { code: 'primer', is_required: true, status: 'pending', detected_auto: true }
    ]
  },
  {
    id: 'C-7',
    sede_code: 'romagna',
    quote_code: '92TD',
    genesy_quote_id: 'Q-1793550011223',
    client_name: 'HOTEL ADRIATICO SRL',
    agent_name: 'Russo Francesco',
    deadline_date: '2026-11-25',
    purchase_type: 'external',
    operational_status: 'to_verify',
    association_status: 'ambiguous',
    queue_reason: 'Codice 92TD duplicato su 2 commesse chiuse in Genesy: associazione automatica bloccata.',
    materials_verified_none: false,
    genesy_notes: 'Hall + corridoi piano 1. Battiscopa a campione.',
    operational_notes: '',
    version: 1,
    docs: [],
    materials: [
      { id: 'M13', item_code: 'BAT-CMP-80', description: 'Battiscopa Rovere laccato a campione', qty_oc: 180, qty_of: 0, qty_em: 0, uom: 'ml', source_type: 'to_order', receipt_status: 'da_ordinare', linked_of_id: null, linked_em_id: null, physical_verified: false, is_ready: false, is_excluded: false, needs_verification: true }
    ],
    workings: [
      { code: 'colore_campione', is_required: true, status: 'pending', detected_auto: true }
    ]
  }
];

export const INITIAL_MEMOS = [
  { id: 'MEM-1', sede_code: 'romagna', text: 'Verificare scarico EM 522 per commessa 30E2 (mancano 15 mq all\'appello).' },
  { id: 'MEM-2', sede_code: 'romagna', text: 'Sollecitare WoodFloor Italia su OF 812 (J2F6).' }
];
