/**
 * catalogUniversalAccess.test.mjs — CHP-CAT-01 B01 (01.01 + 01.02).
 *
 * Catálogo universal sobre el motor de acceso existente, con fixtures
 * sintéticos (servidor real, stores temporales, modo restringido). Fija:
 *   - habilitación general (B2C de cualquier plan; materialización V6) ⇒ catálogo
 *     general completo, incluidas obras incorporadas después de la regla;
 *   - autorizaciones particulares (piloto, club, prueba) ⇒ solo sus títulos;
 *   - vencidas, revocadas, pendientes, sin reglas ⇒ nada;
 *   - administración ⇒ todo el catálogo administrable sin regla estática;
 *   - exclusiones de Gestión de Colegios → Catálogo efectivas en servidor
 *     (catálogo, preflight, EPUB y /uploads) solo para estudiantes de ese colegio;
 *   - material pedagógico independiente y obras no disponibles fuera del catálogo
 *     general; MÓDULO 1–3 conservan su comportamiento previo.
 */
import './helpers/testMode.mjs';
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let pass = 0, fail = 0;
const ok = (l, c, h = '') => c ? (console.log('  ✓', l), pass++) : (console.error('  ✗', l, h), fail++);
const section = (t) => console.log(`\n${t}`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chp_cat01_'));
const P = {
    data: path.join(tmp, 'data'),
    users: path.join(tmp, 'users.json'),
    groups: path.join(tmp, 'groups.json'),
    schools: path.join(tmp, 'schools.json'),
    access: path.join(tmp, 'access.json'),
    content: path.join(tmp, 'content.json'),
    uploads: path.join(tmp, 'uploads'),
};
fs.mkdirSync(P.data, { recursive: true });
const write = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2));

const MOD1 = 'content-1775693616679'; // MÓDULO 1 (alcance pendiente de decisión)
const DRAC = 'c-drac';                // Drácula: EPUB sin PDF, editorial externa, nunca en una lista
const CONTENT = [
    { id: 'c-own', tipo: 'libro', titulo: 'Propio PDF', autor: 'A', status: 'disponible', publisherId: 'pub-chib', url_recurso: '/uploads/c-own/a.pdf' },
    { id: 'c-album', tipo: 'libro_album', titulo: 'Álbum', autor: 'A', status: 'disponible', publisherId: 'pub-chib' },
    { id: 'c-exp', tipo: 'articulo_pedagogico', standalone: false, titulo: 'Nodo de Experiencia', autor: 'A', status: 'disponible' },
    { id: 'c-excl', tipo: 'libro', titulo: 'Excluida en Alfa', autor: 'A', status: 'disponible', publisherId: 'pub-chib' },
    { id: MOD1, tipo: 'libro', titulo: 'MÓDULO 1', autor: 'Chibalete Editores', status: 'disponible', publisherId: 'pub-chib' },
    { id: 'c-ped', tipo: 'articulo_pedagogico', titulo: 'Pedagogía independiente', autor: 'A', status: 'disponible' },
    { id: 'c-proc', tipo: 'libro', titulo: 'En proceso', autor: 'A', status: 'procesando' },
    { id: DRAC, tipo: 'libro', titulo: 'Drácula', autor: 'Bram Stoker', status: 'disponible', standalone: true,
      publisherId: 'pub-gutenberg', url_recurso: '', epub_url: `/uploads/${DRAC}/dracula.epub`,
      texto_plano_url: `/uploads/${DRAC}/canonical/book.txt`, canonicalBookUrl: `/uploads/${DRAC}/canonical/book.json` },
];
// Listas estáticas «históricas»: ninguna conoce Drácula.
const V6_LIST = ['c-own', 'c-album', 'c-exp', 'c-excl', MOD1];
const B2C_LIST = ['c-own', 'c-album', 'c-exp', 'c-excl'];
const FUTURE = Date.now() + 365 * 864e5;
const PAST = Date.now() - 864e5;
const b2c = (id, user, plan, extra = {}, expiresAt = FUTURE) => ({
    id, scope: 'user', scopeId: user, titleIds: [...B2C_LIST], collectionIds: [], expiresAt,
    b2c: { orderId: id, productId: plan === 'digital' ? 345 : 346, plan, source: 'production', activationAt: Date.now() - 1000, expiresAt, templateRuleId: 'access-b2c-lectores', ...extra },
});
const RULES = [
    { id: 'access-v6-explicit-group-g-alfa', scope: 'group', scopeId: 'g-alfa', titleIds: [...V6_LIST], collectionIds: [], expiresAt: null },
    { id: 'access-v6-explicit-group-g-beta', scope: 'group', scopeId: 'g-beta', titleIds: [...V6_LIST], collectionIds: [], expiresAt: null },
    { id: 'access-v6-user-lec-solo', scope: 'user', scopeId: 'lec-solo', titleIds: [...V6_LIST], collectionIds: [], expiresAt: null },
    { id: 'access-b2c-lectores', scope: 'group', scopeId: 'g-b2c-tpl', titleIds: [...B2C_LIST], collectionIds: [], expiresAt: null },
    b2c('access-b2c-production-order-1', 'b2c-dig', 'digital'),
    b2c('access-b2c-production-order-2', 'b2c-mib', 'mi_biblioteca'),
    b2c('access-b2c-production-order-3', 'b2c-exp', 'digital', {}, PAST),
    b2c('access-b2c-production-order-4', 'b2c-rev', 'digital', { revokedAt: PAST, revokeReason: 'cancelled' }, PAST),
    b2c('access-b2c-production-order-5', 'b2c-pend', 'digital', { activationAt: null, pendingActivation: true }, 0),
    b2c('access-b2c-production-order-6', 'lec-dual', 'digital'),
    { id: 'access-pilot-epub-lec-pilot', scope: 'user', scopeId: 'lec-pilot', titleIds: ['c-own'], collectionIds: [], expiresAt: FUTURE },
    { id: 'r-club-particular', scope: 'group', scopeId: 'g-club', titleIds: ['c-album'], collectionIds: [], expiresAt: null },
    { id: 'lt-access-v2', scope: 'group', scopeId: 'g-lt', titleIds: [...V6_LIST], collectionIds: [], expiresAt: 1 },
];
const L = (id, extra = {}) => ({ id, roles: ['lector'], accountStatus: 'active', ...extra });
const USERS = [
    { id: 'adm', roles: ['administrador'], accountStatus: 'active' },
    { id: 'med', roles: ['mediador'], organizationId: 'org-alfa', colegio: 'Colegio Alfa', accountStatus: 'active' },
    L('lec-alfa', { organizationId: 'org-alfa', colegio: 'Colegio Alfa' }),
    L('lec-alfa2', { organizationId: 'org-alfa', colegio: 'Colegio Alfa' }),
    L('lec-beta', { organizationId: 'org-beta', colegio: 'Colegio Beta' }),
    L('lec-moved', { organizationId: 'org-beta', colegio: 'Colegio Alfa' }), // texto de colegio viejo
    L('lec-solo', { organizationId: 'org-beta', colegio: 'Colegio Beta' }),
    L('b2c-dig'), L('b2c-mib'), L('b2c-exp'), L('b2c-rev'), L('b2c-pend'),
    L('lec-dual', { organizationId: 'org-alfa', colegio: 'Colegio Alfa' }),
    L('lec-pilot'), L('lec-club'), L('lec-lt'), L('lec-none'),
];
const G = (id, members, extra = {}) => ({ id, type: 'course', mediatorIds: [], memberIds: members, studentIds: members, ...extra });
const GROUPS = [
    G('g-alfa', ['lec-alfa', 'lec-alfa2'], { organizationId: 'org-alfa', school: 'Colegio Alfa', mediatorIds: ['med'] }),
    G('g-beta', ['lec-beta', 'lec-moved'], { organizationId: 'org-beta', school: 'Colegio Beta' }),
    G('g-club', ['lec-club'], { type: 'club' }),
    G('g-lt', ['lec-lt'], { organizationId: 'lt-org' }),
    G('g-b2c-tpl', []),
];
write(P.users, USERS);
write(P.groups, GROUPS);
write(P.schools, [{ id: 'org-alfa', name: 'Colegio Alfa' }, { id: 'org-beta', name: 'Colegio Beta' }]);
write(P.access, RULES);
write(P.content, CONTENT);
write(path.join(P.data, 'school_configs.json'), [{ schoolName: 'Colegio Alfa', hiddenContentIds: ['c-excl'] }]);
// CHP-CAT-01 B03: book.json declara el idioma del EPUB (como el de Drácula en producción).
const DRAC_BOOK = JSON.stringify({ schemaVersion: 1, contentId: DRAC, contentFingerprint: 'sha256:' + 'a'.repeat(64), language: 'en', chapters: [] });
// Secciones como en producción: dos «Clásicos», una con obras y otra vacía.
write(path.join(P.data, 'sections.json'), [
    { id: 'section-1765750407823', titulo: 'Clásicos', isPublic: true, isHidden: false, order: 0 },
    { id: 'section-1765750760881', titulo: 'Clásicos', isPublic: true, isHidden: false, order: 1 },
]);
for (const [rel, body] of [[`${DRAC}/dracula.epub`, 'PK\u0003\u0004epub'], [`${DRAC}/canonical/book.txt`, 'DRACULA'], [`${DRAC}/canonical/book.json`, DRAC_BOOK], ['c-excl/e.txt', 'EXCL'], ['c-own/a.pdf', '%PDF-1.4']]) {
    fs.mkdirSync(path.dirname(path.join(P.uploads, rel)), { recursive: true });
    fs.writeFileSync(path.join(P.uploads, rel), body);
}
CONTENT.find(c => c.id === 'c-excl').texto_plano_url = '/uploads/c-excl/e.txt';
write(P.content, CONTENT);

function spawnApi(port) {
    const d = P.data;
    const child = spawn(process.execPath, ['server/server.js'], {
        cwd: REPO,
        env: {
            ...process.env,
            NODE_ENV: 'test', PORT: String(port), CHP_DATA_DIR: d,
            USERS_DB: P.users, GROUPS_DB: P.groups, SCHOOLS_DB: P.schools,
            ACCESS_DB: P.access, CONTENT_DB: P.content, UPLOADS_ROOT: P.uploads,
            USER_AUDIT_DB: path.join(d, 'user_audit.json'),
            PROGRESS_SQLITE_PATH: path.join(d, 'progress.db'),
            EVENTS_SQLITE_PATH: path.join(d, 'events.db'),
            ARCHIVE_SQLITE_PATH: path.join(d, 'events.archive.db'),
            INSIGHTS_SQLITE_PATH: path.join(d, 'insights.db'),
            OFFLINE_ASSIGNMENT_DB_PATH: path.join(d, 'offline_assignments.db'),
            IDENTITY_DB: path.join(d, 'identity.db'),
            SESSIONS_DB: path.join(d, 'sessions.db'),
            LEO_EVIDENCE_DB: path.join(d, 'leo_evidence_db.json'),
            ROYALTIES_DB: path.join(d, 'royalties.db'),
            UPLOADS_AUTHZ_MODE: 'strict', // como producción (CP-3)
            ACCESS_FALLBACK_MODE: 'restricted',
            SESSION_AUTH_MODE: 'off',
            OPENAI_API_KEY: '', GEMINI_API_KEY: '',
        },
    });
    let bootLog = '';
    child.stdout.on('data', x => { bootLog += x; });
    child.stderr.on('data', x => { bootLog += x; });
    child._boot = () => bootLog;
    return child;
}
async function waitHealthy(base, child) {
    for (let i = 0; i < 150; i++) {
        if (child.exitCode !== null) throw new Error(`server rc=${child.exitCode}\n${child._boot().slice(-2000)}`);
        try { const r = await fetch(`${base}/api/health`); if (r.ok) return; } catch { /* arrancando */ }
        await sleep(400);
    }
    throw new Error(`nunca healthy\n${child._boot().slice(-2000)}`);
}

const PORT = 5500 + (process.pid % 80);
const BASE = `http://127.0.0.1:${PORT}`;
const H = (uid) => ({ 'x-user-id': uid });
const catalog = async (uid) => {
    const r = await fetch(`${BASE}/api/content/my-catalog`, { headers: H(uid) });
    const b = await r.json().catch(() => null);
    return { status: r.status, ids: (b?.catalog || []).map(x => x.id).sort(), publishers: (b?.publishers || []).map(p => p.id).sort() };
};
const access = async (uid, id) => {
    const r = await fetch(`${BASE}/api/content/${id}/access?userId=${encodeURIComponent(uid)}`, { headers: H(uid) });
    const b = await r.json().catch(() => null);
    return r.status === 200 && b?.allowed === true;
};
const epub = async (uid, id) => (await fetch(`${BASE}/api/content/${id}/epub`, { headers: H(uid) })).status;
const asset = async (uid, uri) => (await fetch(`${BASE}/api/internal/uploads-authz`, { headers: { ...H(uid), 'x-original-uri': uri } })).status;
const has = (c, id) => c.ids.includes(id);
const GENERAL_NOW = ['c-album', 'c-drac', 'c-excl', 'c-exp', 'c-own'];
const sameAs = (c, want) => JSON.stringify(c.ids) === JSON.stringify([...want].sort());

async function until(uid, pred, maxMs = 45000) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < maxMs) { last = await catalog(uid); if (pred(last)) return { ...last, ms: Date.now() - t0 }; await sleep(1000); }
    return { ...last, ms: Date.now() - t0, timeout: true };
}

let api;
async function main() {
    api = spawnApi(PORT);
    await waitHealthy(BASE, api);

    section('[1] B2C: Digital y Mi biblioteca = catálogo general completo (incluida la obra nunca listada)');
    const dig = await catalog('b2c-dig');
    const mib = await catalog('b2c-mib');
    ok('Digital vigente → catálogo general completo', sameAs(dig, GENERAL_NOW), JSON.stringify(dig.ids));
    ok('Mi biblioteca vigente → catálogo idéntico a Digital', JSON.stringify(mib.ids) === JSON.stringify(dig.ids), JSON.stringify(mib.ids));
    ok('Drácula (EPUB sin PDF, editorial externa) en el catálogo B2C', has(dig, DRAC));
    ok('preflight Drácula → permitido (Digital)', await access('b2c-dig', DRAC));
    ok('EPUB de Drácula → 200 (Digital)', (await epub('b2c-dig', DRAC)) === 200);
    ok('lector exclusivamente B2C no hereda exclusiones institucionales (c-excl)', has(dig, 'c-excl') && await access('b2c-dig', 'c-excl'));
    ok('MÓDULO 1 conserva su comportamiento: fuera de B2C', !has(dig, MOD1) && !(await access('b2c-dig', MOD1)));
    ok('pedagogía independiente fuera del catálogo B2C y denegada', !has(dig, 'c-ped') && !(await access('b2c-dig', 'c-ped')));
    ok('obra no disponible (procesando) fuera del catálogo B2C', !has(dig, 'c-proc'));

    section('[2] vencidas, revocadas, pendientes, sin reglas, prueba de carga: sin ampliación');
    for (const u of ['b2c-exp', 'b2c-rev', 'b2c-pend', 'lec-none', 'lec-lt']) {
        const c = await catalog(u);
        ok(`${u} → catálogo vacío y Drácula denegado`, c.ids.length === 0 && !(await access(u, DRAC)) && (await epub(u, DRAC)) === 403, JSON.stringify(c.ids));
    }

    section('[3] autorizaciones particulares: solo sus títulos');
    const pilot = await catalog('lec-pilot');
    ok('regla piloto de 1 título → solo ese título', sameAs(pilot, ['c-own']), JSON.stringify(pilot.ids));
    ok('regla piloto no da Drácula', !(await access('lec-pilot', DRAC)));
    const club = await catalog('lec-club');
    ok('regla particular de club → solo su título', sameAs(club, ['c-album']), JSON.stringify(club.ids));

    section('[4] institucional: catálogo completo por defecto, exclusiones expresas efectivas');
    const beta = await catalog('lec-beta');
    ok('colegio sin exclusiones → catálogo general + títulos explícitos (MÓDULO 1)', sameAs(beta, [...GENERAL_NOW, MOD1]), JSON.stringify(beta.ids));
    ok('otro colegio no hereda la exclusión de Alfa', has(beta, 'c-excl') && await access('lec-beta', 'c-excl'));
    const alfa = await catalog('lec-alfa');
    ok('colegio con exclusión → obra excluida fuera del catálogo', !has(alfa, 'c-excl'), JSON.stringify(alfa.ids));
    ok('… y denegada en el preflight', !(await access('lec-alfa', 'c-excl')));
    { const s = await asset('lec-alfa', '/uploads/c-excl/e.txt'); ok('… y en /uploads (texto) → 403', s === 403, String(s)); }
    ok('obra nueva (Drácula) disponible en el colegio con exclusiones', has(alfa, DRAC) && await access('lec-alfa', DRAC) && (await epub('lec-alfa', DRAC)) === 200);
    ok('… y su texto canónico servible por /uploads', (await asset('lec-alfa', `/uploads/${DRAC}/canonical/book.txt`)) === 204);
    ok('la exclusión aplica a todo estudiante del colegio (lec-alfa2)', !has(await catalog('lec-alfa2'), 'c-excl'));
    ok('texto de colegio viejo con organización de otro colegio → sin la exclusión ajena', has(await catalog('lec-moved'), 'c-excl'));
    ok('materialización V6 por usuario → catálogo general', has(await catalog('lec-solo'), DRAC));
    ok('precedencia: estudiante de Alfa con suscripción propia → la exclusión expresa se mantiene', !has(await catalog('lec-dual'), 'c-excl') && !(await access('lec-dual', 'c-excl')));
    ok('… y recibe el catálogo general (Drácula)', has(await catalog('lec-dual'), DRAC));

    section('[5] administración y mediación');
    const adm = await catalog('adm');
    ok('administrador sin regla → todo el catálogo administrable', sameAs(adm, CONTENT.map(c => c.id)), JSON.stringify(adm.ids));
    ok('administrador lee Drácula', await access('adm', DRAC) && (await epub('adm', DRAC)) === 200);
    const med = await catalog('med');
    ok('mediador de un grupo con asignación ordinaria → catálogo general (la exclusión es de estudiantes)', has(med, DRAC) && has(med, 'c-excl'), JSON.stringify(med.ids));

    section('[6] obra incorporada después: entra sola, sin tocar reglas ni colegios');
    const accessBefore = fs.readFileSync(P.access, 'utf8');
    const schoolBefore = fs.readFileSync(path.join(P.data, 'school_configs.json'), 'utf8');
    write(P.content, [...CONTENT, { id: 'c-new', tipo: 'libro', titulo: 'Nueva obra', autor: 'X', status: 'disponible', publisherId: 'pub-gutenberg' }]);
    const digNew = await until('b2c-dig', c => has(c, 'c-new'));
    ok('suscriptor anterior a la obra → acceso automático', has(digNew, 'c-new') && await access('b2c-dig', 'c-new'), `${digNew.ms} ms ${digNew.timeout ? 'TIMEOUT' : ''}`);
    ok('lector de colegio con exclusiones → acceso automático', has(await catalog('lec-alfa'), 'c-new'));
    const rules2 = JSON.parse(fs.readFileSync(P.access, 'utf8'));
    rules2.push(b2c('access-b2c-production-order-7', 'b2c-new', 'mi_biblioteca'));
    const users2 = JSON.parse(fs.readFileSync(P.users, 'utf8')); users2.push(L('b2c-new')); write(P.users, users2);
    write(P.access, rules2);
    const fut = await until('b2c-new', c => has(c, 'c-new'));
    ok('suscriptor futuro → catálogo con la obra nueva', has(fut, 'c-new') && has(fut, DRAC), JSON.stringify(fut.ids));
    ok('los títulos de las reglas existentes no se modificaron', JSON.stringify(JSON.parse(accessBefore)) === JSON.stringify(rules2.slice(0, -1)));
    ok('la configuración de colegios no se modificó', fs.readFileSync(path.join(P.data, 'school_configs.json'), 'utf8') === schoolBefore);
    ok('nadie sin habilitación gana la obra nueva', (await catalog('lec-none')).ids.length === 0 && !(await access('lec-pilot', 'c-new')));

    // CHP-CAT-01 B02 (02.02) — guardar desde el catálogo editorial = la MISMA capa PERSONAL.
    section('[7] Mi biblioteca: guardar, retirar, aislamiento y exclusión posterior');
    const J = { 'content-type': 'application/json' };
    const save = async (uid, bookId) => {
        const r = await fetch(`${BASE}/api/library/personal/references`, { method: 'POST', headers: { ...J, ...H(uid) }, body: JSON.stringify({ bookId }) });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const personal = async (uid) => {
        const r = await fetch(`${BASE}/api/library/personal`, { headers: H(uid) });
        const b = await r.json().catch(() => null);
        const refs = [...(b?.unassigned || []), ...((b?.collections || []).flatMap(c => c.references || []))];
        return refs.map(x => x.bookId || x.book?.id).filter(Boolean).sort();
    };
    const unsave = async (uid, refId) => (await fetch(`${BASE}/api/library/personal/references/${refId}`, { method: 'DELETE', headers: H(uid) })).status;
    const libDb = () => JSON.parse(fs.readFileSync(path.join(P.data, 'library_db.json'), 'utf8'));

    const s1 = await save('b2c-dig', DRAC);
    ok('Digital guarda Drácula (obra externa, nunca listada) → 201', s1.status === 201, JSON.stringify(s1));
    ok('… y aparece en su Mi biblioteca', (await personal('b2c-dig')).includes(DRAC));
    const again = await save('b2c-dig', DRAC);
    ok('guardar dos veces no duplica (una sola referencia)', again.status < 300 && libDb().references.filter(r => r.contextId === 'b2c-dig' && r.bookId === DRAC).length === 1, JSON.stringify(again));
    ok('aislamiento: otro lector no ve esa referencia', !(await personal('b2c-mib')).includes(DRAC));
    ok('guardar no concede acceso: sin habilitación → 403', (await save('lec-none', DRAC)).status === 403);
    ok('estudiante no puede guardar una obra excluida por su colegio', (await save('lec-alfa', 'c-excl')).status === 403);

    const sb = await save('lec-beta', 'c-excl');
    ok('estudiante de Beta guarda c-excl (aún no excluida) → 201', sb.status === 201, JSON.stringify(sb));
    write(path.join(P.data, 'school_configs.json'), [{ schoolName: 'Colegio Alfa', hiddenContentIds: ['c-excl'] }, { schoolName: 'Colegio Beta', hiddenContentIds: ['c-excl'] }]);
    const t0 = Date.now(); let hidden = false;
    while (Date.now() - t0 < 45000) { if (!(await personal('lec-beta')).includes('c-excl')) { hidden = true; break; } await sleep(1000); }
    ok('exclusión posterior → la referencia deja de mostrarse', hidden);
    ok('… sin borrar el marcador histórico', libDb().references.some(r => r.contextId === 'lec-beta' && r.bookId === 'c-excl'));
    ok('… y la obra queda denegada', !(await access('lec-beta', 'c-excl')));
    write(path.join(P.data, 'school_configs.json'), [{ schoolName: 'Colegio Alfa', hiddenContentIds: ['c-excl'] }]);
    const t1 = Date.now(); let back = false;
    while (Date.now() - t1 < 45000) { if ((await personal('lec-beta')).includes('c-excl')) { back = true; break; } await sleep(1000); }
    ok('retirada la exclusión → el marcador reaparece intacto', back);

    const ref = libDb().references.find(r => r.contextId === 'b2c-dig' && r.bookId === DRAC);
    ok('retirar desde la vista → 2xx', [200, 204].includes(await unsave('b2c-dig', ref.id)));
    ok('… y desaparece de Mi biblioteca', !(await personal('b2c-dig')).includes(DRAC));
    ok('las referencias de otros lectores siguen intactas', libDb().references.some(r => r.contextId === 'lec-beta' && r.bookId === 'c-excl'));

    // CHP-CAT-01 B03 — idioma real y secciones.
    section('[8] idioma del texto principal y secciones sin duplicados');
    const listing = await (await fetch(`${BASE}/api/content`, { headers: H('b2c-dig') })).json();
    const dr = listing.find(c => c.id === DRAC);
    ok('/api/content expone el idioma del EPUB (book.json) → en', dr?.canonicalLanguage === 'en', JSON.stringify(dr?.canonicalLanguage));
    ok('… sin persistirlo en content.json', !JSON.parse(fs.readFileSync(P.content, 'utf8')).some(c => 'canonicalLanguage' in c));
    ok('obra sin texto canónico → sin dato de idioma (no se inventa)', !('canonicalLanguage' in (listing.find(c => c.id === 'c-own') || {})));
    const alfaListing = await (await fetch(`${BASE}/api/content`, { headers: H('lec-alfa') })).json();
    const exclForAlfa = alfaListing.find(c => c.id === 'c-excl');
    ok('la obra excluida para el colegio llega sin localizadores a ese estudiante', !!exclForAlfa && !exclForAlfa.texto_plano_url, JSON.stringify(exclForAlfa));
    const SECRET_PATH = '/app/secrets/admin_secret';
    let staged = false;
    if (process.platform !== 'win32') {
        try { fs.mkdirSync(path.dirname(SECRET_PATH), { recursive: true }); fs.writeFileSync(SECRET_PATH, crypto.randomBytes(32).toString('hex')); fs.chmodSync(SECRET_PATH, 0o400); staged = true; } catch { staged = false; }
    }
    if (!staged) {
        console.log(`  - SKIP escrituras de secciones: ${SECRET_PATH} no es escribible aquí (contenedor desechable con --tmpfs /app/secrets)`);
    } else {
        const A = { 'content-type': 'application/json', 'x-admin-secret': fs.readFileSync(SECRET_PATH, 'utf8') };
        const secs = () => JSON.parse(fs.readFileSync(path.join(P.data, 'sections.json'), 'utf8'));
        const post = async (titulo) => { const r = await fetch(`${BASE}/api/sections`, { method: 'POST', headers: A, body: JSON.stringify({ titulo, isPublic: true, isHidden: false }) }); return { status: r.status, body: await r.json().catch(() => null) }; };
        const put = async (id, patch) => { const r = await fetch(`${BASE}/api/sections/${id}`, { method: 'PUT', headers: A, body: JSON.stringify(patch) }); return { status: r.status, body: await r.json().catch(() => null) }; };
        const dup = await post('Clásicos');
        ok('crear otra «Clásicos» → 409 con la sección existente', dup.status === 409 && dup.body?.code === 'section_title_exists' && dup.body?.existingId === 'section-1765750407823', JSON.stringify(dup));
        ok('… también con otra grafía («  CLASICOS »)', (await post('  CLASICOS ')).status === 409);
        const t = await post('Terror');
        ok('un nombre nuevo se crea', t.status === 200 && t.body?.id);
        ok('renombrar a un nombre existente → 409', (await put(t.body.id, { titulo: 'clásicos' })).status === 409);
        ok('editar otros campos de una sección no choca consigo misma', (await put(t.body.id, { titulo: 'Terror', descripcion: 'x' })).status === 200);
        const hide = await put('section-1765750760881', { isHidden: true });
        ok('retirada no destructiva de la «Clásicos» vacía (isHidden)', hide.status === 200 && hide.body?.isHidden === true);
        ok('… sigue en sections.json, y la «Clásicos» con obras intacta', secs().some(s => s.id === 'section-1765750760881') && secs().find(s => s.id === 'section-1765750407823')?.isHidden === false);
        ok('… y ninguna obra cambió de sección', JSON.parse(fs.readFileSync(P.content, 'utf8')).every(c => !(c.sectionIds || []).includes('section-1765750760881')));

        // CHP-CAT-01 B04 — alta ordinaria por los endpoints de administración (Gestión › colegio, grupo, lector).
        section('[9] colegio, grupo y lector nuevos por el flujo administrativo ordinario');
        const api = async (method, p, body) => { const r = await fetch(`${BASE}${p}`, { method, headers: A, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
        const sch = await api('POST', '/api/schools', { name: 'Colegio Gamma' });
        ok('alta de colegio nuevo → 201', sch.status === 201 && sch.body?.id, JSON.stringify(sch));
        const mkGroup = (name, extra) => api('POST', '/api/groups', { name, grade: name, school: 'Colegio Gamma', type: 'course', mediatorIds: [], ...extra });
        const gAll = await mkGroup('1A', { availableContentIds: 'all' });
        const gInh = await mkGroup('1B', {});
        const gOld = await mkGroup('1C', { availableContentIds: 'all', accessEndsAt: new Date(PAST).toISOString() });
        const gSoon = await mkGroup('1D', { availableContentIds: 'all', accessStartsAt: new Date(FUTURE).toISOString() });
        const gNone = await mkGroup('1E', { availableContentIds: [] });
        ok('alta de grupos → 200', [gAll, gInh, gOld, gSoon, gNone].every(g => g.status === 200 && g.body?.id));
        const rulesNow = () => JSON.parse(fs.readFileSync(P.access, 'utf8'));
        const enableRule = (gid) => rulesNow().filter(r => r.id === `access-group-all-${gid}`);
        ok('«Acceso total» queda como regla de grupo sin títulos en el Scope Engine', enableRule(gAll.body.id).length === 1 && enableRule(gAll.body.id)[0].scope === 'group' && enableRule(gAll.body.id)[0].titleIds.length === 0, JSON.stringify(enableRule(gAll.body.id)));
        ok('… y los grupos sin esa elección no generan regla', [gInh, gNone].every(g => enableRule(g.body.id).length === 0));
        const mkReader = async (n, gid, colegio = 'Colegio Gamma') => {
            const r = await api('POST', '/api/users', { email: `${n}@gamma.test`, nombre_completo: n, password: `Clave-${crypto.randomBytes(9).toString('hex')}`, roles: ['lector'], colegio, groupIds: [gid] });
            invitedOnCreate.push(r.body?.accountStatus === 'invited' || r.body?.activationRequired === true);
            return r.body?.id || null;
        };
        const invitedOnCreate = [];
        const rAll = await mkReader('lector-all', gAll.body.id);
        const rInh = await mkReader('lector-inh', gInh.body.id);
        const rOld = await mkReader('lector-old', gOld.body.id);
        const rSoon = await mkReader('lector-soon', gSoon.body.id);
        const rNone = await mkReader('lector-none', gNone.body.id);
        ok('alta de lectores en sus grupos', [rAll, rInh, rOld, rSoon, rNone].every(Boolean));
        ok('la cuenta recién creada no lee hasta activarse (V9: invitación pendiente → 401)', (await catalog(rAll)).status === 401, JSON.stringify(invitedOnCreate));
        // La activación (decisiones V9) la completa el propio lector; aquí se fija su resultado: cuenta activa.
        const activate = (...ids) => { const us = JSON.parse(fs.readFileSync(P.users, 'utf8')); for (const u of us) if (ids.includes(u.id)) { u.accountStatus = 'active'; delete u.inviteToken; delete u.inviteExpiresAt; } write(P.users, us); };
        activate(rAll, rInh, rOld, rSoon, rNone);
        await sleep(1500);
        const nAll = await catalog(rAll);
        ok('grupo con «Acceso total» → catálogo general completo, sin asignar títulos', ['c-own', 'c-album', 'c-excl', DRAC, 'c-new'].every(id => has(nAll, id)) && await access(rAll, DRAC) && (await epub(rAll, DRAC)) === 200, JSON.stringify(nAll));
        ok('… sin pedagogía independiente, obras no disponibles ni MÓDULO 1', !has(nAll, 'c-ped') && !has(nAll, 'c-proc') && !has(nAll, MOD1) && !(await access(rAll, MOD1)));
        for (const [label, uid] of [['grupo heredado (sin elección)', rInh], ['grupo vencido', rOld], ['grupo aún no vigente', rSoon], ['grupo bloqueado ([])', rNone]]) {
            const c = await catalog(uid);
            ok(`${label} → sin catálogo ni acceso`, c.ids.length === 0 && !(await access(uid, DRAC)), JSON.stringify(c.ids));
        }
        const accessRulesUnchanged = fs.readFileSync(P.access, 'utf8');
        write(P.content, [...JSON.parse(fs.readFileSync(P.content, 'utf8')), { id: 'c-later', tipo: 'libro', titulo: 'Incorporada después', autor: 'Y', status: 'disponible', publisherId: 'pub-chib' }]);
        const later = await until(rAll, c => has(c, 'c-later'));
        ok('obra incorporada después del alta → entra sola', has(later, 'c-later') && await access(rAll, 'c-later'), `${later.ms} ms`);
        ok('… sin crear ni tocar reglas de acceso', fs.readFileSync(P.access, 'utf8') === accessRulesUnchanged);
        ok('… y sigue fuera para los grupos sin habilitación', !has(await catalog(rInh), 'c-later'));
        // Edición por Gestión › grupo: guardar de nuevo no duplica; dejar «Acceso total» retira la habilitación.
        // (Un PUT combina con lo guardado: omitir el campo conserva la elección previa, como siempre.)
        const cur = (gid) => JSON.parse(fs.readFileSync(P.groups, 'utf8')).find(g => g.id === gid);
        await api('PUT', `/api/groups/${gAll.body.id}`, { ...cur(gAll.body.id), availableContentIds: 'all' });
        ok('guardar de nuevo el grupo no duplica su regla', enableRule(gAll.body.id).length === 1);
        await api('PUT', `/api/groups/${gInh.body.id}`, { ...cur(gInh.body.id), availableContentIds: 'all' });
        await sleep(1500);
        ok('pasar un grupo existente a «Acceso total» → su lector recibe el catálogo general', has(await catalog(rInh), DRAC) && enableRule(gInh.body.id).length === 1);
        const inhBack = { ...cur(gInh.body.id), availableContentIds: [] };
        await api('PUT', `/api/groups/${gInh.body.id}`, inhBack); // otra elección (aquí «Bloqueado»)
        await sleep(1500);
        ok('dejar «Acceso total» retira solo esa regla y el acceso', enableRule(gInh.body.id).length === 0 && (await catalog(rInh)).ids.length === 0 && enableRule(gAll.body.id).length === 1);
        // Datos heredados: un grupo con 'all' sin regla (fixture directo) sigue sin conceder en modo restringido.
        const gs = JSON.parse(fs.readFileSync(P.groups, 'utf8')); gs.push(G('g-legacy-all', ['lec-none'], { availableContentIds: 'all' })); write(P.groups, gs);
        await sleep(1500);
        ok('grupo heredado con «all» y sin regla → sin acceso (modo restringido, como siempre)', (await catalog('lec-none')).ids.length === 0 && !(await access('lec-none', DRAC)));
        // Club por el modal de clubes: grupo «all» + regla de grupo sin títulos (forma de ClubFormModal).
        const gClub = await api('POST', '/api/groups', { name: 'Club Poe', school: 'Colegio Gamma', type: 'club', mediatorIds: [], availableContentIds: 'all' });
        await api('POST', '/api/access', { scope: 'group', scopeId: gClub.body.id, titleIds: [], collectionIds: [], expiresAt: null });
        const rClub = await mkReader('lector-club', gClub.body.id);
        activate(rClub); await sleep(1500);
        ok('club «todo el catálogo» (modal de clubes) → catálogo general', has(await catalog(rClub), DRAC) && await access(rClub, DRAC));
        // Exclusión expresa del colegio sobre un grupo nuevo habilitado.
        const gAlfaNew = await api('POST', '/api/groups', { name: '2A', grade: '2A', school: 'Colegio Alfa', organizationId: 'org-alfa', type: 'course', mediatorIds: [], availableContentIds: 'all' });
        const rAlfaNew = await mkReader('lector-alfa-nuevo', gAlfaNew.body.id, 'Colegio Alfa');
        activate(rAlfaNew); await sleep(1500);
        const cAlfaNew = await catalog(rAlfaNew);
        ok('grupo nuevo habilitado en Colegio Alfa → catálogo general sin la obra excluida', has(cAlfaNew, DRAC) && !has(cAlfaNew, 'c-excl') && !(await access(rAlfaNew, 'c-excl')), JSON.stringify(cAlfaNew.ids));
        ok('… y su archivo directo sigue denegado (/uploads → 403)', (await asset(rAlfaNew, '/uploads/c-excl/e.txt')) === 403);
        try { fs.chmodSync(SECRET_PATH, 0o600); fs.unlinkSync(SECRET_PATH); } catch { /* */ }
    }
}

try { await main(); }
catch (e) { console.error(e); fail++; }
finally {
    try { api?.kill('SIGTERM'); } catch { /* */ }
    await sleep(300);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
}
console.log(`\ncatalogUniversalAccess — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
