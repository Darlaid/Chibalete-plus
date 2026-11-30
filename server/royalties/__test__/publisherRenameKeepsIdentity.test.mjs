/**
 * publisherRenameKeepsIdentity.test.mjs — CHP-CAT-01 B03 (03.01 B).
 *
 * Prepara la corrección productiva «Project Gutemberg» → «Project Gutenberg»
 * (B05) con el MISMO camino que usa la administración de editoriales
 * (`updatePublisher`, PUT /api/admin/publishers/:id): cambia solo el nombre;
 * conserva id, estado, historial editorial y la asociación de las obras
 * (que viven en content.json por `publisherId`, que no se toca).
 *
 *   node server/royalties/__test__/publisherRenameKeepsIdentity.test.mjs
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chp_pubrename_'));
process.env.ROYALTIES_DB = path.join(tmp, 'royalties.db');
const store = await import('../publishersStore.mjs');
const assignment = await import('../publisherAssignment.mjs');

let pass = 0, fail = 0;
const ok = (l, c, h = '') => c ? (console.log('  ✓', l), pass++) : (console.error('  ✗', l, h), fail++);

try {
    const db = store.getRoyaltiesDb();
    const pg = store.createPublisher({ kind: 'editorial', legalName: 'Project Gutemberg', tradeName: 'Project Gutemberg' }, { db });
    // Historial como en producción: una carga borrada y la de Drácula.
    for (const contentId of ['content-1793382303051', 'content-1793393157552']) {
        assignment.recordPublisherChange({ contentId, change: { from: null, to: pg.id }, actor: 'user-admin' }, () => {}, db);
    }
    const before = { pub: store.getPublisher(pg.id, db), history: db.prepare('SELECT * FROM content_publisher_history ORDER BY id').all() };

    const after = store.updatePublisher(pg.id, { legalName: 'Project Gutenberg', tradeName: 'Project Gutenberg' }, { db });
    ok('el nombre público queda «Project Gutenberg»', after.tradeName === 'Project Gutenberg' && after.legalName === 'Project Gutenberg', JSON.stringify(after));
    ok('mismo identificador', after.id === pg.id);
    ok('mismo estado, tipo y fecha de alta', after.status === before.pub.status && after.kind === before.pub.kind && after.createdAt === before.pub.createdAt);
    const history = db.prepare('SELECT * FROM content_publisher_history ORDER BY id').all();
    ok('historial editorial intacto (mismas filas, mismos valores)', JSON.stringify(history) === JSON.stringify(before.history) && history.length === 2);
    ok('las referencias al id se siguen contando', assignment.countPublisherHistoryRefs(pg.id, db) === 2);
    ok('una sola editorial (no se duplica)', store.listPublishers(db).filter(p => /gutenberg|gutemberg/i.test(p.tradeName)).length === 1);
    store.closeRoyaltiesDb();
} catch (e) {
    console.error(e); fail++;
} finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
}
console.log(`\npublisherRenameKeepsIdentity — ${pass} ✓, ${fail} ✗`);
process.exit(fail === 0 ? 0 : 1);
