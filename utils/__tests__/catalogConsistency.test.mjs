/**
 * catalogConsistency.test.mjs — CHP-CAT-01 B03 (03.01 / 03.02).
 *
 * Lógica pura: «Leer ahora» según recursos reales, idioma real del texto
 * principal, nombres de sección sin duplicados y filtro por conjunto autorizado.
 *
 *   node utils/__tests__/catalogConsistency.test.mjs
 */
import { readNowMode, hasUsableNarration } from '../readNowMode.mjs';
import { primaryTextLanguage, hasDeclaredForeignLanguage, languageName, baseLanguage } from '../contentLanguage.mjs';
import { normalizeSectionTitle, findSectionTitleConflict, selectableSections } from '../sectionTitle.mjs';
import { filterByVisible, gateProgressByVisible } from '../libraryCatalogSelection.mjs';

let pass = 0, fail = 0;
const ok = (l, c, h = '') => c ? (console.log('  ✓', l), pass++) : (console.error('  ✗', l, h), fail++);

console.log('\n[1] «Leer ahora» (readNowMode)');
const TXT = '/uploads/x/a.txt', PDF = '/uploads/x/a.pdf', EPUB = '/uploads/x/a.epub';
ok('narración lista + texto → Inmersivo (comportamiento de siempre)', readNowMode({ tipo: 'libro', texto_plano_url: TXT, url_recurso: PDF, ttsStatus: 'listo' }) === 'immersive');
ok('narración pendiente → Inmersivo (el visor completa en vivo)', readNowMode({ tipo: 'libro', texto_plano_url: TXT, url_recurso: PDF, ttsStatus: 'pendiente' }) === 'immersive');
ok('narración generándose → Inmersivo', readNowMode({ tipo: 'libro', texto_plano_url: TXT, ttsStatus: 'generando' }) === 'immersive');
ok('narración fallida + PDF → PDF', readNowMode({ tipo: 'libro', texto_plano_url: TXT, url_recurso: PDF, ttsStatus: 'error_proveedor' }) === 'pdf');
const dracula = { tipo: 'libro', url_recurso: '', epub_url: EPUB, texto_plano_url: '/uploads/x/canonical/book.txt', ttsStatus: 'error_proveedor', canonicalLanguage: 'en' };
ok('Drácula (EPUB, sin PDF, narración fallida) → EPUB original', readNowMode(dracula) === 'epub');
ok('narración sin iniciar, solo texto → Guiado', readNowMode({ tipo: 'libro', texto_plano_url: TXT, ttsStatus: 'no_iniciado' }) === 'text');
ok('sin estado de narración, solo texto → Guiado', readNowMode({ tipo: 'libro', texto_plano_url: TXT }) === 'text');
ok('solo PDF → PDF', readNowMode({ tipo: 'libro', url_recurso: PDF }) === 'pdf');
ok('sin ningún recurso → none (la ficha lo informa)', readNowMode({ tipo: 'libro', url_recurso: '' }) === 'none' && readNowMode(null) === 'none');
ok('narración «lista» sin texto no cuenta como utilizable', hasUsableNarration({ ttsStatus: 'listo' }) === false);
ok('un libro álbum no abre el lector EPUB', readNowMode({ tipo: 'libro_album', epub_url: EPUB }) === 'none');

console.log('\n[2] idioma real del texto principal');
ok('EPUB en inglés → en', primaryTextLanguage(dracula) === 'en' && hasDeclaredForeignLanguage(dracula));
ok('sin metadato → español (lectura histórica, no se inventa)', primaryTextLanguage({ texto_plano_url: TXT }) === 'es' && !hasDeclaredForeignLanguage({}));
ok('EPUB en español → sin aviso de idioma extranjero', !hasDeclaredForeignLanguage({ canonicalLanguage: 'es-CO' }));
ok('etiqueta regional → idioma base', baseLanguage('en-GB') === 'en' && baseLanguage('PT-br') === 'pt');
ok('valor que no es etiqueta → ignorado', baseLanguage('english!') === null && primaryTextLanguage({ canonicalLanguage: '<x>' }) === 'es');
ok('nombres para la interfaz', languageName('en') === 'Inglés' && languageName('es') === 'Español' && languageName('nl') === 'NL' && languageName(null) === null);

console.log('\n[3] secciones sin duplicados accidentales');
const SECS = [
    { id: 'section-1765750407823', titulo: 'Clásicos' },
    { id: 'section-1765750760881', titulo: 'Clásicos', isHidden: true },
    { id: 's-pa', titulo: "Pa' que me entienda" },
];
ok('normalización: mayúsculas, tildes y espacios', normalizeSectionTitle('  CLÁSICOS ') === 'clasicos' && normalizeSectionTitle('Clasicos') === 'clasicos');
ok('«clasicos» choca con la sección existente', findSectionTitleConflict(SECS, ' clasicos ')?.id === 'section-1765750407823');
ok('renombrar una sección a su propio nombre no es conflicto', findSectionTitleConflict([SECS[2]], "pa' que me entienda", 's-pa') === null);
ok('nombre nuevo → sin conflicto', findSectionTitleConflict(SECS, 'Terror') === null && findSectionTitleConflict(SECS, '   ') === null);
ok('la sección oculta (retirada) no se ofrece para elegir', !selectableSections(SECS, []).some(s => s.id === 'section-1765750760881'));
ok('… salvo a la obra que ya la tiene asignada (no se le quita nada)', selectableSections(SECS, ['section-1765750760881']).some(s => s.id === 'section-1765750760881'));
ok('la sección Clásicos válida sigue ofrecida', selectableSections(SECS, []).some(s => s.id === 'section-1765750407823'));

console.log('\n[4] vistas limitadas al conjunto autorizado');
const visible = [{ id: 'a' }, { id: 'drac' }];
ok('búsqueda / nuevos / recomendados: solo lo autorizado', JSON.stringify(filterByVisible([{ id: 'a' }, { id: 'excl' }, { id: 'drac' }], visible).map(x => x.id)) === '["a","drac"]');
ok('fail-closed: conjunto desconocido → nada', filterByVisible([{ id: 'a' }], null).length === 0);
ok('continuar leyendo: el progreso de una obra excluida no se muestra (no se borra: es un filtro)', gateProgressByVisible([{ content: { id: 'excl' }, progress: {} }, { content: { id: 'a' }, progress: {} }], visible).map(i => i.content.id).join() === 'a');

console.log(`\ncatalogConsistency — ${pass} ✓, ${fail} ✗`);
process.exit(fail === 0 ? 0 : 1);
