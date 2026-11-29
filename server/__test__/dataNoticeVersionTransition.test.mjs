/**
 * V9R C5-03F — transición del documento 004 (autorizaciones) de 004@1.0 a 004@1.1, sin relajar la aceptación.
 *
 * Con el código tal como está (004@1.0) y con variantes temporales del mismo código que simulan el servidor con
 * 004@1.1 (y con 002@1.1 a la vez), comprueba:
 *  - la activación registra las decisiones con la versión que exige el servidor que la atiende, la misma que anuncia
 *    en /api/acceptance/documents (de ahí la toma la pantalla de activación);
 *  - una pestaña o un bundle con la versión anterior, o una petición que llega a una réplica con otra versión durante
 *    el despliegue escalonado, se rechaza con VERSION_MISMATCH y no registra nada (no se acepta el 1.0 como 1.1);
 *  - sin versión no se activa;
 *  - las decisiones ya registradas con 004@1.0 siguen siendo efectivas (no se piden de nuevo) y los mediadores no
 *    dependen del 004.
 * Las variantes se escriben en una carpeta temporal; el repositorio no cambia.
 *   node server/__test__/dataNoticeVersionTransition.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let pass = 0, fail = 0;
const ok = (l, c) => { if (c) { pass++; console.log(`  ✓ ${l}`); } else { fail++; console.log(`  ✗ ${l}`); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chp-004-'));
const variant = async (name, edit) => {
    const root = path.join(tmp, name);
    fs.mkdirSync(path.join(root, 'server/privacy'), { recursive: true }); fs.mkdirSync(path.join(root, 'utils'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    fs.copyFileSync(path.join(REPO, 'server/privacy/acceptance.mjs'), path.join(root, 'server/privacy/acceptance.mjs'));
    const docs = edit(base(fs.readFileSync(path.join(REPO, 'utils/acceptanceDocuments.mjs'), 'utf8')));
    fs.writeFileSync(path.join(root, 'utils/acceptanceDocuments.mjs'), docs);
    const D = await import(pathToFileURL(path.join(root, 'utils/acceptanceDocuments.mjs')).href);
    const A = await import(pathToFileURL(path.join(root, 'server/privacy/acceptance.mjs')).href);
    return { D, A };
};
// C5-06: con el código ya en 002@1.1 + 004@1.1, las variantes parten de la línea base 1.0 reconstruida (el texto
// del cambio, invertido); el código real debe coincidir entonces con la variante combinada.
const REAL_11 = (s) => s.includes("version: '004@1.1'");
const base = (s) => (REAL_11(s) ? s.replace("version: '002@1.1'", "version: '002@1.0'").replace("version: '004@1.1'", "version: '004@1.0'")
    .replace("export const TERMS_PRIOR_VERSIONS = Object.freeze(['002@1.0']);", "export const TERMS_PRIOR_VERSIONS = Object.freeze([]);") : s);
const sub = (from, to) => (src) => { if (!src.includes(from)) throw new Error(`variante: falta «${from}»`); return src.replace(from, to); };

try {
    const cur = await variant('cur', (s) => s);
    const v11 = await variant('v11', sub("version: '004@1.0'", "version: '004@1.1'"));
    const both = await variant('both', (s) => sub("export const TERMS_PRIOR_VERSIONS = Object.freeze([]);", "export const TERMS_PRIOR_VERSIONS = Object.freeze(['002@1.0']);")(
        sub("version: '002@1.0'", "version: '002@1.1'")(sub("version: '004@1.0'", "version: '004@1.1'")(s))));
    const real = await import(pathToFileURL(path.join(REPO, 'utils/acceptanceDocuments.mjs')).href);
    if (REAL_11(fs.readFileSync(path.join(REPO, 'utils/acceptanceDocuments.mjs'), 'utf8'))) ok('el código real es la variante combinada: 002@1.1 y 004@1.1, con 002@1.0 anterior',
        real.ACCEPTANCE_DOCUMENTS.terms.version === '002@1.1' && real.ACCEPTANCE_DOCUMENTS.dataNotice.version === '004@1.1' && real.TERMS_PRIOR_VERSIONS.join() === '002@1.0');
    ok('variantes: el código actual exige 004@1.0; la simulada, 004@1.1; la combinada, 002@1.1 y 004@1.1 (con 002@1.0 anterior)',
        cur.D.ACCEPTANCE_DOCUMENTS.dataNotice.version === '004@1.0' && v11.D.ACCEPTANCE_DOCUMENTS.dataNotice.version === '004@1.1'
        && both.D.ACCEPTANCE_DOCUMENTS.terms.version === '002@1.1' && both.D.TERMS_PRIOR_VERSIONS.join() === '002@1.0');

    // Lo que anuncia cada servidor en /api/acceptance/documents, según lo declarado por Dirección.
    const declared = (v002, v004) => ({ CHP_ACCEPTANCE_DOCUMENTS: JSON.stringify({ '001': { version: '001@1.0', url: 'https://x.invalid/001' },
        '002': { version: v002, url: 'https://x.invalid/002' }, '004': { version: v004, url: 'https://x.invalid/004' }, '005': { version: '005@1.0', url: 'https://x.invalid/005' } }) });
    const announced = (srv, env) => Object.fromEntries(srv.A.acceptanceDocumentsStatus(env).map((d) => [d.id, d]));
    // Lo que envía la pantalla de activación: las versiones que anunció el servidor (C5-03F para el 004).
    const fromPage = (ann, extra = {}) => ({ terms: true, termsVersion: ann['002']?.version, policy: true, policyVersion: '001@1.0',
        ...(ann['004']?.version ? { dataNoticeVersion: ann['004'].version } : {}), actingAs: 'titular', adultDeclared: true, A1: 'yes', A3: 'yes', A5: 'no', ...extra });
    const lector = { id: 'u1', roles: ['lector'], accountStatus: 'invited' };
    const mediador = { id: 'm1', roles: ['mediador'], accountStatus: 'invited' };
    const ctx = { today: '2026-11-28', ref: 'ACT-x' };
    const vers = (plan, k) => plan.decisions?.filter((d) => d.kind === k).map((d) => d.version).join();

    // [1] Hoy (004@1.0)
    const a10 = announced(cur, declared('002@1.0', '004@1.0'));
    ok('004@1.0 vigente: el servidor lo anuncia aprobado con su versión', a10['004'].approved === true && a10['004'].version === '004@1.0');
    const p10 = cur.A.planActivationDecisions(lector, fromPage(a10), ctx);
    ok('activación con 004@1.0: A1, A3 y A5 registradas con 004@1.0', p10.ok !== false && vers(p10, 'A1') === '004@1.0' && vers(p10, 'A3') === '004@1.0' && vers(p10, 'A5') === '004@1.0');
    ok('declarar 004@1.1 mientras el código exige 1.0: el 004 queda pendiente de aprobación (no se ofrece como aprobado)', announced(cur, declared('002@1.0', '004@1.1'))['004'].approved === false);

    // [2] Servidor con 004@1.1
    const a11 = announced(v11, declared('002@1.0', '004@1.1'));
    ok('004@1.1 vigente: el servidor anuncia 004@1.1 aprobado', a11['004'].approved === true && a11['004'].version === '004@1.1');
    const p11 = v11.A.planActivationDecisions(lector, fromPage(a11), ctx);
    ok('activación con la versión anunciada: A1, A3 y A5 registradas con 004@1.1', p11.ok !== false && vers(p11, 'A1') === '004@1.1' && vers(p11, 'A3') === '004@1.1' && vers(p11, 'A5') === '004@1.1');
    const stale = v11.A.planActivationDecisions(lector, fromPage(a10), ctx);
    ok('pestaña abierta antes del cambio o bundle anterior (envía 004@1.0): VERSION_MISMATCH y nada registrado', stale.ok === false && stale.code === 'VERSION_MISMATCH' && stale.required?.join() === 'A1' && !stale.decisions);
    const none = v11.A.planActivationDecisions(lector, fromPage({ '002': a11['002'] }), ctx);
    ok('sin versión del 004 (la API no la anunció): VERSION_MISMATCH, no se activa', none.ok === false && none.code === 'VERSION_MISMATCH' && !none.decisions);
    ok('una versión inventada tampoco se acepta', v11.A.planActivationDecisions(lector, fromPage(a11, { dataNoticeVersion: '004@9.9' }), ctx).code === 'VERSION_MISMATCH');

    // [3] Despliegue escalonado: GET de una réplica y POST a la otra
    ok('documentos de la réplica nueva (1.1), activación en la antigua (1.0): VERSION_MISMATCH, nada registrado',
        cur.A.planActivationDecisions(lector, fromPage(a11), ctx).code === 'VERSION_MISMATCH');
    ok('documentos de la réplica antigua (1.0), activación en la nueva (1.1): VERSION_MISMATCH, nada registrado',
        v11.A.planActivationDecisions(lector, fromPage(a10), ctx).code === 'VERSION_MISMATCH');

    // [4] 002@1.1 y 004@1.1 a la vez
    const aB = announced(both, declared('002@1.1', '004@1.1'));
    const pB = both.A.planActivationDecisions(lector, fromPage(aB), ctx);
    ok('002@1.1 + 004@1.1: T con 002@1.1 y A1 con 004@1.1', pB.ok !== false && vers(pB, 'T') === '002@1.1' && vers(pB, 'A1') === '004@1.1');
    ok('…una aceptación NUEVA con 002@1.0 se rechaza (solo la vigente)', both.A.planActivationDecisions(lector, fromPage(aB, { termsVersion: '002@1.0' }), ctx).code === 'VERSION_MISMATCH');
    const gateT10 = { effective: (k) => k === 'T', state: (k) => (k === 'T' ? { version: '002@1.0', status: 'granted' } : null) };
    ok('…y la T 002@1.0 ya registrada (checkout anterior) sigue valiendo: no se pide de nuevo', both.A.termsOnFile(gateT10, 'u1') === true);

    // [5] Lo ya registrado y los mediadores
    const gateA10 = { effective: (k) => ['A1', 'A3'].includes(k), state: (k) => ({ version: '004@1.0', status: 'granted' }) };
    ok('decisiones registradas con 004@1.0 siguen efectivas con 004@1.1 vigente (no se piden de nuevo): Leo sí, voz no',
        JSON.stringify(v11.A.optionalProcessingFor({ id: 'u1', roles: ['lector'] }, gateA10)) === '{"leo":true,"voiceTranscription":false}');
    const pM = v11.A.planActivationDecisions(mediador, { terms: true, termsVersion: '002@1.0', policy: true, policyVersion: '001@1.0', adultDeclared: true, mediatorCommitment: true, mediatorVersion: '005@1.0' }, ctx);
    ok('un mediador activa sin el 004 (no decide A1–A5) también con 004@1.1', pM.ok !== false && vers(pM, 'C005') === '005@1.0' && !pM.decisions.some((d) => /^A/.test(d.kind)));
} catch (e) {
    fail++; console.error('  ✗ excepción', e?.stack || e);
} finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
}
console.log(`\ndataNoticeVersionTransition (C5-03F): ${pass} ✓, ${fail} ✗`);
process.exit(fail ? 1 : 0);
