// Salva nell'app la verifica fisica del magazzino del 17/12/2026 (foglio scritto a mano).
// Uso: node scripts/seed_verifica_17_12_2026.mjs
import { loadConfig } from '../lib/env.js';
import { saveVerificaMagazzino } from '../lib/magazzino-commesse-reali.js';

const C = (voce, codici, cliente = '', note = '') => ({ voce, tipo: 'commessa', codici, cliente, note });
const M = (voce, codici, cliente = '', note = '') => ({ voce, tipo: 'materiale', codici, cliente, note });
const R = (voce, note = '') => ({ voce, tipo: 'rif_interno', codici: [], cliente: '', note });

const items = [
  C('MARGO ANTONINI', ['E6TD']),
  C('AROLDO CURZI', ['44EM']),
  C('BEATRICE ZACCHERINI', ['U11S']),
  C('LUCA VERNI', ['O9D6']),
  C('MAURO TERRANEO', ['H8AD']),
  C('CARLO MAMBELLI', ['V9JQ', 'B00U']),
  C('CAZZOLI', ['F689', '61J3']),
  C('MINGOZZI', ['U621', 'U239']),
  C('FLAMIGNI MARINA', ['U8Q5']),
  C('CORO MARIA', ['8301']),
  C('ANN SAIA', ['21DT']),
  C('EF SRLS', ['A116']),
  C('MONTEFAMEGLIO', ['OC-109']),
  C('NANNI THOMAS', ['OC-119']),
  M('SCORTA EX AROLDO CURZI', [], 'AROLDO CURZI MATTEI', 'Scorta ex commessa 44EM'),
  C('STEFANO VALENTINI', ['E5RB']),
  C('MATTEO GALLINUCCI', ['W74R']),
  C('ANDREA GARAVINI', ['K3M2']),
  M('SCORTA EX DI MICHELANGELI ILARIA', [], 'ILARIA DI MICHELANGELI', 'Scorta ex commessa 99SA'),
  M('SCORTA DA IDENTIFICARE', []),
  C('OTE', ['37EX'], 'OTE SRL', 'Va via il 21/12'),
  C('IDE E EDIL', ['M29N']),
  C('FOIGEL', [], 'FOIGEL', 'Non presente nel gestionale'),
  C('EVO IMPIANTI', ['J3NV']),
  C('BISERNI E BARISELLI x2', ['F0U0', 'R6P5'], '', 'x 2'),
  C('MARCO SCARABOTTINI', ['H3A0']),
  C('SARA DI MANGANO', ['Z29F']),
  C('MATTEO USSANI', ['M99I']),
  C('EDILMAX CIANFRONE', ['L3SI']),
  C('FILIPPO FANTUZZI', ['071Y', 'L9TD']),
  C('CLAUDIA CATALDI', ['T5ML']),
  M('RIMANENZA GIACOMO SIBONI EX ALA', ['3714'], 'GIACOMO SIBONI', 'Rimanenza (ex ALA = 3714 ALBERTO ALAI? da confermare)'),
  R('PB PR 1', 'Segnato con tratto sul foglio'),
  R('PB RIF. 79', 'Segnato con tratto sul foglio'),
  C('MASSIMO PACIOTTI', ['28J7']),
  C('FABIO BARAVELLI', ['T7RK']),
  C('CAVALLUCCI', ['V7X1']),
  C('EDILMAX BORTOLOTTI', ['G3XT']),
  C('CLARELLI', ['22CR'], '', 'Segnato con tratto sul foglio'),
  M('SCORTA EX BIGUZZI', [], 'TIZIANA BIGUZZI', 'Scorta ex commessa'),
  C('RESTANTE DA CONSEGNARE GIACOMO DELLA CHIARA', ['E3CT'], '', 'Restante da consegnare'),
  C('TOMMI E ILA', [], 'TOMMI E ILA', 'Non presente nel gestionale'),
  M('RIMANENZA FRER (?)', ['J2F6'], 'FRER SRL', 'Rimanenza (J2F6, da confermare)'),
  M('SCORTA EX RIF. 9', []),
  M('SCORTA GRAMELLINI', [], 'GRAMELLINI'),
  M('RESTANTE X ORDINE ECCESSIVO MALUTA', [], 'MAURIZIO MALUTA', 'Eccedenza ordine C2L7'),
  C('TRADING MERLONI', ['19W3']),
  R('PR. RIF. 8')
];

const res = saveVerificaMagazzino(
  { date: '2026-12-17', note: 'Verifica fisica magazzino (foglio scritto a mano)', items },
  { user: 'Fulvio' },
  loadConfig()
);
console.log(res);
