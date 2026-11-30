/**
 * libraryCacheCoherenceHttp.test.mjs — CHP-LIBRARY-CACHE-COHERENCE-01.
 *
 * Mi biblioteca entre réplicas. server.js REAL, DOS réplicas sobre el MISMO almacén
 * (`CHP_DATA_DIR` compartido, como `data/` montado en api_1 y api_2). Cada escritura
 * entra por una réplica y se lee en la PETICIÓN SIGUIENTE de la otra, con las cachés
 * ya calientes y sin esperar el TTL de 30 s.
 *  [1] estado inicial (calienta ambas réplicas)
 *  [2] guardar en la réplica 1 → consultar en la 2
 *  [3] retirar en la réplica 2 → consultar en la 1
 *  [4] operaciones alternadas entre réplicas
 *  [5] guardados concurrentes de obras distintas (lock compartido, sin pérdidas ni duplicados)
 *  [6] aislamiento entre lectores
 *  [7] referencias previas conservadas (personales, institucionales y editoriales)
 *  [8] exclusiones institucionales respetadas en ambas réplicas
 *  [9] una sola fuente para los marcadores de Libros, Editoriales y Mi biblioteca
 * [10] coste de la lectura (archivo en reposo: caché validada por huella)
 * Datos sintéticos en un directorio temporal. Nunca toca data/ ni data-critical/.
 *
 *   node server/__test__/libraryCacheCoherenceHttp.test.mjs
 */
import './helpers/testMode.mjs';
import { freePort } from './helpers/freePort.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let pass = 0, fail = 0;
const ok = (l, c, h = '') => c ? (console.log('  ✓', l), pass++) : (console.error('  ✗', l, h), fail++);
const section = (t) => console.log(`\n${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ORG = 'org-alfa';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chp_libcache_'));
const P = { data: path.join(tmp, 'data'), users: path.join(tmp, 'users.json'), groups: path.join(tmp, 'groups.json'),
    schools: path.join(tmp, 'schools.json'), access: path.join(tmp, 'access.json'), content: path.join(tmp, 'content.json'), uploads: path.join(tmp, 'uploads') };
fs.mkdirSync(P.data, { recursive: true }); fs.mkdirSync(P.uploads, { recursive: true });
const LIBRARY = path.join(P.data, 'library_db.json');

const BOOKS = ['c-1', 'c-2', 'c-3', 'c-4', 'c-5', 'c-6'];
const CONTENT = [...BOOKS, 'c-excl'].map((id) => ({ id, titulo: `Obra ${id}`, autor: 'Autor', tipo: 'libro', status: 'disponible' }));
fs.writeFileSync(P.users, JSON.stringify([
    { id: 'lec-a', roles: ['lector'], accountStatus: 'active' },                    // lector individual (regla personal)
    { id: 'lec-b', roles: ['lector'], accountStatus: 'active' },                    // otro lector individual
    { id: 'lec-i', roles: ['lector'], organizationId: ORG, colegio: 'Colegio Alfa', accountStatus: 'active' }, // institucional
], null, 2));
fs.writeFileSync(P.groups, JSON.stringify([{ id: 'g-a1', type: 'course', organizationId: ORG, school: 'Colegio Alfa', mediatorIds: [], memberIds: ['lec-i'] }], null, 2));
fs.writeFileSync(P.schools, JSON.stringify([{ id: ORG, name: 'Colegio Alfa' }]));
fs.writeFileSync(path.join(P.data, 'school_configs.json'), JSON.stringify([{ schoolName: 'Colegio Alfa', hiddenContentIds: ['c-excl'] }]));
fs.writeFileSync(P.access, JSON.stringify([
    { id: 'r-a', scope: 'user', scopeId: 'lec-a', titleIds: BOOKS, collectionIds: [] },
    { id: 'r-b', scope: 'user', scopeId: 'lec-b', titleIds: BOOKS, collectionIds: [] },
    { id: 'r-g', scope: 'group', scopeId: 'g-a1', titleIds: [...BOOKS, 'c-excl'], collectionIds: [] },
], null, 2));
fs.writeFileSync(P.content, JSON.stringify(CONTENT, null, 2));
const T0 = '2026-01-01T00:00:00.000Z';
const SEEDED = {
    collections: [{ id: 'col-ia', layer: 'INSTITUTIONAL', contextId: ORG, name: 'Plan lector', description: '', published: true, position: 0, createdAt: T0, updatedAt: T0 }],
    references: [
        { id: 'ref-ed', bookId: 'c-1', layer: 'EDITORIAL', contextId: null, collectionId: null, position: 0, createdAt: T0, updatedAt: T0 },
        { id: 'ref-ia', bookId: 'c-2', layer: 'INSTITUTIONAL', contextId: ORG, collectionId: 'col-ia', position: 0, createdAt: T0, updatedAt: T0 },
        { id: 'ref-a-old', bookId: 'c-6', layer: 'PERSONAL', contextId: 'lec-a', collectionId: null, position: 0, createdAt: T0, updatedAt: T0 },
        { id: 'ref-b-old', bookId: 'c-6', layer: 'PERSONAL', contextId: 'lec-b', collectionId: null, position: 0, createdAt: T0, updatedAt: T0 },
    ],
};
fs.writeFileSync(LIBRARY, JSON.stringify(SEEDED, null, 2));

function spawnApi(port, i) {
    const child = spawn(process.execPath, ['server/server.js'], {
        cwd: REPO,
        env: {
            ...process.env, NODE_ENV: 'test', PORT: String(port), CHP_DATA_DIR: P.data,
            USERS_DB: P.users, GROUPS_DB: P.groups, SCHOOLS_DB: P.schools, ACCESS_DB: P.access, CONTENT_DB: P.content, UPLOADS_ROOT: P.uploads,
            USER_AUDIT_DB: path.join(tmp, 'user_audit.json'),
            PROGRESS_SQLITE_PATH: path.join(P.data, `progress-${i}.db`), EVENTS_SQLITE_PATH: path.join(P.data, `events-${i}.db`),
            ARCHIVE_SQLITE_PATH: path.join(P.data, `archive-${i}.db`), INSIGHTS_SQLITE_PATH: path.join(P.data, `insights-${i}.db`),
            OFFLINE_ASSIGNMENT_DB_PATH: path.join(P.data, `offline-${i}.db`), IDENTITY_DB: path.join(P.data, `identity-${i}.db`),
            SESSIONS_DB: path.join(P.data, `sessions-${i}.db`),
            ACCESS_FALLBACK_MODE: 'restricted', SESSION_AUTH_MODE: 'off', OPENAI_API_KEY: '', GEMINI_API_KEY: '',
        },
    });
    let logs = '';
    child.stdout.on('data', (d) => { logs += d; });
    child.stderr.on('data', (d) => { logs += d; });
    child.logs = () => logs;
    child.base = `http://127.0.0.1:${port}`;
    return child;
}
async function healthy(c) {
    for (let i = 0; i < 300; i++) {
        if (c.exitCode !== null) throw new Error(`server rc=${c.exitCode}\n${c.logs().slice(-1500)}`);
        try { if ((await fetch(`${c.base}/api/health`)).ok) return; } catch { /* arrancando */ }
        await sleep(300);
    }
    throw new Error('nunca healthy');
}

const H = (u) => ({ 'content-type': 'application/json', 'x-user-id': u });
const view = async (c, u) => (await fetch(`${c.base}/api/library/personal`, { headers: H(u) })).json();
const refs = (v) => [...(v?.unassigned ?? []), ...(v?.collections ?? []).flatMap((x) => x.references ?? [])];
const books = async (c, u) => refs(await view(c, u)).map((r) => r.bookId).sort().join(',');
const save = (c, u, bookId) => fetch(`${c.base}/api/library/personal/references`, { method: 'POST', headers: H(u), body: JSON.stringify({ bookId }) });
const remove = (c, u, id) => fetch(`${c.base}/api/library/personal/references/${id}`, { method: 'DELETE', headers: H(u) });
const refIdOf = async (c, u, bookId) => refs(await view(c, u)).find((r) => r.bookId === bookId)?.id;
const disk = () => JSON.parse(fs.readFileSync(LIBRARY, 'utf8'));
const QUIET = 2300; // por encima de la ventana «racy» (2 s): a partir de aquí cada réplica sirve desde su caché

let api1, api2;
const servers = [];
try {
    const [p1, p2] = [await freePort(), await freePort()];
    api1 = spawnApi(p1, 1); api2 = spawnApi(p2, 2);
    servers.push(api1, api2);
    await healthy(api1); await healthy(api2);
    const both = async (u) => [await books(api1, u), await books(api2, u)];

    section('[1] estado inicial: ambas réplicas leen y cachean');
    await sleep(QUIET);
    for (let i = 0; i < 2; i++) { await both('lec-a'); await both('lec-b'); await both('lec-i'); }
    ok('ambas réplicas sirven la misma Mi biblioteca de partida', (await both('lec-a')).every((b) => b === 'c-6'));

    section('[2] guardar en la réplica 1 → consultar en la réplica 2');
    const s1 = await save(api1, 'lec-a', 'c-1');
    ok('guardado en la réplica 1 (201)', s1.status === 201, String(s1.status));
    const r2 = await books(api2, 'lec-a');
    ok('la réplica 2 lo sirve en la petición siguiente, sin esperar la caché', r2 === 'c-1,c-6', r2);
    ok('y la réplica 1 también', (await books(api1, 'lec-a')) === 'c-1,c-6');

    section('[3] retirar en la réplica 2 → consultar en la réplica 1');
    await sleep(QUIET); await both('lec-a'); await both('lec-a'); // cachés calientes otra vez
    const id1 = await refIdOf(api2, 'lec-a', 'c-1');
    const d1 = await remove(api2, 'lec-a', id1);
    ok('retirado en la réplica 2 (200)', d1.status === 200, String(d1.status));
    const r1 = await books(api1, 'lec-a');
    ok('la réplica 1 ya no lo sirve en la petición siguiente', r1 === 'c-6', r1);

    section('[4] operaciones alternadas entre réplicas');
    const wrong = [];
    for (let i = 0; i < 24; i++) {
        const [w, r] = i % 2 ? [api2, api1] : [api1, api2];
        const book = BOOKS[i % 4];
        const present = (await books(w, 'lec-a')).split(',').includes(book);
        if (present) await remove(w, 'lec-a', await refIdOf(w, 'lec-a', book)); else await save(w, 'lec-a', book);
        const want = (await books(w, 'lec-a'));
        const got = await books(r, 'lec-a');
        if (got !== want || got.split(',').includes(book) === present) wrong.push(`${i}:${book}:${want}|${got}`);
        if (i % 6 === 5) { await sleep(QUIET); await both('lec-a'); } // a veces con la caché ya establecida
    }
    ok('24 escrituras alternadas: cada una vista de inmediato por la otra réplica', wrong.length === 0, wrong.join(' '));

    section('[5] guardados concurrentes de obras distintas');
    const before5 = disk().references.length;
    const conc = await Promise.all(['c-1', 'c-2', 'c-3', 'c-4', 'c-5'].map((b, i) => save(i % 2 ? api2 : api1, 'lec-b', b)));
    ok('las cinco escrituras concurrentes se confirman (201)', conc.every((r) => r.status === 201), conc.map((r) => r.status).join());
    const want5 = 'c-1,c-2,c-3,c-4,c-5,c-6';
    ok('ninguna escritura perdida: ambas réplicas sirven las seis obras', (await both('lec-b')).every((b) => b === want5), (await both('lec-b')).join(' | '));
    const pb = disk().references.filter((r) => r.layer === 'PERSONAL' && r.contextId === 'lec-b');
    ok('en disco: seis referencias, una por obra, sin duplicados', pb.length === 6 && new Set(pb.map((r) => r.bookId)).size === 6, String(pb.length));
    ok('en disco: el total creció exactamente en cinco', disk().references.length === before5 + 5);
    const again = await Promise.all([save(api1, 'lec-b', 'c-3'), save(api2, 'lec-b', 'c-3')]);
    ok('guardar dos veces la misma obra desde las dos réplicas es idempotente (200, sin duplicado)', again.every((r) => r.status === 200) && disk().references.filter((r) => r.contextId === 'lec-b' && r.bookId === 'c-3').length === 1, again.map((r) => r.status).join());
    ok('ids de referencia únicos en todo el almacén', new Set(disk().references.map((r) => r.id)).size === disk().references.length);

    section('[6] aislamiento entre lectores');
    const aNow = await both('lec-a');
    ok('las escrituras de lec-b no aparecen en la Mi biblioteca de lec-a', aNow[0] === aNow[1] && !aNow[0].includes('c-5'), aNow.join(' | '));
    const foreign = await remove(api1, 'lec-a', 'ref-b-old');
    ok('lec-a no puede retirar una referencia de lec-b (404) desde ninguna réplica', foreign.status === 404 && (await remove(api2, 'lec-a', 'ref-b-old')).status === 404);
    ok('…y la de lec-b sigue en ambas', (await both('lec-b')).every((b) => b.includes('c-6')));

    section('[7] referencias previas conservadas');
    const d = disk();
    ok('la referencia editorial y la institucional siguen intactas', ['ref-ed', 'ref-ia'].every((id) => JSON.stringify(d.references.find((r) => r.id === id)) === JSON.stringify(SEEDED.references.find((r) => r.id === id))));
    ok('la colección institucional sigue intacta', JSON.stringify(d.collections) === JSON.stringify(SEEDED.collections));
    ok('las referencias personales anteriores de ambos lectores siguen intactas', ['ref-a-old', 'ref-b-old'].every((id) => JSON.stringify(d.references.find((r) => r.id === id)) === JSON.stringify(SEEDED.references.find((r) => r.id === id))));
    ok('sin temporales de escritura huérfanos', !fs.readdirSync(P.data).some((f) => f.startsWith('library_db.json.') && f.endsWith('.tmp')) && !fs.existsSync(`${LIBRARY}.lock`));

    section('[8] exclusiones institucionales');
    const ex = await Promise.all([save(api1, 'lec-i', 'c-excl'), save(api2, 'lec-i', 'c-excl')]);
    ok('una obra excluida por el colegio no se guarda en ninguna réplica (403)', ex.every((r) => r.status === 403), ex.map((r) => r.status).join());
    const okI = await save(api2, 'lec-i', 'c-3');
    ok('una obra permitida sí, y la otra réplica la sirve de inmediato', okI.status === 201 && (await books(api1, 'lec-i')) === 'c-3');
    ok('la vista institucional sigue sirviendo su colección en ambas réplicas', (await Promise.all([api1, api2].map(async (c) => refs(await (await fetch(`${c.base}/api/library/institutional`, { headers: H('lec-i') })).json()).map((r) => r.bookId).join())).then((x) => x.every((b) => b === 'c-2'))));

    section('[9] una sola fuente para los marcadores');
    const bib = fs.readFileSync(path.join(REPO, 'pages', 'Biblioteca.tsx'), 'utf8');
    ok('Libros y Editoriales dibujan el marcador con savedMap, derivado de GET /api/library/personal', /savedReferenceIdByBookId\(personal\.view\)/.test(bib) && /renderBook=\{\(book\) => renderSavable\(book\)\}/.test(bib));
    ok('guardar relee esa vista (loadPersonal) y retirar la actualiza tras el DELETE confirmado', /else await loadPersonal\(\);/.test(bib) && /viewWithoutReference\(prev\.view, referenceId\)/.test(bib));
    const idFrom1 = await refIdOf(api1, 'lec-b', 'c-4');
    ok('el id de referencia que sirve una réplica lo acepta la otra para retirar', idFrom1 && (await remove(api2, 'lec-b', idFrom1)).status === 200 && !(await books(api1, 'lec-b')).includes('c-4'));

    section('[10] coste de la lectura');
    await sleep(QUIET);
    const lat = async (c) => { const t = []; for (let i = 0; i < 150; i++) { const s = performance.now(); await view(c, 'lec-a'); t.push(performance.now() - s); } t.sort((a, b) => a - b); return { p50: t[75], p95: t[142] }; };
    const L = [await lat(api1), await lat(api2)];
    console.log(`    GET /api/library/personal (150 por réplica): p50 ${L.map((x) => x.p50.toFixed(2)).join(' / ')} ms · p95 ${L.map((x) => x.p95.toFixed(2)).join(' / ')} ms`);
    ok('archivo en reposo: lectura sin degradación material (p95 < 50 ms por réplica)', L.every((x) => x.p95 < 50), JSON.stringify(L));
    const src = fs.readFileSync(path.join(REPO, 'server', 'server.js'), 'utf8');
    ok('library_db.json se valida por huella (no se lee del disco en cada petición)', /const STAT_VALIDATED_JSON_FILES = new Set\(\[[^\]]*\bLIBRARY_DB\b[^\]]*\]\);/.test(src));
} catch (e) {
    console.error('  ✗ excepción inesperada', e);
    fail++;
} finally {
    for (const s of servers) { try { s.kill('SIGKILL'); } catch { /* noop */ } }
    await sleep(400);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ }
}

console.log(`\nCHP-LIBRARY-CACHE-COHERENCE-01 multirréplica HTTP: ${pass} ✓, ${fail} ✗`);
process.exit(fail ? 1 : 0);
