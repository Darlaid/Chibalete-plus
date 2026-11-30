/**
 * sectionTitle.mjs — CHP-CAT-01 B03 (03.01 A).
 *
 * Nombre normalizado de una sección de Biblioteca para detectar duplicados
 * accidentales («Clásicos», « clasicos », «CLÁSICOS» son la misma). Lo usan el
 * servidor (POST/PUT /api/sections) y el formulario del gestor.
 */
export function normalizeSectionTitle(title) {
    return String(title ?? '')
        .normalize('NFD').replace(/\p{M}/gu, '')
        .toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Sección existente (distinta de `exceptId`) con el mismo nombre normalizado, o null. */
export function findSectionTitleConflict(sections, title, exceptId = null) {
    const wanted = normalizeSectionTitle(title);
    if (!wanted) return null;
    return (Array.isArray(sections) ? sections : [])
        .find((s) => s && s.id !== exceptId && normalizeSectionTitle(s.titulo) === wanted) || null;
}

/**
 * Secciones que el gestor ofrece para elegir: las visibles y, además, las ocultas
 * que la obra ya tiene asignadas (retirar una sección no le quita nada a nadie).
 */
export function selectableSections(sections, assignedIds = []) {
    const assigned = new Set(Array.isArray(assignedIds) ? assignedIds : []);
    return (Array.isArray(sections) ? sections : []).filter((s) => s && (!s.isHidden || assigned.has(s.id)));
}
