/**
 * readNowMode.mjs — CHP-CAT-01 B03 (03.02 B).
 *
 * Qué abre «Leer ahora» en la ficha, según los RECURSOS reales de la obra
 * (no decide acceso: la autorización la sigue resolviendo el servidor al abrir).
 *
 *   - Modo Inmersivo cuando la obra tiene texto y su narración es utilizable:
 *     terminada (`listo`) o en generación/pendiente (el visor completa lo que
 *     falte con la síntesis en vivo). Es el comportamiento de siempre.
 *   - Si la narración falló o nunca se inició (`error_proveedor`, `error`,
 *     `no_iniciado`, sin estado), «Leer ahora» va a una modalidad que no
 *     depende de ella, en este orden: PDF (el original visual), EPUB original,
 *     Modo Guiado (texto). El Modo Inmersivo sigue ofrecido como botón aparte.
 *   - Sin ningún recurso legible: `none` (la ficha lo dice claramente).
 */
const NARRATION_USABLE = Object.freeze(['listo', 'pendiente', 'generando']);

export function hasUsableNarration(content) {
    return !!content?.texto_plano_url && NARRATION_USABLE.includes(content?.ttsStatus);
}

const hasEpub = (c) => !!c && c.tipo !== 'libro_album' && typeof c.epub_url === 'string' && c.epub_url.length > 0;

/** @returns {'immersive'|'pdf'|'epub'|'text'|'none'} */
export function readNowMode(content) {
    if (!content) return 'none';
    if (hasUsableNarration(content)) return 'immersive';
    if (content.url_recurso) return 'pdf';
    if (hasEpub(content)) return 'epub';
    if (content.texto_plano_url) return 'text';
    return 'none';
}
