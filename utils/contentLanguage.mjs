/**
 * contentLanguage.mjs — CHP-CAT-01 B03 (03.01 D).
 *
 * Idioma REAL del texto principal de una obra. `texto_plano_url` se llama
 * «español» por historia; cuando la obra tiene texto canónico de un EPUB, el
 * servidor expone el idioma que declara el propio EPUB (`canonicalLanguage`,
 * derivado de book.json). Sin ese dato se conserva la lectura histórica
 * (español): no se infiere ni se inventa un idioma.
 */
const NAMES = Object.freeze({ es: 'Español', en: 'Inglés', pt: 'Portugués', fr: 'Francés', de: 'Alemán', it: 'Italiano', la: 'Latín' });

/** Código base en minúsculas ('en-GB' → 'en'); null si no es una etiqueta de idioma. */
export function baseLanguage(tag) {
    if (typeof tag !== 'string') return null;
    const m = /^([A-Za-z]{2,3})(?:-[A-Za-z0-9]{1,8})*$/.exec(tag.trim());
    return m ? m[1].toLowerCase() : null;
}

/** Idioma del texto principal (`texto_plano_url`): el declarado por el EPUB o, si no hay dato, 'es'. */
export function primaryTextLanguage(content) {
    return baseLanguage(content?.canonicalLanguage) || 'es';
}

/** ¿Declara la obra un idioma distinto del español para su texto principal? */
export function hasDeclaredForeignLanguage(content) {
    const lang = baseLanguage(content?.canonicalLanguage);
    return !!lang && lang !== 'es';
}

/** Nombre en español para la interfaz; el código en mayúsculas si no está en la tabla. */
export function languageName(code) {
    const base = baseLanguage(code);
    return base ? (NAMES[base] || base.toUpperCase()) : null;
}
