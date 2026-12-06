/**
 * Calcolo percentuale di completamento commessa (Fase B/C):
 * - 70% materiali pronti (is_ready = true su righe non escluse)
 * - 30% lavorazioni richieste completate (is_required = true && status = 'completed')
 * - Graffiatura e Primer sono lavorazioni di cantiere eseguite direttamente al momento della posa:
 *   pertanto NON influiscono sul completamento della commessa né bloccano il passaggio a "Pronte alla spedizione" (100%).
 * - Guardrail: 0% se M_tot=0 e W_tot=0; max 99% se manca anche 1 solo requisito.
 * - 100% = pronta per la spedizione.
 */
export const SITE_INSTALLATION_WORKINGS = new Set(['graffiatura', 'primer']);

export function computeCompletionPct(commessa) {
  const activeMaterials = (commessa.materials || []).filter(m => !m.is_excluded);
  // Esclude le lavorazioni di sola posa in cantiere (graffiatura, primer) dal calcolo di completamento commessa
  const reqWorkings = (commessa.workings || []).filter(
    w => w.is_required && !SITE_INSTALLATION_WORKINGS.has(w.code)
  );

  const isNoOf = Boolean(commessa.no_of_needed);
  const mTot = activeMaterials.length;
  const mOk = isNoOf ? mTot : activeMaterials.filter(m => m.is_ready).length;
  const wTot = reqWorkings.length;
  const wOk = reqWorkings.filter(w => w.status === 'completed').length;

  if (mTot === 0 && wTot === 0) return 0;

  let pct = 0;
  if (mTot > 0 && wTot > 0) {
    pct = Math.floor((0.7 * (mOk / mTot) + 0.3 * (wOk / wTot)) * 100);
  } else if (mTot > 0 && wTot === 0) {
    pct = Math.floor((mOk / mTot) * 100);
  } else {
    // mTot === 0 && wTot > 0
    if (!commessa.materials_verified_none && !isNoOf) {
      pct = Math.min(99, Math.floor((wOk / wTot) * 100));
    } else {
      pct = Math.floor((wOk / wTot) * 100);
    }
  }

  const allMaterialsOk = mTot > 0 ? (isNoOf ? true : mOk === mTot) : Boolean(commessa.materials_verified_none || isNoOf);
  const allWorkingsOk = wOk === wTot;

  if (!allMaterialsOk || !allWorkingsOk) {
    return Math.min(99, pct);
  }
  return 100;
}
