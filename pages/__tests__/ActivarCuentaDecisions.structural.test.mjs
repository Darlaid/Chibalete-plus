/**
 * ActivarCuentaDecisions.structural.test.mjs — CHP-V8.1-CLOSE-05 (DIR-V81-01).
 *
 * La pantalla de activación (único punto de vinculación) presenta decisiones
 * diferenciadas sin casillas premarcadas y envía las versiones que exige el
 * servidor, tomadas de la misma fuente.
 *
 *   node pages/__tests__/ActivarCuentaDecisions.structural.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCEPTANCE_DOCUMENTS, DECISION_OPTIONS } from '../../utils/acceptanceDocuments.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = fs.readFileSync(path.join(ROOT, 'pages', 'ActivarCuenta.tsx'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server', 'privacy', 'acceptance.mjs'), 'utf8');
let pass = 0, fail = 0;
const ok = (l, c) => c ? (console.log('  ✓', l), pass++) : (console.error('  ✗', l), fail++);

ok('usa la fuente única de versiones', src.includes("from '../utils/acceptanceDocuments.mjs'") && server.includes("from '../../utils/acceptanceDocuments.mjs'"));
ok('sin casillas premarcadas (ni defaultChecked ni checked={true})', !/defaultChecked|checked=\{true\}/.test(src));
for (const [name, init] of [['actingAs', "''"], ['a0', "''"], ['a1', "''"], ['a2', "''"], ['terms', 'false'], ['adultDeclared', 'false'], ['mediatorCommitment', 'false']]) {
    ok(`estado inicial sin decidir: ${name} = ${init}`, new RegExp(`\\[${name}, set\\w+\\]\\s*=\\s*useState(<[^>]+>)?\\(${init.replace(/'/g, "'")}\\)`).test(src));
}
ok('A1 y A2 son decisiones separadas en la pantalla', /name="A1"/.test(src) && /name="A2"/.test(src));
ok('A2 ofrece «No aplica» y aclara que es independiente de A1', src.includes("'not_applicable'") && /independiente de A1/.test(src));
ok('términos (002) separados de las autorizaciones (004)', /DOCS\.terms\.title/.test(src) && /DOCS\.dataNotice\.title/.test(src));
ok('el representante decide A0 y se le advierte la verificación', /name="A0"/.test(src) && /Verificaremos la representación/.test(src));
ok('el compromiso 005 aparece cuando el servidor lo pide', /required\.includes\('C005'\)/.test(src));
ok('envía las versiones exigidas (002: la que anuncia el servidor, CLOSE-07D.4B)', /const termsVersion = docOf\('002'\)\?\.version \|\| DOCS\.terms\.version;/.test(src) && /terms, termsVersion,/.test(src) && /v\{versionOf\(termsVersion\)\}/.test(src) && /mediatorVersion: DOCS\.mediator\.version/.test(src))
// V9R C5-03F — el 004 también: la versión que anuncia el servidor, sin valor por defecto, en lo que se envía y en lo que se muestra.
ok('004: envía y muestra la versión que anuncia el servidor, sin versión por defecto (C5-03F)', /const dataNoticeVersion = docOf\('004'\)\?\.version \|\| null;/.test(src)
    && /\.\.\.\(dataNoticeVersion \? \{ dataNoticeVersion \} : \{\}\)/.test(src) && (src.match(/\{dataNoticeLabel\}/g) || []).length === 2 && !/DOCS\.dataNotice\.version/.test(src));
ok('una versión que cambió mientras la página estaba abierta: el servidor la rechaza y la pantalla pide recargar', /VERSION_MISMATCH: 'Los documentos cambiaron\. Recarga la página para ver la versión vigente\.'/.test(src));
// V9R-DEP1 — aceptación propia de la Política 001.
ok('la Política 001 tiene su propia casilla, sin premarcar', /const \[policy, setPolicy\] = useState\(false\)/.test(src) && /checked=\{policy\} onChange=\{\(e\) => setPolicy\(e\.target\.checked\)\}/.test(src));
ok('…y se envía con su versión, aparte de términos y autorizaciones', /policy, policyVersion: DOCS\.policy\.version/.test(src) && /flag\(required\.includes\('P'\)\)/.test(src));
ok('el texto dice que no sustituye las autorizaciones', /independiente de las autorizaciones anteriores y no las sustituye/.test(src));
ok('solo envía lo decidido (lo vacío no viaja)', /\.\.\.\(a1 \? \{ A1: a1 \} : \{\}\)/.test(src) && /\.\.\.\(a2 \? \{ A2: a2 \} : \{\}\)/.test(src));
ok('las opciones de la pantalla son las admitidas', ['titular', 'legal_representative'].every((v) => DECISION_OPTIONS.actingAs.includes(v) && src.includes(`'${v}'`)));
ok('versiones con formato documento@versión', Object.values(ACCEPTANCE_DOCUMENTS).every((d) => /^\d{3}@\d+(\.\d+)*$/.test(d.version)));
ok('422 muestra lo que falta', /res\.status === 422/.test(src) && /setRequired/.test(src));
// V8.1-CLOSE-06B — documentos
ok('lee el estado de los documentos del servidor', src.includes("fetch('/api/acceptance/documents'"));
ok('enlace solo si Dirección lo declaró aprobado; si no, «pendiente de aprobación»', /doc\?\.approved && doc\.url/.test(src) && /pendiente de aprobación por Dirección/.test(src));
ok('enlaces externos seguros', /target="_blank" rel="noopener noreferrer"/.test(src));
ok('muestra 001, 002 y 004 (y 005 para mediadores)', ["docOf('001')", "docOf('002')", "docOf('004')", "docOf('005')"].every((x) => src.includes(x)));
ok('sin 001 y 002 aprobados no se puede activar', /disabled=\{uiState === 'submitting' \|\| !baseDocsApproved\}/.test(src) && /\['001', '002'\]\.every/.test(src));
ok('mensaje para DOCUMENTS_NOT_APPROVED', /DOCUMENTS_NOT_APPROVED:/.test(src));
ok('V9 BII-CLOSE-1: al activar se muestran las fechas de inicio y terminación que calcula el servidor, en fecha de Bogotá', /data\?\.subscription/.test(src) && /subscription-dates/.test(src) && /timeZone: 'America\/Bogota'/.test(src) && !/Date\.now\(\)\s*\+\s*365/.test(src));
ok('V9 F7-C4: mensaje cuando la cuenta de un menor se intenta activar como titular adulto; el servidor es quien lo decide', /REPRESENTATIVE_REQUIRED:/.test(src) && /solo puede activarla su representante legal/.test(src) && /REPRESENTATIVE_REQUIRED/.test(server));
ok('la política (001) está en la fuente única', ACCEPTANCE_DOCUMENTS.policy?.id === '001');

console.log(`\nActivarCuenta decisiones (V8.1-CLOSE-05): ${pass} ✓, ${fail} ✗`);
process.exit(fail ? 1 : 0);
