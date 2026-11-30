import React from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import type { Content } from '../../types';
import { filterPublisherBooks, publisherInitials } from '../../utils/libraryPublisherGroups.mjs';

/**
 * EditorialCatalog — CHP-CAT-01 B02 (02.01 / 02.02).
 *
 * Pestaña «Editoriales» de Biblioteca en dos niveles: directorio de editoriales
 * y catálogo individual. PRESENTACIÓN pura sobre los bloques que Biblioteca ya
 * calcula con `groupBooksByPublisher` (conjunto autorizado de my-catalog, sin lo
 * excluido): no consulta nada, no decide acceso y no guarda estado propio.
 * Las tarjetas son las de «Libros» (`renderBook` = SavableCard: misma ficha,
 * mismo marcador de Mi biblioteca).
 *
 * El registro de editoriales no tiene logo ni descripción: la identidad es
 * neutra (iniciales del nombre público). No se inventa imagen ni texto.
 */

export type PublisherBlock = {
    publisherId: string;
    name: string;
    groups: { imprint: string | null; books: Content[] }[];
};
export type DirectoryEntry = { publisherId: string; name: string; count: number; albumCount: number };
export type BookTypeFilter = 'todos' | 'libro' | 'libro_album';

const worksLabel = (n: number) => `${n} ${n === 1 ? 'obra disponible' : 'obras disponibles'}`;

const PublisherMark: React.FC<{ name: string; size?: 'md' | 'lg' }> = ({ name, size = 'md' }) => (
    <div
        aria-hidden="true"
        className={`${size === 'lg' ? 'w-16 h-16 text-2xl' : 'w-14 h-14 text-xl'} shrink-0 rounded-2xl bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-200 font-bold flex items-center justify-center`}
    >
        {publisherInitials(name)}
    </div>
);

export const PublisherDirectory: React.FC<{
    entries: DirectoryEntry[];
    onOpen: (publisherId: string) => void;
    notice?: string | null;
}> = ({ entries, onOpen, notice }) => (
    <div className="animate-in fade-in duration-500 mt-8">
        {notice && <p role="status" className="mb-6 text-sm text-amber-700 dark:text-amber-300">{notice}</p>}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {entries.map(e => (
                <button
                    key={e.publisherId}
                    type="button"
                    onClick={() => onOpen(e.publisherId)}
                    aria-label={`Explorar el catálogo de ${e.name}, ${worksLabel(e.count)}`}
                    className="text-left rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 hover:shadow-md transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-700 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-gray-900"
                >
                    <div className="flex items-center gap-4">
                        <PublisherMark name={e.name} />
                        <div className="min-w-0">
                            <h3 className="font-bold text-gray-800 dark:text-gray-100 truncate">{e.name}</h3>
                            <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{worksLabel(e.count)}</p>
                        </div>
                    </div>
                    <span className="inline-block mt-4 text-sm font-bold text-indigo-600 dark:text-indigo-300">Explorar catálogo →</span>
                </button>
            ))}
        </div>
    </div>
);

const TYPE_FILTERS: { id: BookTypeFilter; label: string }[] = [
    { id: 'todos', label: 'Todos' },
    { id: 'libro', label: 'Libros' },
    { id: 'libro_album', label: 'Libros Álbum' },
];

export const PublisherCatalog: React.FC<{
    block: PublisherBlock;
    query: string;
    onQuery: (q: string) => void;
    tipo: BookTypeFilter;
    onTipo: (t: BookTypeFilter) => void;
    onBack: () => void;
    renderBook: (book: Content) => React.ReactNode;
}> = ({ block, query, onQuery, tipo, onTipo, onBack, renderBook }) => {
    const total = block.groups.reduce((n, g) => n + g.books.length, 0);
    const groups = block.groups
        .map(g => ({ ...g, books: filterPublisherBooks(g.books, { query, tipo }) as Content[] }))
        .filter(g => g.books.length > 0);
    const shown = groups.reduce((n, g) => n + g.books.length, 0);
    const filtering = query.trim() !== '' || tipo !== 'todos';
    return (
        <section aria-labelledby={`editorial-${block.publisherId}`} className="animate-in fade-in duration-500 mt-8">
            <button
                type="button"
                onClick={onBack}
                className="inline-flex items-center gap-2 text-sm font-medium text-indigo-600 dark:text-indigo-300 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-700 rounded"
            >
                <ArrowLeft size={16} aria-hidden="true" /> Todas las editoriales
            </button>
            <div className="flex items-center gap-4 mt-4">
                <PublisherMark name={block.name} size="lg" />
                <div>
                    <h3 id={`editorial-${block.publisherId}`} className="text-2xl font-bold text-gray-800 dark:text-gray-200">{block.name}</h3>
                    <p className="text-gray-500 dark:text-gray-400">{worksLabel(total)}</p>
                </div>
            </div>
            <div className="mt-6 flex flex-col md:flex-row md:items-center gap-4">
                <div className="relative flex-1 max-w-2xl">
                    <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none">
                        <Search className="text-gray-400" size={20} aria-hidden="true" />
                    </div>
                    <input
                        type="text"
                        aria-label={`Buscar en el catálogo de ${block.name}`}
                        value={query}
                        onChange={(e) => onQuery(e.target.value)}
                        placeholder="Buscar título, autor o tema..."
                        className="w-full pl-12 pr-4 py-3 rounded-2xl bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 focus:ring-2 focus:ring-indigo-500 focus:border-transparent outline-none shadow-sm transition-shadow hover:shadow-md"
                    />
                </div>
                <div className="flex gap-2" role="group" aria-label="Tipo de obra">
                    {TYPE_FILTERS.map(f => (
                        <button
                            key={f.id}
                            type="button"
                            aria-pressed={tipo === f.id}
                            onClick={() => onTipo(f.id)}
                            className={`px-4 py-2 font-medium rounded-full text-sm whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-700 ${tipo === f.id
                                ? 'bg-indigo-600 text-white'
                                : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 border border-gray-200 dark:border-gray-700'}`}
                        >
                            {f.label}
                        </button>
                    ))}
                </div>
            </div>
            {filtering && <p role="status" className="mt-4 text-sm text-gray-500 dark:text-gray-400">{shown === 0 ? 'No hay obras que coincidan en este catálogo.' : `${shown} de ${total}`}</p>}
            {groups.map(group => (
                <div key={group.imprint ?? '__general__'} className="mt-6">
                    {(group.imprint !== null || block.groups.length > 1) && (
                        <h4 className="text-lg font-semibold text-gray-700 dark:text-gray-300 mb-4">{group.imprint ?? 'General'}</h4>
                    )}
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-6">
                        {group.books.map(book => renderBook(book))}
                    </div>
                </div>
            ))}
        </section>
    );
};
