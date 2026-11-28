/**
 * V9R CLOSE-07D.4B — transición del documento 002 (términos) a otra versión sin retroactividad.
 *
 * Vale con cualquier versión vigente: con `TERMS_PRIOR_VERSIONS` vacío comprueba que nada cambia; con
 * `002@1.1` vigente y `002@1.0` anterior comprueba que lo aceptado con la 1.0 sigue valiendo (constancia
 * del checkout de un pedido ya pagado, T de una cuenta invitada o activa) y que una aceptación NUEVA en la
 * activación solo admite la vigente.
 *   node server/__test__/termsVersionTransition.test.mjs
 */
import { ACCEPTANCE_DOCUMENTS as DOCS, TERMS_PRIOR_VERSIONS, isAcceptedTermsVersion } from '../../utils/acceptanceDocuments.mjs';
import { planActivationDecisions, termsOnFile } from '../privacy/acceptance.mjs';
import { validateProvisionInput, assertB2cDocumentsApproved } from '../b2c/b2cProvisioning.mjs';

let pass = 0, fail = 0;
const ok = (l, c) => { if (c) { pass++; console.log(`  ✓ ${l}`); } else { fail++; console.log(`  ✗ ${l}`); } };
const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e?.code ?? String(e); } };

const CUR = DOCS.terms.version;
const PRIOR = TERMS_PRIOR_VERSIONS[0] ?? null;
console.log(`vigente ${CUR} · anteriores [${TERMS_PRIOR_VERSIONS.join(', ')}]`);
const now = Date.now();
const base = { orderId: 1001, productId: 346, plan: 'mi_biblioteca', source: 'test', email: 'a@fixture.invalid', fullName: 'A', activationAt: now - 1000, idempotencyKey: 'test:order:1001' };
const docsStatus = ['001', '002', '004'].map((id) => ({ id, version: id === '002' ? CUR : `${id}@1.0`, approved: true, url: `https://x.invalid/${id}` }));
const gateWith = (version, status = 'granted') => ({ effective: (k) => k === 'T' && status === 'granted', state: (k) => (k === 'T' ? { version, status } : null) });
const adult = (v) => ({ terms: true, termsVersion: v, policy: true, policyVersion: DOCS.policy.version, dataNoticeVersion: DOCS.dataNotice.version, actingAs: 'titular', adultDeclared: true, A1: 'yes' });
const lector = { id: 'u1', roles: ['lector'], accountStatus: 'invited' };
const ctx = { today: '2026-11-28', ref: 'ACT-x' };

ok('la versión vigente es aceptable', isAcceptedTermsVersion(CUR));
ok('una versión desconocida no lo es', !isAcceptedTermsVersion('002@0.9') && !isAcceptedTermsVersion(undefined) && !isAcceptedTermsVersion(null));
ok('las anteriores no incluyen la vigente', !TERMS_PRIOR_VERSIONS.includes(CUR));

// Checkout (tienda → app)
const tCur = validateProvisionInput({ ...base, termsAcceptance: { version: CUR, acceptedAt: now - 5000 } }, now).termsAcceptance;
ok('checkout con la vigente: se registra con ESA versión', tCur?.version === CUR && codeOf(() => assertB2cDocumentsApproved({ docsStatus, termsAcceptance: tCur })) === null);
ok('checkout con una versión desconocida → invalid_terms_acceptance', codeOf(() => validateProvisionInput({ ...base, termsAcceptance: { version: '002@0.9', acceptedAt: now - 5000 } }, now)) === 'invalid_terms_acceptance');

// Activación (cuenta invitada)
ok('activación sin T previa: con la vigente se registra T vigente', planActivationDecisions(lector, adult(CUR), ctx).decisions?.find((d) => d.kind === 'T')?.version === CUR);
ok('activación sin T previa: con otra versión → VERSION_MISMATCH', planActivationDecisions(lector, adult('002@0.9'), ctx).code === 'VERSION_MISMATCH');
ok('T vigente en el registro: no se pide ni se vuelve a registrar', termsOnFile(gateWith(CUR), 'u1') && !planActivationDecisions(lector, { ...adult(undefined), terms: false }, { ...ctx, termsAccepted: true }).decisions?.some((d) => d.kind === 'T'));
ok('T revocada en el registro: no cuenta', !termsOnFile(gateWith(CUR, 'revoked'), 'u1'));
ok('T de una versión desconocida en el registro: no cuenta', !termsOnFile(gateWith('002@0.9'), 'u1'));

if (PRIOR) {
    console.log(`— transición ${PRIOR} → ${CUR}`);
    const tPrior = validateProvisionInput({ ...base, termsAcceptance: { version: PRIOR, acceptedAt: now - 5000 } }, now).termsAcceptance;
    ok(`pedido pagado con ${PRIOR}: la app lo aprovisiona y registra T con ${PRIOR} (no con ${CUR})`, tPrior?.version === PRIOR && codeOf(() => assertB2cDocumentsApproved({ docsStatus, termsAcceptance: tPrior })) === null);
    ok(`cuenta invitada con T ${PRIOR} del checkout: la activación no le pide ${CUR}`, termsOnFile(gateWith(PRIOR), 'u1') && planActivationDecisions(lector, { ...adult(undefined), terms: false }, { ...ctx, termsAccepted: termsOnFile(gateWith(PRIOR), 'u1') }).ok === true);
    ok(`…y no se le registra ninguna T nueva (conserva ${PRIOR})`, !planActivationDecisions(lector, adult(CUR), { ...ctx, termsAccepted: true }).decisions.some((d) => d.kind === 'T'));
    ok(`cuenta activa con T ${PRIOR}: una compra sin T del checkout (menor representado) no queda bloqueada`, termsOnFile(gateWith(PRIOR), 'u1') === true);
    ok(`aceptación NUEVA en la activación con ${PRIOR} → VERSION_MISMATCH (solo la vigente)`, planActivationDecisions(lector, adult(PRIOR), ctx).code === 'VERSION_MISMATCH');
    ok(`transición a titular adulto (mayoría de edad): acepta la vigente por sí mismo`, planActivationDecisions(lector, adult(CUR), { ...ctx, termsAccepted: false }).decisions.find((d) => d.kind === 'T')?.version === CUR);
}

console.log(`\ntermsVersionTransition (CLOSE-07D.4B): ${pass} ✓, ${fail} ✗`);
process.exit(fail ? 1 : 0);
