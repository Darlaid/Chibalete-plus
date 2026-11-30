/**
 * BibliotecaEditorialCatalog.structural.test.mjs — CHP-CAT-01 B02 (02.01 / 02.02).
 *
 * Fija la forma de la pestaña «Editoriales» (directorio + catálogo individual):
 * presentación sobre el conjunto autorizado ya calculado, por `publisherId`, con
 * la MISMA tarjeta y el MISMO marcador de Mi biblioteca que «Libros».
 *
 *   node pages/__tests__/BibliotecaEditorialCatalog.structural.test.mjs
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
let pass = 0, fail = 0;
const ok = (l, c) => c ? (console.log('  ✓', l), pass++) : (console.error('  ✗', l), fail++);

const page = strip(read('pages/Biblioteca.tsx'));
const comp = strip(read('components/library/EditorialCatalog.tsx'));
const branch = page.slice(page.indexOf("if (activeTab === 'editorial')"), page.indexOf("if (activeTab === 'comunidad')"));

console.log('\n[1] fuente única y clave canónica');
ok('los bloques salen de groupBooksByPublisher sobre el conjunto autorizado filtrado', branch.includes('groupBooksByPublisher(filterHidden(miBiblioteca), visiblePublishers)'));
ok('el directorio se deriva de esos bloques (recuentos incluidos)', branch.includes('publisherDirectory(blocks)'));
ok('la editorial abierta se busca por publisherId', branch.includes('b.publisherId === selectedPublisherId'));
ok('la editorial abierta viaja en la URL (?editorial=)', page.includes("searchParams.get('editorial')") && page.includes('setSearchParams({ editorial: publisherId })'));

console.log('\n[2] sin consultas propias ni segundo catálogo');
ok('EditorialCatalog no llama a la red ni a dataService', !/fetch\(|dataService|axios/.test(comp));
ok('la rama no pide datos nuevos', !/dataService\./.test(branch));
ok('la búsqueda del catálogo filtra los libros recibidos (filterPublisherBooks)', comp.includes('filterPublisherBooks(g.books'));

console.log('\n[3] misma tarjeta y mismo marcador que «Libros»');
ok('las tarjetas del catálogo editorial son renderSavable (SavableCard)', branch.includes('renderBook={(book) => renderSavable(book)}'));
ok('Mi biblioteca se guarda con addPersonalReference (mecanismo existente, un solo punto)', (page.match(/addPersonalReference\(/g) || []).length === 1);
ok('filtros Todos / Libros / Libros Álbum', comp.includes("'todos'") && comp.includes("'libro'") && comp.includes("'libro_album'"));

console.log('\n[4] sin datos inventados');
ok('identidad neutra por iniciales (sin <img> de logo)', comp.includes('publisherInitials') && !/<img/.test(comp));
ok('regreso al directorio', comp.includes('Todas las editoriales'));

console.log(`\nBibliotecaEditorialCatalog.structural: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
