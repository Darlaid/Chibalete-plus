

import express from 'express';
import multer from 'multer';
import cors from 'cors';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import helmet from 'helmet';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createLoginLimiters } from './lib/loginRateLimits.mjs';
import { createApiLimiter, createApiSubjectResolver } from './lib/apiRateLimit.mjs';
import { readVerificationKeys } from './lib/sessionSigningKey.js';
import { verifySessionToken } from './lib/sessionToken.js';
// P0.4 — validación estructural centralizada (zod). Aditivo.
import { validate } from './middleware/validate.js';
import { loginSchema, resetRequestSchema, resetConfirmSchema } from './schemas/auth.schema.js';
// P0.6 — access-log estructurado con request-id + redaction (capa incremental).
import { httpLogger } from './lib/logger.js';
import { createAdminAuth } from './lib/adminAuth.js';
import {
    createSessionAuth, sessionAuthMode, sessionIssuanceEnabled, sessionCookieOptions,
    csrfCheck, allowedOriginsFromEnv, bumpCredentialVersion, credentialVersionOf,
    SESSION_COOKIE, DEFAULT_TTL_SEC, parseCookies,
} from './lib/sessionAuth.js';
import { cleanupExpiredSessions, getSessionState } from './db/sessionStore.js';
import { createEventsWriteAuth, createLegacyAnalyticsDropGuard } from './lib/eventsWriteAuth.js';
import { createLibraryActorAuth, institutionalContextIdOf, personalContextIdOf } from './lib/libraryScope.js';
import * as libraryStore from './lib/libraryStore.js';
import { mergeCanonicalProgress } from './lib/epubProgress.js';
import * as experienceStore from './lib/experienceStore.js';
// CHP-MOOK-COVER-UPLOAD-01A — contrato de la cubierta, compartido con el frontend.
import { validateCover, extensionForMime, COVER_UPLOAD_MAX_BYTES } from './lib/coverPolicy.js';
import { checkNewPassword, hashNewPassword } from './lib/passwordPolicy.js';
import { isProtectedAdmin, wouldLeaveNoUsableAdmin, protectedUpdateViolation } from './lib/protectedAccounts.js';
import {
    emitExperienceStarted, emitNodeStarted, emitNodeCompleted,
    emitEvidenceSubmitted, emitEvidenceReviewed, emitExperienceCompleted,
} from './experienceBackboneEmitter.mjs';
// CHP-GAMIFICACION-G3-03 — MOOK como fuente de hechos. Inerte con
// GAMIFICATION_ENABLED off (default) y sin GAMIFICATION_MOOK_SINCE.
import * as gamificationMook from './gamification/mookSource.mjs';
// CHP-V8.1-CLOSE-01 (G-02) — A2: único criterio de divulgación individual a mediadores.
import { a2Gate, appendDecisions, dayOf as a2DayOf, decisionGate, individualDisclosure, loadA2Key, pilotMediatorOf, pilotRosters, setPilotScopeResolver } from './privacy/a2Registry.mjs';
import { setPersonalReadingResolver } from './privacy/personalReading.mjs';
import { acceptanceDocumentsStatus, adminActivationAllowed, isRepresentedMinorAccount, optionalProcessingFor, planActivationDecisions, policyOnFile, requiredDocumentIds, termsOnFile } from './privacy/acceptance.mjs';
import { workBlock } from '../utils/workEligibility.mjs';
// CHP-CAT-01 B03 — nombres de sección sin duplicados accidentales.
import { findSectionTitleConflict } from '../utils/sectionTitle.mjs';
import { isSyntheticUser } from './identity/organizationScope.mjs';
// CHP-V6-READING-CANONICAL-PRODUCER-01 — la lectura persiste nombres del registry v2.
import { recordCanonicalEvent } from './services/analyticsShadow.mjs';
import {
    toCanonicalReadingEnvelope, recordCanonicalReading, SESSION_FACTS_OWNED_BY_NATIVE,
} from './analytics/readingCanonical.mjs';
// `recordCanonicalEvent` informa inserted:true también ante un event_id ya
// existente (INSERT OR IGNORE; semántica fijada por su propia suite). Para que
// el contador `deduplicated` del ingreso siga siendo exacto se consulta antes.
const recordReadingOnce = (env, log) => (getBackboneEventById(env.eventId)
    ? { ok: true, inserted: false, duplicate: true }
    : recordCanonicalEvent(env, log));
import {
    authSessionSuccess, authSessionFailure, authSessionLegacyXUserId,
    authSessionSubjectMismatch, authSessionRevoked,
} from './observability/metrics.js';
import { createOperationalAdminSecretGuard } from './lib/operationalAdminAuth.js';
import { readB2cProvisioningSecret } from './lib/b2cProvisioningSecret.js';
import { createB2cEntitlementGuard } from './b2c/b2cEntitlement.mjs';
import { redactEmail } from './lib/logPrivacy.js';
import { findLoginIndex, matchesLoginIdentifier } from './lib/loginIdentity.mjs';
import { validatePasswordResetInput, planPasswordReset, resetTokenMatches } from './b2c/b2cPasswordReset.mjs';
import { B2cError, createB2cGuard, validateProvisionInput, validateRevokeInput, planUserPhase, planRulePhase, planRevoke, assertB2cDocumentsApproved, b2cTemplateRule, termsActDayMs, makeB2cLoginId, planStartPending, isPendingB2cRule, b2cAccessState } from './b2c/b2cProvisioning.mjs';
// P2 — observabilidad (env-gated, default OFF → comportamiento idéntico).
import { metricsMiddleware, metricsHandler } from './observability/metrics.js';
import { readinessHandler } from './observability/health.js';
import { analyticsHealthHandler } from './observability/analyticsHealth.js';
import { registerRumRoute } from './observability/rum.js';
import { initErrorTracking } from './observability/errorTracking.js';
// P3-E — dual-write shadow real (gated IDENTITY_DUAL_WRITE; default OFF).
import { makeIdentityWriteHook, bootstrapIdentityDb } from './db/identityWriteHook.js';
// P4-A — cutover de LECTURA gated + fallback-safe (default IDENTITY_READ=json).
import { tryIdentitySqliteRead, tryIdentityUserAdminRead, markJsonRead, warmupReadFacade, assertWritableIdentityPayload } from './db/identityReadFacade.js';
import {
    observeIdentityShadowRead, warmupShadowCompare, getShadowCompareSnapshot,
} from './db/identityShadowCompare.js';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { fileTypeFromFile } from 'file-type';
import { ZipArchive } from 'archiver';

import { buildHealthPayload, getHealthDefaults, runtimeInstanceId } from './healthHandler.js';
import { ingestPedagogicalFile } from './leoIngester.js';
import { normalizeRequest, dispatchInteraction } from './leoOrchestrator.js';
import { setLeoSubjectGuard, leoSubjectWritable } from './leoMemoryService.js';
import { getMediatorStudentSummary, getMediatorContentHistory } from './leoMediatorViewService.js';
import { getActivationOutputsForUser } from './leoActivationService.js';
import {
    createAccessService,
    // CHP-ACCESS-PEDAGOGY-01D-B — predicate único de material pedagógico.
    classifyUploadPath,
    isPedagogyRestrictedItem,
    normalizeUploadRequestPath,
    // CHP-CONTENT-PROTECTION-2026-01 CP-1 — autorización estricta de /uploads.
    decideUploadAssetAccess,
    UPLOAD_ASSET_DECISION,
    // CP-3 (R2) — catálogo sin localizadores editoriales de títulos sin acceso.
    withoutEditorialLocators,
    // CHP-UI-PEDAGOGY-VISIBILITY-01 — decisión de rol compartida preflight ↔ my-catalog.
    createPrivilegedContentAccess,
    // CHP-CAT-01 B01 — catálogo universal (habilitación general y obras del catálogo general).
    isGeneralCatalogGrant,
    isUniversalCatalogItem,
    // CHP-CAT-01 B04 — «Acceso total» de un grupo se registra como su regla de grupo.
    GROUP_CATALOG_ENABLEMENT_RULE_PREFIX,
} from './accessService.js';
import {
    init as initMetrics,
    computeStudentMetrics,
    computeCourseMetrics,
    computeSchoolMetrics,
    getMetricsRequestContextTelemetrySnapshot,
} from './metricsService.js';
import { UPLOADS_ROOT, USERS_DB, GROUPS_DB } from './config.js';
import { withUsersLock, withFileLock } from './usersLock.js';
import {
    findGroupsForSchool,
    groupChoice,
    validateExplicitGroupIds,
    addUserIdToGroup,
    addGroupIdToUser,
    removeUserIdFromGroup,
    removeGroupIdFromUser,
    diffIds,
    applyUserGroupsChange,
    applyGroupMembersChange,
    detachUserFromAllGroups,
    detachGroupFromAllUsers,
    unionGroupMemberIds,
    getGroupMembers,
    getExplicitGroupMembers,
    applyLegacyColegioFallback,
    userIsLectorLike,
    validateMembershipIntegrity,
    ERR as GROUP_MEMBERSHIP_ERR,
} from './groupMembershipService.js';
import { buildGroupDiagnosis } from '../utils/groupDiagnosis.mjs';
// Sprint MGL Fase 1 / M1 — state machine pura extraída de server.js a un
// módulo ESM compartido. server.js sigue exponiendo los nombres con `_` para
// no tocar los handlers de mutación existentes. Cambio cero-funcional.
import {
    sameSchool                       as _sameSchool,
    validateSameInstitution          as _validateSameInstitution,
    countFallbackVisibleLectors      as _countFallbackVisibleLectors,
    resolveMaterializableUsers       as _resolveMaterializableUsers,
    detectGroupMaterializationState  as _detectGroupMaterializationState,
} from '../utils/membershipGovernance.mjs';

// MGL-M2 — el endpoint de governance snapshot usa nombres modernos sin `_`
// (ajuste 5 del user: governance ya es dominio explícito, no helpers
// internos). Imports separados para hacer la distinción legible.
import {
    normalizeSchoolKey,
    detectGroupMaterializationState,
    buildGovernanceIndexes,
    countFallbackVisibleLectors,
    deriveOperationalRisk,
    deriveGovernanceStatus,
    deriveTransitionCapabilities,
    deriveMaterializationReadiness,
    deriveFallbackExtinguished,
    computeExplicitCoverage,
    comparePriority,
    SNAPSHOT_VERSION,
} from '../utils/membershipGovernance.mjs';
// NOTE: applyLegacyColegioFallback ya importado arriba desde groupMembershipService.js
// (que lo re-exporta literal desde utils/groupMembership.mjs). No duplicar aquí.
import { buildStudentStatus } from '../utils/studentStatus.mjs';
import {
    getProgressItem,
    getProgressByUser,
    getAllProgressAsMap,
    upsertProgress,
    getProgressCount,
    closeDb as closeProgressDb,
} from './progressService.js';
// Fase 2 — Offline Book Assignment (LU): SQLite-backed, 1 usuario = 1 libro.
import {
    getAssignment as getOfflineAssignment,
    upsertAssignment as upsertOfflineAssignment,
    deleteAssignment as deleteOfflineAssignment,
} from './offlineAssignmentService.js';
import { assignBookSchema } from './schemas/offline.schema.js';
// Data Backbone v1 — capa de eventos unificada (Sprint Fase 0).
// Convive en paralelo con analytics_db.json / playback_events.log / log() — dual-write,
// no reemplaza a nadie en Fase 0.
import {
    validateBackboneEvent,
    insertEvent as insertBackboneEvent,
    getBackboneEventsForMetrics,
    getBackboneEventStats,
    getEventById as getBackboneEventById,
    getEventsDb,
} from './eventsService.js';
import { ulid, isValidUlid } from './ulid.js';
import * as publishersStore from './royalties/publishersStore.mjs';
import * as publisherAssignment from './royalties/publisherAssignment.mjs';
import * as rightsStore from './royalties/rightsStore.mjs';
import * as commercialClass from './royalties/commercialClass.mjs';
import * as econEvents from './royalties/econEvents.mjs';
import { ECON_TICK_EVENT, RULE_SET_RS_2026_01_V1 } from './royalties/economicEpisodes.mjs';
import * as periodPreview from './royalties/periodPreview.mjs';
import * as closesStore from './royalties/closesStore.mjs';
import * as royaltyReports from './royalties/royaltyReports.mjs';
import {
    aggregateBackboneMetrics,
    emptyBackboneMetrics,
} from './backboneMetrics.js';
import {
    computeBackboneFunnels,
    emptyBackboneFunnels,
} from './backboneFunnels.js';
import {
    computeBackboneInsights,
    emptyBackboneInsights,
} from './backboneInsights.js';
import { processInsightsSnapshot } from './insightsStateEngine.js';
import {
    listStates             as listInsightStates,
    listNotifications      as listInsightNotifications,
    acknowledgeState       as ackInsightState,
    dismissState           as dismissInsightState,
    getScopeSummary        as getInsightsScopeSummary,
    ensureDbOpen           as ensureInsightsDbOpen,
} from './insightsStore.js';
import {
    buildStudentReadingTimeMap,
    buildStudentSessionTimelines,
    buildStudentLeoInteractionsMap,
    computeTemporalImpact,
    computeImpact,
    computePedagogicalProfile,
    aggregateCoursePedagogicalProfile,
    computeEffectivenessByType,
    computeSuccessPatterns,
    getRecommendedInterventionType,
    buildStudentInterventionHistory,
} from './interventionAnalyticsService.js';

// Configure dotenv to load from parent directory .env
// Fix for __dirname in ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });


const app = express();
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV?.trim() === 'production';
const ACCESS_FALLBACK_MODE = process.env.ACCESS_FALLBACK_MODE || 'restricted'; // 'open' | 'restricted'
if (!process.env.ACCESS_FALLBACK_MODE) {
    // Warn loudly so this is visible in PM2 logs on every startup
    console.warn('[WARN] ACCESS_FALLBACK_MODE not set in .env — defaulting to "restricted". Set ACCESS_FALLBACK_MODE=open explicitly if open access is intended.');
}
// CHP-CONTENT-PROTECTION-2026-01 CP-1 — 'legacy' (defecto: solo pedagogía y
// .epub protegidos, contrato 01D-B intacto) | 'strict' (todo asset editorial
// exige acceso al contenido dueño). Cualquier otro valor = legacy.
const UPLOADS_AUTHZ_STRICT = process.env.UPLOADS_AUTHZ_MODE === 'strict';
console.log(`[BOOT] UPLOADS_AUTHZ_MODE=${UPLOADS_AUTHZ_STRICT ? 'strict' : 'legacy'}`);

// Configurar trust proxy para express-rate-limit detrás de Nginx Docker -> Host
app.set('trust proxy', 1);

import { generateAudioForContent } from './ttsService.js';
import { inspectTextFile, TEXT_UPLOAD_MESSAGES } from './lib/textEncoding.js';
import { createTtsProgressWriter } from './ttsProgressWriter.js';
import { computeContentFingerprint, nextContentTextVersion, readUploadTextForFingerprint } from './contentFingerprint.js';
import { uploadOwnerOfRel, uploadOwnerOfUrl, uploadDedupKey, uploadReferencesExcept, externalReferrersUnder } from './uploadOwnership.js';
import { CANONICAL_SCHEMA_VERSION, validateCanonicalBook } from './content/canonicalBook.js';
import {
    canonicalBookUrlFor, buildCanonicalBookFromText, writeCanonicalBookAtomic,
    restoreCanonicalBook, readPersistedCanonicalBook, isCanonicalBookCurrent,
    isSafeCanonicalContentId, canonicalTextUrlFor, buildCanonicalBookFromEpub, writeCanonicalArtifactsAtomic,
    readUploadSourceBytes, isCanonicalEpubCurrent, MAX_EPUB_SOURCE_BYTES,
} from './content/canonicalBookStore.js';
import { inspectEpubArchive } from './content/epubImporter.js';
import * as ttsQueue from './ttsQueue.js';
import { runHybridTask, getGemini, GEMINI_TEXT_MODEL } from './aiEngine.js';
import { getOrGenerateAlbumRegionAudio, cleanupAlbumCache, purgeAlbumCacheForContent } from './albumTtsService.js';
import { getOrGenerateImmersiveAudio } from './immersiveTtsService.js';
// CHP-STATS-SHADOW-01A — frontera única de las rutas legacy de métricas.
// Import estático (no dinámico) porque `createShadowExecutor` se invoca en
// scope de módulo al registrar las rutas.
import { metricsEngineMode } from './metrics/metricsRouterV2.mjs';
// CHP-LEO-MEDIATOR-CIS-SCOPE-01A — alcance canónico (CIS) para las rutas de mediación de Leo.
import { evaluateScopeAccess, requireScopeAccess, individualAccess, individualAccessChecker } from './aulaViva/scopeAccess.mjs';
import { getPrincipal, getMemberships, IdentityUnavailableError, mediatedGroupRosters } from './identity/cis.mjs';
// V9 F7-C2R-U1 — procedencia temporal del contexto pedagógico (apagada salvo AULA_VIVA_CONTEXT_LEDGER_ENABLED=1).
import { observeContext, contextIntervals, ENABLED as contextLedgerEnabled, ALL_WORKS, recordSessionReceipt, sessionReceiptsOf } from './aulaViva/contextLedger.mjs';
import { contextualLeoSessions } from './leoContextInputs.js';
import { executeMetricsRoute } from './metrics/metricsRouteBoundary.mjs';
import { createShadowExecutor } from './metrics/shadowExecutor.mjs';
// CHP-MAINT-ACCESSIBLE-NAV-AUTOADVANCE-01 — tiempo efectivo propio (desbloqueo
// del avance automático). Misma autoridad que `tiempo_efectivo_lectura`, pero
// leyendo SOLO las filas del usuario por índice (1B: sin escaneo completo).
import { userEffectiveReadingMs } from './analytics/userEffectiveReadingTime.mjs';
import { toMirrorEvent as toLuMirrorEvent, readLuMirror, withLuMirror } from './analytics/luSessionMirror.mjs';
import { LU_ANALYTICS_SOURCE, luReadingRows, buildGroupAnalyticsSummary, createGroupAnalyticsCache, resolveGroupLectorCohort, restrictSummaryToReaders, readCohortHistoricalRows, accessibleReaderActivity, isProgressOnlySession } from './analytics/groupAnalyticsSummary.mjs';
// CHP-MAINT-STORE-WOOCOMMERCE-CATALOG-01 — catálogo de libros de WooCommerce (solo lectura, caché por réplica).
import { createWooCatalog, WooCatalogUnavailableError } from './lib/wooCatalog.mjs';

// --- LOGGING HELPER ---
const log = (msg, type = 'INFO') => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [${type}] ${msg}`);
};

log(`Starting server in ${IS_PROD ? 'PRODUCTION' : 'DEVELOPMENT'} mode`);

// P2-D — init error tracking (noop sin DSN; jamás rompe el arranque).
try { initErrorTracking(); } catch (e) { log(`[error-tracking] ${e.message}`, 'WARN'); }
// P3-E — bootstrap identity.db (inerte si IDENTITY_SQLITE_ENABLED!=1; jamás
// rompe el arranque del API).
bootstrapIdentityDb(log)
  .then(() => warmupReadFacade())   // P4-A: precarga ESM si cutover habilitado
  .then(w => { if (w) log('[identity-read] facade warmed (cutover armable)'); })
  // 02C-B: precarga del comparador sombra. Independiente del cutover: observa,
  // nunca sirve. Si falla queda inerte y el runtime sigue idéntico.
  .then(() => warmupShadowCompare())
  .then(w => { if (w) log('[identity-shadow-compare] armed (observer only; JSON sigue oficial)'); })
  .catch(e => log(`[identity-db] ${e.message}`, 'WARN'));

// --- SECURITY MIDDLEWARE ---
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
}));

const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
    : ['http://localhost:5173', 'http://localhost:4173'];

app.use(cors({
    origin: (origin, callback) => {
        // Allow non-browser requests (e.g. server-to-server, curl) and whitelisted origins
        if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
        log(`CORS rejected origin: ${origin}`, 'WARN');
        callback(new Error('CORS no permitido'));
    },
    credentials: true
}));
// CHP-B2C-PROVISIONING-01: se conserva el cuerpo crudo SOLO en /api/b2c/ (HMAC sobre los bytes exactos).
app.use(express.json({ verify: (req, _res, buf) => { if (req.originalUrl && req.originalUrl.startsWith('/api/b2c/')) req.rawBody = buf.toString('utf8'); } }));
// V9 BIII F5-DP — política de caché por defecto de la API: nada de lo que responde `/api` se guarda ni se reutiliza
// (ni el navegador ni un intermediario). Antes la mayoría de las respuestas con datos personales o institucionales
// salían sin `Cache-Control`. Una ruta que deba poder guardarse lo declara ella misma después (p. ej. el audio de
// síntesis, `public, max-age`). Los recursos editoriales (`/uploads`) y el modo sin conexión no pasan por aquí.
// El catálogo editorial general (`GET /api/content`) y las secciones conservan su política de siempre (revalidación por
// ETag): son recursos editoriales, no datos de personas (LIBRARY_VIEW_CACHE_POLICY).
const EDITORIAL_API_PATHS = new Set(['/content', '/sections']);
app.use('/api', (req, res, next) => {
    if (!(req.method === 'GET' && EDITORIAL_API_PATHS.has(req.path))) res.setHeader('Cache-Control', 'private, no-store');
    next();
});

// CHP-ACCESS-PEDAGOGY-01D-B — ruta del autorizador de assets que el edge
// consulta por `auth_request`. El edge la consulta UNA VEZ POR ASSET, así que
// dos capas ordinarias deben eximirla: el rate limiter (el cubo de 1500/15 min
// está dimensionado para llamadas de aplicación; sin la exención, /uploads/
// empezaría a devolver 429 y esta unidad rompería justo los assets generales
// que debe preservar) y el access-log (una página con decenas de assets
// produciría una línea por asset y ahogaría el log útil). El endpoint no
// escribe nada y su location es `internal`.
const UPLOADS_AUTHZ_PATH = '/api/internal/uploads-authz';

// Ruta efectiva del request, sin query. `req.path` solo sirve en middleware
// montado en la raíz: bajo `app.use('/api/', ...)` Express ya recortó el
// prefijo, así que compararlo contra '/api/...' no coincide nunca.
const requestPathname = (req) => String(req.originalUrl || req.url || '').split('?')[0];

// P0.6 — access-log estructurado (request-id + redaction). DESPUÉS de
// json() para no interferir el parseo; ANTES de las rutas para cubrir todo.
// Incremental: el log() legacy sigue intacto. Rollback = borrar esta línea.
// CHP-ACCESS-PEDAGOGY-01D-B-R3: la subrequest interna del edge queda fuera del
// access-log ordinario. Todo lo demás — request-id, niveles, redaction y el
// resto de las rutas — sigue exactamente igual.
app.use((req, res, next) => (
    requestPathname(req) === UPLOADS_AUTHZ_PATH ? next() : httpLogger(req, res, next)
));
// P2-B — latencia/errores por ruta (overhead ~0 si METRICS_ENABLED off).
app.use(metricsMiddleware);

// SEC-API-RATELIMIT-01 — limitador general de /api/. Clave = cuenta de una
// sesión firmada y viva, o IP real para el resto. Nunca x-user-id ni otra
// cabecera del cliente. Corre ANTES de la autenticación de cada ruta: verifica
// la cookie por su cuenta y solo elige el cubo. Ver server/lib/apiRateLimit.mjs.
const limiter = createApiLimiter({
    rateLimit, ipKeyGenerator, isProd: IS_PROD,
    resolveSubject: createApiSubjectResolver({
        enabled: () => sessionIssuanceEnabled(),
        parseCookies, cookieName: SESSION_COOKIE,
        readVerificationKeys, verifySessionToken, getSessionState,
    }),
    skipPaths: ['/api/health', UPLOADS_AUTHZ_PATH],
});
app.use('/api/', limiter);

// CHP-IDDB-M1-A — guard CSRF para métodos mutantes autenticados por COOKIE de
// sesión. No-op en modo 'off' y para requests sin cookie de sesión o de máquina
// (x-admin-secret). Defensa: Sec-Fetch-Site + Origin allowlist (SESSION_ALLOWED_ORIGINS).
app.use('/api/', (req, res, next) => {
    if (!sessionIssuanceEnabled()) return next();
    const verdict = csrfCheck(req, {
        allowedOrigins: allowedOriginsFromEnv(),
        isMachine: !!req.headers['x-admin-secret'],
    });
    if (verdict.ok) return next();
    try { authSessionFailure.labels(`csrf_${verdict.reason}`).inc(); } catch { /* noop */ }
    return res.status(403).json({ error: 'CSRF: origen no permitido para escritura autenticada por sesión' });
});

// --- AUTH HARDENING: Rate limiters específicos por endpoint sensible ---
// En dev los límites son relajados para no bloquear pruebas manuales.
// En prod se aplican límites estrictos contra fuerza bruta.
// G4-PILOT-LOGIN-01 — el login ya no cuenta los éxitos contra la IP: un aula
// detrás de una sola IP agotaba el cupo con inicios de sesión legítimos. Tres
// barreras (volumen por IP, fallos por IP y fallos por cuenta); ver
// server/lib/loginRateLimits.mjs. `normalizeEmail` se resuelve al usarse.
const loginLimiters = createLoginLimiters({ rateLimit, ipKeyGenerator, isProd: IS_PROD, normalizeEmail: (e) => normalizeEmail(e) });

const acceptInviteLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: IS_PROD ? 10 : 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos. Intenta nuevamente en 15 minutos.' },
});

const resetRequestLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: IS_PROD ? 5 : 50,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiadas solicitudes de restablecimiento. Intenta nuevamente en 1 hora.' },
});

const resetConfirmLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: IS_PROD ? 10 : 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos. Intenta nuevamente en 15 minutos.' },
});

// SEC-ACCOUNT-01 — cambio de contraseña propia. Dos barreras: por IP (antes de
// autenticar) y por cuenta, que solo cuenta contraseñas actuales incorrectas
// (res.locals.pwFailure). Contadores en memoria por réplica: con 2 réplicas el
// techo efectivo por cuenta es el doble, sigue acotado.
const changePasswordIpLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: IS_PROD ? 20 : 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos. Intenta nuevamente en 15 minutos.' },
});
const changePasswordAccountLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: IS_PROD ? 5 : 10,
    keyGenerator: (req) => `chpw:${req.auth?.userId}`,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => res.locals.pwFailure !== true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos con la contraseña actual. Intenta nuevamente en 15 minutos.', code: 'too_many_attempts' },
});

// --- TTS RATE LIMITER (per userId) ---
// In-memory sliding window: Map<userId, number[]> of request timestamps.
// Prevents a single user from spamming TTS, exhausting OpenAI quota or disk.
// Limits: 40 req/min for /api/tts, 60 req/min for /api/album/tts (disk-cached, cheaper).
// Window: 60 seconds. Resets per user independently.
const _ttsWindows    = new Map(); // userId → timestamp[]
const _albumWindows  = new Map(); // userId → timestamp[]

function makeTtsRateLimiter(windowMap, maxPerMinute) {
    return (req, res, next) => {
        const userId = reqUserId(req);
        if (!userId) return next(); // requireUserAuth will reject it
        const now  = Date.now();
        const hits = (windowMap.get(userId) ?? []).filter(t => now - t < 60_000);
        if (hits.length >= maxPerMinute) {
            recordTtsAbuse(userId);
            log(`[TTS_RATE] userId=${userId} hit limit ${maxPerMinute}/min abuses=${(_ttsUsage.get(userId)?.abuses ?? 1)}`, 'WARN');
            return res.status(429).json({ error: 'Límite de TTS alcanzado. Intenta en 1 minuto.' });
        }
        hits.push(now);
        windowMap.set(userId, hits);
        next();
    };
}

const ttsUserLimiter      = makeTtsRateLimiter(_ttsWindows,   IS_PROD ? 40  : 200);
const albumTtsUserLimiter = makeTtsRateLimiter(_albumWindows, IS_PROD ? 60  : 200);

// --- TTS USAGE TRACKING (in-memory, resets on restart) ---
// Estructura: Map<userId, { reqs: number, chars: number, lastAt: ISO, abuses: number }>
// Propósito: visibilidad operativa de quién consume TTS y en qué volumen.
// Separado del rate limiter — este persiste más allá de la ventana de 1 minuto.
const _ttsUsage = new Map();

function recordTtsUsage(userId, chars, endpoint = 'tts') {
    const now  = new Date().toISOString();
    const prev = _ttsUsage.get(userId) ?? { reqs: 0, chars: 0, lastAt: now, abuses: 0 };
    _ttsUsage.set(userId, {
        reqs:   prev.reqs + 1,
        chars:  prev.chars + chars,
        lastAt: now,
        abuses: prev.abuses,
        endpoint,
    });
}

function recordTtsAbuse(userId) {
    const prev = _ttsUsage.get(userId) ?? { reqs: 0, chars: 0, lastAt: new Date().toISOString(), abuses: 0 };
    _ttsUsage.set(userId, { ...prev, abuses: prev.abuses + 1 });
}

// --- ALBUM CACHE GC: SIN PROGRAMACIÓN AUTOMÁTICA (IMM-TTS-02B) ---
// TTS_ASSET_RETENTION_CONTRACT: ningún proceso borra audio TTS de forma
// automática. La GC al arrancar y la periódica (24 h, >30 días) se retiraron;
// la limpieza solo ocurre por acción explícita de un administrador
// (POST /api/admin/album-cache/gc, DELETE /api/admin/album-cache/:contentId).

// --- AUTH MIDDLEWARE ---

/**
 * requireAdminAccess — Acepta DOS formas de autenticación para operaciones de escritura:
 * A) x-admin-secret (backward compat, para scripts o llamadas server-to-server)
 * B) x-user-id con rol 'administrador' (frontend autenticado — forma recomendada)
 */

/**
 * P0 SECURITY FIX (auditoría 2026-05, hallazgo S1 CRÍTICO):
 * Cierra el GET-bypass ANÓNIMO. Antes, `if (req.method === 'GET') return next()`
 * dejaba pasar TODO GET sin credencial alguna → exfiltración no autenticada de
 * PII (usuarios, miembros de grupo, status de estudiante, historial Leo).
 *
 * Política nueva (mínima y localizada):
 *  - Los GET ya NO son anónimos: exigen admin-secret O una sesión x-user-id activa.
 *  - Los GET siguen SIN exigir ROL admin: se conserva el modelo de acceso sano
 *    y el frontend autenticado (incl. el preflight GET /api/content/:id/access
 *    que todo visor usa) sigue funcionando sin cambios.
 *
 * RESIDUAL CONOCIDO (fuera de este fix quirúrgico, ver
 * docs/AUDITORIA-ESTRUCTURAL-2026-05.md FASE 6): el IDOR de lectura entre
 * usuarios autenticados (un lector leyendo datos de otro vía estos GET) sigue
 * abierto y requiere un endurecimiento de rol posterior (P-follow-up).
 */
// FILE-01B: el secreto administrativo se lee EXCLUSIVAMENTE desde
// /app/secrets/admin_secret vía `headerMatchesAdminSecret` (helper file-only).
// Ningún consumidor lee ya el secreto desde el entorno. La lectura es asíncrona,
// sólo ocurre cuando hay un candidato x-admin-secret y falla cerrada.
//
// NOTA DE SEMÁNTICA (FILE-01B): el antiguo branch 503 de "secreto no configurado"
// se retira necesariamente. No se lee el archivo sin candidato header, y no se
// filtra la causa interna — un 503 por archivo ausente frente a un 401 por
// secreto erróneo revelaría el estado del archivo. Por tanto, archivo
// ausente/inválido se comporta como credencial inválida (mismo camino que un
// secreto erróneo). El camino de sesión ordinaria (x-user-id) es idéntico al
// anterior y NO se ve bloqueado por un fallo del helper.
// FILE-01B-R1: los cuatro consumidores se construyen desde la factoría real en
// server/lib/adminAuth.js (mismos símbolos que ejercen las pruebas HTTP). Los
// thunks de sesión son perezosos: `readJSON` e `isUserActive` son const definidos
// más abajo — capturarlos por closure (invocados en tiempo de request) evita la
// TDZ y no altera el orden de inicialización productivo.
const {
    isAdminRequest,
    getRequestHasValidPrincipal,
    allowAuthenticatedGetOrReject: _allowGetLegacy,
    requireAdminAccess: _requireAdminAccessLegacy,
    requireAuth: _requireAuthLegacy,
} = createAdminAuth({
    readUsers: () => readJSON(USERS_DB),
    isUserActive: (user) => isUserActive(user),
    log: (msg, type) => log(msg, type),
});

// CHP-IDDB-M1-A — envoltorios session-aware. En modo 'off' (default) delegan
// BYTE-a-byte a los consumidores legacy (comportamiento actual intacto). En
// compat/enforce la identidad la resuelve `sessionAuth.authenticate` (cookie
// firmada; x-user-id legacy según modo). `sessionAuth`/`isUserActive`/`readJSON`
// se capturan por closure e se invocan en tiempo de request (TDZ-safe).
const _sessionAuthenticatedUser = async (req) => {
    const d = await sessionAuth.authenticate(req);
    if (!d.ok) { try { authSessionFailure.labels(d.reason || 'unknown').inc(); } catch { /* noop */ } return d; }
    const user = readJSON(USERS_DB).find(u => u.id === d.userId);
    if (!user || !isUserActive(user)) return { ok: false, status: 401, reason: 'unknown_subject' };
    return { ok: true, user, req_auth: d.req_auth };
};
const allowAuthenticatedGetOrReject = async (req, res, next) => {
    if (!sessionIssuanceEnabled()) return _allowGetLegacy(req, res, next);
    const r = await _sessionAuthenticatedUser(req);
    if (!r.ok) return res.status(r.status).json({ error: 'No autorizado: se requiere sesión activa' });
    req.auth = r.req_auth;
    return next();
};
const requireAuth = async (req, res, next) => {
    if (req.method === 'GET') return allowAuthenticatedGetOrReject(req, res, next);
    return _requireAuthLegacy(req, res, next); // no-GET: autoridad de máquina (admin-secret)
};
const requireAdminAccess = async (req, res, next) => {
    if (req.method === 'GET') return allowAuthenticatedGetOrReject(req, res, next);
    // Máquina/operador: admin-secret file-only (se conserva íntegro).
    if (await isAdminRequest(req)) return next();
    if (!sessionIssuanceEnabled()) return _requireAdminAccessLegacy(req, res, next);
    // Sesión humana con rol administrador (resuelto server-side, no por header).
    const r = await _sessionAuthenticatedUser(req);
    if (!r.ok) return res.status(r.status).json({ error: 'Unauthorized: se requiere admin secret o sesión de administrador' });
    const roles = Array.isArray(r.user.roles) ? r.user.roles : (r.user.rol ? [r.user.rol] : []);
    if (!roles.includes('administrador')) return res.status(403).json({ error: 'Requiere rol administrador' });
    req.auth = r.req_auth;
    return next();
};

/**
 * requireSubjectScope — CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01, fase 1.
 *
 * POR QUÉ EXISTE. `requireAuth` y `requireAdminAccess` desvían TODO método GET a
 * `allowAuthenticatedGetOrReject`, que solo comprueba que haya sesión activa:
 * ni rol ni tenant. En producción eso significaba que cualquier cuenta —incluida
 * la de un lector menor de edad— podía consultar, indicando el id, el
 * entitlement o el estado pedagógico de un estudiante de OTRA institución.
 *
 * Este guard NO inventa mecanismo: es el mismo patrón que `requireLeoMediatorScope`
 * (CHP-LEO-MEDIATOR-CIS-SCOPE-01A), la única superficie que ya estaba acotada.
 * La autoridad de alcance es el CIS (`evaluateScopeAccess`), la misma que usa
 * Aula Viva; aquí solo se traduce su decisión a HTTP.
 *
 * Contrato:
 *   - autoridad de máquina (admin-secret file-only) → pasa, gate canónico intacto;
 *   - administrador de plataforma → el CIS concede;
 *   - mediador → solo sobre sus grupos ACTIVE_REAL y sus miembros explícitos;
 *   - sujeto sobre sí mismo → `allowSelf` (por defecto true: consultar lo propio
 *     nunca fue el problema);
 *   - identidad indisponible → 503, JAMÁS se colapsa a deny (CHP-ADR-01 §I-2);
 *   - resto → 403 tipificado.
 *
 * Nada del cliente amplía el alcance: el principal sale de la sesión firmada.
 * Alcance de la fase 1: SOLO los GET dirigidos a un sujeto o grupo concreto. Los
 * listados (`/api/users`, `/api/groups`) los acota por tenant la fase 2 con
 * `resolveListingScope`, más abajo.
 */
/**
 * V8.1-CLOSE-02 (G-02): con `a2: true`, el acceso que llega por la relación de
 * mediación (`mediator_of_member_group`) exige además A2 vigente del sujeto. Sin
 * ella, la MISMA respuesta que fuera de alcance; registro no verificable ⇒ 503.
 * Lo propio (`self`) y la administración de plataforma no son consulta
 * institucional y no cambian.
 */
const a2Unavailable = (res) => { res.status(503).json({ error: 'individual_access_unavailable' }); return false; };
/**
 * V9 65E-A — compromiso C005 de quien llega a un grupo POR MEDIARLO. Lo comparten la nómina, los candidatos y el
 * diagnóstico (y replica el del resumen del grupo, 65C-S): sin C005 vigente, 403; registro no verificable, 503. La
 * administración (de máquina o de plataforma) no pasa por aquí: su acceso no depende de un compromiso de mediación.
 * Se decide en cada petición, así que una revocación rige de inmediato en todas las réplicas.
 *
 * V9R-DEP1 — con `pilot: true` (solo la nómina del grupo), quien media un grupo de un piloto anterior a V9 conserva
 * esa función sin C005, por la condición PILOT_LEGACY de SU pertenencia a ESE grupo. Entonces se devuelve
 * `{ pilotReaders }`: los únicos miembros que puede recibir (los del corte que siguen en el grupo). Candidatos y
 * diagnóstico no la admiten: nombran a personas de fuera de esa nómina.
 * @returns {Promise<boolean|{pilotReaders:Set<string>}>} false = ya respondió
 */
async function requireGroupMediatorCommitment(req, res, groupId, { pilot = false } = {}) {
    if (await isAdminRequest(req)) return true;
    const viewerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
    let viaMediation = true;
    try { viaMediation = evaluateScopeAccess(viewerId, 'group', groupId).via === 'mediator_of_group'; } catch { /* sin poder saberlo, se exige */ }
    if (!viaMediation) return true;
    let gate;
    try { gate = decisionGate(); } catch { return a2Unavailable(res); }
    if (gate.effective('C005', viewerId)) return true;
    if (pilot && pilotMediatorOf(gate, groupId, viewerId)) return { pilotReaders: pilotRosters(gate, viewerId).get(groupId) ?? new Set() };
    res.status(403).json({ error: 'scope_access_denied', scope_type: 'group', scope_id: groupId });
    return false;
}
// V9R-DEP1: la condición de piloto se decide con los grupos que la cuenta media HOY y su nómina de hoy (CIS).
setPilotScopeResolver((mediatorId) => [...mediatedGroupRosters(mediatorId)].map(([groupId, members]) => ({ groupId, memberIds: [...members] })));
/** V9R-DEP1 — nóminas que un mediador SIN C005 conserva por PILOT_LEGACY (grupo → lectores del corte). Vacío si ninguna. */
function pilotRostersOfMediator(callerId) {
    try { return pilotRosters(decisionGate(), callerId); } catch { return new Map(); }
}
/**
 * V9 65E-A — ¿quien lista es un mediador (no administración) SIN C005 vigente? Para las listas generales (usuarios y
 * grupos), que no pueden fallar enteras: sin compromiso, o sin poder comprobarlo, la nómina se retiene.
 */
function mediatorWithoutCommitment(scope) {
    if (!scope || scope.global || !pedagogyRolesOf(scope.user).includes('mediador')) return false;
    try { return !decisionGate().effective('C005', scope.callerId); } catch { return true; }
}
/** CHP-CAT-01 B01 — ids del catálogo general vigente (mismo criterio que el motor de acceso). */
function universalCatalogIds() {
    const list = readJSON(DB_FILE);
    return Array.isArray(list) ? list.filter(isUniversalCatalogItem).map(item => String(item.id)) : [];
}
/**
 * V9 BIII F5-DP — lectura personal: la de una cuenta personal (compra B2C, sin institución) y la de las obras que un
 * lector de un colegio tiene SOLO por una compra propia. No es institucional: ni el rol administrador ni la autoridad
 * de máquina la consultan por las rutas de seguimiento individual. No existe un mecanismo de soporte individual con
 * finalidad y constancia; mientras no exista, ese acceso se niega. El titular conserva todo lo suyo.
 */
function personalReadingBoundary(users, userId) {
    const subject = (Array.isArray(users) ? users : []).find(u => u?.id === userId);
    if (isPersonalB2cAccount(subject)) return { account: true, personal: true, work: () => true };
    const bought = new Set();
    for (const rule of readJSON(ACCESS_DB) || []) {
        if (rule?.scope === 'user' && String(rule.scopeId) === String(userId) && rule.b2c && Array.isArray(rule.titleIds)) rule.titleIds.forEach(id => bought.add(String(id)));
        // CHP-CAT-01 B01: una suscripción concede el catálogo general, no solo su lista.
        if (rule?.scope === 'user' && String(rule.scopeId) === String(userId) && isGeneralCatalogGrant(rule)) universalCatalogIds().forEach(id => bought.add(id));
    }
    if (bought.size === 0) return { account: false, personal: false, work: () => false };
    const institutional = groupsContentScope((readJSON(GROUPS_DB) || []).filter(g => g && unionGroupMemberIds(g).includes(userId)).map(g => g.id));
    // `personal` (F5-DP2): la cuenta tiene alguna obra que es solo suya. Sin ninguna no hay nada que separar.
    return { account: false, personal: [...bought].some(id => !institutional.has(id)), work: (contentId) => bought.has(String(contentId)) && !institutional.has(contentId) };
}
// V9 BIII F5-DP2 — el mismo clasificador para los motores que calculan indicadores derivados a partir de eventos
// crudos (materializador, series, impacto, cohortes): la lectura personal no entra en ellos. Se resuelve en cada corrida.
setPersonalReadingResolver((userId) => personalReadingBoundary(readJSON(USERS_DB) || [], userId).work);
/**
 * V9 BIII F5-DP2 — predicado de obras para un indicador derivado de un lector que consulta OTRA persona por
 * administración (rol con sesión o autoridad de máquina): deja fuera lo que ese lector tiene solo por una compra propia.
 * null si no hay nada que separar. El titular no pasa por aquí; quien media ya tiene su ámbito de curso.
 */
function administrationContentPredicate(users, userId) {
    const boundary = personalReadingBoundary(users, String(userId));
    return boundary.personal ? (contentId) => !boundary.work(contentId) : null;
}
const PERSONAL_READING_WITHHELD = Object.freeze({ error: 'personal_reading_withheld' });
async function requireSubjectScope(req, res, scopeType, scopeId, { allowSelf = true, a2 = false } = {}) {
    if (await isAdminRequest(req)) {
        if (scopeType === 'user' && isPersonalB2cAccount((readJSON(USERS_DB) || []).find(u => u?.id === String(scopeId ?? '')))) {
            res.status(403).json({ error: 'scope_access_denied', scope_type: scopeType, scope_id: String(scopeId ?? '') });
            return false;
        }
        return true;
    }
    const sid = String(scopeId ?? '');
    const callerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
    const denied = (status, body) => { res.status(status).json(body); return false; };
    let d;
    try {
        d = evaluateScopeAccess(callerId, scopeType, sid);
    } catch (e) {
        log(`[AUTHZ] scope evaluation failed (${scopeType}): ${e.message}`, 'ERROR');
        return denied(503, { error: 'identity_unavailable' });
    }
    if (d.decision === 'allow') {
        if (d.via === 'self' && !allowSelf) {
            return denied(403, { error: 'scope_access_denied', scope_type: scopeType, scope_id: sid });
        }
        if (a2 && d.via === 'mediator_of_member_group') {
            let gate;
            // V9R-DEP1: `a2: true` solo lo usa el estado del lector, función anterior a V9 ⇒ admite la pareja de piloto.
            try { gate = a2Gate(undefined, undefined, { mediatorId: callerId, pilot: true }); } catch { return a2Unavailable(res); } // G-07: con su C005
            if (!gate.allows(sid)) return denied(403, { error: 'scope_access_denied', scope_type: scopeType, scope_id: sid });
        }
        return true;
    }
    if (d.decision === 'unavailable') return denied(503, { error: 'identity_unavailable', cause: d.cause });
    if (d.decision === 'unauthenticated') return denied(401, { error: 'identity_not_established' });
    return denied(403, { error: 'scope_access_denied', scope_type: scopeType, scope_id: sid });
}

/**
 * resolveListingScope — CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01, fase 2.
 *
 * Los LISTADOS (`/api/users`, `/api/groups`, `/api/schools`, config de colegio)
 * devolvían el padrón completo de todas las organizaciones a cualquier sesión.
 * Aquí se decide, en el servidor, cuánto de ese listado corresponde al llamante:
 *
 *   - autoridad de máquina (admin-secret file-only) → global;
 *   - administrador de plataforma (CIS `getPrincipal().platformAdmin`, la misma
 *     política que `platform_admin_full_institutional_read`) → global;
 *   - cualquier otra sesión → acotada a SU tenant: `organizationId` del registro
 *     de identidad (misma autoridad que Biblioteca, `institutionalContextIdOf`).
 *     Nada del cliente (query, header, ruta) amplía ese tenant.
 *
 * Fail-closed tipificado: identidad indisponible → 503, jamás un listado vacío
 * silencioso ni un 403 (CHP-ADR-01 §I-2). Principal desconocido → 401.
 *
 * @returns {Promise<null | {global:true} | {global:false, callerId:string, orgId:string|null, user:object|null}>}
 *          null = ya se respondió.
 */
async function resolveListingScope(req, res) {
    if (await isAdminRequest(req)) return { global: true };
    const callerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
    let principal;
    try {
        principal = getPrincipal(typeof callerId === 'string' ? callerId : '');
    } catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        log(`[AUTHZ] listing scope unavailable: ${e.causeTag}`, 'ERROR');
        res.status(503).json({ error: 'identity_unavailable', cause: e.causeTag });
        return null;
    }
    if (!principal) {
        res.status(401).json({ error: 'identity_not_established' });
        return null;
    }
    if (principal.platformAdmin) return { global: true };
    const user = readJSON(USERS_DB).find(u => u?.id === principal.id) || null;
    return { global: false, callerId: principal.id, orgId: institutionalContextIdOf(user), user };
}

/**
 * V9 F5-C3 — ¿quien llama tiene autoridad administrativa? Autoridad de máquina (admin-secret file-only) o
 * administrador de plataforma según el CIS (la misma política que `resolveListingScope`). El rol de mediador no lo es.
 * @throws {IdentityUnavailableError}
 */
async function isPlatformAdminCaller(req, callerId) {
    if (await isAdminRequest(req)) return true;
    return getPrincipal(typeof callerId === 'string' ? callerId : '')?.platformAdmin === true;
}
/**
 * V9 F5-C3 — métricas GLOBALES de la plataforma (backbone, embudos, insights, alertas persistidas): solo
 * administración. Antes bastaba el rol de mediador de cualquier institución. La identidad sale de la sesión
 * (`authenticatedUserIdOf`), no de una cabecera. Rechazo sin datos; identidad no verificable ⇒ 503.
 */
/**
 * V9 F5-C3T — devuelve además QUIÉN actúa, para atribuir las escrituras: el id de la sesión autenticada o, con
 * autoridad de máquina, la identidad técnica `admin-secret` (la misma de `publisherActorOf`). Nunca un `actorId`
 * del cuerpo ni una cabecera: la autoridad de máquina prevalece sobre cualquier `x-user-id` que la acompañe.
 * @returns {Promise<string|false>} actor, o false si ya respondió.
 */
const MACHINE_ACTOR = 'admin-secret';
/**
 * V9 F5-E4 — la autoridad administrativa de quien llama, sin responder: `admin-secret` (autoridad de máquina), el id de
 * la sesión firmada de un administrador de plataforma ACTIVO (CIS), o null. Es la comprobación que ya hacía
 * `requireGlobalMetricsAdmin`, extraída para que las métricas por colegio y curso usen exactamente la misma.
 * @returns {Promise<string|null>}  @throws {IdentityUnavailableError}
 */
async function administrativeActorOf(req) {
    if (await isAdminRequest(req)) return MACHINE_ACTOR;
    const ident = await authenticatedUserIdOf(req);
    // V9 F5-C3S: además, la cuenta debe seguir ACTIVA (un administrador desactivado no conserva autoridad).
    if (ident.ok && ident.userId && await isPlatformAdminCaller(req, ident.userId)
        && isUserActive((readJSON(USERS_DB) || []).find(u => u?.id === ident.userId))) return String(ident.userId);
    return null;
}
async function requireGlobalMetricsAdmin(req, res) {
    try {
        const actor = await administrativeActorOf(req);
        if (actor) return actor;
    } catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        log(`[AUTHZ] global metrics scope unavailable: ${e.causeTag}`, 'ERROR');
        res.status(503).json({ error: 'identity_unavailable' });
        return false;
    }
    res.status(403).json({ error: 'Acceso denegado' });
    return false;
}

/**
 * requireAdminRead — fase 2: superficies GET estrictamente administrativas u
 * operativas (métricas del proceso, consumo TTS, gobernanza de membresías).
 * Se monta DESPUÉS de `requireAdminAccess` (que ya exigió sesión o secreto) y
 * cierra el desvío de GET a "cualquier sesión": solo admin-secret o
 * administrador de plataforma. Resto → 403; identidad indisponible → 503.
 */
const requireAdminRead = async (req, res, next) => {
    let scope;
    try {
        scope = await resolveListingScope(req, res);
    } catch (e) {
        log(`[AUTHZ] admin read check failed: ${e.message}`, 'ERROR');
        return res.status(500).json({ error: 'Internal Server Error' });
    }
    if (!scope) return undefined;
    if (!scope.global) return res.status(403).json({ error: 'Requiere rol administrador' });
    return next();
};

/**
 * Nombres de configuración de colegio que el llamante NO administrador puede
 * leer. `school_configs.json` está indexado por nombre (igual que lo consulta
 * el access engine con `user.colegio`), así que el nombre de la URL solo se
 * acepta si concuerda con la identidad del servidor:
 *   - el nombre del colegio registrado cuyo id es el `organizationId` del usuario;
 *   - el `colegio` del registro del usuario, salvo que ese nombre pertenezca a
 *     un colegio registrado de OTRA organización.
 */
function ownSchoolConfigNames(scope, schools) {
    const names = new Set();
    const list = Array.isArray(schools) ? schools : [];
    const own = scope.orgId ? list.find(s => s?.id === scope.orgId) : null;
    if (typeof own?.name === 'string' && own.name) names.add(own.name);
    const colegio = scope.user?.colegio || scope.user?.school;
    if (typeof colegio === 'string' && colegio) {
        const rec = list.find(s => s?.name === colegio);
        if (!rec || (scope.orgId && rec.id === scope.orgId)) names.add(colegio);
    }
    return names;
}

/**
 * Surgical Auth Fix Phase 5:
 * Middleware to validate a regular reader session via userId.
 * Used for pedagogical AI endpoints (Leo).
 */
// V9R RC-1 — señal de cuenta eliminada. Una sesión firmada, vigente y no revocada cuyo titular ya no existe en el
// padrón solo puede presentarla quien inició sesión como ese titular: a ese cliente se le dice que la cuenta fue
// eliminada, para que retire del dispositivo los datos locales de esa cuenta (Lector Único). Cualquier otro rechazo
// conserva el cuerpo genérico de siempre.
const sessionDenialBody = (decision, error = 'No autorizado') =>
    (decision?.reason === 'unknown_subject' ? { error, code: 'account_removed' } : { error });

const requireUserAuth = async (req, res, next) => {
    // CHP-IDDB-M1-A: en modo compat/enforce la identidad se resuelve por sesión
    // firmada (con x-user-id legacy según modo). En 'off' (default) el camino de
    // abajo es byte-idéntico al histórico.
    if (sessionIssuanceEnabled()) {
        const d = await sessionAuth.authenticate(req);
        if (!d.ok) {
            try { authSessionFailure.labels(d.reason || 'unknown').inc(); } catch { /* noop */ }
            return res.status(d.status).json(sessionDenialBody(d));
        }
        const user = readJSON(USERS_DB).find(u => u.id === d.userId);
        if (!user || !isUserActive(user)) return res.status(401).json({ error: 'No autorizado' });
        req.user = user;
        req.auth = d.req_auth;
        return next();
    }

    const userId = reqUserId(req);
    if (!userId) {
        return res.status(401).json({ error: 'Auth requerida: x-user-id missing' });
    }

    const users = readJSON(USERS_DB);
    const user = users.find(u => u.id === userId);

    if (!user) {
        log(`Unauthorized User ID attempt: ${userId}`, 'WARN');
        return res.status(403).json({ error: 'Acceso denegado: Usuario no encontrado' });
    }

    // Auth Pro: sesión activa no es suficiente si la cuenta fue deshabilitada.
    if (!isUserActive(user)) {
        log(`Session rejected: userId=${userId} accountStatus=${user.accountStatus}`, 'ACCESS');
        return res.status(403).json({ error: 'Acceso denegado: cuenta inactiva' });
    }

    req.user = user;
    next();
};

// P2-ENTITLEMENT-EXPIRY-01: Leo, Experiencias y TTS exigen entitlement vigente a las identidades B2C.
// Resolución perezosa: resolveUserContentAccess se inicializa más abajo (accessService).
const b2cEntitlementGuard = createB2cEntitlementGuard({ resolve: (id) => resolveUserContentAccess(id), log });
const b2cEntitlementListGuard = createB2cEntitlementGuard({ resolve: (id) => resolveUserContentAccess(id), log, onExpired: 'empty' });

/**
 * Validates that the authenticated user (x-user-id header) matches the :userId URL param.
 * Applied to progress write endpoints that are NOT sendBeacon-based.
 */
const requireProgressOwner = async (req, res, next) => {
    const userIdFromParam = req.params.userId;
    // CHP-IDDB-M1-A: en compat/enforce la identidad autoritativa es la sesión;
    // debe coincidir con el :userId del path.
    if (sessionIssuanceEnabled()) {
        const d = await sessionAuth.authenticate(req);
        if (!d.ok) {
            try { authSessionFailure.labels(d.reason || 'unknown').inc(); } catch { /* noop */ }
            return res.status(d.status).json(sessionDenialBody(d));
        }
        if (String(d.userId) !== String(userIdFromParam)) {
            return res.status(401).json({ error: 'No autorizado: la sesión no corresponde al usuario' });
        }
        req.auth = d.req_auth;
        return next();
    }

    const userIdFromHeader = reqUserId(req);
    if (!userIdFromHeader || userIdFromHeader !== userIdFromParam) {
        log(`Progress auth rejected: header=${userIdFromHeader} param=${userIdFromParam}`, 'WARN');
        return res.status(401).json({ error: 'No autorizado: x-user-id requerido y debe coincidir con el usuario' });
    }
    // CHP-IDDB-M1-A (active gap): existencia NO basta — una cuenta deshabilitada
    // no debe poder escribir progreso. Antes solo se comprobaba la existencia.
    const users = readJSON(USERS_DB);
    const owner = users.find(u => u.id === userIdFromHeader);
    if (!owner) {
        return res.status(401).json({ error: 'No autorizado: usuario no válido' });
    }
    if (!isUserActive(owner)) {
        log(`Progress auth rejected: userId=${userIdFromHeader} accountStatus=${owner.accountStatus}`, 'ACCESS');
        return res.status(401).json({ error: 'No autorizado: cuenta inactiva' });
    }
    next();
};

/**
 * RBAC middleware for upload/content write endpoints.
 * Requires x-user-id header and verifies the user has role 'administrador'.
 * GET requests pass through (read-only ops don't require upload rights).
 */
const requireAdminRole = async (req, res, next) => {
    if (req.method === 'GET') return allowAuthenticatedGetOrReject(req, res, next);

    // CHP-IDDB-M1-A: en compat/enforce la identidad viene de la sesión firmada
    // (el navegador ya no envía x-user-id). En 'off' se conserva el header.
    let userId;
    if (sessionIssuanceEnabled()) {
        const d = await sessionAuth.authenticate(req);
        if (!d.ok) return res.status(d.status).json({ error: 'Auth requerida' });
        userId = d.userId;
    } else {
        userId = req.headers['x-user-id'];
    }
    if (!userId) {
        log(`[AUTH_MISSING] method=${req.method} path=${req.path} ip=${req.ip}`, 'WARN');
        return res.status(401).json({ error: 'Auth requerida: x-user-id missing' });
    }

    const users = readJSON(USERS_DB);
    const user = users.find(u => u.id === userId);

    if (!user) {
        log(`[AUTH_FORBIDDEN] userId=${userId} reason=user_not_found method=${req.method} path=${req.path}`, 'WARN');
        return res.status(403).json({ error: 'Acceso denegado: usuario no encontrado' });
    }

    if (!isUserActive(user)) {
        log(`[AUTH_FORBIDDEN] userId=${userId} reason=account_inactive method=${req.method} path=${req.path}`, 'ACCESS');
        return res.status(403).json({ error: 'Acceso denegado: cuenta inactiva' });
    }

    const roles = Array.isArray(user.roles) ? user.roles : (user.rol ? [user.rol] : []);
    if (!roles.includes('administrador')) {
        log(`[AUTH_FORBIDDEN] userId=${userId} roles=${roles.join(',')} reason=not_admin method=${req.method} path=${req.path}`, 'ACCESS');
        return res.status(403).json({ error: 'Acceso denegado: se requiere rol administrador' });
    }

    req.user = user;
    next();
};

app.use('/api/upload', requireAdminRole);
app.use('/api/content', requireAdminRole);

// --- CONFIGURATION ---
// Canonical paths come from ./config.js (env-overridable).
// UPLOAD_DIR is an alias for UPLOADS_ROOT — preserves all existing usages in this file.
const UPLOAD_DIR = UPLOADS_ROOT;
const TEMP_DIR = path.join(UPLOAD_DIR, 'temp');

if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
}

// --- DATABASE FILES ---
// USERS_DB and GROUPS_DB imported from ./config.js — do not redefine here
// (CHP-ID-01-FIX-01 H1: única resolución en config.js).
// CHP-IDDB-READ-RMW-SEAM-01: los stores de server.js resuelven bajo
// CHP_DATA_DIR (default: data/ del repo, byte-idéntico a la ruta histórica) y
// los stores de identidad/contenido admiten además override individual —
// mismo precedente que USERS_DB/GROUPS_DB en config.js. Producción no define
// ninguna de estas vars → rutas idénticas. Lo exige el harness de test que
// bootea el server real 100% hermético contra stores temporales, sin crear ni
// tocar data/ del repositorio (el boot auto-crea varios de estos archivos).
const DATA_DIR = process.env.CHP_DATA_DIR || path.resolve(__dirname, '../data');
const PROGRESS_DB = path.join(DATA_DIR, 'progress_db.json');
const DB_FILE = process.env.CONTENT_DB || path.join(DATA_DIR, 'content.json');
const SECTIONS_DB = path.join(DATA_DIR, 'sections.json'); // Added likely missing definition based on context
const SCHOOL_CONFIGS_DB = path.join(DATA_DIR, 'school_configs.json');
const LANDING_BANNER_DB = path.join(DATA_DIR, 'landing_banner.json'); // CHP-LANDING-BANNER-02: slides de /bienvenida (no se crea al arrancar)
const SCHOOLS_DB = process.env.SCHOOLS_DB || path.join(DATA_DIR, 'schools_db.json');
const ACCESS_DB = process.env.ACCESS_DB || path.join(DATA_DIR, 'access_db.json'); // FASE E6: Motor de Accesos por Scopes
const LEO_MEMORY_DB = path.join(DATA_DIR, 'leo_memory_db.json'); // LEO SESSION PERSISTENCE
const BUNDLES_DB = path.join(DATA_DIR, 'bundles_db.json');
const LIBRARY_DB = path.join(DATA_DIR, 'library_db.json');       // CHP-LIB-01: referencias/colecciones de Biblioteca (punteros, jamás copias)
const MOOK_DB = path.join(DATA_DIR, 'mook_db.json');             // CHP-MOOK-01: Experiencias (referencias a contenido canónico, jamás copias)       // Fase 7: Bundles comerciales
const SUBMISSIONS_DB = path.join(DATA_DIR, 'submissions_db.json'); // Exportación académica
const ANALYTICS_DB = path.join(DATA_DIR, 'analytics_db.json');    // Reading event analytics
const PLAYBACK_EVENTS_LOG = path.join(DATA_DIR, 'playback_events.log'); // Ritmo narrativo — append-only JSONL
const LEO_INTERACTIONS_DB = path.join(DATA_DIR, 'leo_interactions_db.json'); // Leo interaction log (metadata only)
const INTERVENTIONS_DB = path.join(DATA_DIR, 'interventions_db.json'); // Mediator interventions
const USER_AUDIT_DB = process.env.USER_AUDIT_DB
    || path.join(DATA_DIR, 'user_audit_log.json'); // Auditoría de mutaciones de usuarios

// In-memory idempotency locks for content save operations.
// Key: `${actorId}:${contentId}`, TTL: 2 s. Prevents duplicate saves from network retries.
// Scope: single-process. On multi-instance deployments replace with Redis SETNX.
// TTL is intentionally short: covers browser double-submit and slow-network retry bursts.
// A slow backend (>2 s) could let a second request through — acceptable for this single-VPS setup.
const saveContentLocks = new Map();

// ── Hash index — deduplicación O(1) en uploads ───────────────────────────────
// Alternativa a escanear el directorio en cada upload (que sería O(n) y CPU-intensivo
// con archivos grandes). El índice se construye al arrancar leyendo uploads existentes
// con streams (nunca carga el archivo completo en RAM), y se mantiene actualizado con
// cada upload/purge/delete durante la sesión.
//
// Límites conocidos:
//   - In-process: si hay múltiples instancias, el índice no se sincroniza entre ellas.
//     3D.3-R4: por eso un hit solo se devuelve si el archivo sigue existiendo
//     (resolveLiveDedupHit); una entrada vieja de la otra réplica se descarta.
//   - El índice no persiste entre reinicios del proceso, pero se reconstruye en <1 s
//     para catálogos típicos (<500 archivos).
//   - 3D.3-R4: la clave es dueño + sha256 (uploadDedupKey): nunca se reutiliza un
//     archivo de OTRO contenido (/uploads/<otro>/...) — ese alias permitía que el
//     DELETE de un contenido borrara archivos que otro seguía usando.

/** Calcula el SHA-256 de un archivo leyéndolo como stream — nunca bloquea el event loop. */
const computeFileHashStream = (filePath) => new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(filePath)
        .on('data', chunk => hash.update(chunk))
        .on('end',  () => resolve(hash.digest('hex')))
        .on('error', reject);
});

/** uploadDedupKey(dueño, sha256) → URL relativa (/uploads/...) */
const uploadHashIndex = new Map();

// CHP-CONTENT-CANONICAL-2026-01 3C.3A-R1 — /uploads/<id>/canonical/** son
// artefactos derivados con autoridad propia (canonicalBookStore): nunca son
// candidatos de deduplicación. Por componente de ruta (no substring): un
// directorio `canonical` bajo cualquier contenido; `my-canonical-book.txt` o
// un contenido con id `canonical` siguen indexándose.
const isCanonicalArtifactUploadPath = (relPath) =>
    relPath.split(/[\\/]/).slice(1, -1).includes('canonical');

/** Escanea recursivamente UPLOAD_DIR y construye el índice. Fire-and-forget en startup. */
async function buildHashIndex(dir, baseDir) {
    if (!fs.existsSync(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (isCanonicalArtifactUploadPath(path.relative(baseDir, path.join(fullPath, '_')))) continue;
            await buildHashIndex(fullPath, baseDir);
        } else if (entry.isFile()) {
            try {
                const hash = await computeFileHashStream(fullPath);
                const rel  = path.relative(baseDir, fullPath);
                uploadHashIndex.set(uploadDedupKey(uploadOwnerOfRel(rel), hash), `/uploads/${rel.split(path.sep).join('/')}`);
            } catch (_e) { /* skip unreadable files */ }
        }
    }
}

/**
 * 3D.3-R4 — URL del hit de dedup solo si el archivo sigue existiendo como archivo
 * regular dentro de UPLOAD_DIR. Si no (borrado por la otra réplica, purga, etc.)
 * la entrada se elimina del índice local y el upload sigue su camino normal.
 */
function resolveLiveDedupHit(key) {
    const url = uploadHashIndex.get(key);
    if (!url) return null;
    const abs = path.resolve(UPLOAD_DIR, url.slice('/uploads/'.length));
    const rel = path.relative(path.resolve(UPLOAD_DIR), abs);
    let live = false;
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        try { live = fs.statSync(abs).isFile(); } catch (_e) { live = false; }
    }
    if (live) return url;
    uploadHashIndex.delete(key);
    log(`[UPLOAD_DEDUP_STALE] url=${url} — entrada eliminada del índice local`, 'WARN');
    return null;
}

log(`[CONFIG] UPLOADS_ROOT : ${UPLOADS_ROOT}`);
log(`[CONFIG] USERS_DB     : ${USERS_DB}`);
log(`Groups DB: ${GROUPS_DB}`);
log(`Progress DB: ${PROGRESS_DB}`);

// HARDENING — USERS_DB must exist. Never create it silently in another path.
// If the file is missing, the server cannot operate safely. Fail fast with a clear message.
//
// CHP-ID-CANON-01A: el canónico es data-critical/usuarios_colegios_oro.json.
// NO existe fallback al padrón LEGACY_NON_CANONICAL (ver server/config.js): si
// el canónico falta, se aborta en vez de resolver identidad sobre otro padrón.
if (!fs.existsSync(USERS_DB)) {
    log(`FATAL: Users DB no encontrado en: ${USERS_DB}`, 'ERROR');
    log(`FATAL: El padrón canónico es data-critical/usuarios_colegios_oro.json.`, 'ERROR');
    log(`FATAL: En dev local, define USERS_DB (env o .env) apuntando a tu padrón de desarrollo.`, 'ERROR');
    log(`FATAL: El padrón legacy NO se usa como fallback automático.`, 'ERROR');
    process.exit(1);
}

// CHP-ID-CANON-01B — la regla canónica ya se aplicó en server/config.js, en
// import-time (assertCanonicalUsersDb): si USERS_DB no es la ruta canónica del
// modo vigente, el proceso aborta antes de llegar hasta aquí. El padrón legacy
// no es admisible en ningún modo, tampoco como seed de desarrollo.

// HARDENING — UPLOADS_ROOT must exist.
if (!fs.existsSync(UPLOADS_ROOT)) {
    log(`FATAL: Directorio de uploads no encontrado: ${UPLOADS_ROOT}`, 'ERROR');
    log(`FATAL: Verifique que UPLOADS_ROOT env var apunta al directorio correcto o créelo.`, 'ERROR');
    process.exit(1);
}

// Ensure secondary DB files exist (auto-create is safe for these — not user-critical data)
[GROUPS_DB, DB_FILE, SCHOOLS_DB, ACCESS_DB].forEach(file => {
    if (!fs.existsSync(path.dirname(file))) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    if (!fs.existsSync(file)) {
        fs.writeFileSync(file, JSON.stringify([], null, 2));
    }
});

// Progress DB — now SQLite via progressService.js.
// SQLite file initializes lazily on first access (getDb() inside progressService).
// Ensure the data directory exists so SQLite can create its file there.
if (!fs.existsSync(path.dirname(PROGRESS_DB))) {
    fs.mkdirSync(path.dirname(PROGRESS_DB), { recursive: true });
}

// Initialize Leo Memory DB
if (!fs.existsSync(LEO_MEMORY_DB)) {
    fs.writeFileSync(LEO_MEMORY_DB, JSON.stringify({ memoryMap: {} }, null, 2));
}

// Initialize Submissions DB (exportación académica)
if (!fs.existsSync(SUBMISSIONS_DB)) {
    fs.writeFileSync(SUBMISSIONS_DB, JSON.stringify([], null, 2));
}

// Initialize Analytics DB
if (!fs.existsSync(ANALYTICS_DB)) {
    fs.writeFileSync(ANALYTICS_DB, JSON.stringify([], null, 2));
}

// Initialize Playback Events Log (JSONL — append-only, una línea por evento)
if (!fs.existsSync(PLAYBACK_EVENTS_LOG)) {
    fs.writeFileSync(PLAYBACK_EVENTS_LOG, '');
}

// Initialize Leo Interactions DB
if (!fs.existsSync(LEO_INTERACTIONS_DB)) {
    fs.writeFileSync(LEO_INTERACTIONS_DB, JSON.stringify([], null, 2));
}

// Initialize User Audit Log
if (!fs.existsSync(USER_AUDIT_DB)) {
    fs.writeFileSync(USER_AUDIT_DB, JSON.stringify([], null, 2));
}

// --- HELPER WRAPPERS ---
// ── In-memory TTL cache for hot read-only JSON files ─────────────────────────
// DB_FILE and other JSON sources are read on every request but rarely change.
// Caching them eliminates the dominant disk I/O bottleneck under load.
// writeJSON always invalidates so writes are immediately consistent within the
// same process.
//
// MULTI-INSTANCE COHERENCE — UNCACHED_JSON_FILES
// ----------------------------------------------
// In multi-instance deployments (api_1 + api_2 behind nginx) each process
// keeps its own _jsonCache. writeJSON only invalidates the cache of the
// process that wrote — so a registration that hits api_1 leaves api_2
// serving a stale list until its TTL expires. For files where read-after-
// write coherence MUST hold across instances, list them here.
//
// USERS_DB belongs here because the admin invites/creates a user and expects
// GET /api/users to reflect the change immediately on any instance. A 60s
// TTL was tolerable on a single process but breaks the gestor de usuarios
// in production (api_1 + api_2). This Set is the single source of truth for
// "do not cache this file in-process"; both _getCachedJSON and _setCachedJSON
// consult it (defense in depth).
//
const UNCACHED_JSON_FILES = new Set([USERS_DB]);

// API-HARDEN-01 — STAT_VALIDATED_JSON_FILES (GROUPS_DB, ACCESS_DB)
// ----------------------------------------------------------------
// Con el TTL a secas, una revocación de acceso (reembolso B2C, regla vencida o
// retirada) o un cambio de pertenencia/mediación atendido por una réplica seguía
// sin efecto hasta 30 s en la otra (reproducido en G4-E2E-01). No cachearlos lo
// corrige, pero parsea ambos archivos en cada decisión de acceso (medido: −26 % de
// rendimiento). Estos archivos conservan la caché y la VALIDAN en cada lectura
// contra la huella del archivo en disco (un `stat`, sin leer ni parsear):
//
//   huella = dispositivo + inodo + tamaño + mtime(ns) + ctime(ns)
//
//   · writeJSON y los operadores reemplazan el archivo por rename ⇒ inodo nuevo.
//   · una edición en el sitio cambia mtime y ctime aunque el tamaño sea el mismo.
//   · restaurar el mtime anterior (cp -p, rsync -t, utimes) cambia el ctime, que
//     fija el núcleo y no se puede imponer.
//   · regla «racy» (como el índice de git): los sellos de tiempo tienen
//     granularidad; dos escrituras en el mismo instante podrían compartir huella.
//     Por eso una lectura SOLO se guarda en caché si el archivo lleva más de
//     _STAT_RACY_NS sin tocarse; hasta entonces cada lectura va al disco. Una
//     escritura posterior tendrá, necesariamente, un sello distinto.
//   · la huella se toma ANTES de leer: si el archivo cambia entre medias, lo
//     guardado queda con huella vieja y la lectura siguiente lo descarta.
//   · cualquier duda (stat falla, lectura servida por el seam SQLite, reloj
//     inconsistente) ⇒ no se cachea. Fallo cerrado hacia «leer del disco».
// El catálogo (content.json) y el resto de archivos conservan su TTL sin cambios.
// V9 65B: también el registro de intervenciones del tablero. Lo escribe la réplica que atiende al mediador y lo leen
// las dos (lista del curso, efectividad, impacto contextual): con el TTL a secas, una intervención recién registrada no
// existía hasta 30 s para la otra réplica. `writeJSON` lo reemplaza por rename, como los demás.
// V9 65E-B: también la telemetría heredada y el registro de interacciones de Leo. Los escribe la réplica que atiende
// al lector y los leen las dos para el tablero, el informe y el resumen de Aula Viva: con el TTL a secas, la otra
// réplica calculaba hasta 30 s con la copia anterior y fechaba el resultado (`computedAt`) como recién calculado.
// CHP-LIBRARY-CACHE-COHERENCE-01: también Biblioteca (referencias y colecciones). La escribe la réplica que atiende al
// lector (`mutateLibrary`: lock entre procesos, relectura del disco, rename) y la leen las dos: con el TTL a secas, un
// guardado o una retirada no existía hasta 30 s para la otra réplica (marcador y Mi biblioteca desfasados).
const STAT_VALIDATED_JSON_FILES = new Set([GROUPS_DB, ACCESS_DB, INTERVENTIONS_DB, ANALYTICS_DB, LEO_INTERACTIONS_DB, LIBRARY_DB]);
const _STAT_RACY_NS = 2_000_000_000n; // 2 s: por encima de la granularidad de cualquier sistema de archivos habitual
const _fileSignature = (file) => {
    try {
        const st = fs.statSync(file, { bigint: true });
        return { key: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`, newestNs: st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs };
    } catch { return null; }
};

const _jsonCache = new Map(); // file → { data, expiresAt, sig? }
const _JSON_TTL = {
    // Per-file TTL overrides. Empty by default — UNCACHED_JSON_FILES takes
    // precedence over any TTL set here, so files in that Set are never cached
    // regardless of this map.
};
const _JSON_TTL_DEFAULT = 30_000; // content.json and others — 30s

const _getCachedJSON = (file) => {
    if (UNCACHED_JSON_FILES.has(file)) return null;
    const entry = _jsonCache.get(file);
    if (!entry || Date.now() >= entry.expiresAt) return null;
    if (STAT_VALIDATED_JSON_FILES.has(file)) {
        const sig = _fileSignature(file);
        if (!sig || sig.key !== entry.sig) { _jsonCache.delete(file); return null; }
    }
    return entry.data;
};

// `sig` = huella tomada ANTES de leer el archivo (solo STAT_VALIDATED_JSON_FILES).
const _setCachedJSON = (file, data, sig) => {
    if (UNCACHED_JSON_FILES.has(file)) return;
    const ttl = _JSON_TTL[file] ?? _JSON_TTL_DEFAULT;
    if (STAT_VALIDATED_JSON_FILES.has(file)) {
        const quietNs = sig ? BigInt(Date.now()) * 1_000_000n - sig.newestNs : -1n;
        if (!sig || quietNs <= _STAT_RACY_NS) { _jsonCache.delete(file); return; }
        _jsonCache.set(file, { data, expiresAt: Date.now() + ttl, sig: sig.key });
        return;
    }
    _jsonCache.set(file, { data, expiresAt: Date.now() + ttl });
};
// ─────────────────────────────────────────────────────────────────────────────

const _readJSONOfficial = (file) => {
    const cached = _getCachedJSON(file);
    if (cached !== null) return cached;
    // API-HARDEN-01: huella del archivo ANTES de leerlo (ver STAT_VALIDATED_JSON_FILES).
    const sig = STAT_VALIDATED_JSON_FILES.has(file) ? _fileSignature(file) : undefined;
    // P4-A — cutover de lectura: SOLO si IDENTITY_READ=sqlite + dominio
    // habilitado + shadow ok. Cualquier duda → null → cae a JSON (abajo).
    // NUNCA lanza. Default (json) ⇒ overhead ~0 (un check de env).
    {
        const _sql = tryIdentitySqliteRead(file,
            { usersDb: USERS_DB, groupsDb: GROUPS_DB, accessDb: ACCESS_DB }, log);
        // Servido por SQLite: la huella del JSON no lo describe ⇒ los validados por huella no se cachean.
        if (_sql) { _setCachedJSON(file, _sql, STAT_VALIDATED_JSON_FILES.has(file) ? null : undefined); return _sql; }
        markJsonRead(file, { usersDb: USERS_DB, groupsDb: GROUPS_DB, accessDb: ACCESS_DB });
    }
    try {
        if (!fs.existsSync(file)) {
            return file === PROGRESS_DB ? { progressMap: {} } : [];
        }
        const data = fs.readFileSync(file, 'utf8');
        if (!data.trim()) {
            return file === PROGRESS_DB ? { progressMap: {} } : [];
        }
        const parsed = JSON.parse(data);
        _setCachedJSON(file, parsed, sig);
        return parsed;
    } catch (e) {
        log(`Error reading ${file}: ${e.message}`, 'ERROR');
        // Backup corrupted file
        if (fs.existsSync(file)) {
            const backupPath = `${file}.corrupt.${Date.now()}`;
            fs.copyFileSync(file, backupPath);
            log(`Corrupted DB backed up to ${backupPath}`, 'WARN');
        }
        return file === PROGRESS_DB ? { progressMap: {} } : [];
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// CHP-IDDB-02C-B — COMPARACIÓN SOMBRA (observador, jamás autoridad).
//
// `_readJSONOfficial` ya produjo el resultado OFICIAL: es el único que puede
// llegar a una respuesta HTTP, a una decisión de authn/authz o a una mutación.
// Aquí solo se OBSERVA esa lectura y, si el comparador está encendido, se
// calcula en paralelo la respuesta que daría el espejo SQLite para clasificar
// la diferencia. `observeIdentityShadowRead` devuelve void, no muta el array y
// no lanza; el `try` exterior es defensa en profundidad. Con el comparador
// apagado (default) el coste es una lectura de env.
// ─────────────────────────────────────────────────────────────────────────────
/**
 * CHP-IDDB-GAP2-01 — política por SUPERFICIE del dominio users.
 *
 * readUsersAdminHistorical(): superficie ADMIN/HISTÓRICA (listado admin y
 * exports). Bajo cutover de users sirve canónico (SQLite) ∪ compat sintética
 * atestada (etiquetada, sin credenciales); con flags json devuelve la lectura
 * oficial actual: no-op absoluto.
 *
 * readJSONMetricsLegacy(): superficies de MÉTRICAS LEGACY. SIEMPRE el JSON
 * físico — el universo/denominadores de las métricas existentes NO puede
 * cambiar como efecto colateral de un cutover de identidad
 * (METRICS_AUTHORITY=JSON_LEGACY; el cambio 647→247 pertenece a
 * CHP-STATS-SYNTHETIC-COHORT-EXCLUSION-01 / Fase 2, como decisión explícita).
 * Tolerante: ausencia/corrupción ⇒ [] (mismo contrato que readJSON para
 * métricas de arranque).
 */
const readUsersAdminHistorical = () => {
    const admin = tryIdentityUserAdminRead(
        { usersDb: USERS_DB, groupsDb: GROUPS_DB, accessDb: ACCESS_DB }, log);
    return admin ?? readJSON(USERS_DB);
};
/**
 * V9 65E-B — la telemetría heredada y el registro de interacciones de Leo son memorias RODANTES: al superar
 * `ROLLING_EVENT_CAP` entradas se descartan las más antiguas (por orden de llegada). Es un tope técnico, no una regla
 * de conservación, y quien calcula con ellas no lo decía: las cifras «históricas» del tablero se encogían en silencio.
 * `rollingCoverage` declara desde cuándo es completo lo que queda (la llegada de la entrada más antigua conservada)
 * cuando la memoria está llena. No amplía el tope ni conserva nada nuevo.
 */
const ROLLING_EVENT_CAP = 50_000;
const rollingCoverage = (list, arrivalOf) => {
    if (!Array.isArray(list) || list.length < ROLLING_EVENT_CAP) return { rolling: false, from: null };
    const t = arrivalOf(list[0]);
    return { rolling: true, from: Number.isFinite(t) ? t : null };
};
const readJSONMetricsLegacy = (file) => {
    try {
        if (!fs.existsSync(file)) return [];
        const raw = fs.readFileSync(file, 'utf8');
        return raw.trim() ? JSON.parse(raw) : [];
    } catch (e) {
        log(`[metrics-legacy] lectura física fallida ${file}: ${e.message}`, 'WARN');
        return [];
    }
};

const readJSON = (file) => {
    const _t0 = performance.now();
    const official = _readJSONOfficial(file);
    try {
        observeIdentityShadowRead(file, official,
            { usersDb: USERS_DB, groupsDb: GROUPS_DB, accessDb: ACCESS_DB, schoolsDb: SCHOOLS_DB },
            { surface: 'seam', jsonMs: performance.now() - _t0 });
    } catch { /* la observación JAMÁS puede afectar a la lectura oficial */ }
    return official;
};

// SEC-AUTH-ATOMIC-01 — temporal propio de cada escritura. Con un nombre fijo, dos
// escritores compartían inodo: el JSON corto quedaba sobre el largo y su cola
// sobrevivía en el archivo real. El temporal evita esa mezcla, no la pérdida de
// actualizaciones: eso lo impide el lock del store.
const uniqueTempPath = (file) => `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
const removeOwnTemp = (tempFile) => { try { fs.unlinkSync(tempFile); } catch { /* no llegó a crearse */ } };

const writeJSON = (file, data) => {
    try {
        // CHP-IDDB-READ-RMW-SEAM-01 — guard de regresión: jamás persistir en un
        // store de identidad un array servido por el seam SQLite (ver
        // assertWritableIdentityPayload). Con IDENTITY_READ=json es un no-op.
        assertWritableIdentityPayload(file, data,
            { usersDb: USERS_DB, groupsDb: GROUPS_DB, accessDb: ACCESS_DB });
        const tempFile = uniqueTempPath(file);
        try {
            fs.writeFileSync(tempFile, JSON.stringify(data, null, 2));
            fs.renameSync(tempFile, file); // Atomic move
        } catch (e) {
            removeOwnTemp(tempFile);
            throw e;
        }
        _jsonCache.delete(file); // invalidate cache immediately after write
        // V9 F7-C2R-U1 — un cambio de nómina o de asociación se anota en cuanto ocurre (diferido; jamás rompe el write).
        if (file === GROUPS_DB || file === ACCESS_DB || file === USERS_DB) { try { queueContextObservation(); } catch { /* aditivo */ } }
        // P3-E — shadow dual-write (gated; no-bloqueante; jamás lanza).
        try { makeIdentityWriteHook({ usersDb: USERS_DB, groupsDb: GROUPS_DB, accessDb: ACCESS_DB, schoolsDb: SCHOOLS_DB, log, writerId: 'server.writeJSON' })(file, data); } catch { /* shadow nunca rompe el write */ }
    } catch (e) {
        log(`Error writing ${file}: ${e.message}`, 'ERROR');
        throw e; // Relanza error para permitir rollback transaccional
    }
};

const writeJSONAsync = async (file, data) => {
    // CHP-IDDB-READ-RMW-SEAM-01 — mismo guard que writeJSON.
    assertWritableIdentityPayload(file, data,
        { usersDb: USERS_DB, groupsDb: GROUPS_DB, accessDb: ACCESS_DB });
    const tmp = uniqueTempPath(file);
    try {
        await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2));
        await fs.promises.rename(tmp, file);
    } catch (e) {
        removeOwnTemp(tmp);
        throw e;
    }
    _jsonCache.delete(file);
    if (file === GROUPS_DB || file === ACCESS_DB || file === USERS_DB) { try { queueContextObservation(); } catch { /* aditivo */ } }
    // P3-E — shadow dual-write (gated; no-bloqueante; jamás lanza).
    try { makeIdentityWriteHook({ usersDb: USERS_DB, groupsDb: GROUPS_DB, accessDb: ACCESS_DB, schoolsDb: SCHOOLS_DB, log, writerId: 'server.writeJSONAsync' })(file, data); } catch { /* shadow nunca rompe el write */ }
};

// ─────────────────────────────────────────────────────────────────────────────
// CHP-IDDB-READ-RMW-SEAM-01 — LECTURA BASE DE MUTACIÓN (canónico físico).
//
// Toda operación read-modify-write reescribe el store COMPLETO, así que su
// lectura base debe ser el JSON canónico FÍSICO:
//   - nunca el seam conmutable (IDENTITY_READ / IDENTITY_READ_DOMAINS);
//   - nunca la caché (podría contener un array servido desde SQLite);
//   - sin fallback de ningún tipo.
// Si SQLite sirviera la base (subconjunto canónico SIN credenciales, sin
// sintéticos, sin grupos legacy), la primera mutación truncaría el padrón
// (647→247) y destruiría las credenciales. FAIL-CLOSED: si el canónico falta,
// está vacío o no parsea, la mutación FALLA — no se continúa con un
// subconjunto ni se crea un store vacío.
// ─────────────────────────────────────────────────────────────────────────────
const readCanonicalStoreForMutation = (file) => {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        throw new Error(`CANONICAL_MUTATION_READ_FAILED: ${path.basename(file)}: ${e.code || e.message}`);
    }
    if (!raw.trim()) {
        throw new Error(`CANONICAL_MUTATION_READ_FAILED: ${path.basename(file)}: EMPTY_FILE`);
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(`CANONICAL_MUTATION_READ_FAILED: ${path.basename(file)}: PARSE_ERROR`);
    }
    if (!Array.isArray(parsed)) {
        throw new Error(`CANONICAL_MUTATION_READ_FAILED: ${path.basename(file)}: NOT_ARRAY`);
    }
    return parsed;
};

async function mutateUsers(fn) {
    return withUsersLock(USERS_DB, () => {
        _jsonCache.delete(USERS_DB);
        const users = readCanonicalStoreForMutation(USERS_DB);
        return fn(users);
    });
}

// ─── ROUND 4 TIER B: per-domain mutate helpers (cross-container atomic RMW) ─
async function mutateGroups(fn) {
    return withFileLock(GROUPS_DB, () => {
        _jsonCache.delete(GROUPS_DB);
        const data = readCanonicalStoreForMutation(GROUPS_DB);
        return fn(Array.isArray(data) ? data : []);
    }, 'groupsLock');
}
async function mutateSections(fn) {
    return withFileLock(SECTIONS_DB, () => {
        _jsonCache.delete(SECTIONS_DB);
        const data = readJSON(SECTIONS_DB);
        return fn(Array.isArray(data) ? data : []);
    }, 'sectionsLock');
}
async function mutateSchools(fn) {
    return withFileLock(SCHOOLS_DB, () => {
        _jsonCache.delete(SCHOOLS_DB);
        const data = readJSON(SCHOOLS_DB);
        return fn(Array.isArray(data) ? data : []);
    }, 'schoolsLock');
}
async function mutateSchoolConfigs(fn) {
    return withFileLock(SCHOOL_CONFIGS_DB, () => {
        _jsonCache.delete(SCHOOL_CONFIGS_DB);
        const data = readJSON(SCHOOL_CONFIGS_DB);
        return fn(Array.isArray(data) ? data : []);
    }, 'schoolConfigsLock');
}
async function mutateAccessRules(fn) {
    return withFileLock(ACCESS_DB, () => {
        _jsonCache.delete(ACCESS_DB);
        const data = readCanonicalStoreForMutation(ACCESS_DB);
        return fn(Array.isArray(data) ? data : []);
    }, 'accessLock');
}
// CHP-CAT-01 B04 — «Acceso total» (`availableContentIds: 'all'`) elegido al guardar un grupo queda como su regla de
// grupo en el Scope Engine (sin títulos: el motor la lee como el catálogo general mientras el grupo siga en «Acceso
// total» y vigente). Id determinista: guardar de nuevo no duplica; dejar «Acceso total» retira solo esta regla. No
// toca ninguna otra regla (V6, B2C, pilotos, la del modal de clubes).
async function syncGroupCatalogEnablementRule(group, { allowCreate = true } = {}) {
    if (!group?.id) return;
    const ruleId = `${GROUP_CATALOG_ENABLEMENT_RULE_PREFIX}${group.id}`;
    const wanted = group.availableContentIds === 'all';
    let changed = null;
    await mutateAccessRules((rules) => {
        const idx = rules.findIndex(r => r?.id === ruleId);
        if (wanted && allowCreate && idx === -1) {
            rules.push({ id: ruleId, scope: 'group', scopeId: group.id, titleIds: [], collectionIds: [], expiresAt: null });
            changed = 'created';
        } else if (!wanted && idx > -1) {
            rules.splice(idx, 1);
            changed = 'removed';
        }
        if (changed) writeJSON(ACCESS_DB, rules);
    });
    if (changed) log(`Access Rule ${changed}: ${ruleId} (scope=group, catálogo general por «Acceso total»)`, 'ACCESS_ENGINE');
}
// V8.1-CLOSE-09B — control de escrituras de Leo: solo para una cuenta que sigue en el padrón (la
// supresión exige la baja antes; una petición en curso no reintroduce a la persona). Lectura del
// archivo canónico con caché por mtime/tamaño, nunca la caché JSON de 30 s (otra réplica pudo borrar).
let _rosterIds = { key: null, ids: new Set() };
function isAccountInRoster(userId) {
    const st = fs.statSync(USERS_DB);
    const key = `${st.mtimeMs}:${st.size}:${st.ino}`;
    if (_rosterIds.key !== key) {
        const raw = JSON.parse(fs.readFileSync(USERS_DB, 'utf8'));
        _rosterIds = { key, ids: new Set((Array.isArray(raw) ? raw : []).map(u => u?.id).filter(Boolean)) };
    }
    return _rosterIds.ids.has(String(userId));
}
setLeoSubjectGuard(isAccountInRoster);
async function mutateLeoMemory(fn) {
    return withFileLock(LEO_MEMORY_DB, () => {
        _jsonCache.delete(LEO_MEMORY_DB);
        const raw = readJSON(LEO_MEMORY_DB);
        return fn(raw);
    }, 'leoMemoryLock');
}
async function mutateInterventions(fn) {
    return withFileLock(INTERVENTIONS_DB, () => {
        _jsonCache.delete(INTERVENTIONS_DB);
        const raw = readJSON(INTERVENTIONS_DB);
        const db = Array.isArray(raw?.interventions) ? raw : { interventions: [] };
        return fn(db);
    }, 'interventionsLock');
}
async function mutateUserAudit(fn) {
    return withFileLock(USER_AUDIT_DB, () => {
        _jsonCache.delete(USER_AUDIT_DB);
        const raw = readJSON(USER_AUDIT_DB);
        return fn(Array.isArray(raw) ? raw : []);
    }, 'userAuditLock');
}
async function mutateSubmissions(fn) {
    return withFileLock(SUBMISSIONS_DB, () => {
        _jsonCache.delete(SUBMISSIONS_DB);
        const raw = readJSON(SUBMISSIONS_DB);
        return fn(Array.isArray(raw) ? raw : []);
    }, 'submissionsLock');
}
async function mutateBundles(fn) {
    return withFileLock(BUNDLES_DB, () => {
        _jsonCache.delete(BUNDLES_DB);
        const raw = readJSON(BUNDLES_DB);
        return fn(Array.isArray(raw) ? raw : []);
    }, 'bundlesLock');
}
// ─── END ROUND 4 TIER B helpers ─────────────────────────────────────────

/**
 * Resuelve los IDs de contenido (libros) que pertenecen a un conjunto de colecciones.
 */
function resolveCollectionContentIds(collectionIds, readStore = readJSON) {
    if (!Array.isArray(collectionIds) || collectionIds.length === 0) return [];
    const contentList = readStore(DB_FILE);
    const colSet = new Set(collectionIds);
    return contentList
        .filter(c => c.parentId && colSet.has(c.parentId))
        .map(c => c.id);
}

// --- E6/E7: ACCESS ENGINE ---
// resolveUserContentAccess, canUserAccessContent, getAccessibleContentIds
// se inicializan en accessService (ver más abajo, tras normalizeUser/normalizeGroup).
// Solo se llaman en tiempo de petición, por lo que la inicialización diferida es segura.

app.post('/api/access', requireAuth, async (req, res) => {
    const payload = req.body;

    // --- ESTRICTA VALIDACIÓN DE PAYLOAD ---
    if (!['user', 'group', 'organization'].includes(payload.scope)) {
        return res.status(400).json({ error: "scope must be 'user', 'group', or 'organization'" });
    }
    if (typeof payload.scopeId !== 'string' || payload.scopeId.trim() === '') {
        return res.status(400).json({ error: "scopeId must be a non-empty string" });
    }

    let parsedExpiresAt = null;
    if (payload.expiresAt !== undefined && payload.expiresAt !== null) {
        parsedExpiresAt = Number(payload.expiresAt);
        if (!Number.isFinite(parsedExpiresAt)) {
            return res.status(400).json({ error: "expiresAt must be a valid number or null/undefined" });
        }
    }

    // F2-B: la clasificación comercial solo cambia por su endpoint auditado.
    try { commercialClass.assertNoCommercialFieldsInPayload(payload); }
    catch (e) { return res.status(e.status).json({ error: e.message, code: e.code }); }

    const newRule = {
        id: payload.id || `access-${Date.now()}`,
        scope: payload.scope,
        scopeId: payload.scopeId,
        titleIds: Array.isArray(payload.titleIds) ? payload.titleIds.filter(id => typeof id === 'string') : [],
        collectionIds: Array.isArray(payload.collectionIds) ? payload.collectionIds.filter(id => typeof id === 'string') : [],
        expiresAt: parsedExpiresAt
    };

    let savedRule = newRule;
    await mutateAccessRules((rules) => {
        const index = rules.findIndex(r => r.id === newRule.id);
        // F2-B: la regla se reconstruye desde el cuerpo; su clasificación
        // comercial (y su historial) se arrastra desde la guardada.
        savedRule = commercialClass.carryCommercialFields(newRule, index > -1 ? rules[index] : null);
        // F2-B gate: `b2c` (pedido, idempotencia, revocación) es del servidor:
        // se arrastra el guardado y nunca se toma del cuerpo. Sin él, la
        // revocación por reembolso de esa regla fallaba (idempotency_mismatch).
        if (index > -1 && rules[index].b2c) savedRule = { ...savedRule, b2c: rules[index].b2c };
        if (index > -1) rules[index] = savedRule;
        else rules.push(savedRule);
        writeJSON(ACCESS_DB, rules);
    });
    log(`Access Rule created/updated: ${newRule.id} (scope=${newRule.scope}, scopeId=${newRule.scopeId})`, 'ACCESS_ENGINE');

    res.json(savedRule);
});

app.get('/api/access/by-user/:userId', requireAuth, async (req, res) => {
    const { userId } = req.params;
    // CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01: el entitlement de una persona solo lo
    // ve ella misma, quien la media o la autoridad de administración.
    // V9 BIII F5-DP: qué acceso tiene una cuenta (reglas y suscripciones) es gestión, no seguimiento de lectura: la
    // administración lo conserva también para las cuentas personales, aunque ya no alcance su seguimiento individual.
    let managing = false;
    try { managing = await isPlatformAdminCaller(req, req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id']); }
    catch (e) { if (!(e instanceof IdentityUnavailableError)) throw e; return res.status(503).json({ error: 'identity_unavailable' }); }
    if (!managing && !(await requireSubjectScope(req, res, 'user', userId))) return;
    // V9 F5-C3: la propia cuenta y la administración ven su resolución completa. Quien llega por mediación consulta
    // solo la asignación operativa: nunca una cuenta B2C personal, y sin las reglas de compra (dato comercial:
    // su identificador deriva del pedido y sus títulos delatan lo comprado).
    const callerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
    let full;
    try { full = callerId === userId || await isPlatformAdminCaller(req, callerId); }
    catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        return res.status(503).json({ error: 'identity_unavailable' });
    }
    // V9 F7-C3: la propia cuenta, ya activa, con una suscripción comprada que quedó pendiente (su inicio no llegó a
    // escribirse al activar): se inicia ahora. Sin reglas pendientes no hace nada.
    if (callerId === userId) await startPendingB2cAccess(userId, 'own-access');
    if (full) return res.json(resolveUserContentAccess(userId));
    if (isPersonalB2cAccount((readJSON(USERS_DB) || []).find(u => u?.id === userId))) {
        return res.status(403).json({ error: 'scope_access_denied', scope_type: 'user', scope_id: String(userId) });
    }
    const withoutPurchases = (file) => (file === ACCESS_DB ? (readJSON(file) || []).filter(r => !r?.b2c) : readJSON(file));
    // CHP-CAT-01 B04: la consulta operativa de mediación conserva su forma de V9 (sin las marcas internas que B01
    // añadió a la resolución: `universal`, `excludedTitleIds`).
    const { titleIds, collectionIds, appliedRules, hasBroadAccess } = resolveUserContentAccess(userId, { readStore: withoutPurchases });
    res.json({ titleIds, collectionIds, appliedRules, hasBroadAccess });
});

// --- ROBUST UPLOAD HELPERS ---
// TXT-UTF8-GUARD-01: todo el archivo, UTF-8 estricto (sin conversión ni U+FFFD),
// sin bytes nulos y no vacío. Devuelve { ok } o { ok:false, code } (server/lib/textEncoding.js).
const isTextFileSafe = (filePath) => {
    try {
        return inspectTextFile(filePath);
    } catch (e) {
        log(`Error leyendo validación TXT: ${e.message}`, 'ERROR');
        return { ok: false, code: 'TXT_BINARY' };
    }
};

// 3C.2 — capa 3 de un .epub subido: tamaño acotado y el pipeline canónico
// completo (import + materialización de medios) en memoria, sin escribir nada.
// 3F.1: además rechaza EPUB con scripts (mismos criterios que el lector, que
// no los abre): un EPUB así no es publicable. Devuelve { ok, code }.
const validateEpubUpload = (filePath, actorId) => {
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size > MAX_EPUB_SOURCE_BYTES) {
            log(`[UPLOAD_EPUB_INVALID] actor=${actorId} reason=size bytes=${stat.size}`, 'SECURITY');
            return { ok: false, code: 'EPUB_TOO_LARGE' };
        }
        const epubBuffer = fs.readFileSync(filePath);
        buildCanonicalBookFromEpub({ contentId: 'epub-upload-check', epubBuffer });
        if (inspectEpubArchive(epubBuffer).scripts) {
            log(`[UPLOAD_EPUB_INVALID] actor=${actorId} reason=EPUB_SCRIPTED`, 'SECURITY');
            return { ok: false, code: 'EPUB_SCRIPTED' };
        }
        return { ok: true };
    } catch (e) {
        log(`[UPLOAD_EPUB_INVALID] actor=${actorId} reason=${e.code || e.message}`, 'SECURITY');
        return { ok: false, code: e.code || 'EPUB_INVALID' };
    }
};
const EPUB_SCRIPTED_MESSAGE = 'Este EPUB contiene scripts y no se puede publicar por seguridad.';

const safeUnlink = (filePath) => {
    if (filePath && fs.existsSync(filePath)) {
        try {
            fs.unlinkSync(filePath);
        } catch (e) { log(`Error unlink: ${e.message}`, 'WARN'); }
    }
};

const getExpectedCategoryFromExtension = (ext) => {
    const e = ext.toLowerCase();
    if (e === 'pdf') return 'pdf';
    if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(e)) return 'image';
    if (['mp3', 'wav'].includes(e)) return 'audio';
    if (['mp4', 'webm'].includes(e)) return 'video';
    if (e === 'txt') return 'text';
    return 'unknown';
};

const matchesExpectedCategory = (category, fileTypeInfo) => {
    if (!fileTypeInfo) return false;
    const { mime } = fileTypeInfo;
    
    switch (category) {
        case 'pdf': return mime === 'application/pdf';
        case 'image': return mime.startsWith('image/');
        case 'audio': return mime.startsWith('audio/');
        case 'video': return mime.startsWith('video/');
        default: return false; // Text expects fileTypeInfo to be undefined typically
    }
};

const rollbackMetadataFiles = (newContent) => {
    const urlFields = [
        'portada_url',
        'url_recurso',
        'texto_plano_url',
        'texto_ingles_url',
        'texto_portugues_url',
        'epub_url',
        'ilustraciones_url',
    ];
    
    // Base absolutizada y segura del entorno físico
    const baseDir = path.resolve(UPLOAD_DIR);

    const tryUnlink = (url) => {
        if (typeof url === 'string' && url.startsWith('/uploads/')) {
            const rawName = url.replace(/^\/uploads\//, '');
            const resolvedPath = path.resolve(baseDir, rawName);
            const relativePath = path.relative(baseDir, resolvedPath);
            
            // Verificación canónica para evitar directorios hermanos o absolutos
            if (relativePath && !relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
                safeUnlink(resolvedPath);
            }
        }
    };

    urlFields.forEach(field => {
        const value = newContent[field];
        if (!value) return;

        if (Array.isArray(value)) {
            value.forEach(tryUnlink);
        } else {
            tryUnlink(value);
        }
    });
};

// --- FASE E3: Árbitro Temporal Mínimo ---
// Endpoint intencionalmente sin autenticación: devuelve únicamente el timestamp del servidor.
// No expone datos sensibles. Es el árbitro real de tiempo para evaluar vigencias temporales
// sin depender del reloj local del cliente.
app.get('/api/server-time', (_req, res) => {
    res.json({ now: Date.now() });
});

// Endpoint público de configuración runtime para el frontend.
// Solo expone valores no sensibles y mantiene fallback seguro si no hay env.
app.get('/api/runtime-config', (_req, res) => {
    const mediaBaseUrl = (process.env.MEDIA_BASE_URL || '').trim().replace(/\/+$/, '');
    // F3-A3: el cliente solo instrumenta `econ_tick` si la ingesta está
    // encendida; con ECONOMIC_INGEST_MODE ausente ⇒ 'off' ⇒ sin emisión.
    res.json({ mediaBaseUrl, economicIngest: econEvents.econIngestMode() });
});

// --- ROUTES ---

// Sprint 022 Fase 2B.4 — health endpoint enriquecido.
// Defaults (service/instance/version/commit) se resuelven UNA VEZ al
// startup; uptime y timestamp se computan por request. Sin auth, sin
// locks, sin tocar data — seguro para polling externo y healthcheck del
// edge. Backwards-compatible: `body.status === 'ok'` sigue siendo el
// contrato de cualquier monitor previo.
const _healthDefaults = getHealthDefaults();
app.get('/api/health', (_req, res) => res.json(buildHealthPayload(_healthDefaults)));

// ── P2 observabilidad — rutas ADITIVAS (liveness /api/health intacto) ──────
// /api/health/ready : readiness multi-capa (503 degraded ≠ liveness).
// /metrics          : Prometheus (404 si METRICS_ENABLED off; NO exponer
//                     vía nginx edge — Prometheus scrapea el api en la red
//                     interna docker). Sin auth para permitir scrape interno.
// /api/rum          : ingest acotado del runtime inmersivo (204 si off).
app.get('/api/health/ready', readinessHandler);
// P5 — health analítico (events.db + shadow consistency + throughput).
app.get('/api/health/analytics', analyticsHealthHandler);
app.get('/metrics', metricsHandler);
registerRumRoute(app);

// ── PASO 5 Aula Viva — operational router + scheduler ─────────────────────
// Aditivo, sin tocar handlers existentes. El router lleva su propia auth
// (inyectada). El scheduler queda OFF salvo AULA_VIVA_SCHEDULER_ENABLED=1.
try {
    const { createOperationalRouter } = await import('./aulaViva/operationalRouter.mjs');
    app.use('/api/aula-viva', createOperationalRouter({ requireUserAuth, contextAccess: { reader: (c, r, o) => aulaVivaContextReader(c, r, o), overview: (c) => aulaVivaContextOverview(c), group: (c, g, o) => aulaVivaContextGroup(c, g, o), administration: (r, o) => aulaVivaAdministrationReader(r, o) } }));
    log('[PASO5] /api/aula-viva router mounted', 'INFO');
} catch (e) {
    log(`[PASO5] aula-viva router mount failed: ${e.message}`, 'WARN');
}
// PASO 7 — institutional router (paralelo a operational; paths bajo
// /institutional/* no solapan con PASO 5).
try {
    const { createInstitutionalRouter } = await import('./aulaViva/institutionalRouter.mjs');
    app.use('/api/aula-viva', createInstitutionalRouter({ requireUserAuth, contextAccess: { reader: (c, r, o) => aulaVivaContextReader(c, r, o), overview: (c) => aulaVivaContextOverview(c), group: (c, g, o) => aulaVivaContextGroup(c, g, o), readers: (c, o) => aulaVivaContextReaders(c, o), administration: (r, o) => aulaVivaAdministrationReader(r, o),
        dashboardInterventions: (readerId, mediatorIds) => dashboardInterventionsOf(readerId, mediatorIds) } }));
    log('[PASO7] /api/aula-viva/institutional/* router mounted', 'INFO');
} catch (e) {
    log(`[PASO7] institutional router mount failed: ${e.message}`, 'WARN');
}
// CHP-API-METRICS-01A — API v2 de métricas sobre el motor canónico.
// Rutas NUEVAS bajo /api/v2/metrics/*: no tocan ninguna ruta legacy. El
// feature flag METRICS_ENGINE (default 'legacy') gobierna si el motor nuevo
// llega a responder por las rutas antiguas; estas v2 son siempre aditivas.
try {
    const { createMetricsRouterV2 } = await import('./metrics/metricsRouterV2.mjs');
    const { createMetricsProvider }  = await import('./metrics/metricsProvider.mjs');
    app.use('/api', createMetricsRouterV2({
        requireUserAuth,
        provider: createMetricsProvider(),
        now: () => Date.now(),
        log,
        express,
    }));
    log('[METRICS-V2] /api/v2/metrics/* router mounted', 'INFO');
} catch (e) {
    log(`[METRICS-V2] router mount failed: ${e.message}`, 'WARN');
}

// Scheduler init diferido al ready event para no bloquear boot.
if (process.env.AULA_VIVA_SCHEDULER_ENABLED === '1') {
    setImmediate(async () => {
        try {
            const sched = await import('./aulaViva/scheduler.mjs');
            const r = await sched.start({ log: (m) => log(m, 'INFO') });
            log(`[PASO5] scheduler.start → ${JSON.stringify(r)}`, 'INFO');
        } catch (e) {
            log(`[PASO5] scheduler.start failed: ${e.message}`, 'ERROR');
        }
    });
}

// --- SYSTEM METRICS (Phase 1 observability) ---
app.get('/api/system/metrics', requireAdminAccess, requireAdminRead, (req, res) => {
    const mem = process.memoryUsage();
    const elu = performance.eventLoopUtilization();
    res.json({
        pid: process.pid,
        uptime: Math.floor(process.uptime()),
        memory: {
            rss_mb: (mem.rss / 1048576).toFixed(1),
            heap_used_mb: (mem.heapUsed / 1048576).toFixed(1),
            heap_total_mb: (mem.heapTotal / 1048576).toFixed(1),
        },
        eventLoop: {
            utilization: elu.utilization.toFixed(4),
        },
        tts: {
            active: _ttsSemaphore.activeCount,
            queued: _ttsSemaphore.queueDepth,
        },
        jsonCache: {
            entries: _jsonCache.size,
        },
    });
});

// ---------------------------------------------------------------------------
// TELEMETRÍA OPERACIONAL DEL REQUEST CONTEXT — CHP-STATS-LEGACY-PERF-OBS-01A-R2
//
// Ruta puramente operacional: la consume un canary de rendimiento para verificar
// el ciclo de vida de MetricsRequestContext (creados = liberados, activos a
// cero). NO la usa el frontend y no debe añadirse a ninguna navegación ni SDK.
//
// Autorización: EXCLUSIVAMENTE el ADMIN_SECRET file-only.
//
// Deliberadamente NO usa `requireAdminAccess`: ese middleware desvía todos los
// GET a `allowAuthenticatedGetOrReject`, que autoriza a cualquier principal
// autenticado —incluido un lector—. Sería exponer telemetría del proceso a
// cuentas de estudiante. El endurecimiento de esos GET es deuda aparte
// (CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01) y esta unidad no lo toca.
//
// Solo lectura: no abre stores, no crea contexto y no altera contadores.
// ---------------------------------------------------------------------------
const requireOperationalAdminSecret = createOperationalAdminSecretGuard({ log });

app.get('/api/admin/system/metrics/request-context', requireOperationalAdminSecret, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(200).json({
        ok: true,
        metricsRequestContext: getMetricsRequestContextTelemetrySnapshot(),
    });
});

// ---------------------------------------------------------------------------
// TELEMETRÍA DEL COMPARADOR SOMBRA — CHP-IDDB-02C-B
//
// Agregados por dominio/superficie de la comparación JSON↔SQLite. Misma
// autorización secret-only y las mismas razones que la ruta de arriba (un
// `requireAdminAccess` dejaría leer esto a cualquier sesión, incluida la de un
// lector). Solo lectura: no abre stores, no dispara comparaciones y no reinicia
// contadores. Sin PII: las referencias van hasheadas por el propio comparador.
// ---------------------------------------------------------------------------
app.get('/api/admin/system/identity/shadow-compare', requireOperationalAdminSecret, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(200).json({
        ok: true,
        instance: runtimeInstanceId(),
        identityShadowCompare: getShadowCompareSnapshot(),
    });
});

// --- CHIBALETE LU — DISTRIBUCIÓN CONTROLADA ---
// Endpoint público: la app LU lo consulta para saber si debe actualizar.
// La configuración vive en data/lu_config.json — editar ahí para nuevas versiones.
const LU_CONFIG_DB = path.resolve(__dirname, '../data/lu_config.json');
const LU_CONFIG_DEFAULTS = {
    version: '0.1.0',
    apkUrl: 'https://chibaleteplus.chibaleteeditores.com/downloads/chibalete-lu.apk',
    forceUpdate: false,
    notes: 'Chibalete LU',
    minSupportedVersion: '0.1.0'
};
// V9R RC-1 — supresión remota en Lector Único. El dispositivo conserva, bajo su cuenta, la lectura aún no entregada
// de cuentas que cerraron sesión. Con la sesión de la cuenta activa pregunta cuáles de ESAS cuentas ya no existen y
// borra lo suyo. La respuesta solo dice qué identificadores de los enviados no están en el padrón; ante cualquier
// duda (padrón ilegible) no afirma nada: nunca se borra por un error.
const luRemovedAccountsLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: IS_PROD ? 30 : 1000, standardHeaders: true, legacyHeaders: false, message: { error: 'Demasiadas consultas.' } });
app.post('/api/lu/accounts/removed', luRemovedAccountsLimiter, requireUserAuth, (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 25 || ids.some((i) => typeof i !== 'string' || i.length === 0 || i.length > 120)) {
        return res.status(400).json({ error: 'ids inválidos' });
    }
    let users;
    try { users = readCanonicalStoreForMutation(USERS_DB); } catch { users = null; }
    if (!Array.isArray(users) || users.length === 0) return res.status(503).json({ error: 'padrón no disponible' });
    const present = new Set(users.map((u) => u?.id));
    res.json({ removed: [...new Set(ids)].filter((i) => !present.has(i)) });
});

app.get('/api/lu/version', (req, res) => {
    try {
        let config = {};
        if (fs.existsSync(LU_CONFIG_DB)) {
            const raw = fs.readFileSync(LU_CONFIG_DB, 'utf8');
            config = JSON.parse(raw);
        }
        // Merge defensivo por campo: valida tipo antes de usar el valor del JSON.
        // Evita que null, "yes", u otros tipos incorrectos lleguen a la app LU.
        const payload = {
            version:              typeof config.version === 'string'              ? config.version              : LU_CONFIG_DEFAULTS.version,
            apkUrl:               typeof config.apkUrl === 'string'               ? config.apkUrl               : LU_CONFIG_DEFAULTS.apkUrl,
            forceUpdate:          typeof config.forceUpdate === 'boolean'         ? config.forceUpdate          : LU_CONFIG_DEFAULTS.forceUpdate,
            notes:                typeof config.notes === 'string'                ? config.notes                : LU_CONFIG_DEFAULTS.notes,
            minSupportedVersion:  typeof config.minSupportedVersion === 'string'  ? config.minSupportedVersion  : LU_CONFIG_DEFAULTS.minSupportedVersion,
        };
        res.json(payload);
    } catch (e) {
        log(`[LU] Error leyendo lu_config.json: ${e.message}. Respondiendo con defaults.`, 'WARN');
        res.json(LU_CONFIG_DEFAULTS);
    }
});

// --- BUNDLE ROUTES (Fase 7) ---
// Nombre interno: "bundles". Nombre visible en UI: "Experiencias".
app.get('/api/bundles', (req, res) => {
    try {
        res.json(readJSON(BUNDLES_DB));
    } catch (error) {
        res.status(500).json({ error: 'Failed to read bundles' });
    }
});

app.post('/api/bundles', requireAuth, async (req, res) => {
    const payload = req.body;
    if (!payload.name || !payload.name.trim()) {
        return res.status(400).json({ error: 'El nombre de la experiencia es obligatorio' });
    }
    const newBundle = {
        id: `bundle-${Date.now()}`,
        name: payload.name.trim(),
        shortDescription: payload.shortDescription || '',
        description: payload.shortDescription || payload.description || '',
        summary: payload.summary || '',
        includes: Array.isArray(payload.includes) ? payload.includes : [],
        contentIds: Array.isArray(payload.contentIds) ? payload.contentIds : [],
        tags: Array.isArray(payload.tags) ? payload.tags : []
    };
    await mutateBundles((bundles) => {
        bundles.push(newBundle);
        writeJSON(BUNDLES_DB, bundles);
    });
    log(`[BUNDLE] Created: ${newBundle.id} "${newBundle.name}"`);
    res.status(201).json(newBundle);
});

app.put('/api/bundles/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const payload = req.body;
    let updated = null;
    const conflict = await mutateBundles((bundles) => {
        const idx = bundles.findIndex(b => b.id === id);
        if (idx === -1) return { conflict: 'not_found' };
        bundles[idx] = { ...bundles[idx], ...payload, id }; // id inmutable
        updated = bundles[idx];
        writeJSON(BUNDLES_DB, bundles);
        return null;
    });
    if (conflict) return res.status(404).json({ error: 'Experiencia no encontrada' });
    log(`[BUNDLE] Updated: ${id}`);
    res.json(updated);
});

app.delete('/api/bundles/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const conflict = await mutateBundles((bundles) => {
        const filtered = bundles.filter(b => b.id !== id);
        if (filtered.length === bundles.length) return { conflict: 'not_found' };
        writeJSON(BUNDLES_DB, filtered);
        return null;
    });
    if (conflict) return res.status(404).json({ error: 'Experiencia no encontrada' });
    log(`[BUNDLE] Deleted: ${id}`);
    res.json({ ok: true });
});

// --- CHP-LIB-01: BIBLIOTECA (capa EDITORIAL) -------------------------------
// Contrato: docs/adr/CHP_ADR_BIBLIOTECA.md. Biblioteca = referencia +
// organización + contexto; NUNCA autorización (el preflight
// /api/content/:id/access sigue siendo la única autoridad de acceso) y NUNCA
// copia de Book (library_db solo guarda punteros bookId al catálogo canónico).
// Escrituras INSTITUTIONAL/PERSONAL: implementadas en 11B-2 más abajo, con la
// dependencia M1-A resuelta POR RUTA (guard de sesión firmada) y la
// autorización institucional delegada al CIS. Siguen sin desplegarse.

async function mutateLibrary(fn) {
    return withFileLock(LIBRARY_DB, () => {
        _jsonCache.delete(LIBRARY_DB);
        const doc = libraryStore.normalizeLibrary(readJSON(LIBRARY_DB));
        const result = fn(doc);
        if (!result || !result.conflict) writeJSON(LIBRARY_DB, doc);
        return result;
    }, 'libraryLock');
}

/**
 * Frescura HTTP de las TRES vistas de Biblioteca — CHP-V6-LIBRARY-INSTITUTIONAL-01
 * Etapa 11D.
 *
 * Las vistas emitían solo `ETag` + `Vary`, sin ninguna directiva de caché. Sin
 * `Cache-Control` el navegador aplica frescura HEURÍSTICA y puede reutilizar la
 * representación anterior: tras guardar o quitar una referencia, una carga de
 * documento inmediatamente posterior mostraba el estado PREVIO aunque el
 * servidor ya devolviera el nuevo (observado en producción en 11C, en las capas
 * PERSONAL e INSTITUTIONAL).
 *
 * `no-store` y no `no-cache`: estas vistas son la proyección de la curaduría de
 * UNA persona o UNA institución, ya intersectada con su entitlement. No deben
 * quedar almacenadas en disco por un intermediario ni sobrevivir al cierre de
 * sesión en un equipo compartido —un aula—, y además resuelve la frescura sin
 * depender de que el ETag se revalide.
 *
 * Alcance deliberadamente mínimo: las tres vistas de Biblioteca y, desde
 * CHP-V6-LIBRARY-VISIBILITY-01, `/api/content/my-catalog` (la autoridad de la
 * pestaña Libros: depende de identidad y de reglas que cambian). Desde CP-3,
 * también `/api/content`: su respuesta depende del lector (localizadores solo
 * para lo autorizado). Ni el edge ni el CDN se tocan.
 * No cambia cuerpo, autorización ni contrato: solo añade una cabecera.
 */
function libraryViewNoStore(req, res, next) {
    res.set('Cache-Control', 'no-store');
    next();
}

// Lectura pública de la capa editorial (misma política que GET /api/content:
// metadata de catálogo; abrir contenido sigue gateado por el preflight).
app.get('/api/library/editorial', libraryViewNoStore, (req, res) => {
    try {
        const doc = libraryStore.normalizeLibrary(readJSON(LIBRARY_DB));
        res.json(libraryStore.computeEditorialView(doc, readJSON(DB_FILE)));
    } catch (e) {
        log(`[LIBRARY] editorial view error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'No se pudo leer la biblioteca' });
    }
});

// Administración editorial — mecanismo administrativo canónico existente.
app.post('/api/library/editorial/collections', requireAdminAccess, async (req, res) => {
    try {
        let created;
        await mutateLibrary((doc) => { created = libraryStore.addCollection(doc, { layer: 'EDITORIAL', name: req.body?.name, description: req.body?.description }); });
        log(`[LIBRARY] collection created: ${created.id}`);
        res.status(201).json(created);
    } catch (e) {
        res.status(e.code === 'INVALID_NAME' ? 400 : 500).json({ error: e.message });
    }
});

app.put('/api/library/editorial/collections/:id', requireAdminAccess, async (req, res) => {
    let updated;
    await mutateLibrary((doc) => {
        updated = libraryStore.updateCollection(doc, req.params.id, req.body ?? {});
        if (!updated) return { conflict: 'not_found' };
    });
    if (!updated) return res.status(404).json({ error: 'Colección no encontrada' });
    log(`[LIBRARY] collection updated: ${updated.id}`);
    res.json(updated);
});

app.post('/api/library/editorial/references', requireAdminAccess, async (req, res) => {
    try {
        const contentList = readJSON(DB_FILE);
        let out;
        await mutateLibrary((doc) => {
            out = libraryStore.addReference(
                doc,
                { bookId: req.body?.bookId, layer: 'EDITORIAL', collectionId: req.body?.collectionId ?? null, position: req.body?.position },
                (id) => contentList.some(c => c.id === id)
            );
        });
        log(`[LIBRARY] reference ${out.created ? 'created' : 'idempotent'}: ${out.reference.id} -> ${out.reference.bookId}`);
        res.status(out.created ? 201 : 200).json(out);
    } catch (e) {
        const status = e.code === 'BOOK_NOT_FOUND' || e.code === 'COLLECTION_NOT_FOUND' ? 404
            : e.code === 'INVALID_BOOK_ID' || e.code === 'INVALID_LAYER' ? 400 : 500;
        res.status(status).json({ error: e.message });
    }
});

app.put('/api/library/editorial/references/:id', requireAdminAccess, async (req, res) => {
    let ref;
    await mutateLibrary((doc) => {
        ref = libraryStore.reorderReference(doc, req.params.id, req.body?.position);
        if (!ref) return { conflict: 'not_found' };
    });
    if (!ref) return res.status(404).json({ error: 'Referencia no encontrada' });
    res.json(ref);
});

app.delete('/api/library/editorial/references/:id', requireAdminAccess, async (req, res) => {
    const conflict = await mutateLibrary((doc) => {
        if (!libraryStore.removeReference(doc, req.params.id)) return { conflict: 'not_found' };
    });
    if (conflict) return res.status(404).json({ error: 'Referencia no encontrada' });
    log(`[LIBRARY] reference removed: ${req.params.id}`);
    res.json({ ok: true });
});
// --- END CHP-LIB-01 --------------------------------------------------------

// --- CHP-EDITORIAL-ROYALTIES-2026-01 F1-A: titulares (solo administración) ---
// Lectura y escritura exclusivamente administrativas: los datos del titular
// nunca llegan a lectores. Desactivar = PUT {status:'inactive'}; borrar solo
// si ningún contenido lo referencia.
// F1-B (EDITORIALES-03): requireAdminRole (/api/content) deja la identidad de
// la sesión en req.user, no en req.auth; sin este paso el actor caía en 'admin-secret'.
const publisherActorOf = (req) => req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'] ?? 'admin-secret';
// V9 BIII F5-D — quién hizo un cambio administrativo (altas, bajas, traslados, designaciones). Con sesiones, el navegador
// no envía `x-user-id`: antes el registro quedaba con `actor: null`, y quien la enviara podía atribuirse a otra cuenta.
// Estas rutas ya exigieron administración: sin identidad de sesión, quien actúa es la autoridad de máquina. La cabecera
// solo se conserva en el modo heredado sin sesiones, donde ES la identidad.
const adminActorOf = (req) => req.auth?.userId ?? req.user?.id ?? (sessionIssuanceEnabled() ? 'admin-secret' : (req.headers['x-user-id'] || 'admin-secret'));
const sendPublisherError = (res, e, op) => {
    if (e instanceof publishersStore.PublisherError) return res.status(e.status).json({ error: e.message, code: e.code });
    log(`[PUBLISHERS] ${op} failed: ${e.message}`, 'ERROR');
    return res.status(503).json({ error: 'Registro de titulares no disponible', code: 'publishers_unavailable' });
};
const publisherNoStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };

app.get('/api/admin/publishers', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try {
        const list = publishersStore.listPublishers();
        // F1-B: ?withCounts=1 añade libros y contenidos asociados (sin él, la respuesta de F1-A).
        if (req.query.withCounts !== '1') return res.json(list);
        const { byPublisher } = publisherAssignment.publisherCompliance(readJSON(DB_FILE), list);
        res.json(list.map((p) => ({ ...p, bookCount: byPublisher[p.id]?.books ?? 0, contentCount: byPublisher[p.id]?.contents ?? 0 })));
    } catch (e) { sendPublisherError(res, e, 'list'); }
});

app.get('/api/admin/publishers/:id', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try {
        const pub = publishersStore.getPublisher(req.params.id);
        if (!pub) return res.status(404).json({ error: 'Titular no encontrado', code: 'not_found' });
        res.json(pub);
    } catch (e) { sendPublisherError(res, e, 'get'); }
});

app.post('/api/admin/publishers', requireAdminAccess, (req, res) => {
    try {
        const pub = publishersStore.createPublisher(req.body);
        writeAuditLog({ action: 'publisher_create', actor: publisherActorOf(req), details: { publisherId: pub.id, kind: pub.kind } });
        log(`[PUBLISHERS] created: ${pub.id}`);
        res.status(201).json(pub);
    } catch (e) { sendPublisherError(res, e, 'create'); }
});

app.put('/api/admin/publishers/:id', requireAdminAccess, (req, res) => {
    try {
        const pub = publishersStore.updatePublisher(req.params.id, req.body);
        writeAuditLog({ action: 'publisher_update', actor: publisherActorOf(req), details: { publisherId: pub.id, fields: Object.keys(req.body || {}).sort() } });
        log(`[PUBLISHERS] updated: ${pub.id}`);
        res.json(pub);
    } catch (e) { sendPublisherError(res, e, 'update'); }
});

app.delete('/api/admin/publishers/:id', requireAdminAccess, (req, res) => {
    try {
        // F1-B: el historial editorial también cuenta como referencia (trazabilidad).
        const referenceCount = readJSON(DB_FILE).filter((c) => c && c.publisherId === req.params.id).length
            + publisherAssignment.countPublisherHistoryRefs(req.params.id);
        publishersStore.deletePublisher(req.params.id, { referenceCount });
        writeAuditLog({ action: 'publisher_delete', actor: publisherActorOf(req), details: { publisherId: req.params.id } });
        log(`[PUBLISHERS] deleted: ${req.params.id}`);
        res.json({ ok: true });
    } catch (e) { sendPublisherError(res, e, 'delete'); }
});

// F1-B: censo de libros sin editorial (o con una inexistente) para regularizar,
// e historial de editorial responsable de una obra. Solo lectura.
app.get('/api/admin/publisher-audit', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try {
        res.json(publisherAssignment.publisherCompliance(readJSON(DB_FILE), publishersStore.listPublishers()));
    } catch (e) { sendPublisherError(res, e, 'audit'); }
});

app.get('/api/admin/publisher-audit/:contentId/history', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try {
        const content = findCatalogContent(req.params.contentId);
        const history = publisherAssignment.listPublisherHistory(req.params.contentId);
        if (!content && history.length === 0) return res.status(404).json({ error: 'Obra no encontrada', code: 'not_found' });
        res.json({ contentId: req.params.contentId, publisherId: content?.publisherId ?? null, history });
    } catch (e) { sendPublisherError(res, e, 'history'); }
});
// --- END CHP-EDITORIAL-ROYALTIES F1-A ----------------------------------------

// --- CHP-EDITORIAL-ROYALTIES-2026-01 F2-A: derechos por obra -----------------
// Registro solo de inserciones (rights_versions) y cumplimiento P15 detrás de
// RIGHTS_ENFORCEMENT_MODE (off por defecto). Solo las obras con versiones
// registradas quedan bajo régimen; las demás conservan su comportamiento.
// Los datos contractuales solo salen por estas rutas de administración.
// Auditoría de impacto: docs/royalties/F2A_IMPACT_AUDIT.md.
const rightsGate = rightsStore.createRightsGate({ log });
const isRightsExempt = (user) => {
    const roles = Array.isArray(user?.roles) ? user.roles : (user?.rol ? [user.rol] : []);
    return roles.includes('administrador');
};
const RIGHTS_DENIED_BODY = { error: 'Esta obra no tiene autorizado este uso.', code: 'RIGHTS_NOT_AUTHORIZED' };
const findCatalogContent = (id) => readJSON(DB_FILE).find((c) => c && c.id === id) || null;
// Guardia por capacidad para rutas cuyo contentId llega en params o body.
// Sin contentId la ruta no es atribuible a una obra y sigue igual (ver §5 de
// la auditoría de impacto).
const rightsCapabilityGuard = (capability) => (req, res, next) => {
    const contentId = req.params?.contentId ?? req.body?.contentId;
    if (typeof contentId !== 'string' || !contentId) return next();
    if (rightsGate(contentId, capability, { exempt: isRightsExempt(req.user) }).deny) return res.status(403).json(RIGHTS_DENIED_BODY);
    return next();
};

app.get('/api/admin/rights/:contentId', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try {
        const content = findCatalogContent(req.params.contentId);
        const versions = rightsStore.listRightsVersions(req.params.contentId);
        if (!content && versions.length === 0) return res.status(404).json({ error: 'Obra no encontrada', code: 'not_found' });
        const at = new Date();
        res.json({
            contentId: req.params.contentId,
            publisherId: content?.publisherId ?? null,
            enforcementMode: rightsStore.rightsEnforcementMode(),
            effectiveVersionId: rightsStore.effectiveVersion(versions, at)?.id ?? null,
            versions,
        });
    } catch (e) { sendPublisherError(res, e, 'rights_list'); }
});

app.get('/api/admin/rights/:contentId/eligibility', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try {
        const at = req.query.at ? new Date(String(req.query.at)) : new Date();
        if (Number.isNaN(at.getTime())) return res.status(400).json({ error: 'Fecha inválida', code: 'invalid_at' });
        const content = findCatalogContent(req.params.contentId);
        res.json({ contentId: req.params.contentId, at: at.toISOString(), ...rightsStore.eligibilityFor(content, { at }) });
    } catch (e) { sendPublisherError(res, e, 'rights_eligibility'); }
});

app.post('/api/admin/rights/:contentId/versions', requireAdminAccess, (req, res) => {
    try {
        const content = findCatalogContent(req.params.contentId);
        const version = rightsStore.createRightsVersion(req.params.contentId, req.body, { content, actor: publisherActorOf(req) });
        rightsGate.invalidate();
        writeAuditLog({ action: 'rights_version_create', actor: publisherActorOf(req), details: { contentId: version.contentId, versionId: version.id, versionNo: version.versionNo } });
        log(`[RIGHTS] version created: ${version.contentId} v${version.versionNo} (${version.id})`);
        res.status(201).json(version);
    } catch (e) { sendPublisherError(res, e, 'rights_create'); }
});
// --- END CHP-EDITORIAL-ROYALTIES F2-A ----------------------------------------

// Entradas autoritativas de U2 para un mes (eventos, catálogo, derechos, historial,
// titulares y exclusiones), leídas en el servidor. Las comparten la vista previa,
// la simulación, el cierre técnico y los informes (U5): el navegador nunca aporta
// Q, R, S ni importes. No escribe: si econ_events no existe no se crea.
function royaltiesPreviewInputs(month, window = periodPreview.previewReadWindow(month, econEvents.engineClockContext())) {
    const db = getEventsDb();
    const hasTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(econEvents.ECON_EVENTS_TABLE);
    const rows = hasTable ? econEvents.readEconRows(db, window) : [];
    const contents = new Map(readJSON(DB_FILE).filter((c) => c && c.id).map((c) => [c.id, c]));
    const versionsByContent = rightsStore.rightsIndex();
    const workIds = new Set([...rows.map((r) => r.content_id), ...versionsByContent.keys()]);
    const publisherHistoryByContent = new Map([...workIds].map((id) => [id, publisherAssignment.listPublisherHistory(id)]));
    const publishersById = new Map(publishersStore.listPublishers().map((p) => [p.id, p]));
    // Exclusiones (P7): las registradas en la atribución, la lista interna vigente y,
    // con el padrón actual, administración y QA (isEconomicallyExcludedUser).
    const excludedUsers = econEvents.excludedUsersFromRows(rows);
    const internalUserIds = econEvents.internalUserIdsFromEnv();
    const rowUserIds = new Set(rows.map((r) => r.user_id));
    for (const u of readJSON(USERS_DB)) {
        if (u && rowUserIds.has(u.id) && !excludedUsers.has(u.id) && commercialClass.isEconomicallyExcludedUser(u, { internalUserIds })) excludedUsers.set(u.id, 'current_user_excluded');
    }
    for (const id of internalUserIds) if (rowUserIds.has(id) && !excludedUsers.has(id)) excludedUsers.set(id, 'internal_p7');
    return { rows, contents, versionsByContent, publisherHistoryByContent, publishersById, excludedUsers, clock: econEvents.engineClockContext() };
}

// --- CHP-EDITORIAL-ROYALTIES-2026-01 V1.4 U2 · F3-B-01: vista previa mensual --
// Solo lectura y PROVISIONAL: Q, R y S por obra con derechos evaluados en cada
// episodio (server/royalties/periodPreview.mjs). No liquida, no cierra y no
// escribe: si econ_events no existe no se crea, y el mes sale vacío.
app.get('/api/admin/royalties/preview', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    const month = String(req.query.month || '');
    let window;
    try {
        window = periodPreview.previewReadWindow(month, econEvents.engineClockContext());
    } catch {
        return res.status(400).json({ error: 'month debe tener la forma YYYY-MM', code: 'invalid_month' });
    }
    try {
        const inputs = royaltiesPreviewInputs(month, window);
        res.json(periodPreview.computePeriodPreview({ ...inputs, month, ruleSet: RULE_SET_RS_2026_01_V1, readWindow: window, generatedAt: new Date().toISOString() }));
    } catch (e) {
        log(`[ROYALTIES_PREVIEW] ${month} failed: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error interno', code: 'internal_error' });
    }
});
// --- END CHP-EDITORIAL-ROYALTIES V1.4 U2 --------------------------------------

// --- CHP-EDITORIAL-ROYALTIES-2026-01 V1.4 U5 · REPORTES-01: informes -----------
// Panel Admin «Informes». Todo lo calcula o recupera el servidor desde fuentes
// autoritativas: cierre congelado (U4) si existe; si no, simulación U4 sin
// guardar (U2 → U3) con el INS registrado; sin INS, solo la vista previa U2.
// Pantalla, CSV y HTML salen del mismo informe, identificado por `reference`.
// Escrituras habilitadas: solo INS con soporte y cierre TÉCNICO con confirmación.
// Sin cierres oficiales, pagos ni asignación de pendientes desde aquí.
const ROYALTY_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ROYALTY_QUARTER_RE = /^\d{4}-Q[1-4]$/;

function buildRoyaltyReport(query) {
    const month = query.month ? String(query.month) : null;
    const quarter = query.quarter ? String(query.quarter) : null;
    if (quarter) {
        if (!ROYALTY_QUARTER_RE.test(quarter)) throw new publishersStore.PublisherError(400, 'invalid_quarter', 'quarter debe ser YYYY-Qn');
        const q = closesStore.quarterSummary(quarter);
        const closes = q.closes.map((c) => { const close = closesStore.getClose(c.period); return { close, movements: closesStore.listMovements(close.id) }; });
        return royaltyReports.quarterReport(q, closes);
    }
    if (!month || !ROYALTY_MONTH_RE.test(month)) throw new publishersStore.PublisherError(400, 'invalid_month', 'month debe tener la forma YYYY-MM');
    const close = closesStore.getClose(month);
    if (close) {
        return royaltyReports.monthReportFromSnapshot({ snapshot: close.snapshot, sha256: close.snapshotSha256, close,
            ledger: closesStore.closeLedger(month), movements: closesStore.listMovements(close.id) });
    }
    const inputs = royaltiesPreviewInputs(month);
    const periodInput = closesStore.listPeriodInputs(month).at(-1) || null;
    if (!periodInput) {
        const preview = periodPreview.computePeriodPreview({ ...inputs, month, ruleSet: RULE_SET_RS_2026_01_V1, generatedAt: null });
        return royaltyReports.monthReportFromPreview(preview, [...inputs.publishersById.values()]);
    }
    const sim = closesStore.closeMonth({ ...inputs, month, mode: 'technical', ruleSet: RULE_SET_RS_2026_01_V1, periodInputId: periodInput.id },
        { actor: 'report-simulation', simulate: true });
    return royaltyReports.monthReportFromSnapshot({ snapshot: sim.snapshot, sha256: sim.snapshotSha256 });
}

app.get('/api/admin/royalties/report', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try {
        const report = buildRoyaltyReport(req.query);
        // El archivo exportado debe ser el mismo resultado que se vio en pantalla.
        if (req.query.expectReference && req.query.expectReference !== report.reference.value) {
            return res.status(409).json({ error: 'El resultado cambió desde que se mostró; vuelve a consultarlo', code: 'result_changed', reference: report.reference.value });
        }
        // REPORTES-FILTROS-01: sello solo en resultados vivos (no altera la referencia);
        // un cierre no congela el sello y no se reescribe con el actual.
        const withImprints = royaltyReports.attachImprints(report, new Map(readJSON(DB_FILE).filter((c) => c && c.id).map((c) => [c.id, c])));
        const sello = req.query.sello ? String(req.query.sello) : null;
        if (sello && withImprints.dimensions.imprint === 'unavailable') {
            return res.status(400).json({ error: 'Este informe sale de cierres congelados, que no guardan el sello: no se puede filtrar por sello', code: 'imprint_not_historical' });
        }
        const filtered = royaltyReports.filterReport(withImprints, { editorial: req.query.editorial || null, sello, titular: req.query.titular || null, obra: req.query.obra || null });
        const format = String(req.query.format || 'json');
        const base = `regalias-${report.period}-${report.status.toLowerCase()}`;
        res.set('X-Content-Type-Options', 'nosniff');
        if (format === 'csv') {
            res.set('Content-Type', 'text/csv; charset=utf-8');
            res.set('Content-Disposition', `attachment; filename="${base}.csv"`);
            return res.send(royaltyReports.reportToCsv(filtered));
        }
        if (format === 'html') {
            res.set('Content-Type', 'text/html; charset=utf-8');
            res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
            return res.send(royaltyReports.reportToHtml(filtered));
        }
        res.json(filtered);
    } catch (e) {
        if (e instanceof publishersStore.PublisherError) return res.status(e.status).json({ error: e.message, code: e.code });
        log(`[ROYALTIES_REPORT] failed: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error interno', code: 'internal_error' });
    }
});

app.get('/api/admin/royalties/closes', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try { res.json(closesStore.listCloses()); } catch (e) { sendPublisherError(res, e, 'closes_list'); }
});

app.get('/api/admin/royalties/period-inputs', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    const period = String(req.query.period || '');
    if (!ROYALTY_MONTH_RE.test(period)) return res.status(400).json({ error: 'period debe ser YYYY-MM', code: 'invalid_period' });
    try { res.json(closesStore.listPeriodInputs(period)); } catch (e) { sendPublisherError(res, e, 'period_inputs_list'); }
});

app.post('/api/admin/royalties/period-inputs', requireAdminAccess, publisherNoStore, (req, res) => {
    try {
        const { period, grossCop, deductionsCop, supportRef, notes } = req.body || {};
        if (closesStore.getClose(String(period || ''))) return res.status(409).json({ error: 'El periodo ya está cerrado', code: 'close_exists' });
        const input = closesStore.recordPeriodInput({ period, grossCop, deductionsCop, supportRef, notes: notes ?? null }, { actor: publisherActorOf(req) });
        writeAuditLog({ action: 'royalties_period_input_create', actor: publisherActorOf(req), details: { id: input.id, period: input.period, insCop: input.insCop } });
        res.status(201).json(input);
    } catch (e) { sendPublisherError(res, e, 'period_input_create'); }
});

app.post('/api/admin/royalties/closes', requireAdminAccess, publisherNoStore, (req, res) => {
    try {
        const { month, periodInputId, confirmMonth, mode = 'technical' } = req.body || {};
        if (mode !== 'technical') return res.status(400).json({ error: 'Solo se habilitan cierres técnicos', code: 'official_not_enabled' });
        if (!ROYALTY_MONTH_RE.test(String(month || ''))) return res.status(400).json({ error: 'month debe ser YYYY-MM', code: 'invalid_month' });
        if (confirmMonth !== month) return res.status(400).json({ error: 'Confirma el cierre escribiendo el periodo', code: 'confirmation_required' });
        const close = closesStore.closeMonth({ ...royaltiesPreviewInputs(month), month, mode: 'technical', ruleSet: RULE_SET_RS_2026_01_V1, periodInputId },
            { actor: publisherActorOf(req) });
        writeAuditLog({ action: 'royalties_close_technical', actor: publisherActorOf(req), details: { closeId: close.id, period: close.period, sha256: close.snapshotSha256 } });
        log(`[ROYALTIES_CLOSE] technical ${close.period} ${close.snapshotSha256.slice(0, 12)}`);
        res.status(201).json({ id: close.id, period: close.period, mode: close.mode, snapshotSha256: close.snapshotSha256, createdAt: close.createdAt });
    } catch (e) { sendPublisherError(res, e, 'close_create'); }
});
// --- END CHP-EDITORIAL-ROYALTIES V1.4 U5 --------------------------------------

// --- CHP-EDITORIAL-ROYALTIES-2026-01 F2-B: clasificación comercial de reglas --
// La clase vive en la propia regla de access_db.json; el motor de acceso no la
// lee, así que no cambia ningún permiso. Solo administración la ve y la cambia,
// regla por regla, con soporte (evidenceRef) y sin retroactividad.
const sendCommercialError = (res, e, op) => {
    if (e instanceof commercialClass.CommercialClassError) return res.status(e.status).json({ error: e.message, code: e.code });
    log(`[COMMERCIAL_CLASS] ${op} failed: ${e.message}`, 'ERROR');
    return res.status(500).json({ error: 'Error interno', code: 'internal_error' });
};

app.get('/api/admin/access/commercial-classes', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try {
        const rules = readJSON(ACCESS_DB);
        const now = Date.now();
        res.json((Array.isArray(rules) ? rules : []).filter(Boolean).map((r) => ({
            id: r.id, scope: r.scope, scopeId: r.scopeId, expiresAt: r.expiresAt ?? null, b2c: !!r.b2c,
            active: commercialClass.ruleActiveAt(r, now),
            commercialClass: commercialClass.commercialClassAt(r, now),
            economicallyEligible: commercialClass.ruleSupportsEconomicAttribution(r, now),
            commercialClassHistory: Array.isArray(r.commercialClassHistory) ? r.commercialClassHistory : [],
        })));
    } catch (e) { sendCommercialError(res, e, 'list'); }
});

app.put('/api/admin/access/:ruleId/commercial-class', requireAdminAccess, async (req, res) => {
    try {
        const actor = publisherActorOf(req);
        const result = await mutateAccessRules((rules) => {
            const index = rules.findIndex((r) => r && r.id === req.params.ruleId);
            if (index === -1) throw new commercialClass.CommercialClassError(404, 'rule_not_found', 'Regla no encontrada');
            const out = commercialClass.applyClassification(rules[index], req.body, { actor });
            if (out.changed) {
                rules[index] = out.rule;
                writeJSON(ACCESS_DB, rules);
            }
            return out;
        });
        if (result.changed) {
            const last = result.rule.commercialClassHistory.at(-1);
            writeAuditLog({ action: 'access_commercial_class_set', actor, details: { ruleId: result.rule.id, from: result.previous, to: last.commercialClass, since: last.since, evidenceRef: last.evidenceRef } });
            log(`[COMMERCIAL_CLASS] ${result.rule.id}: ${result.previous} → ${last.commercialClass}`, 'ACCESS_ENGINE');
        }
        res.json({ changed: result.changed, previous: result.previous, commercialClass: commercialClass.commercialClassAt(result.rule), rule: { id: result.rule.id, commercialClassHistory: result.rule.commercialClassHistory ?? [] } });
    } catch (e) { sendCommercialError(res, e, 'set'); }
});

// Vista previa del predicado que usará F3-A2 en session_start. Solo lectura.
app.get('/api/admin/access/attribution', requireAdminAccess, requireAdminRead, publisherNoStore, (req, res) => {
    try {
        const userId = String(req.query.userId || '');
        const contentId = String(req.query.contentId || '');
        if (!userId || !contentId) return res.status(400).json({ error: 'userId y contentId son obligatorios', code: 'invalid_query' });
        const user = readJSON(USERS_DB).find((u) => u && u.id === userId) || null;
        const content = findCatalogContent(contentId);
        if (!user || !content) return res.status(404).json({ error: 'Usuario o contenido no encontrado', code: 'not_found' });
        const access = resolveUserContentAccess(userId, { logDecision: false });
        res.json({ userId, contentId, ...commercialClass.resolveCommercialAttribution({ rules: readJSON(ACCESS_DB), appliedRuleIds: access.appliedRules, content, user }) });
    } catch (e) { sendCommercialError(res, e, 'attribution'); }
});
// --- END CHP-EDITORIAL-ROYALTIES F2-B ----------------------------------------

// --- CHP-V6-LIBRARY-INSTITUTIONAL-01 / 11B-2: capas INSTITUTIONAL y PERSONAL -
// Contrato: docs/adr/CHP_ADR_BIBLIOTECA.md (fórmula de visibilidad congelada).
//
//   visible = reference ∩ entitlement ∩ membership/role ∩ publication_state
//
// Reparto de autoridades, SIN duplicarlas:
//   reference/publication_state → libraryStore.computeLayerView (dominio puro);
//   entitlement                 → accessService (getAccessibleContentIds), la
//                                 MISMA fuente que /api/content/my-catalog;
//   membership/role             → CIS (evaluateScopeAccess/requireScopeAccess),
//                                 el mismo sistema de scopes de Aula Viva.
//
// Invariante dura: una referencia de Biblioteca JAMÁS concede acceso. Crear,
// mover o conservar una referencia no escribe en access_db ni cambia lo que
// /api/content/:id/access responde; la vista solo INTERSECTA contra lo que el
// access engine ya autoriza, y lo no autorizado queda fuera de la vista.
//
// Contexto SIEMPRE del servidor: institucional = req.user.organizationId (sin
// derivación por nombre de colegio — CHP-ID-GROUPS-RECON-01B); personal =
// req.user.id. Ningún contextId llega por query, body, header ni ruta.
//
// FRONTERA DE DESPLIEGUE (ADR §7): estas rutas no deben quedar vivas en
// producción hasta que la unidad de deploy correspondiente lo autorice. El
// guard `requireLibraryActor` ya exige sesión firmada en compat/enforce, que
// es la dependencia M1-A de la capa PERSONAL.

const requireLibraryActor = createLibraryActorAuth({
    sessionEnabled: () => sessionIssuanceEnabled(),
    authenticate: (req) => sessionAuth.authenticate(req),
    onFailure: (reason) => { try { authSessionFailure.labels(reason).inc(); } catch { /* noop */ } },
});

/**
 * Catálogo EFECTIVO de un usuario. Única autoridad de entitlement:
 * accessService (getAccessibleContentIds → resolveUserContentAccess) más el
 * predicate pedagógico de CHP-ACCESS-PEDAGOGY-01D-B. No replica reglas ni las
 * reinterpreta: es el cuerpo que /api/content/my-catalog ya usaba, extraído
 * para que Biblioteca intersecte contra EXACTAMENTE lo mismo.
 *
 * CHP-UI-PEDAGOGY-VISIBILITY-01: para admin y mediador el conjunto se recorta
 * con la MISMA decisión de rol que el preflight (privilegedContentAccessFor),
 * así my-catalog ⊆ preflight también bajo restricción institucional. El
 * material pedagógico independiente no lleva grants (el migrador V6 lo excluye
 * por diseño: se concede por rol), así que para ellos entra si el preflight lo
 * permite. El contenido general sigue exigiendo grant explícito: Biblioteca no
 * replica el canal legacy MEDIATOR_ROLE.
 */
function visibleCatalogForUser(user, contentList) {
    const { titleIds, collectionIds } = getAccessibleContentIds(user.id);
    const seesPedagogy = pedagogyRolesOf(user).some(r => PEDAGOGY_PRIVILEGED_ROLES.includes(r));
    const privileged = privilegedContentAccessFor(user);
    return contentList.filter(item =>
        (!privileged || privileged(item.id).allowed) &&
        // CHP-CAT-01 B01: administración consulta todo el catálogo administrable
        // con la misma decisión de rol del preflight (ADMIN_ROLE), sin lista estática.
        ((privileged && privileged(item.id).via === 'ADMIN_ROLE') ||
            titleIds.includes(item.id) ||
            (item.collectionId && collectionIds.includes(item.collectionId)) ||
            (privileged && isPedagogyRestrictedItem(item))) &&
        (seesPedagogy || !isPedagogyRestrictedItem(item))
    );
}

/** Decisión de rol del preflight (admin/mediador) para este usuario, o null. */
function privilegedContentAccessFor(user) {
    return createPrivilegedContentAccess(user, {
        loadSchoolConfigs: () => readJSON(SCHOOL_CONFIGS_DB),
        resolveCollectionContentIds,
        onSchoolConfigError: (e) => log(`[access-check] Error reading school_configs for mediator: ${e.message}`, 'WARN'),
    });
}

/** El mismo conjunto, como Set de ids, para intersectar la vista de una capa. */
const visibleBookIdsForUser = (user, contentList) =>
    new Set(visibleCatalogForUser(user, contentList).map(item => item.id));

/**
 * Contexto institucional para una ESCRITURA. Devuelve el organizationId de la
 * sesión o null habiendo respondido ya (403/401/503). El administrador NO
 * recibe bypass de tenant: opera sobre su propia organización o sobre ninguna.
 */
function institutionalWriteContext(req, res) {
    const orgId = institutionalContextIdOf(req.user);
    if (!orgId) {
        res.status(403).json({ ok: false, error: 'organization_required' });
        return null;
    }
    // Mismo sistema de scopes institucionales que Aula Viva/Leo (CIS).
    if (!requireScopeAccess('organization', orgId, req, res)) return null;
    return orgId;
}

/** ¿El actor puede CURAR esta organización? (decide ver borradores, no acceso.) */
const canCurateOrganization = (userId, orgId) =>
    evaluateScopeAccess(userId, 'organization', orgId).decision === 'allow';

const emptyLayerView = (layer) => ({ layer, collections: [], unassigned: [] });

// --- INSTITUTIONAL ---------------------------------------------------------

// Vista institucional del usuario autenticado. Un usuario sin organizationId
// no recibe biblioteca institucional alguna (y la respuesta no revela que
// existan otras organizaciones).
app.get('/api/library/institutional', libraryViewNoStore, requireLibraryActor, requireUserAuth, (req, res) => {
    try {
        const orgId = institutionalContextIdOf(req.user);
        if (!orgId) return res.json(emptyLayerView('INSTITUTIONAL'));
        const contentList = readJSON(DB_FILE);
        const doc = libraryStore.normalizeLibrary(readJSON(LIBRARY_DB));
        return res.json(libraryStore.computeLayerView(doc, contentList, {
            layer: 'INSTITUTIONAL',
            contextId: orgId,
            includeUnpublished: canCurateOrganization(req.user.id, orgId),
            visibleBookIds: visibleBookIdsForUser(req.user, contentList),
        }));
    } catch (e) {
        log(`[LIBRARY] institutional view error: ${e.message}`, 'ERROR');
        return res.status(500).json({ error: 'No se pudo leer la biblioteca' });
    }
});

app.post('/api/library/institutional/collections', requireLibraryActor, requireUserAuth, async (req, res) => {
    const orgId = institutionalWriteContext(req, res);
    if (!orgId) return undefined;
    try {
        let created;
        await mutateLibrary((doc) => {
            created = libraryStore.addCollection(doc, {
                layer: 'INSTITUTIONAL', contextId: orgId,
                name: req.body?.name, description: req.body?.description,
            });
        });
        log(`[LIBRARY] institutional collection created: ${created.id}`);
        return res.status(201).json(created);
    } catch (e) {
        return res.status(e.code === 'INVALID_NAME' ? 400 : 500).json({ error: e.message });
    }
});

app.put('/api/library/institutional/collections/:id', requireLibraryActor, requireUserAuth, async (req, res) => {
    const orgId = institutionalWriteContext(req, res);
    if (!orgId) return undefined;
    let updated;
    await mutateLibrary((doc) => {
        // Scope ANTES de tocar el store: una colección de otra organización es
        // indistinguible de inexistente.
        if (!libraryStore.findScopedCollection(doc, req.params.id, { layer: 'INSTITUTIONAL', contextId: orgId })) {
            return { conflict: 'not_found' };
        }
        updated = libraryStore.updateCollection(doc, req.params.id, req.body ?? {});
        return undefined;
    });
    if (!updated) return res.status(404).json({ error: 'Colección no encontrada' });
    log(`[LIBRARY] institutional collection updated: ${updated.id}`);
    return res.json(updated);
});

app.post('/api/library/institutional/references', requireLibraryActor, requireUserAuth, async (req, res) => {
    const orgId = institutionalWriteContext(req, res);
    if (!orgId) return undefined;
    try {
        const contentList = readJSON(DB_FILE);
        const requestedCollectionId = req.body?.collectionId ?? null;
        let out;
        const conflict = await mutateLibrary((doc) => {
            if (requestedCollectionId != null
                && !libraryStore.findScopedCollection(doc, requestedCollectionId, { layer: 'INSTITUTIONAL', contextId: orgId })) {
                return { conflict: 'collection_not_found' };
            }
            out = libraryStore.addReference(
                doc,
                {
                    bookId: req.body?.bookId, layer: 'INSTITUTIONAL', contextId: orgId,
                    collectionId: requestedCollectionId, position: req.body?.position,
                },
                (id) => contentList.some(c => c.id === id)
            );
            return undefined;
        });
        if (conflict) return res.status(404).json({ error: 'Colección no encontrada' });
        // La referencia NO concede acceso: no se escribe ninguna regla.
        log(`[LIBRARY] institutional reference ${out.created ? 'created' : 'idempotent'}: ${out.reference.id}`);
        return res.status(out.created ? 201 : 200).json(out);
    } catch (e) {
        const status = e.code === 'BOOK_NOT_FOUND' || e.code === 'COLLECTION_NOT_FOUND' ? 404
            : e.code === 'INVALID_BOOK_ID' || e.code === 'INVALID_LAYER' ? 400 : 500;
        return res.status(status).json({ error: e.message });
    }
});

app.put('/api/library/institutional/references/:id', requireLibraryActor, requireUserAuth, async (req, res) => {
    const orgId = institutionalWriteContext(req, res);
    if (!orgId) return undefined;
    let ref;
    await mutateLibrary((doc) => {
        if (!libraryStore.findScopedReference(doc, req.params.id, { layer: 'INSTITUTIONAL', contextId: orgId })) {
            return { conflict: 'not_found' };
        }
        ref = libraryStore.reorderReference(doc, req.params.id, req.body?.position);
        return undefined;
    });
    if (!ref) return res.status(404).json({ error: 'Referencia no encontrada' });
    return res.json(ref);
});

app.delete('/api/library/institutional/references/:id', requireLibraryActor, requireUserAuth, async (req, res) => {
    const orgId = institutionalWriteContext(req, res);
    if (!orgId) return undefined;
    const conflict = await mutateLibrary((doc) => {
        if (!libraryStore.findScopedReference(doc, req.params.id, { layer: 'INSTITUTIONAL', contextId: orgId })) {
            return { conflict: 'not_found' };
        }
        libraryStore.removeReference(doc, req.params.id);
        return undefined;
    });
    if (conflict) return res.status(404).json({ error: 'Referencia no encontrada' });
    log(`[LIBRARY] institutional reference removed: ${req.params.id}`);
    return res.json({ ok: true });
});

// --- PERSONAL --------------------------------------------------------------
// Contexto = sujeto de la sesión, siempre. No existe ninguna ruta que acepte
// un userId ajeno, ni por parámetro ni por cuerpo. PERSONAL no tiene
// colecciones en el MVP (ADR §3.3): `collectionId` se fuerza a null.

app.get('/api/library/personal', libraryViewNoStore, requireLibraryActor, requireUserAuth, (req, res) => {
    try {
        const contentList = readJSON(DB_FILE);
        const doc = libraryStore.normalizeLibrary(readJSON(LIBRARY_DB));
        return res.json(libraryStore.computeLayerView(doc, contentList, {
            layer: 'PERSONAL',
            contextId: personalContextIdOf(req.user),
            visibleBookIds: visibleBookIdsForUser(req.user, contentList),
        }));
    } catch (e) {
        log(`[LIBRARY] personal view error: ${e.message}`, 'ERROR');
        return res.status(500).json({ error: 'No se pudo leer la biblioteca' });
    }
});

app.post('/api/library/personal/references', requireLibraryActor, requireUserAuth, async (req, res) => {
    const userContextId = personalContextIdOf(req.user);
    try {
        const contentList = readJSON(DB_FILE);
        const bookId = req.body?.bookId;
        // "Mi curaduría sobre contenidos a los que tengo derecho": el añadido
        // exige entitlement VIGENTE. No lo crea ni lo prolonga — si mañana
        // expira, la referencia queda inerte y el libro sale de la vista.
        if (typeof bookId === 'string' && bookId
            && contentList.some(c => c.id === bookId)
            && !visibleBookIdsForUser(req.user, contentList).has(bookId)) {
            return res.status(403).json({ ok: false, error: 'content_not_available' });
        }
        let out;
        await mutateLibrary((doc) => {
            out = libraryStore.addReference(
                doc,
                { bookId, layer: 'PERSONAL', contextId: userContextId, collectionId: null, position: req.body?.position },
                (id) => contentList.some(c => c.id === id)
            );
        });
        log(`[LIBRARY] personal reference ${out.created ? 'created' : 'idempotent'}: ${out.reference.id}`);
        return res.status(out.created ? 201 : 200).json(out);
    } catch (e) {
        const status = e.code === 'BOOK_NOT_FOUND' ? 404
            : e.code === 'INVALID_BOOK_ID' || e.code === 'INVALID_LAYER' ? 400 : 500;
        return res.status(status).json({ error: e.message });
    }
});

app.put('/api/library/personal/references/:id', requireLibraryActor, requireUserAuth, async (req, res) => {
    const userContextId = personalContextIdOf(req.user);
    let ref;
    await mutateLibrary((doc) => {
        if (!libraryStore.findScopedReference(doc, req.params.id, { layer: 'PERSONAL', contextId: userContextId })) {
            return { conflict: 'not_found' };
        }
        ref = libraryStore.reorderReference(doc, req.params.id, req.body?.position);
        return undefined;
    });
    if (!ref) return res.status(404).json({ error: 'Referencia no encontrada' });
    return res.json(ref);
});

app.delete('/api/library/personal/references/:id', requireLibraryActor, requireUserAuth, async (req, res) => {
    const userContextId = personalContextIdOf(req.user);
    const conflict = await mutateLibrary((doc) => {
        if (!libraryStore.findScopedReference(doc, req.params.id, { layer: 'PERSONAL', contextId: userContextId })) {
            return { conflict: 'not_found' };
        }
        libraryStore.removeReference(doc, req.params.id);
        return undefined;
    });
    if (conflict) return res.status(404).json({ error: 'Referencia no encontrada' });
    log(`[LIBRARY] personal reference removed: ${req.params.id}`);
    return res.json({ ok: true });
});
// --- END CHP-V6-LIBRARY-INSTITUTIONAL-01 11B-2 -----------------------------

// --- CHP-MOOK-01: EXPERIENCIAS (vertical slice del piloto) -----------------
// Contrato: docs/adr/CHP_ADR_MOOK.md + docs/product/CHP_MOOK_PILOT_DESIGN_00.md.
// - Actor SIEMPRE derivado de la sesión/request canónica (req.user), jamás
//   del body/query. Sin headers legacy nuevos, sin ACL nueva.
// - MOOK no concede acceso: abrir recursos pasa por el preflight existente.
// - Telemetría por el backbone canónico (emitter flag-gated, mode=experience).
// - Sin superficies INSTITUTIONAL (M1-B); cola de revisión = rol mediador/
//   administrador existente, scoping institucional documentado como frontera.

async function mutateMook(fn) {
    return withFileLock(MOOK_DB, () => {
        _jsonCache.delete(MOOK_DB);
        const doc = experienceStore.normalizeMookStore(readJSON(MOOK_DB));
        const result = fn(doc);
        if (!result || !result.conflict) writeJSON(MOOK_DB, doc);
        return result;
    }, 'mookLock');
}

const readMook = () => experienceStore.normalizeMookStore(readJSON(MOOK_DB));

// CANONICAL-EVENTS-01B: contexto de emisión derivado SOLO de la request
// autenticada. `sessionId` es la sesión firmada real o nada — en modo off o con
// la cabecera legacy no hay sesión canónica y queda vacía; jamás se rellena con
// `runId` (que viaja en el payload) ni con identidades del cliente.
const mookCtx = (req) => ({ actorId: req.user.id, sessionId: req.auth?.sessionId ?? null });

// Conteo SERVER-SIDE de intercambios Leo para completitud del nodo LEO:
// interacciones del usuario sobre el contentId del nodo desde el inicio del run.
function countLeoInterchangesFor(run, node) {
    try {
        const list = readJSON(LEO_INTERACTIONS_DB);
        const since = Date.parse(run.startedAt) || 0;
        const contentId = node.resourceRef ?? node.config?.contentId ?? null;
        return (Array.isArray(list) ? list : []).filter(it =>
            it.userId === run.userId &&
            (contentId == null || it.contentId === contentId) &&
            Number(it.timestamp) >= since
        ).length;
    } catch { return 0; }
}

function mookModuleIdOf(doc, run, nodeId) {
    try {
        const v = doc.versions.find(x => x.id === run.experienceVersionId);
        return v ? (experienceStore.moduleOfNode(v, nodeId)?.id ?? undefined) : undefined;
    } catch { return undefined; }
}

function emitCurrentNodeStarted(doc, run, ctx) {
    try {
        const view = experienceStore.computeRouteView(doc, run, []);
        const current = view.nodes.find(n => n.state === 'current');
        if (current) {
            void emitNodeStarted({ actorId: run.userId, sessionId: ctx?.sessionId ?? null, experienceId: run.experienceId, experienceVersionId: run.experienceVersionId, runId: run.id, nodeId: current.id, nodeType: current.type, moduleId: mookModuleIdOf(doc, run, current.id) }, log);
        }
    } catch { /* telemetría jamás rompe el flujo */ }
}

// CANONICAL-EVENTS-01B: un hecho por transición REAL, decidida por el store.
// `node_completed` solo si el nodo transitó en esta llamada Y es requerido;
// `experience_completed` solo si el run cerró en esta llamada. Un reintento
// (run cerrado, nodo ya completado) no emite nada.
function emitCompletionEvents(out, nodeId, nodeType, moduleId, ctx) {
    const run = out.run;
    const base = { actorId: run.userId, sessionId: ctx?.sessionId ?? null, experienceId: run.experienceId, experienceVersionId: run.experienceVersionId, runId: run.id };
    if (out.nodeTransitioned && out.nodeRequired) {
        void emitNodeCompleted({ ...base, nodeId, nodeType, moduleId, required: true }, log);
    }
    if (out.experienceTransitioned) {
        void emitExperienceCompleted({ ...base, requiredNodes: out.progress.totalRequired }, log);
        // G3-03: aditivo; nunca lanza ni espera (el registro ocurre tras la respuesta).
        gamificationMook.onMookRunUpdated(run, { resolveUser: gamificationResolveUser, log: (m) => log(m, 'WARN') });
    }
}

// G3-03: sujeto de un hecho de gamificación con el padrón canónico (activo y no sintético).
const gamificationResolveUser = (id) => gamificationMook.makeResolveUser(readJSON(USERS_DB), isUserActive, isSyntheticUser)(id);
// G4-05A-3: fuentes del registro por obra. Inerte sin XP_EARNING_ENABLED.
const gamificationRecognition = { readMook, workRefOf: experienceStore.productionWorkRef, readRights: () => rightsStore.readWithdrawnWorks() };

// G4-UX-U2: progreso propio, solo lectura. El sujeto es SIEMPRE la sesión
// (`req.user.id`): la ruta no lee params, query, cuerpo ni cabeceras del cliente.
// Sin GAMIFICATION_ENABLED → 404; sin XP_EARNING_ENABLED → { enabled: false }.
// Cualquier fallo → 503 genérico (nunca 0 XP por un error, nunca el motivo).
app.get('/api/me/progress', requireUserAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const userId = req.user.id;
        const out = await gamificationMook.readMyProgress(userId, {
            ...gamificationRecognition,
            // V8-INTEGRATION-01: el ledger es compartido y siempre está al día; el
            // estado de las entregas debe estarlo también. Con la caché de 30 s por
            // réplica, una revisión hecha en la otra réplica dejaba la obra «en
            // revisión» junto a su XP ya reconocido.
            readMook: () => { _jsonCache.delete(MOOK_DB); return readMook(); },
            readUsers: () => readJSON(USERS_DB), isUserActive, isSyntheticUser,
            titleOf: (id) => readJSON(DB_FILE).find(c => c.id === id)?.titulo ?? null,
            workAccessOf: async (workRef) => {
                if (workBlock(readJSON(DB_FILE).find(c => c.id === workRef))) return null;
                return experienceStore.buildWorkAccess(workRef, await decideContentAccess(userId, workRef, { logDecision: false }));
            },
        });
        if (out.status === 404) return res.status(404).json({ error: 'Not Found' });
        return res.json(out);
    } catch (e) {
        log(`[gamification] progreso no disponible: ${e?.code || 'ERROR'}`, 'WARN');
        return res.status(503).json({ error: 'No pudimos cargar tu progreso. Tu avance está guardado.', code: 'PROGRESS_UNAVAILABLE' });
    }
});

// Resumen de evidencias del PROPIO run (el dueño ve estado/retroalimentación/
// historial de SUS entregas — REVIEW-01: proyección sin reviewerId).
// La proyección de la evidencia propia vive en el store (única sede de la
// regla de privacidad): exige dueño de sesión y resuelve la bitácora privada
// contra la versión FIJADA del run. Nunca proyecta evidencia ajena.
function myEvidenceSummary(doc, run, userId) {
    return experienceStore.myEvidenceView(doc, run, userId);
}

const mookErrStatus = (e) => (
    ['EXPERIENCE_NOT_FOUND', 'VERSION_NOT_FOUND', 'RUN_NOT_FOUND', 'NODE_NOT_FOUND', 'EVIDENCE_NOT_FOUND', 'RESOURCE_NOT_FOUND', 'NOT_PUBLISHED'].includes(e.code) ? 404
    : ['NOT_RUN_OWNER', 'NOT_EVIDENCE_OWNER', 'REVIEW_FORBIDDEN', 'MEDIATOR_SCOPE_GATED'].includes(e.code) ? 403
    : ['VERSION_IMMUTABLE', 'NODE_LOCKED', 'NODE_NEEDS_EVIDENCE', 'NODE_NO_EVIDENCE', 'LEO_MIN_INTERCHANGES', 'ACTIVITY_INCOMPLETE', 'PRODUCTION_LENGTH', 'ALREADY_REVIEWED', 'NOT_REVIEWABLE', 'INVALID_DECISION', 'EXPERIENCE_ARCHIVED', 'ALREADY_ARCHIVED', 'INVALID_TRANSITION'].includes(e.code) ? 409
    : e.code === 'INDIVIDUAL_ACCESS_UNAVAILABLE' ? 503
    : e.code ? 400 : 500
);

// MOOK-STUDIO-WORKREF-01: elegibilidad de la obra que declara una PRODUCTION.
const mookWorkBlockOf = (contentList) => (id) => workBlock(contentList.find(c => c.id === id));

// ── Editorial/admin (mecanismo administrativo canónico) ─────────────────────
app.post('/api/experiences', requireAdminAccess, async (req, res) => {
    try {
        let created;
        await mutateMook((doc) => { created = experienceStore.createExperience(doc, req.body ?? {}); });
        log(`[MOOK] experience created: ${created.id} (${created.slug})`);
        res.status(201).json(created);
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.post('/api/experiences/:id/versions', requireAdminAccess, async (req, res) => {
    try {
        const contentList = readJSON(DB_FILE);
        let v;
        await mutateMook((doc) => {
            v = experienceStore.createDraftVersion(doc, req.params.id, req.body ?? {}, (id) => contentList.some(c => c.id === id), mookWorkBlockOf(contentList));
        });
        log(`[MOOK] draft v${v.version} created for ${req.params.id}`);
        res.status(201).json(v);
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.put('/api/experiences/versions/:vid', requireAdminAccess, async (req, res) => {
    try {
        const contentList = readJSON(DB_FILE);
        let v;
        await mutateMook((doc) => {
            v = experienceStore.updateDraftVersion(doc, req.params.vid, req.body ?? {}, (id) => contentList.some(c => c.id === id), mookWorkBlockOf(contentList));
        });
        res.json(v);
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.post('/api/experiences/versions/:vid/publish', requireAdminAccess, async (req, res) => {
    try {
        // Lectura directa: una obra retirada no debe publicarse por la caché de 30 s.
        _jsonCache.delete(DB_FILE);
        const contentList = readJSON(DB_FILE);
        let v;
        await mutateMook((doc) => { v = experienceStore.publishVersion(doc, req.params.vid, { workBlockOf: mookWorkBlockOf(contentList) }); });
        log(`[MOOK] published ${v.experienceId} v${v.version}`);
        res.json(v);
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

// ── STUDIO-01: lecturas de autoría — sesión + rol administrador EXPLÍCITO
//    (mismo patrón que la cola de revisión: los borradores no son visibles
//    para cualquier sesión autenticada). Registradas ANTES de /:id para que
//    'admin' no se capture como experienceId. ────────────────────────────────
function isAdminSession(user) {
    const roles = user?.roles || [];
    return roles.includes('administrador');
}

app.get('/api/experiences/admin/list', requireUserAuth, (req, res) => {
    try {
        if (!isAdminSession(req.user)) return res.status(403).json({ error: 'Solo administradores' });
        res.json(experienceStore.adminListExperiences(readMook()));
    } catch (e) { res.status(500).json({ error: 'No se pudo listar la autoría' }); }
});

app.get('/api/experiences/admin/:id', requireUserAuth, (req, res) => {
    try {
        if (!isAdminSession(req.user)) return res.status(403).json({ error: 'Solo administradores' });
        res.json(experienceStore.adminExperienceDetail(readMook(), req.params.id));
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.put('/api/experiences/:id', requireAdminAccess, async (req, res) => {
    try {
        let exp;
        await mutateMook((doc) => { exp = experienceStore.updateExperience(doc, req.params.id, req.body ?? {}); });
        res.json(exp);
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.post('/api/experiences/:id/archive', requireAdminAccess, async (req, res) => {
    try {
        let exp;
        await mutateMook((doc) => { exp = experienceStore.archiveExperience(doc, req.params.id); });
        log(`[MOOK] experience archived: ${exp.id}`);
        res.json(exp);
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

// ── CHP-MOOK-COVER-UPLOAD-01A — cubierta propia de la Experience ───────────
//
// Ruta PROPIA y deliberadamente separada de /api/upload: aquel acepta 2 GiB y
// once familias de archivo porque sirve al catálogo editorial entero. Una
// cubierta necesita justo lo contrario —5 MB, tres formatos, 16:9—, y heredar
// aquellos límites sería heredar una semántica que no le corresponde.
//
// El endpoint NO toca `mook_db.json`: solo deja el archivo en disco y devuelve
// su URL. `imageUrl` cambia cuando el operador guarda la sección Información,
// que es lo que mantiene la edición bajo su control.
//
// El uploader se construye en el primer request y no en import-time: `TEMP_DIR`
// y `multer` se definen más abajo en este archivo y en evaluación de módulo
// estarían en zona muerta temporal (TDZ).
let _coverUpload = null;
const coverUploader = () => {
    if (_coverUpload) return _coverUpload;
    _coverUpload = multer({
        storage: multer.diskStorage({
            destination: (req, file, cb) => cb(null, TEMP_DIR),
            filename: (req, file, cb) => {
                // El nombre original NUNCA llega al disco: se reduce a un slug
                // alfanumérico. Eso neutraliza `../`, bytes nulos, rutas
                // absolutas y nombres reservados de Windows de una sola vez.
                const slug = path.basename(file.originalname, path.extname(file.originalname))
                    .replace(/[^a-z0-9]/gi, '_').toLowerCase().slice(0, 40) || 'cubierta';
                cb(null, `${slug}-${Date.now()}-${Math.round(Math.random() * 1e9)}.part`);
            },
        }),
        // Capa 1 (nominal): descarta lo evidente antes de escribir un byte.
        // No se confía en ella — la que decide es la validación por magic bytes.
        fileFilter: (req, file, cb) => {
            if (/^image\/(jpeg|png|webp)$/.test(file.mimetype)) return cb(null, true);
            cb(new Error('Solo se aceptan imágenes JPG, PNG o WebP.'));
        },
        // El tope se aplica DURANTE la escritura: multer aborta al superarlo,
        // así que un archivo de 5 GB nunca llega a ocupar 5 GB en disco.
        limits: { fileSize: COVER_UPLOAD_MAX_BYTES, files: 1 },
    }).single('file');
    return _coverUpload;
};

app.post('/api/experiences/:id/cover', requireAdminAccess, (req, res) => {
    // La Experience debe existir ANTES de aceptar bytes: si no, se rechaza sin
    // haber escrito nada en disco.
    const exp = readMook().experiences.find(e => e.id === req.params.id);
    if (!exp) return res.status(404).json({ error: 'La Experiencia no existe.' });

    coverUploader()(req, res, async (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(413).json({ error: 'La imagen supera el máximo de 5 MB.' });
            }
            return res.status(400).json({ error: err.message });
        }
        if (!req.file) return res.status(400).json({ error: 'No se recibió ninguna imagen.' });

        const tempPath = req.file.path;
        try {
            // Capa 2: MIME real por magic bytes. La extensión y el
            // Content-Type del cliente son declaraciones, no evidencia.
            const detected = await fileTypeFromFile(tempPath);
            const mime = detected?.mime ?? null;

            // Capa 3: dimensiones y ratio leídos de la cabecera real.
            const fh = await fsp.open(tempPath, 'r');
            let header;
            try {
                header = Buffer.alloc(Math.min(65536, req.file.size));
                await fh.read(header, 0, header.length, 0);
            } finally { await fh.close(); }

            const verdict = validateCover({ buffer: header, mime, size: req.file.size });
            if (!verdict.ok) {
                safeUnlink(tempPath);
                log(`[COVER_REJECT] exp=${exp.id} code=${verdict.code} mime=${mime ?? 'none'}`, 'SECURITY');
                const status = verdict.code === 'TOO_LARGE' ? 413
                    : verdict.code === 'MIME_NOT_ALLOWED' ? 415
                        : 400;
                return res.status(status).json({ error: verdict.error, code: verdict.code });
            }

            // La extensión la fija el MIME real, no el nombre que envió el cliente.
            const destDir = path.join(UPLOAD_DIR, 'experience-covers');
            if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

            const finalName = path.basename(req.file.filename, '.part') + extensionForMime(verdict.mime);
            const finalPath = path.join(destDir, finalName);

            // Cero overwrite: el nombre lleva timestamp + aleatorio, pero la
            // garantía no se deja a la probabilidad. `wx` falla si existe.
            fs.copyFileSync(tempPath, finalPath, fs.constants.COPYFILE_EXCL);
            safeUnlink(tempPath);

            const url = `/uploads/experience-covers/${finalName}`;
            log(`[COVER_UPLOAD] exp=${exp.id} url=${url} ${verdict.width}x${verdict.height} mime=${verdict.mime}`, 'SUCCESS');

            // Solo la URL canónica. No se toca el store: `imageUrl` cambia
            // cuando el operador guarda Información.
            return res.status(201).json({ url });
        } catch (e) {
            safeUnlink(tempPath);
            log(`[COVER_FAIL] exp=${req.params.id} error=${e.message}`, 'ERROR');
            return res.status(415).json({ error: 'La imagen no pudo procesarse. Puede estar corrupta o incompleta.' });
        }
    });
});

// ── Usuario (actor = sesión canónica; sin identidades del cliente) ──────────
app.get('/api/experiences', requireUserAuth, b2cEntitlementListGuard, (req, res) => {
    try { res.json(experienceStore.listPublishedFor(readMook(), req.user.id)); }
    catch (e) { res.status(500).json({ error: 'No se pudieron listar las Experiencias' }); }
});

// Landing (comprender ANTES de iniciar) — NO crea run.
app.get('/api/experiences/:id', requireUserAuth, b2cEntitlementGuard, (req, res) => {
    try { res.json(experienceStore.experienceDetail(readMook(), req.params.id, req.user.id)); }
    catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.post('/api/experiences/:id/run', requireUserAuth, b2cEntitlementGuard, async (req, res) => {
    try {
        const contentList = readJSON(DB_FILE);
        let out;
        await mutateMook((doc) => { out = experienceStore.startRun(doc, { userId: req.user.id, experienceId: req.params.id }); });
        const doc = readMook();
        if (out.created) {
            void emitExperienceStarted({ ...mookCtx(req), experienceId: out.run.experienceId, experienceVersionId: out.run.experienceVersionId, runId: out.run.id }, log);
            emitCurrentNodeStarted(doc, out.run, mookCtx(req));
        }
        res.status(out.created ? 201 : 200).json({ ...experienceStore.computeRouteView(doc, out.run, contentList), evidence: myEvidenceSummary(doc, out.run, req.user.id) });
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.get('/api/experiences/:id/route', requireUserAuth, b2cEntitlementGuard, (req, res) => {
    try {
        const doc = readMook();
        const run = doc.runs.find(r => r.userId === req.user.id && r.experienceId === req.params.id && r.status !== 'abandoned');
        if (!run) return res.status(404).json({ error: 'Sin run activo — inicia la Experiencia' });
        res.json({ ...experienceStore.computeRouteView(doc, run, readJSON(DB_FILE)), evidence: myEvidenceSummary(doc, run, req.user.id) });
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.post('/api/experiences/runs/:runId/nodes/:nodeId/complete', requireUserAuth, b2cEntitlementGuard, async (req, res) => {
    try {
        let out;
        await mutateMook((doc) => {
            const run = doc.runs.find(r => r.id === req.params.runId);
            if (!run) { const e = new Error('run no existe'); e.code = 'RUN_NOT_FOUND'; throw e; }
            if (run.userId !== req.user.id) { const e = new Error('no es tu run'); e.code = 'NOT_RUN_OWNER'; throw e; }
            const v = doc.versions.find(x => x.id === run.experienceVersionId);
            const node = experienceStore.versionNodes(v).find(n => n.id === req.params.nodeId);
            let leoInterchanges;
            if (node?.type === 'LEO') {
                leoInterchanges = countLeoInterchangesFor(run, node);
                experienceStore.attachLeoEvidenceRefs(doc, run.id, node.id, []); // los ids de leo_evidence se referencian, no se copian
            }
            out = experienceStore.completeNode(doc, run.id, req.params.nodeId, { leoInterchanges });
            out.nodeType = node?.type;
        });
        const docPost = readMook();
        const ctx = mookCtx(req);
        emitCompletionEvents(out, req.params.nodeId, out.nodeType, mookModuleIdOf(docPost, out.run, req.params.nodeId), ctx);
        if (out.nodeTransitioned) emitCurrentNodeStarted(docPost, out.run, ctx);
        res.json({ progress: out.progress, status: out.run.status });
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

// G4-05A-1: comprueba el acceso a la obra declarada antes de tomar el lock de
// MOOK. El snapshot solo se escribe si esta petición crea la evidencia. No
// concede acceso a nada y un fallo nunca impide entregar.
// G4-05A-2: lectura autoritativa, sin las cachés por réplica, y la elegibilidad
// de la obra queda fijada aquí junto con el acceso.
async function checkWorkAccess(userId, runId, nodeId) {
    let workRef = null;
    try {
        const fresh = (file) => { _jsonCache.delete(file); return readJSON(file); };
        const doc = experienceStore.normalizeMookStore(fresh(MOOK_DB));
        const run = doc.runs.find(r => r.id === runId);
        if (!run || run.userId !== userId || run.nodeStates?.[nodeId]?.status === 'completed') return null;
        const v = doc.versions.find(x => x.id === run.experienceVersionId);
        const declared = v ? experienceStore.productionWorkRef(v, nodeId) : null;
        if (!declared?.workRef || declared.issue) return null;
        workRef = declared.workRef;
        const blocked = workBlock(fresh(DB_FILE).find(c => c.id === workRef));
        if (blocked) return experienceStore.buildWorkAccess(workRef, { status: 403, via: blocked.toUpperCase(), body: { allowed: false } });
        rightsGate.invalidate();
        const d = await decideContentAccess(userId, workRef, { logDecision: false, readStore: fresh });
        return experienceStore.buildWorkAccess(workRef, d);
    } catch {
        return workRef ? experienceStore.buildWorkAccess(workRef, null) : null;
    }
}

app.post('/api/experiences/runs/:runId/nodes/:nodeId/evidence', requireUserAuth, b2cEntitlementGuard, async (req, res) => {
    try {
        let out;
        const workAccess = await checkWorkAccess(req.user.id, req.params.runId, req.params.nodeId);
        await mutateMook((doc) => {
            out = experienceStore.submitEvidence(doc, {
                runId: req.params.runId, nodeId: req.params.nodeId,
                userId: req.user.id, payload: req.body ?? {}, workAccess,
            });
        });
        // Reintento de la misma entrega inicial: misma evidencia, sin transición
        // de dominio y sin hechos. 200 (no 201) porque no se creó nada.
        if (!out.created) {
            return res.status(200).json({ evidenceId: out.evidence.id, review: out.evidence.review, progress: out.progress, status: out.run.status });
        }
        const docPost = readMook();
        const ctx = mookCtx(req);
        const modId = mookModuleIdOf(docPost, out.run, out.evidence.nodeId);
        void emitEvidenceSubmitted({ ...ctx, experienceId: out.evidence.experienceId, experienceVersionId: out.evidence.experienceVersionId, runId: out.run.id, nodeId: out.evidence.nodeId, nodeType: out.evidence.nodeType, moduleId: modId, evidenceId: out.evidence.id, requiresReview: out.evidence.requiresReview }, log);
        emitCompletionEvents(out, out.evidence.nodeId, out.evidence.nodeType, modId, ctx);
        emitCurrentNodeStarted(docPost, out.run, ctx);
        res.status(201).json({ evidenceId: out.evidence.id, review: out.evidence.review, progress: out.progress, status: out.run.status });
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

// ── Revisión humana (REVIEW-01 + REVIEW-IDENTITY-INTEGRATION-01A) ───────────
// Alcance del mediador derivado SOLO de autoridad canónica existente:
//   sesión firmada → usuario canónico activo → membership activa de mediador
//   (group.mediatorIds) → grupo → institución (group.organizationId).
// Con identidad legacy (modo off, o compat sin cookie: cabecera autoafirmada)
// el mediador sigue FAIL-CLOSED (403 MEDIATOR_SCOPE_GATED): la autoridad nueva
// exige la sesión canónica. Nada enviado por el cliente (userId, reviewerId,
// groupId, institutionId, rol, nombres de colegio) participa en la decisión.
// El rol administrador conserva su alcance global previo.
function mediatorReviewScope(req) {
    if (req.auth?.authMethod !== 'session') return { ok: false, reason: 'legacy_identity' };
    const me = normalizeUser(req.user);
    let groups;
    try { groups = readJSON(GROUPS_DB); } catch { groups = []; }
    const mine = (Array.isArray(groups) ? groups : [])
        .map(normalizeGroup)
        .filter(g => g && g.mediatorIds.includes(me.id))
        // Institución: si grupo y mediador declaran organizationId, deben coincidir.
        .filter(g => !g.organizationId || !me.organizationId || g.organizationId === me.organizationId);
    if (mine.length === 0) return { ok: false, reason: 'no_active_membership' };
    // V8.1-CLOSE-02 (G-02): revisar y consultar una producción es consulta
    // institucional individual (004 A2: D4 «para revisar, retroalimentar»).
    let a2;
    try { a2 = a2Gate(undefined, undefined, { mediatorId: me.id, pilot: true }); } catch { return { ok: false, reason: 'a2_unavailable' }; } // G-07: con su C005 · V9R-DEP1: función anterior a V9
    // El dueño de la producción debe ser miembro de uno de esos grupos y, si
    // ambos declaran institución, pertenecer a la misma que el grupo.
    let usersById;
    try { usersById = new Map(readJSON(USERS_DB).map(x => [x.id, x])); } catch { usersById = new Map(); }
    const allows = (ownerId) => a2.allows(ownerId) && mine.some(g => {
        if (!g.memberIds.includes(ownerId)) return false;
        const owner = usersById.get(ownerId);
        const ownerOrg = owner ? normalizeUser(owner).organizationId : null;
        return !g.organizationId || !ownerOrg || g.organizationId === ownerOrg;
    });
    return { ok: true, allows };
}

/** true (admin) | scope (mediador con alcance) | false (ya respondió 403). */
function requireReviewAccess(req, res) {
    const roles = req.user?.roles || [];
    if (roles.includes('administrador')) return true;
    if (isMediatorRole(req.user)) {
        const scope = mediatorReviewScope(req);
        if (scope.ok) return scope;
        if (scope.reason === 'a2_unavailable') {
            res.status(503).json({ error: 'No pudimos verificar las autorizaciones de seguimiento.', code: 'INDIVIDUAL_ACCESS_UNAVAILABLE' });
            return false;
        }
        res.status(403).json({
            error: 'La revisión para mediadores exige sesión canónica y membership activa como mediador en un grupo.',
            code: 'MEDIATOR_SCOPE_GATED',
        });
        return false;
    }
    res.status(403).json({ error: 'No autorizado para revisar producciones', code: 'REVIEW_FORBIDDEN' });
    return false;
}

/**
 * Autoriza al actor sobre UNA evidencia por el grupo de su dueño. Se evalúa
 * ANTES de mutar: una denegación no escribe nada. Si la evidencia no existe se
 * deja pasar para que el store responda 404 exactamente como hasta ahora.
 */
function requireReviewScope(req, res, evidenceId) {
    const access = requireReviewAccess(req, res);
    if (!access) return false;
    if (access === true) return true;
    const ev = readMook().evidence.find(e => e.id === evidenceId);
    if (ev && !access.allows(ev.userId)) {
        res.status(403).json({ error: REVIEW_FORBIDDEN_MSG, code: 'REVIEW_FORBIDDEN' });
        return false;
    }
    return true;
}

const REVIEW_FORBIDDEN_MSG = 'Esta producción no pertenece a un grupo donde tengas membership activa de mediador';

/**
 * SEC-MOOK-REVIEW-AUTHZ-01 — reautoriza DENTRO del lock de `mutateMook`, sobre
 * el documento que se va a escribir (leído del disco, sin caché) y con los
 * grupos releídos. `requireReviewScope` decide con la caché de 30 s de la
 * réplica: si la entrega aún no estaba en ella, la dejaba pasar y la escritura
 * la encontraba en disco. Lanzar aquí aborta antes de `writeJSON`: nada se
 * escribe. Mismos códigos y mensajes que el pre-chequeo (403).
 */
function assertReviewScopeInLock(req, doc, evidenceId) {
    const roles = req.user?.roles || [];
    if (roles.includes('administrador')) return;
    const fail = (code, message) => { const e = new Error(message); e.code = code; throw e; };
    if (!isMediatorRole(req.user)) fail('REVIEW_FORBIDDEN', 'No autorizado para revisar producciones');
    _jsonCache.delete(GROUPS_DB);
    const scope = mediatorReviewScope(req);
    if (!scope.ok && scope.reason === 'a2_unavailable') fail('INDIVIDUAL_ACCESS_UNAVAILABLE', 'No pudimos verificar las autorizaciones de seguimiento.');
    if (!scope.ok) fail('MEDIATOR_SCOPE_GATED', 'La revisión para mediadores exige sesión canónica y membership activa como mediador en un grupo.');
    const ev = doc.evidence.find(e => e.id === evidenceId);
    // Sin evidencia: el store responde 404 como hasta ahora.
    if (ev && !scope.allows(ev.userId)) fail('REVIEW_FORBIDDEN', REVIEW_FORBIDDEN_MSG);
}

// Identificación MÍNIMA permitida del participante: nombre del padrón canónico
// (sin correo, sin credenciales, sin colegio). Server-side, jamás del cliente.
function resolveParticipantName(userId) {
    try {
        const u = readJSON(USERS_DB).find(x => x.id === userId);
        return u?.nombre_completo ?? u?.nombre ?? null;
    } catch { return null; }
}

app.get('/api/experiences/review/queue', requireUserAuth, (req, res) => {
    try {
        const access = requireReviewAccess(req, res);
        if (!access) return;
        // Admin: bandeja global. Mediador: solo producciones de participantes de sus grupos.
        const ownerAllowed = access === true ? () => true : access.allows;
        res.json(experienceStore.reviewListView(readMook(), resolveParticipantName, ownerAllowed));
    } catch (e) { res.status(500).json({ error: 'No se pudo leer la cola de revisión' }); }
});

app.get('/api/experiences/review/:evidenceId/detail', requireUserAuth, (req, res) => {
    try {
        if (!requireReviewScope(req, res, req.params.evidenceId)) return;
        res.json(experienceStore.reviewDetailView(readMook(), req.params.evidenceId, resolveParticipantName));
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.post('/api/experiences/review/:evidenceId/feedback', requireUserAuth, async (req, res) => {
    try {
        if (!requireReviewScope(req, res, req.params.evidenceId)) return;
        let ev;
        await mutateMook((doc) => {
            assertReviewScopeInLock(req, doc, req.params.evidenceId);
            ev = experienceStore.addReviewFeedback(doc, req.params.evidenceId, { reviewerId: req.user.id, comment: req.body?.comment });
        });
        res.json({ id: ev.id, status: ev.review.status, historyCount: ev.history.length });
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.post('/api/experiences/review/:evidenceId/request-changes', requireUserAuth, async (req, res) => {
    try {
        if (!requireReviewScope(req, res, req.params.evidenceId)) return;
        let ev;
        await mutateMook((doc) => {
            assertReviewScopeInLock(req, doc, req.params.evidenceId);
            ev = experienceStore.requestChanges(doc, req.params.evidenceId, { reviewerId: req.user.id, comment: req.body?.comment });
        });
        log(`[MOOK] changes requested on ${ev.id}`);
        res.json({ id: ev.id, status: ev.review.status, historyCount: ev.history.length });
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

app.post('/api/experiences/review/:evidenceId', requireUserAuth, async (req, res) => {
    try {
        if (!requireReviewScope(req, res, req.params.evidenceId)) return;
        let ev;
        await mutateMook((doc) => {
            assertReviewScopeInLock(req, doc, req.params.evidenceId);
            ev = experienceStore.reviewEvidence(doc, req.params.evidenceId, {
                reviewerId: req.user.id,
                decision: req.body?.decision,
                feedback: req.body?.feedback,
            });
        });
        // El sujeto del hecho sigue siendo el participante (dueño de la evidencia);
        // el revisor queda explícito en el payload y la sesión es la del revisor.
        void emitEvidenceReviewed({ actorId: ev.userId, sessionId: req.auth?.sessionId ?? null, experienceId: ev.experienceId, experienceVersionId: ev.experienceVersionId, evidenceId: ev.id, reviewerId: req.user.id, decision: ev.review.decision }, log);
        log(`[MOOK] evidence reviewed: ${ev.id} -> ${ev.review.decision}`);
        res.json({ id: ev.id, review: ev.review });
        // G3-03: aditivo y posterior a la respuesta; nunca lanza ni espera.
        gamificationMook.onMookEvidenceReviewed(ev, { resolveUser: gamificationResolveUser, recognition: gamificationRecognition, log: (m) => log(m, 'WARN') });
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});

// Reenvío del participante tras ajustes solicitados — dueño derivado de sesión;
// la entrega anterior se conserva (append-only). Emite el tipo EXISTENTE
// evidence_submitted (flag dormant intacto; payload solo ids, sin contenido).
app.post('/api/experiences/evidence/:evidenceId/resubmit', requireUserAuth, b2cEntitlementGuard, async (req, res) => {
    try {
        let ev;
        await mutateMook((doc) => {
            ev = experienceStore.resubmitEvidence(doc, req.params.evidenceId, { userId: req.user.id, text: req.body?.text });
        });
        const docPost = readMook();
        const run = docPost.runs.find(r => r.id === ev.runId);
        void emitEvidenceSubmitted({ ...mookCtx(req), experienceId: ev.experienceId, experienceVersionId: ev.experienceVersionId, runId: ev.runId, nodeId: ev.nodeId, nodeType: ev.nodeType, moduleId: run ? mookModuleIdOf(docPost, run, ev.nodeId) : undefined, evidenceId: ev.id, requiresReview: ev.requiresReview }, log);
        res.json({ id: ev.id, status: ev.review.status, versionsCount: ev.versions.length });
    } catch (e) { res.status(mookErrStatus(e)).json({ error: e.message, code: e.code }); }
});
// --- END CHP-MOOK-01 -------------------------------------------------------

// ────────────────────────────────────────────────────────────────────────────
// CHP-ACCESS-PEDAGOGY-01D-B — IDENTIDAD DEL OBSERVADOR
//
// Resuelve quién mira, para decidir la visibilidad del material pedagógico.
// Mismo patrón que el resto del fichero: en compat/enforce manda la sesión
// firmada; en modo 'off' se conserva el contrato histórico (x-user-id). Nunca
// acepta una identidad por header cuando el modo de sesión lo prohíbe.
// ────────────────────────────────────────────────────────────────────────────
const PEDAGOGY_PRIVILEGED_ROLES = ['administrador', 'mediador'];

const pedagogyRolesOf = (user) => (Array.isArray(user?.roles)
    ? user.roles
    : (user?.role ? [user.role] : (user?.rol ? [user.rol] : [])));

async function resolveViewerPrincipal(req) {
    // Autoridad de máquina/operador (x-admin-secret file-only): ve todo.
    if (await isAdminRequest(req)) return { machine: true, user: null, roles: ['administrador'] };

    let userId = null;
    if (sessionIssuanceEnabled()) {
        const d = await sessionAuth.authenticate(req);
        if (d.ok) userId = d.userId;
    } else {
        userId = req.headers['x-user-id'] || null;
    }
    if (!userId) return { machine: false, user: null, roles: [] };

    const user = readJSON(USERS_DB).find(u => u.id === userId);
    if (!user || !isUserActive(user)) return { machine: false, user: null, roles: [] };
    return { machine: false, user, roles: pedagogyRolesOf(user) };
}

const viewerSeesPedagogy = (viewer) =>
    (viewer?.roles || []).some(r => PEDAGOGY_PRIVILEGED_ROLES.includes(r));

// CP-3D — lector de stores con alcance de UNA request: la primera lectura de
// cada store pasa por readJSON (caché TTL, sombra de identidad y fallbacks
// intactos) y las siguientes reutilizan ese mismo resultado. Sin estado global:
// cada llamada crea un Map nuevo que muere con la request.
// `derived(key, compute)` memoiza, con el MISMO ciclo de vida, valores que son
// función pura del snapshot (p. ej. los grupos normalizados).
function createRequestStoreReader() {
    const snapshot = new Map();
    const derivedValues = new Map();
    const readStore = (file) => {
        if (!snapshot.has(file)) snapshot.set(file, readJSON(file));
        return snapshot.get(file);
    };
    readStore.derived = (key, compute) => {
        if (!derivedValues.has(key)) derivedValues.set(key, compute());
        return derivedValues.get(key);
    };
    return readStore;
}

// --- CONTENT ROUTES ---
// CHP-ACCESS-PEDAGOGY-01D-B: el listado aplica el MISMO predicate que el
// preflight. Los lectores no ven material pedagógico independiente; mediador,
// administrador y la autoridad de máquina siguen viendo el catálogo completo.
// Los nodos de Experience (`standalone === false`) no se filtran nunca.
//
// CHP-CONTENT-PROTECTION-2026-01 CP-3 (R2): cada título conserva su metadata
// pública, pero sus localizadores editoriales (/uploads, salvo portada) solo
// viajan a quien tiene acceso a ese título. Veredicto por título = el mismo del
// autorizador estricto de /uploads: pedagogía por rol, el resto por
// decideContentAccess. La autoridad de máquina recibe el registro íntegro.
// La respuesta pasa a depender de la identidad: no-store (equipos compartidos).
// CP-3A: la evaluación por título no registra una línea por decisión; se emite
// una única línea resumen por request (solo contadores, sin ids ni rutas).
// CP-3D: las N decisiones comparten UN snapshot de stores de esta request
// (cada store se lee/parsea una vez, no una vez por título). Se crea aquí y
// se descarta al terminar: nunca sobrevive a la request.
async function catalogForViewer(items, viewer) {
    if (viewer.machine) return items;
    const userId = viewer.user?.id;
    const readStore = createRequestStoreReader();
    const out = [];
    let allowedCount = 0;
    const rightsExempt = isRightsExempt(viewer.user);
    for (const item of items) {
        // F2-A (P15): sin cubierta y metadatos autorizados la obra no se lista.
        if (item && typeof item.id === 'string' && rightsGate(item.id, 'cover_metadata', { exempt: rightsExempt, silent: true }).deny) continue;
        let allowed = false;
        if (userId && item && typeof item.id === 'string') {
            if (isPedagogyRestrictedItem(item)) {
                allowed = viewerSeesPedagogy(viewer);
            } else {
                const d = await decideContentAccess(userId, item.id, { logDecision: false, readStore });
                allowed = d.status === 200 && d.body?.allowed === true;
            }
        }
        if (allowed) allowedCount++;
        out.push(allowed ? item : withoutEditorialLocators(item));
    }
    if (userId) {
        log(`[CATALOG_ACCESS_FILTER] user=${userId} total=${items.length} allowed=${allowedCount} filtered=${items.length - allowedCount}`, 'ACCESS');
    }
    return out;
}

// CHP-CAT-01 B03 — idioma real del texto principal. El campo `texto_plano_url`
// se llama «español» por historia, pero un EPUB canónico declara su idioma en
// `book.json` (metadatos del propio EPUB). Se expone como `canonicalLanguage`
// en la respuesta, derivado y sin persistir: no se escribe en content.json ni
// se toca el artefacto. Memo por (id, huella canónica): una nueva versión del
// texto vuelve a leerse.
const LANGUAGE_TAG_RX = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;
const _canonicalLanguageMemo = new Map();
function withCanonicalLanguage(item) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || item.canonicalLanguage || !item.canonicalBookUrl) return item;
    // Nunca rompe el listado: un id no apto para ruta o un artefacto ilegible = sin dato.
    try {
        if (!isSafeCanonicalContentId(item.id) || item.canonicalBookUrl !== canonicalBookUrlFor(item.id)) return item;
        const key = `${item.id}|${item.canonicalFingerprint || ''}`;
        let lang = _canonicalLanguageMemo.get(key);
        if (lang === undefined) {
            const book = readPersistedCanonicalBook(UPLOAD_DIR, item.id);
            lang = typeof book?.language === 'string' && LANGUAGE_TAG_RX.test(book.language) ? book.language : null;
            _canonicalLanguageMemo.set(key, lang);
        }
        return lang ? { ...item, canonicalLanguage: lang } : item;
    } catch {
        return item;
    }
}

app.get('/api/content', libraryViewNoStore, async (req, res) => {
    try {
        const all = readJSON(DB_FILE);
        if (!Array.isArray(all)) return res.json(all);
        const viewer = await resolveViewerPrincipal(req);
        const visible = (viewerSeesPedagogy(viewer) ? all : all.filter(item => !isPedagogyRestrictedItem(item))).map(withCanonicalLanguage);
        return res.json(await catalogForViewer(visible, viewer));
    } catch (error) {
        res.status(500).json({ error: 'Failed to read database' });
    }
});

// --- FASE HARDENING E2: Preflight de Acceso a Contenido por ID ---
// GET /api/content/:id/access?userId=...
// Árbitro server-side mínimo. Responde { allowed: true } o { allowed: false, reason: '...' }
// No depende del reloj del cliente. Utiliza Date.now() del servidor.
// Identidad autenticada del request: COOKIE de sesión firmada en compat/enforce;
// en 'off', el contrato histórico x-user-id. (Antes inline en /access.)
async function authenticatedUserIdOf(req) {
    if (sessionIssuanceEnabled()) {
        const d = await sessionAuth.authenticate(req);
        return d.ok ? { ok: true, userId: d.userId } : { ok: false, status: d.status };
    }
    return { ok: true, userId: req.headers['x-user-id'] || null };
}

// CHP-CONTENT-CANONICAL-2026-01 3E.3 — la cadena de decisión de acceso a un título,
// extraída TAL CUAL del handler GET /api/content/:id/access para que /access y
// /api/content/:id/epub compartan una única autoridad (sin duplicar reglas).
// Devuelve { status, body } con exactamente las respuestas históricas de /access.
// G4-05A-1: `via` es la procedencia, solo para el servidor: nunca va en `body`.
/**
 * V9 F7-C4 — ¿la autorización de cuenta y lectura (A1) de esta cuenta fue RETIRADA o NEGADA en el registro de decisiones?
 * true | false | null (registro no verificable: no se concluye nada). El registro es de solo-añadir: la lectura se
 * conserva mientras el archivo no cambie (tamaño y fecha), así la decisión rige en las dos réplicas sin reinicio.
 * Pendiente o declarada sin verificar NO cuenta como retirada.
 */
// V9 BII-CLOSE-1 — un fallo técnico del registro no reabre lo retirado:
//  - si el registro deja de poder leerse o verificarse, rige la ÚLTIMA lectura verificada de esta réplica;
//  - si esta réplica nunca pudo verificarlo, devuelve 'unavailable' (el llamador cierra, con un aviso temporal);
//  - solo un despliegue SIN registro configurado no concluye nada (null).
let _a1WithdrawnCache = { key: null, gate: null };
function b2cAuthorizationWithdrawn(userId) {
    const p = process.env.CHP_A2_REGISTRY;
    if (!p) return null;
    try {
        const st = fs.statSync(p);
        const key = `${st.size}:${st.mtimeMs}`;
        if (_a1WithdrawnCache.key !== key) _a1WithdrawnCache = { key, gate: decisionGate() };
    } catch (e) {
        if (!_a1WithdrawnCache.gate) return 'unavailable';
        if (!_a1WithdrawnCache.warned) { _a1WithdrawnCache.warned = true; log(`[ACCESS] registro de decisiones no verificable (${e?.code || 'ERROR'}): rige la última lectura verificada`, 'ERROR'); }
    }
    const status = _a1WithdrawnCache.gate.status('A1', userId);
    return status === 'revoked' || status === 'denied';
}

async function decideContentAccess(userId, contentId, { logDecision = true, readStore = readJSON } = {}) {
    // CP-3A: `logDecision: false` silencia las líneas de decisión ([ACCESS],
    // [ACCESS_DECISION]) para la evaluación masiva del catálogo. Las líneas de
    // error/WARN se conservan. Mismo { status, body } con logging on/off.
    const say = logDecision ? log : () => {};
    // CP-3D: `readStore` permite al catálogo reutilizar un snapshot de stores
    // de UNA request (createRequestStoreReader). Default: readJSON, idéntico a hoy.
    // 1. Input guard
    if (!contentId || !userId) {
        return { status: 400, via: 'INVALID_INPUT', body: { allowed: false, reason: 'Parámetros incompletos.' } };
    }

    try {
        // 2. Verificar que el usuario existe
        const users = readStore(USERS_DB);
        const user = users.find(u => u.id === userId);
        if (!user) {
            return { status: 403, via: 'USER_NOT_FOUND', body: { allowed: false, reason: 'Usuario no encontrado.' } };
        }

        // V9 F7-C4: cuenta personal B2C cuya autorización de cuenta y lectura (A1) fue retirada o negada ⇒ no se abre
        // ningún contenido. No se borra nada: la cuenta, su suscripción y su historial se conservan.
        const a1Withdrawn = isPersonalB2cAccount(user) ? b2cAuthorizationWithdrawn(userId) : false;
        if (a1Withdrawn === true) {
            say(`[ACCESS] user ${userId} → content ${contentId} → DENIED via AUTHORIZATION_WITHDRAWN`, 'ACCESS');
            return { status: 403, via: 'AUTHORIZATION_WITHDRAWN', body: { allowed: false, errorCode: 'AUTHORIZATION_WITHDRAWN', reason: 'El acceso de esta cuenta está suspendido porque se retiró la autorización de tratamiento de datos. Escríbenos a contacto@chibaleteeditores.com.' } };
        }
        // V9 BII-CLOSE-1: registro configurado pero nunca verificable en esta réplica ⇒ no se puede saber si la
        // autorización sigue vigente: cierre temporal (no es una negativa definitiva ni borra nada).
        if (a1Withdrawn === 'unavailable') {
            say(`[ACCESS] user ${userId} → content ${contentId} → DENIED via AUTHORIZATION_REGISTRY_UNAVAILABLE`, 'ACCESS');
            return { status: 503, via: 'AUTHORIZATION_REGISTRY_UNAVAILABLE', body: { allowed: false, errorCode: 'AUTHORIZATION_REGISTRY_UNAVAILABLE', reason: 'No pudimos comprobar las autorizaciones de esta cuenta. Intenta de nuevo en unos minutos.' } };
        }

        // Jerarquía de acceso (orden de evaluación):
        // 1. ADMIN_ROLE          → total, sin restricciones
        // 2. MEDIATOR_ORG        → catálogo activo de la organización del mediador
        // 3. GROUP_ASSIGNMENT    → asignación pedagógica activa en cualquier grupo
        // 4. SCOPE_ENGINE        → reglas en access_db.json (scope: user > group > org)
        // 5. LEGACY_GROUP        → group.availableContentIds + vigencia
        // 6. LEGACY_ORG          → schoolConfig.availableContentIds + vigencia
        // 7. FALLBACK            → según ACCESS_FALLBACK_MODE (open | restricted)

        // 3. Admin: acceso total irrestricto
        // CHP-UI-PEDAGOGY-VISIBILITY-01: la decisión de rol (admin y mediador,
        // paso 6) vive en createPrivilegedContentAccess, compartida con
        // my-catalog. Mismo orden, mismas respuestas.
        const privilegedAccess = privilegedContentAccessFor(user);
        const privilegedDecision = privilegedAccess ? privilegedAccess(contentId) : null;
        if (privilegedDecision?.via === 'ADMIN_ROLE') {
            say(`[ACCESS] user ${userId} → content ${contentId} → GRANTED via ADMIN_ROLE`, 'ACCESS');
            return { status: 200, via: 'ADMIN_ROLE', body: { allowed: true, reason: 'Acceso administrativo total.' } };
        }

        // 4. Verificar que el contenido existe
        const contentList = readStore(DB_FILE);
        const content = contentList.find(c => c.id === contentId);
        if (!content) {
            return { status: 404, via: 'CONTENT_NOT_FOUND', body: { allowed: false, reason: 'Contenido no encontrado.' } };
        }

        // F2-A (P15): una obra bajo régimen de derechos sin lectura autorizada
        // no se sirve a nadie salvo administración (ya retornó arriba). Las
        // obras sin versión de derechos no pasan por aquí con efecto.
        if (rightsGate(contentId, 'subscription_reading', { silent: !logDecision }).deny) {
            say(`[ACCESS] user ${userId} → content ${contentId} → DENIED via RIGHTS_NOT_AUTHORIZED`, 'ACCESS');
            return { status: 403, via: 'RIGHTS_NOT_AUTHORIZED', body: { allowed: false, errorCode: 'RIGHTS_NOT_AUTHORIZED', reason: 'Esta obra no está autorizada para lectura.' } };
        }

        // 5. Helper de vigencia temporal server-side (árbitro real de tiempo)
        const now = Date.now();
        const isEntityActive = (startStr, endStr) => {
            if (!startStr && !endStr) return true;
            if (startStr && now < new Date(startStr).getTime()) return false;
            if (endStr   && now > new Date(endStr).getTime())   return false;
            return true;
        };

        // 6. Mediador: acceso ampliado dentro de su organización
        // DT-05: 'profesor' eliminado del modelo — solo 'mediador' es válido.
        // Decisión calculada arriba por createPrivilegedContentAccess.
        if (privilegedDecision) {
            const { via, school: mediatorSchool } = privilegedDecision;
            if (via === 'MEDIATOR_ORG') {
                say(`[ACCESS] user ${userId} → content ${contentId} → GRANTED via MEDIATOR_ORG (${mediatorSchool})`, 'ACCESS');
                return { status: 200, via: 'MEDIATOR_ORG', body: { allowed: true, reason: 'Acceso de mediador por catálogo institucional.' } };
            }
            if (via === 'MEDIATOR_ORG_RESTRICTION') {
                say(`[ACCESS] user ${userId} → content ${contentId} → DENIED via MEDIATOR_ORG_RESTRICTION (${mediatorSchool})`, 'ACCESS');
                return { status: 403, via: 'MEDIATOR_ORG_RESTRICTION', body: { allowed: false, reason: 'Contenido fuera del catálogo de tu institución.' } };
            }
            // Sin restricción institucional activa → acceso total (legado para mediadores sin configuración)
            say(`[ACCESS] user ${userId} → content ${contentId} → GRANTED via MEDIATOR_ROLE (sin restricción institucional)`, 'ACCESS');
            return { status: 200, via: 'MEDIATOR_ROLE', body: { allowed: true, reason: 'Acceso de mediador (sin restricciones institucionales activas).' } };
        }

        // CHP-ACCESS-PEDAGOGY-01D-B: llegados aquí el usuario NO es administrador
        // ni mediador (ambos retornaron arriba). El material pedagógico
        // independiente le está vedado por encima de asignaciones, scopes y
        // fallback legacy. Los nodos de Experience (`standalone === false`) no
        // son PEDAGOGY_RESTRICTED, así que siguen su camino habitual.
        if (isPedagogyRestrictedItem(content)) {
            say(`[ACCESS] user ${userId} → content ${contentId} → DENIED via PEDAGOGY_RESTRICTED`, 'ACCESS');
            return { status: 403, via: 'PEDAGOGY_RESTRICTED', body: { allowed: false, reason: 'Material pedagógico reservado a mediadores.' } };
        }

        // 6. Verificar excepción por asignación pedagógica (Aula Viva)
        // Los datos de assignments viven en progress_db.json como progreso,
        // y en groups_db.json embebidos. Buscamos si el usuario tiene una asignación activa
        // que incluya este contentId en cualquier grupo del que es miembro.
        const groups = readStore(GROUPS_DB);
        const userGroups = groups.filter(g => {
            const members = g.studentIds || g.memberIds || [];
            const mediators = g.mediatorIds || (g.teacherId ? [g.teacherId] : []);
            return members.includes(userId) || mediators.includes(userId);
        });

        // Buscar si hay assignments en progress_db que asignen este contenido al usuario
        // SQLite solo almacena progressMap — assignments/assignmentsMap no existen en el schema actual.
        const assignmentsArr = [];

        const hasAssignment = assignmentsArr.some(a =>
            a.contentId === contentId &&
            (a.studentId === userId || (a.groupId && userGroups.some(g => g.id === a.groupId)))
        );

        if (hasAssignment) {
            say(`[ACCESS] user ${userId} → content ${contentId} → GRANTED via GROUP_ASSIGNMENT`, 'ACCESS');
            return { status: 200, via: 'GROUP_ASSIGNMENT', body: { allowed: true, reason: 'Acceso por asignación pedagógica.' } };
        }

        // --- FASE E7: MOTOR DE ACCESO ESTRICTO POR SCOPES ---
        const scopeDecision = canUserAccessContent(userId, contentId, content, { logDecision, readStore });
        say(`[ACCESS_DECISION] User: ${userId} | Content: ${contentId} | Allowed: ${scopeDecision.allowed} | Reason: ${scopeDecision.reason}`, 'ACCESS_ENGINE');
        
        if (!scopeDecision.legacyFallback) {
            // El Scope Engine dictaminó en modo estricto.
            if (scopeDecision.allowed) {
                return { status: 200, via: scopeDecision.via, body: { allowed: true, reason: scopeDecision.reason } };
            } else {
                return { status: 403, via: scopeDecision.via, body: { allowed: false, reason: scopeDecision.reason } };
            }
        }
        // Si hay legacyFallback, continuamos con las políticas heredadas (Fase 5/6)

        // 7. Evaluar reglas de acceso por grupo
        let unionAccess = null;
        let hasAnyActiveGroupRule = false;
        const groupCatalogIds = new Set(); // G4-05A-2: separa grupo de organización en `via`

        for (const g of userGroups) {
            if (!isEntityActive(g.accessStartsAt, g.accessEndsAt)) continue;

            const available = g.availableContentIds;
            const collections = g.collectionIds;

            // Sin regla explícita: este grupo no aporta ni restringe (continúa con legacy)
            if (available === undefined && (!collections || collections.length === 0)) continue;

            hasAnyActiveGroupRule = true;

            if (available === 'all') {
                // Shortcut: acceso total explícito desde cualquier grupo activo
                say(`[ACCESS] user ${userId} → content ${contentId} → GRANTED via GROUP_ALL (${g.id})`, 'ACCESS');
                return { status: 200, via: 'GROUP_ALL', body: { allowed: true, reason: 'Acceso total por grupo activo.' } };
            }

            let effectiveIds = [];
            if (Array.isArray(available)) effectiveIds = [...available];
            if (Array.isArray(collections) && collections.length > 0) {
                const extra = resolveCollectionContentIds(collections, readStore);
                effectiveIds = [...new Set([...effectiveIds, ...extra])];
            }

            if (effectiveIds.length > 0) {
                effectiveIds.forEach(id => groupCatalogIds.add(id));
                if (unionAccess === null) {
                    unionAccess = [...effectiveIds];
                } else {
                    // Unión de IDs de múltiples grupos
                    for (const cId of effectiveIds) {
                        if (!unionAccess.includes(cId)) unionAccess.push(cId);
                    }
                }
            }
            // Si available/collections están vacíos pero el grupo es activo, 
            // no aporta nada al unionAccess pero cuenta como "activo" (bloqueante si no hay más grupos)
        }

        // 8. Evaluar acceso por organización (SchoolConfig)
        const schoolName = user.colegio || user.school || '';
        if (schoolName) {
            try {
                const schoolConfigs = readStore(SCHOOL_CONFIGS_DB);
                const schoolConfig = Array.isArray(schoolConfigs)
                    ? schoolConfigs.find(s => s.schoolName === schoolName)
                    : schoolConfigs[schoolName];

                if (schoolConfig) {
                    const orgAccess = schoolConfig.availableContentIds;
                    if (isEntityActive(schoolConfig.accessStartsAt, schoolConfig.accessEndsAt)) {
                        if (orgAccess === 'all') {
                            say(`[ACCESS] user ${userId} → content ${contentId} → GRANTED via ORG_ALL (${schoolName})`, 'ACCESS');
                            return { status: 200, via: 'ORG_ALL', body: { allowed: true, reason: 'Acceso total por organización.' } };
                        }
                        if (Array.isArray(orgAccess) && orgAccess.length > 0) {
                            if (unionAccess === null) {
                                unionAccess = [...orgAccess];
                            } else if (Array.isArray(unionAccess)) {
                                for (const cId of orgAccess) {
                                    if (!unionAccess.includes(cId)) unionAccess.push(cId);
                                }
                            }
                            hasAnyActiveGroupRule = true;
                        }
                    }
                }
            } catch (e) {
                log(`[access-check] Error reading school_configs: ${e.message}`, 'WARN');
                // Si no podemos leer la config del colegio, no bloqueamos — comportamiento seguro/legacy
            }
        }

        // 9. Veredicto final
        if (!hasAnyActiveGroupRule) {
            if (ACCESS_FALLBACK_MODE === 'restricted') {
                say(`[ACCESS] user ${userId} → content ${contentId} → DENIED via LEGACY_NO_RULES (restricted mode)`, 'ACCESS');
                return { status: 403, via: 'LEGACY_NO_RULES', body: { allowed: false, reason: 'Acceso restringido: sin catálogo activo para este usuario.' } };
            }
            say(`[ACCESS] user ${userId} → content ${contentId} → GRANTED via LEGACY_OPEN (no active rules)`, 'ACCESS');
            return { status: 200, via: 'LEGACY_OPEN', body: { allowed: true, reason: 'Sin restricciones comerciales activas (modo legacy).' } };
        }

        if (unionAccess !== null && Array.isArray(unionAccess)) {
            if (unionAccess.includes(contentId)) {
                say(`[ACCESS] user ${userId} → content ${contentId} → GRANTED via GROUP_CATALOG`, 'ACCESS');
                return { status: 200, via: groupCatalogIds.has(contentId) ? 'GROUP_CATALOG' : 'ORG_CATALOG', body: { allowed: true, reason: 'Contenido en catálogo autorizado del grupo.' } };
            } else {
                say(`[ACCESS] user ${userId} → content ${contentId} → DENIED via CATALOG_RESTRICTION`, 'ACCESS');
                return { status: 403, via: 'CATALOG_RESTRICTION', body: { allowed: false, reason: 'Contenido fuera de tu catálogo autorizado.' } };
            }
        }

        // Todos los grupos activos tenían bloqueo total ([]) → acceso denegado
        say(`[ACCESS] user ${userId} → content ${contentId} → DENIED via GROUP_BLOCK`, 'ACCESS');
        return { status: 403, via: 'GROUP_BLOCK', body: { allowed: false, reason: 'Acceso bloqueado por reglas del grupo.' } };

    } catch (err) {
        log(`[access-check] Error inesperado: ${err.message}`, 'ERROR');
        // UX-3B: distinguir error técnico (500 + errorCode ACCESS_CHECK_FAILED)
        // de denegación legítima (403 + errorCode ACCESS_DENIED). El frontend
        // los muestra distinto: error técnico ofrece reintentar, denegación
        // dice "no tienes acceso". Mantenemos `allowed: false` por compat.
        return { status: 500, via: 'ACCESS_CHECK_FAILED', body: {
            allowed:   false,
            errorCode: 'ACCESS_CHECK_FAILED',
            reason:    'Error de servidor al verificar acceso.',
        } };
    }
}

app.get('/api/content/:id/access', async (req, res) => {
    const { id: contentId } = req.params;
    const { userId } = req.query;

    // --- Anti-Spoofing de userId ---
    // CHP-IDDB-M1-A: la identidad autenticada es la COOKIE de sesión firmada en
    // compat/enforce (el navegador ya no envía x-user-id); en 'off' se conserva
    // el contrato histórico (x-user-id). El query `userId` debe coincidir con la
    // identidad autenticada — nunca es autoridad por sí mismo.
    const ident = await authenticatedUserIdOf(req);
    if (!ident.ok) return res.status(ident.status).json({ allowed: false, reason: 'Sesión no válida.' });
    const sessionUserId = ident.userId;
    if (!sessionUserId || sessionUserId !== userId) {
        return res.status(401).json({ allowed: false, reason: 'Sesión no válida.' });
    }

    const decision = await decideContentAccess(userId, contentId);
    return res.status(decision.status).json(decision.body);
});


// ────────────────────────────────────────────────────────────────────────────
// CHP-CONTENT-CANONICAL-2026-01 3E.3 — EPUB ORIGINAL AUTORIZADO
//
// Única vía para obtener el .epub fuente (el GET público /uploads/**.epub está
// bloqueado). El cliente solo envía el contentId; la ruta sale del registro.
//   sin sesión → 401 · sin registro o sin epub_url → 404 · sin acceso → 403
//   epub_url fuera de /uploads/<id>/, no-.epub, traversal o no regular → 404
//   con acceso → 200 application/epub+zip, Content-Length, private.
// Autoridad: decideContentAccess (la misma de /api/content/:id/access).
// Sin Range en v1 (descarga completa).
// ────────────────────────────────────────────────────────────────────────────
app.get('/api/content/:id/epub', async (req, res) => {
    const { id: contentId } = req.params;
    try {
        const ident = await authenticatedUserIdOf(req);
        if (!ident.ok || !ident.userId) return res.status(ident.status && ident.status !== 200 ? ident.status : 401).json({ error: 'Sesión no válida.' });
        const userId = ident.userId;

        const content = readJSON(DB_FILE).find(c => c && c.id === contentId);
        if (!content || typeof content.epub_url !== 'string' || !content.epub_url) {
            return res.status(404).json({ error: 'Este contenido no tiene EPUB original.' });
        }

        const decision = await decideContentAccess(userId, contentId);
        if (decision.status !== 200 || !decision.body?.allowed) {
            const status = decision.status === 500 ? 500 : (decision.status === 404 ? 404 : 403);
            log(`[EPUB_ORIGINAL] contentId=${contentId} user=${userId} → ${status}`, 'ACCESS');
            return res.status(status).json({ error: decision.body?.reason || 'No tienes acceso a este contenido.' });
        }

        // La ruta sale SOLO del registro: dentro de /uploads/<contentId>/, .epub, regular.
        const url = content.epub_url;
        const rel = url.startsWith('/uploads/') ? url.slice('/uploads/'.length) : null;
        const abs = rel ? path.resolve(UPLOAD_DIR, rel) : null;
        const relCheck = abs ? path.relative(path.resolve(UPLOAD_DIR), abs) : '..';
        let stat = null;
        if (abs && !relCheck.startsWith('..') && !path.isAbsolute(relCheck)
            && uploadOwnerOfRel(relCheck) === contentId && /\.epub$/i.test(abs)) {
            try { stat = fs.lstatSync(abs); } catch (_e) { stat = null; }
        }
        if (!stat || !stat.isFile()) {
            log(`[EPUB_ORIGINAL] contentId=${contentId} epub_url no servible (${url})`, 'WARN');
            return res.status(404).json({ error: 'El EPUB original no está disponible.' });
        }

        log(`[EPUB_ORIGINAL] contentId=${contentId} user=${userId} bytes=${stat.size}`, 'ACCESS');
        res.set({
            'Content-Type': 'application/epub+zip',
            'Content-Length': String(stat.size),
            'Cache-Control': 'private, no-cache',
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `inline; filename="${contentId}.epub"`,
        });
        const stream = fs.createReadStream(abs);
        stream.on('error', (e) => {
            log(`[EPUB_ORIGINAL] contentId=${contentId} error de lectura: ${e.message}`, 'ERROR');
            if (!res.headersSent) res.status(500).end(); else res.destroy(e);
        });
        stream.pipe(res);
    } catch (e) {
        log(`[EPUB_ORIGINAL] contentId=${contentId} error inesperado: ${e.message}`, 'ERROR');
        if (!res.headersSent) res.status(500).json({ error: 'Error de servidor al preparar el EPUB.' });
    }
});


// ────────────────────────────────────────────────────────────────────────────
// CHP-ACCESS-PEDAGOGY-01D-B — AUTORIZADOR DE ASSETS PARA EL EDGE
//
// El edge sigue resolviendo /uploads/ con `alias` y sirviendo los bytes él
// mismo; solo consulta este endpoint por `auth_request` antes de entregarlos.
// Node no lee el fichero, no lo proxya y no devuelve metadata: solo veredicto.
//
//   general / público / Experience / compartido / no mapeado → 204 (sin sesión)
//   pedagogía independiente + sin sesión                      → 401
//   pedagogía independiente + lector                          → 403
//   pedagogía independiente + mediador o administrador        → 204 + X-CHP-Cache
//   ruta inválida o traversal                                 → 404
//   error técnico                                             → 500
//
// La location que lo publica es `internal`: inalcanzable desde internet.
// ────────────────────────────────────────────────────────────────────────────
// CP-1 — modo estricto: veredicto por contenido dueño (decideContentAccess),
// compartido por el autorizador del edge y el `express.static` de Node.
//   público → 204 (caché pública) · sin sesión → 401 · sin acceso / no mapeado
//   / .epub → 403 · autorizado → 204 + X-CHP-Cache: private
async function strictUploadVerdict(req, uploadPath) {
    const viewer = await resolveViewerPrincipal(req);
    const banner = readJSON(LANDING_BANNER_DB);
    const verdict = await decideUploadAssetAccess(uploadPath, {
        contentList: readJSON(DB_FILE),
        publicPaths: (Array.isArray(banner) ? banner : []).map(s => s?.imageUrl).filter(u => typeof u === 'string'),
        viewer,
        seesPedagogy: viewerSeesPedagogy,
        canAccessContent: async (userId, contentId) => {
            const d = await decideContentAccess(userId, contentId);
            return d.status === 200 && d.body?.allowed === true;
        },
    });
    const D = UPLOAD_ASSET_DECISION;
    // F2-A (P15): la portada de una obra bajo régimen sin cubierta autorizada
    // deja de ser pública, y su audio TTS pregenerado exige TTS autorizado.
    // La lectura del resto de assets ya pasó por decideContentAccess.
    const rightsExempt = !!viewer.machine || isRightsExempt(viewer.user);
    if (verdict.decision === D.PUBLIC && !rightsExempt && rightsStore.rightsEnforcementMode() !== 'off') {
        const coverOwners = readJSON(DB_FILE).filter(c => c && typeof c.portada_url === 'string'
            && normalizeUploadRequestPath(c.portada_url).path === uploadPath);
        if (coverOwners.some(c => rightsGate(c.id, 'cover_metadata').deny)) {
            log(`[uploads-authz] RIGHTS_COVER contentId=${coverOwners[0].id} user=${viewer.user?.id ?? '-'}`, 'ACCESS');
            return { status: 403 };
        }
    }
    if (verdict.decision === D.AUTHORIZED && !rightsExempt && verdict.contentId
        && uploadPath.startsWith('/uploads/audio/') && rightsGate(verdict.contentId, 'tts').deny) {
        log(`[uploads-authz] RIGHTS_TTS contentId=${verdict.contentId} user=${viewer.user?.id ?? '-'}`, 'ACCESS');
        return { status: 403 };
    }
    if (verdict.decision === D.PUBLIC) return { status: 204, private: false };
    if (verdict.decision === D.AUTHORIZED) return { status: 204, private: true };
    if (verdict.decision === D.UNAUTHENTICATED) return { status: 401 };
    log(`[uploads-authz] ${verdict.reason} contentId=${verdict.contentId ?? '-'} user=${viewer.user?.id ?? '-'}`, 'ACCESS');
    return { status: 403 };
}

app.get(UPLOADS_AUTHZ_PATH, async (req, res) => {
    try {
        const normalized = normalizeUploadRequestPath(req.get('x-original-uri') || '');
        if (!normalized.ok) {
            log(`[uploads-authz] URI rechazada (${normalized.reason})`, 'ACCESS');
            return res.status(404).end();
        }

        if (UPLOADS_AUTHZ_STRICT) {
            const v = await strictUploadVerdict(req, normalized.path);
            if (v.private) res.set('X-CHP-Cache', 'private');
            return res.status(v.status).end();
        }

        // 3E.3: el EPUB fuente NUNCA es un asset público: solo
        // GET /api/content/:id/epub (autorizado) lo entrega. 403 (no 404):
        // auth_request solo propaga 401/403; cualquier otro código sería un 500.
        if (/\.epub$/i.test(normalized.path)) return res.status(403).end();

        // Solo la pedagogía independiente exige identidad. Todo lo demás
        // conserva EXACTAMENTE su comportamiento público actual.
        if (classifyUploadPath(normalized.path, readJSON(DB_FILE)) !== 'PEDAGOGY_RESTRICTED') {
            return res.status(204).end();
        }

        const viewer = await resolveViewerPrincipal(req);
        if (!viewer.machine && !viewer.user) return res.status(401).end();
        if (!viewerSeesPedagogy(viewer)) return res.status(403).end();

        // Autorizado: el edge no debe publicarlo en cachés compartidas.
        res.set('X-CHP-Cache', 'private');
        return res.status(204).end();
    } catch (e) {
        log(`[uploads-authz] Error inesperado: ${e.message}`, 'ERROR');
        return res.status(500).end();
    }
});


// DELETE CONTENT — M1: with full physical file cleanup
// requireAdminRole ya está aplicado via app.use('/api/content', requireAdminRole) arriba.
app.delete('/api/content/:id', async (req, res) => {
    const { id } = req.params;
    const actorId = req.headers['x-user-id'] ?? 'unknown';
    log(`[DELETE_START] contentId=${id} actor=${actorId}`, 'INFO');

    // Guard: reject path traversal
    if (!id || /[\\/.]{2,}|[^a-zA-Z0-9_-]/.test(id)) {
        return res.status(400).json({ error: 'Invalid content ID' });
    }

    try {
        const contentList = readJSON(DB_FILE);
        const itemIndex = contentList.findIndex(c => c.id === id);

        if (itemIndex === -1) {
            log(`Content not found in DB: ${id}`, 'WARN');
            return res.status(404).json({ error: 'Content not found' });
        }

        // CHP-MOOK-STUDIO-01 (UX C13): contenido referenciado por una versión
        // PUBLICADA de una Experiencia no se elimina — la referencia canónica
        // quedaría rota para participantes en curso (incluidas archivadas,
        // cuyos runs activos aún terminan su recorrido).
        try {
            const mook = readMook();
            const usedBy = [];
            for (const v of mook.versions) {
                if (v.status !== 'published') continue;
                const expOwner = mook.experiences.find(e => e.id === v.experienceId);
                for (const n of experienceStore.versionNodes(v)) {
                    if (n.resourceRef === id) usedBy.push({ experience: expOwner?.title ?? v.experienceId, version: v.version, node: n.title });
                }
            }
            if (usedBy.length > 0) {
                log(`[DELETE_BLOCKED] contentId=${id} usado por ${usedBy.length} nodo(s) de Experiencia publicada`, 'WARN');
                return res.status(409).json({ error: 'Este contenido está siendo utilizado en una Experiencia publicada.', usedBy });
            }
        } catch { /* si el store MOOK no es legible, el borrado sigue su camino histórico */ }

        const item = contentList[itemIndex];

        // 3D.3-R4 — propiedad por subárbol: DELETE de <id> solo borra lo que vive
        // bajo /uploads/<id>/ y que ningún OTRO registro referencia. Ante la duda
        // se conservan archivos de más (sin GC nuevo): nunca se pierden datos ajenos.
        const otherRefs = uploadReferencesExcept(contentList, id);
        const removedUrls = new Set();
        const removedPrefixes = [];

        // Helper: safely resolve a /uploads/... URL to an absolute path and unlink
        // UPLOAD_DIR = .../public/uploads; stored URLs are /uploads/filename
        // So: resolve one level up from UPLOAD_DIR (.../public) + rel (uploads/filename)
        const safeUnlinkUrl = (relUrl) => {
            if (!relUrl || typeof relUrl !== 'string') return;
            if (uploadOwnerOfUrl(relUrl) !== id) {
                log(`[DELETE_KEEP_FOREIGN] contentId=${id} url=${relUrl} owner=${uploadOwnerOfUrl(relUrl) || '(root)'}`, 'WARN');
                return;
            }
            if (otherRefs.has(relUrl)) {
                log(`[DELETE_KEEP_SHARED] contentId=${id} url=${relUrl} referencedBy=${otherRefs.get(relUrl).join(',')}`, 'WARN');
                return;
            }
            removedUrls.add(relUrl);
            const rel = relUrl.replace(/^\/+/, ''); // strip leading slash
            const base = path.resolve(UPLOAD_DIR, '..'); // .../public
            const abs = path.resolve(base, rel);
            // Guard against path traversal
            if (!abs.startsWith(base + path.sep) && abs !== base) return;
            safeUnlink(abs);
        };

        // 1. Clean individual URL-referenced files
        const urlFields = ['portada_url', 'texto_plano_url', 'texto_ingles_url', 'texto_portugues_url', 'url_recurso', 'epub_url'];
        urlFields.forEach(f => safeUnlinkUrl(item[f]));

        // 2. Clean illustrations array
        if (Array.isArray(item.ilustraciones_url)) {
            item.ilustraciones_url.forEach(u => safeUnlinkUrl(u));
        }

        // 3. Clean main content folder: /uploads/<id>/ — salvo que otro registro
        //    siga usando algo de ese subárbol (3D.3-R4: se retiene completo).
        const contentDir = path.join(UPLOAD_DIR, id);
        const contentDirReferrers = externalReferrersUnder(otherRefs, `/uploads/${id}/`);
        if (contentDirReferrers.length > 0) {
            log(`[DELETE_KEEP_SUBTREE] contentId=${id} dir=/uploads/${id}/ referencedBy=${contentDirReferrers.join(',')}`, 'WARN');
        } else if (fs.existsSync(contentDir)) {
            removedPrefixes.push(`/uploads/${id}/`);
            try {
                fs.rmSync(contentDir, { recursive: true, force: true });
                log(`Deleted content dir: ${contentDir}`, 'DEBUG');
            } catch (e) {
                log(`Failed to delete dir ${contentDir}: ${e.message}`, 'ERROR');
            }
        }

        // 4. Clean TTS audio folder: /uploads/audio/<id>/ (misma regla de subárbol)
        const audioDir = path.join(UPLOAD_DIR, 'audio', id);
        const audioDirReferrers = externalReferrersUnder(otherRefs, `/uploads/audio/${id}/`);
        if (audioDirReferrers.length > 0) {
            log(`[DELETE_KEEP_SUBTREE] contentId=${id} dir=/uploads/audio/${id}/ referencedBy=${audioDirReferrers.join(',')}`, 'WARN');
        } else if (fs.existsSync(audioDir)) {
            removedPrefixes.push(`/uploads/audio/${id}/`);
            try {
                fs.rmSync(audioDir, { recursive: true, force: true });
                log(`Deleted audio dir: ${audioDir}`, 'DEBUG');
            } catch (e) {
                log(`Failed to delete audio dir ${audioDir}: ${e.message}`, 'ERROR');
            }
        }

        // 5. Clean Leo context folder: /uploads/leo_context/<id>/
        const leoDir = path.join(UPLOAD_DIR, 'leo_context', id);
        if (fs.existsSync(leoDir)) {
            try {
                fs.rmSync(leoDir, { recursive: true, force: true });
                log(`Deleted leo_context dir: ${leoDir}`, 'DEBUG');
            } catch (e) {
                log(`Failed to delete leo_context dir ${leoDir}: ${e.message}`, 'ERROR');
            }
        }

        // 6. Evict deleted URLs from uploadHashIndex to prevent stale dedup hits
        //    (3D.3-R4: solo lo que de verdad se borró; lo retenido sigue siendo válido.
        //    La otra réplica no se entera: resolveLiveDedupHit descarta sus entradas viejas.)
        for (const [key, indexedUrl] of uploadHashIndex) {
            if (removedUrls.has(indexedUrl) || removedPrefixes.some(p => indexedUrl.startsWith(p))) uploadHashIndex.delete(key);
        }

        // 7. Remove DB record — done last, after cleanup (atomic cross-container)
        await withFileLock(DB_FILE, () => {
            _jsonCache.delete(DB_FILE);
            const freshList = readJSON(DB_FILE);
            const freshIdx = freshList.findIndex(c => c.id === id);
            if (freshIdx !== -1) freshList.splice(freshIdx, 1);
            writeJSON(DB_FILE, freshList);
        }, 'contentLock');
        log(`[DELETE_SUCCESS] contentId=${id} actor=${actorId}`, 'SUCCESS');

        res.json({ success: true, message: 'Content deleted successfully' });

    } catch (error) {
        log(`[DELETE_FAIL] contentId=${id} actor=${actorId} error=${error.message}`, 'ERROR');
        res.status(500).json({ error: error.message });
    }
});


// UPLOAD CONFIG - Guardado Inicial a TEMP
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, TEMP_DIR);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        const name = path.basename(file.originalname, ext).replace(/[^a-z0-9]/gi, '_').toLowerCase();
        cb(null, name + '-' + uniqueSuffix + ext);
    }
});

// CHP-CONTENT-CANONICAL-2026-01 3C.2 — EPUB (solo /api/upload lo acepta; el
// resto de consumidores de `upload` lo rechaza en su capa 2 por categoría).
// Capa 1: extensión + MIME declarado coherente. Capas 2 y 3 en el handler:
// magic (application/epub+zip) y estructura real (import + materialización).
const EPUB_UPLOAD_MIME_TYPES = new Set(['application/epub+zip', 'application/octet-stream']);
const EPUB_MIME = 'application/epub+zip';

// Filtro Nominal (Capa 1)
const fileFilter = (req, file, cb) => {
    if (path.extname(file.originalname).toLowerCase() === '.epub') {
        if (EPUB_UPLOAD_MIME_TYPES.has(file.mimetype)) return cb(null, true);
        return cb(new Error(`Tipo nominal no permitido: ${file.originalname}`));
    }
    const allowedExtensions = /pdf|txt|jpeg|jpg|png|webp|gif|mp3|wav|mp4|webm/;
    const allowedMimeTypes = /application\/pdf|text\/plain|image\/.*|audio\/.*|video\/.*/;

    const extname = allowedExtensions.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedMimeTypes.test(file.mimetype);

    if (mimetype && extname) {
        return cb(null, true);
    } else {
        cb(new Error(`Tipo nominal no permitido: ${file.originalname}`));
    }
};

// Límite duro defensivo de uploads. NO es un límite editorial artificial —
// es la frontera contra abuso (DoS por upload masivo / disco lleno). 2 GiB
// cubre con holgura ecosistemas editoriales reales: EPUB ilustrados,
// audiolibros completos, PDFs grandes, ZIPs de galerías. Si en el futuro
// se necesita más, subir aquí y en `client_max_body_size` de nginx
// simultáneamente — son los dos extremos de la misma cadena.
//
// Stack de defensa que se mantiene sobre el archivo aun bajo este límite:
//   - diskStorage: el archivo NUNCA se carga entero en RAM.
//   - fileFilter (capa 1): rechaza extensiones/MIMEs no permitidos antes
//     de que multer comience a escribir.
//   - magic numbers (capa 2): valida el contenido binario tras escribir.
//   - hash con stream: dedup sin cargar en RAM.
//   - safeUnlink en cualquier rama de error: no quedan huérfanos en TEMP.
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

const upload = multer({
    storage,
    fileFilter,
    limits: { fileSize: MAX_UPLOAD_BYTES },
});


// UPLOAD CON VALIDACIÓN BINARIA (Capa 2)
app.post('/api/upload', (req, res) => {
    const actorId = req.headers['x-user-id'] ?? 'unknown';
    const parentId = req.query.parentId ?? 'none';
    const startedAt = Date.now();
    log(`[UPLOAD_START] actor=${actorId} parentId=${parentId}`, 'INFO');

    // Observabilidad de aborto: si el cliente cierra la conexión a mitad
    // del stream (red caída, usuario cancela tab) queda log explícito.
    // multer detiene la escritura automáticamente; este handler solo
    // registra el evento.
    let abortedByClient = false;
    req.on('aborted', () => {
        abortedByClient = true;
        const elapsed = Date.now() - startedAt;
        log(`[UPLOAD_ABORTED] actor=${actorId} parentId=${parentId} durationMs=${elapsed}`, 'WARN');
    });

    upload.single('file')(req, res, async (err) => {
        if (err) {
            const elapsed = Date.now() - startedAt;
            // LIMIT_FILE_SIZE es el código estable de multer para superar
            // `limits.fileSize`. Lo distinguimos del resto porque el mensaje
            // técnico ("File too large") no le sirve al admin — necesita
            // saber el tope real configurado para decidir si insistir.
            if (err.code === 'LIMIT_FILE_SIZE') {
                const limitMB = Math.round(MAX_UPLOAD_BYTES / (1024 * 1024));
                log(`[UPLOAD_FAIL] actor=${actorId} reason=size_limit limitMB=${limitMB} durationMs=${elapsed}`, 'WARN');
                return res.status(413).json({
                    error: `El archivo supera el tope técnico de seguridad (${limitMB} MB). Si es un asset editorial legítimo, contacta al equipo para revisar el tope.`,
                    code: 'LIMIT_FILE_SIZE',
                    limitMB,
                });
            }
            log(`[UPLOAD_FAIL] actor=${actorId} reason=middleware error=${err.message} durationMs=${elapsed}`, 'ERROR');
            return res.status(400).json({ error: err.message });
        }
        if (!req.file) {
            const elapsed = Date.now() - startedAt;
            log(`[UPLOAD_FAIL] actor=${actorId} reason=no_file durationMs=${elapsed}`, 'WARN');
            return res.status(400).json({ error: 'No file uploaded' });
        }

        const tempPath = req.file.path;
        const sizeMB = (req.file.size / (1024 * 1024)).toFixed(2);

        try {
            // Verificar Magic Numbers reales
            const fileTypeInfo = await fileTypeFromFile(tempPath);
            const rawExt = path.extname(req.file.originalname).toLowerCase().replace('.', '');
            const expectedCategory = rawExt === 'epub' ? 'epub' : getExpectedCategoryFromExtension(rawExt);

            let isValid = false;

            if (expectedCategory === 'epub') {
                // Capa 2 (magic) + capa 3: el mismo pipeline que POST /api/content,
                // en memoria y sin escribir nada. Un ZIP cualquiera no pasa.
                const epubCheck = fileTypeInfo?.mime === EPUB_MIME ? validateEpubUpload(tempPath, actorId) : { ok: false };
                if (epubCheck.code === 'EPUB_SCRIPTED') {
                    safeUnlink(tempPath);
                    return res.status(415).json({ error: EPUB_SCRIPTED_MESSAGE, code: 'EPUB_SCRIPTED' });
                }
                isValid = epubCheck.ok;
            } else if (expectedCategory === 'text') {
                // TXT: file-type no reconoce texto plano. Bytes nulos (binario disfrazado)
                // y, desde TXT-UTF8-GUARD-01, UTF-8 estricto: un TXT en Windows-1252 se
                // rechaza aquí, antes de persistirlo y antes de cualquier TTS.
                const txtCheck = isTextFileSafe(tempPath);
                if (!txtCheck.ok && txtCheck.code !== 'TXT_BINARY') {
                    safeUnlink(tempPath);
                    log(`[UPLOAD_FAIL] actor=${actorId} reason=${txtCheck.code} file=${req.file.originalname} offset=${txtCheck.offset ?? '-'}`, 'WARN');
                    return res.status(415).json({ error: TEXT_UPLOAD_MESSAGES[txtCheck.code], code: txtCheck.code });
                }
                isValid = txtCheck.ok;
            } else if (expectedCategory !== 'unknown') {
                // For PDF, Video, Audio, Image we MUST match strictly the mime category
                isValid = matchesExpectedCategory(expectedCategory, fileTypeInfo);
            }
            
            if (!isValid) {
                safeUnlink(tempPath);
                log(`[UPLOAD_FAIL] actor=${actorId} reason=spoofing file=${req.file.originalname} expected=${expectedCategory} actual=${fileTypeInfo?.mime ?? 'none'}`, 'SECURITY');
                return res.status(415).json({ error: 'El contenido real del archivo no coincide con su extensión o contiene código binario no seguro.' });
            }

            // Deduplicación O(1): hash del archivo actual con stream (no carga en RAM),
            // consulta el índice en memoria construido al arrancar.
            // 3D.3-R4: solo dentro del mismo dueño (parentId) y solo si el archivo existe.
            const fileHash = await computeFileHashStream(tempPath);
            const destOwner = uploadOwnerOfRel(path.relative(UPLOAD_DIR, path.join(UPLOAD_DIR, req.query.parentId || '', '_')));
            const dedupKey = uploadDedupKey(destOwner, fileHash);
            const dedupUrl = resolveLiveDedupHit(dedupKey);
            if (dedupUrl) {
                safeUnlink(tempPath);
                const elapsed = Date.now() - startedAt;
                log(`[UPLOAD_DEDUP] actor=${actorId} url=${dedupUrl} sizeMB=${sizeMB} durationMs=${elapsed} mime=${fileTypeInfo?.mime ?? 'unknown'}`, 'INFO');
                return res.status(200).json({
                    success: true,
                    url: dedupUrl,
                    filename: path.basename(dedupUrl),
                    mimetype: fileTypeInfo ? fileTypeInfo.mime : (expectedCategory === 'text' ? 'text/plain' : req.file.mimetype),
                    size: req.file.size,
                    deduplicated: true,
                });
            }

            // Mover a destino definitivo si pasó las mallas y no es duplicado
            let finalDestDir = UPLOAD_DIR;
            if (req.query.parentId) {
                finalDestDir = path.join(UPLOAD_DIR, req.query.parentId);
                if (!fs.existsSync(finalDestDir)) fs.mkdirSync(finalDestDir, { recursive: true });
            }

            const finalPath = path.join(finalDestDir, req.file.filename);
            fs.renameSync(tempPath, finalPath);

            const relativePath = path.relative(UPLOAD_DIR, finalPath);
            const fileUrl = `/uploads/${relativePath.split(path.sep).join('/')}`;

            // Actualizar índice con el nuevo archivo (nunca con rutas canónicas: 3C.3A-R1)
            if (!isCanonicalArtifactUploadPath(relativePath)) uploadHashIndex.set(uploadDedupKey(uploadOwnerOfRel(relativePath), fileHash), fileUrl);

            const elapsed = Date.now() - startedAt;
            log(`[UPLOAD_SUCCESS] actor=${actorId} file=${req.file.filename} sizeMB=${sizeMB} durationMs=${elapsed} mime=${fileTypeInfo?.mime ?? 'text'} parentId=${parentId}`, 'SUCCESS');
            res.status(200).json({
                success: true,
                url: fileUrl,
                filename: req.file.filename,
                mimetype: fileTypeInfo ? fileTypeInfo.mime : (expectedCategory === 'text' ? 'text/plain' : req.file.mimetype),
                size: req.file.size
            });

        } catch (validationErr) {
            const elapsed = Date.now() - startedAt;
            log(`[UPLOAD_FAIL] actor=${actorId} reason=validation_crash error=${validationErr.message} sizeMB=${sizeMB} durationMs=${elapsed} aborted=${abortedByClient}`, 'ERROR');
            safeUnlink(tempPath);
            res.status(415).json({ error: 'El archivo no pudo ser leído. Puede estar corrupto o truncado.' });
        }
    });
});

// CHP-CONTENT-CANONICAL-2026-01 3F.1 — Inspección de un EPUB antes de publicar.
// Solo lectura: el archivo queda en TEMP_DIR y se borra siempre; no se guarda
// nada ni entra en el índice de dedup. Mismo parser que la importación
// (inspectEpubArchive). Protegido por app.use('/api/upload', requireAdminRole).
app.post('/api/upload/epub-inspect', (req, res) => {
    upload.single('file')(req, res, async (err) => {
        const tempPath = req.file?.path;
        try {
            if (err) {
                if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'El archivo supera el tope técnico de seguridad.', code: 'LIMIT_FILE_SIZE' });
                return res.status(400).json({ error: err.message });
            }
            if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
            if (path.extname(req.file.originalname).toLowerCase() !== '.epub' || (await fileTypeFromFile(tempPath))?.mime !== EPUB_MIME) {
                return res.status(415).json({ error: 'El archivo no es un EPUB.', code: 'EPUB_INVALID' });
            }
            if (req.file.size > MAX_EPUB_SOURCE_BYTES) return res.status(413).json({ error: 'El EPUB supera el tamaño máximo admitido.', code: 'EPUB_TOO_LARGE' });
            let inspection;
            try {
                inspection = inspectEpubArchive(fs.readFileSync(tempPath));
            } catch (e) {
                return res.status(422).json({ error: 'El archivo no es un EPUB válido.', code: e.code || 'EPUB_INVALID' });
            }
            const { scriptReasons: _internal, ...summary } = inspection;
            res.json({ success: true, inspection: summary });
        } catch (e) {
            log(`[EPUB_INSPECT_FAIL] error=${e.message}`, 'ERROR');
            if (!res.headersSent) res.status(500).json({ error: 'No se pudo inspeccionar el EPUB.' });
        } finally {
            safeUnlink(tempPath);
        }
    });
});

// W1: ORPHAN PURGE ROUTE
// Protected by app.use('/api/upload', requireAdminRole) already registered above.
// Frontend calls this best-effort when a metadata save fails after files were uploaded.
app.post('/api/upload/purge', (req, res) => {
    const actorId = req.headers['x-user-id'] ?? 'unknown';
    const { url } = req.body;
    if (!url || typeof url !== 'string' || !url.startsWith('/uploads/')) {
        return res.status(400).json({ error: 'Invalid url — must start with /uploads/' });
    }
    const rawName = url.replace(/^\/uploads\//, '');
    const resolved = path.resolve(UPLOAD_DIR, rawName);
    const rel = path.relative(path.resolve(UPLOAD_DIR), resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        log(`[PURGE_FAIL] actor=${actorId} reason=path_traversal url=${url}`, 'SECURITY');
        return res.status(400).json({ error: 'Path traversal rejected' });
    }
    // 3D.3-R4: una URL que algún contenido guardado referencia no es un huérfano
    // (p. ej. un hit de dedup sobre un archivo vivo del mismo contenido).
    const purgeRefs = uploadReferencesExcept(readJSON(DB_FILE), null).get(url);
    if (purgeRefs) {
        log(`[PURGE_SKIP] actor=${actorId} url=${url} reason=referenced_by=${purgeRefs.join(',')}`, 'WARN');
        return res.json({ success: true, kept: true });
    }
    log(`[PURGE_START] actor=${actorId} url=${url}`, 'INFO');
    safeUnlink(resolved);
    // Remove from hash index so the URL is not returned as a dedup hit for future uploads
    for (const [hash, indexedUrl] of uploadHashIndex) {
        if (indexedUrl === url) { uploadHashIndex.delete(hash); break; }
    }
    // Remove parent dir if it's now empty (leaves no ghost folders from parentId uploads)
    try {
        const parentDir = path.dirname(resolved);
        const parentRel = path.relative(path.resolve(UPLOAD_DIR), parentDir);
        const isSubdir = parentRel && !parentRel.startsWith('..') && !path.isAbsolute(parentRel) && parentRel !== '.';
        if (isSubdir && fs.existsSync(parentDir) && fs.readdirSync(parentDir).length === 0) {
            fs.rmdirSync(parentDir);
            log(`[PURGE_SUCCESS] actor=${actorId} url=${url} empty_dir_removed=${parentDir}`, 'CLEANUP');
        } else {
            log(`[PURGE_SUCCESS] actor=${actorId} url=${url}`, 'CLEANUP');
        }
    } catch (e) {
        log(`[PURGE_SUCCESS] actor=${actorId} url=${url} dir_cleanup_warn=${e.message}`, 'CLEANUP');
    }
    res.json({ success: true });
});

/**
 * syncNewContentToOrgAccessRules
 *
 * Propaga un nuevo contentId a los titleIds de todas las reglas de acceso de
 * scope 'organization' que estén vigentes en access_db.json.
 *
 * Política:
 *   - Solo scope 'organization': representa catálogo institucional.
 *   - No toca scope 'group' ni 'user': son asignaciones específicas del mediador/admin.
 *   - No crea reglas nuevas. Solo actualiza las existentes.
 *   - Salta reglas expiradas (expiresAt < Date.now()).
 *   - Deduplica titleIds antes de escribir.
 *   - Si no existen reglas org activas, emite warning y retorna sin cambios.
 *
 * @param {string} contentId - ID del contenido recién creado
 */
function syncNewContentToOrgAccessRules(contentId) {
    // Sync signature preservada para callers sincronos en content handlers.
    // El trabajo real corre en async+lock (fire-and-forget, never blocks response).
    (async () => {
        try {
            const now = Date.now();
            await mutateAccessRules((rules) => {
                if (!Array.isArray(rules) || rules.length === 0) {
                    log(`[ACCESS_SYNC] WARN: access_db.json está vacío. El contenido ${contentId} no fue asignado a ninguna regla de acceso. Revisión administrativa requerida.`, 'WARN');
                    return;
                }
                const activeOrgRules = rules.filter(r =>
                    r.scope === 'organization' &&
                    !(typeof r.expiresAt === 'number' && Number.isFinite(r.expiresAt) && now > r.expiresAt)
                );
                if (activeOrgRules.length === 0) {
                    log(`[ACCESS_SYNC] WARN: No existen reglas activas de scope 'organization' en access_db.json. El contenido ${contentId} no fue asignado automáticamente. Revisión administrativa requerida.`, 'WARN');
                    return;
                }
                let syncedCount = 0;
                const updatedRules = rules.map(rule => {
                    if (rule.scope !== 'organization') return rule;
                    if (typeof rule.expiresAt === 'number' && Number.isFinite(rule.expiresAt) && now > rule.expiresAt) return rule;
                    const current = Array.isArray(rule.titleIds) ? rule.titleIds : [];
                    if (current.includes(contentId)) return rule;
                    syncedCount++;
                    return { ...rule, titleIds: [...current, contentId] };
                });
                if (syncedCount === 0) return;
                writeJSON(ACCESS_DB, updatedRules);
                log(`[ACCESS_SYNC] Contenido ${contentId} agregado a ${syncedCount} regla(s) de organización en access_db.json.`, 'INFO');
            });
        } catch (e) {
            log(`[ACCESS_SYNC] ERROR sync ${contentId}: ${e.message}`, 'ERROR');
        }
    })();
}

// ── Album data validation ─────────────────────────────────────────────────────

/**
 * validateAlbumData(albumData)
 *
 * Validates the album_data array before it is persisted to content.json.
 * Returns null when the data is valid; returns an error string when invalid.
 *
 * Rules:
 *   - Must be an array (may be empty — editor allows metadata-only updates)
 *   - Each page must have a non-empty string imageUrl
 *   - Each page's regions must be an array
 *   - Each region's coordinates (x, y, width, height) must be numbers in [0, 100]
 *   - type='audio'  → audioUrl required
 *   - type='nav'    → navTargetPageId required
 *
 * Does NOT reject unknown fields (forward compat with future 2.0-B extensions).
 */
function validateAlbumData(albumData) {
    if (!Array.isArray(albumData)) {
        return 'album_data debe ser un array';
    }

    for (let pi = 0; pi < albumData.length; pi++) {
        const page = albumData[pi];
        const pageLabel = `Página ${pi + 1}`;

        if (!page || typeof page !== 'object') {
            return `${pageLabel}: entrada inválida (no es un objeto)`;
        }
        if (!page.imageUrl || typeof page.imageUrl !== 'string') {
            return `${pageLabel}: falta imageUrl`;
        }
        if (!Array.isArray(page.regions)) {
            return `${pageLabel}: regions debe ser un array`;
        }

        for (let ri = 0; ri < page.regions.length; ri++) {
            const region = page.regions[ri];
            const regionLabel = `${pageLabel} zona ${ri + 1}`;

            if (!region || typeof region !== 'object') {
                return `${regionLabel}: entrada inválida`;
            }

            // Coordinate bounds — all four are required and must be 0–100
            for (const coord of ['x', 'y', 'width', 'height']) {
                const val = region[coord];
                if (typeof val !== 'number' || val < 0 || val > 100) {
                    return `${regionLabel}: '${coord}' debe ser un número entre 0 y 100 (recibido: ${val})`;
                }
            }

            // Dimensions must be positive (not just non-negative)
            if (region.width <= 0 || region.height <= 0) {
                return `${regionLabel}: width y height deben ser mayores a cero`;
            }

            // Region text is required only when the experience mode / action does NOT
            // exempt it. Mirrors the frontend V4 rule in SubirContenido.tsx exactly.
            //
            // Exempt cases (text intentionally absent or carried by a different field):
            //   • type='contemplative'        — silent observation zone; text cleared by editor
            //   • action.type='audio'         — payload is audioUrl, not narrative text
            //   • action.type='jump'/'return' — payload is targetPageId; no TTS needed
            //   • action.type='text'          — overlay text lives in action.text, not region.text
            //   • action.type='leo'           — Leo seed in action.leoPrompt; text optional
            //   • action.type='none'          — pure zoom, no interaction
            // Legacy compat: type='audio' and type='nav' (pre-2.0-C) are also exempt
            // because their payloads live in region.audioUrl / region.navTargetPageId.
            const ACTION_EXEMPTS_TEXT = ['audio', 'jump', 'text', 'leo', 'none', 'return'];
            const actionExemptsText =
                ACTION_EXEMPTS_TEXT.includes(region.action?.type) ||
                region.type === 'audio' ||   // legacy 2.0-B
                region.type === 'nav';       // legacy 2.0-B
            const needsText = region.type !== 'contemplative' && !actionExemptsText;
            if (needsText && (typeof region.text !== 'string' || !region.text.trim())) {
                return `${regionLabel}: falta o está vacío el campo 'text'`;
            }

            // type-conditional requirements (legacy 2.0-B fields — still validated for
            // content saved before the 2.0-C unified action model)
            if (region.type === 'challenge' && (!region.interactiveHint || !region.interactiveHint.trim())) {
                return `${regionLabel}: type='challenge' requiere 'interactiveHint' con texto (es el texto del desafío visible al estudiante)`;
            }
            if (region.type === 'audio' && !region.audioUrl) {
                return `${regionLabel}: type='audio' requiere audioUrl`;
            }
            if (region.type === 'nav' && !region.navTargetPageId) {
                return `${regionLabel}: type='nav' requiere navTargetPageId`;
            }
        }
    }

    return null; // valid
}

// SAVE CONTENT METADATA
// CHP-CONTENT-CANONICAL-2026-01 1B — contentFingerprint/contentVersion del texto
// principal (texto_plano_url). Se resuelve dentro del lock contra el registro
// fresco para que el contador sea monotónico también entre réplicas.
//   - texto_plano_url distinto al guardado → se lee y se calcula el fingerprint;
//     mismo texto = misma versión, texto distinto = versión + 1.
//   - mismo texto_plano_url → se conserva lo vigente (un update de metadata no lo toca).
//   - texto retirado → fingerprint null, versión conservada.
//   - registros legacy sin estos campos y sin cambio de texto → quedan igual
//     (salvo la adopción canónica de 2B, abajo).
//
// CHP-CONTENT-CANONICAL-2026-01 2B — CanonicalBook persistido como derivado del
// TXT (server/content/canonicalBookStore.js), en el MISMO lock:
//   A/B. texto nuevo o cambiado → TXT → fingerprint → CanonicalBook → book.json
//        atómico. Si falla la lectura, la importación, la validación o la
//        escritura, el Content NO se publica (fail-closed) y no se encola TTS.
//   C.   mismo TXT sin artefacto vigente → adopción gradual, best-effort: un
//        fallo no bloquea el guardado de metadata.
//   Mismo fingerprint + artefacto válido → se reutiliza (no se reescribe).
// canonicalBookUrl/canonicalSchemaVersion/canonicalFingerprint son autoridad
// del servidor: lo que mande el cliente se descarta y se arrastra lo guardado.
// Con el texto retirado la metadata se conserva (canonicalFingerprint deja de
// coincidir con contentFingerprint = no vigente) y la referencia mantiene el
// artefacto clasificado como su registro en /internal/uploads-authz.
const CANONICAL_CONTENT_FIELDS = ['canonicalBookUrl', 'canonicalSchemaVersion', 'canonicalFingerprint'];

// CHP-CONTENT-CANONICAL-2026-01 3C.3B-R1 — defaults mínimos de Content con
// autoridad backend. Hasta ahora solo los fijaba el cliente (SubirContenido.tsx:
// metricas, publico_objetivo, autor «Anónimo»); un POST por API sin ellos
// persistía un registro que rompe superficies existentes (AdminDashboard →
// getContentInsights lee metricas.veces_leido y recorre etiquetas; Home ordena
// por metricas.calificacion_promedio; la búsqueda usa autor.toLowerCase()).
// Solo se rellena lo AUSENTE: lo que envía el cliente se respeta; en un update,
// el valor guardado se conserva antes que el default. Sin metadata editorial.
const CONTENT_METRICAS_DEFAULT = Object.freeze({ veces_leido: 0, calificacion_promedio: 0 });
const CONTENT_DEFAULTS = Object.freeze({
    publico_objetivo: () => 'todos',
    autor: () => 'Anónimo',
    etiquetas: () => [],
});
const applyContentDefaults = (record, previous) => {
    for (const [field, make] of Object.entries(CONTENT_DEFAULTS)) {
        if (record[field] === undefined || record[field] === null) record[field] = previous?.[field] ?? make();
    }
    const metricas = record.metricas ?? previous?.metricas;
    record.metricas = { ...CONTENT_METRICAS_DEFAULT, ...(metricas && typeof metricas === 'object' && !Array.isArray(metricas) ? metricas : {}) };
};

class CanonicalIngestionError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'CanonicalIngestionError';
        this.status = status;
        this.code = code;
    }
}

// Deja vigente el artefacto de `record` para `sourceText` (con
// record.contentFingerprint ya resuelto): reutiliza el persistido si
// corresponde; si no, lo construye y lo publica. Devuelve la función que
// deshace la escritura, o null. Lanza CanonicalIngestionError.
const ensureCanonicalBook = (record, sourceText) => {
    const fingerprint = record.contentFingerprint;
    let book;
    try {
        const url = canonicalBookUrlFor(record.id);
        const persisted = readPersistedCanonicalBook(UPLOAD_DIR, record.id);
        const reusable = !!persisted && persisted.schemaVersion === CANONICAL_SCHEMA_VERSION
            && persisted.contentId === record.id && persisted.contentFingerprint === fingerprint
            && validateCanonicalBook(persisted).length === 0;
        Object.assign(record, { canonicalBookUrl: url, canonicalSchemaVersion: CANONICAL_SCHEMA_VERSION, canonicalFingerprint: fingerprint });
        if (reusable) return null;
        book = buildCanonicalBookFromText({ contentId: record.id, text: sourceText, contentFingerprint: fingerprint });
    } catch (e) {
        throw new CanonicalIngestionError(422, 'canonical_import_failed', `No se pudo estructurar el texto del contenido (${e.code || e.message}). No se guardaron los cambios.`);
    }
    let previousBytes;
    try {
        previousBytes = writeCanonicalBookAtomic(UPLOAD_DIR, book);
    } catch (e) {
        log(`[CANONICAL_WRITE_FAIL] contentId=${record.id} err=${e.message}`, 'ERROR');
        throw new CanonicalIngestionError(500, 'canonical_write_failed', 'No se pudo guardar la versión estructurada del texto. No se guardaron los cambios.');
    }
    log(`[CANONICAL_BOOK_WRITTEN] contentId=${record.id} fingerprint=${fingerprint}`, 'INFO');
    return () => restoreCanonicalBook(UPLOAD_DIR, record.id, previousBytes);
};

// 3C.2 — Content con fuente EPUB (epub_url): la fuente se conserva tal cual y
// texto_plano_url es SIEMPRE la rendición canónica /uploads/<id>/canonical/book.txt
// (autoridad del servidor), que siguen consumiendo lectores, TTS y LU.
//   - epub_url nuevo o cambiado → obligatorio: leer → importar → materializar
//     medios → book.txt → fingerprint → media + book.txt + book.json atómicos.
//     Cualquier fallo = no se publica (fail-closed).
//   - mismo epub_url con artefactos vigentes → se conserva todo.
//   - mismo epub_url sin artefactos vigentes → reconstrucción best-effort.
// La versión textual sigue el contrato 1B sobre el fingerprint del TXT canónico.
const applyEpubTextVersion = (record, previous) => {
    const changed = record.epub_url !== (previous?.epub_url || null);
    record.texto_plano_url = canonicalTextUrlFor(record.id);
    if (!changed) {
        const keptVersion = Number.isInteger(previous?.contentVersion) && previous.contentVersion >= 1 ? previous.contentVersion : null;
        Object.assign(record, { contentFingerprint: previous?.contentFingerprint ?? null, contentVersion: keptVersion });
        if (isCanonicalEpubCurrent(UPLOAD_DIR, record)) return null;
    }
    const skip = (reason) => { log(`[CANONICAL_EPUB_ADOPT_SKIP] contentId=${record.id} reason=${reason}`, 'WARN'); return null; };
    const epubBuffer = typeof record.epub_url === 'string' && /\.epub$/i.test(record.epub_url)
        ? readUploadSourceBytes(UPLOAD_DIR, record.epub_url, MAX_EPUB_SOURCE_BYTES) : null;
    if (!epubBuffer) {
        if (!changed) return skip('source_unreadable');
        log(`[CANONICAL_INGEST_FAIL] contentId=${record.id} reason=epub_unreadable`, 'WARN');
        throw new CanonicalIngestionError(422, 'source_unreadable', 'No se pudo leer el archivo EPUB del contenido. No se guardaron los cambios.');
    }
    let built;
    try {
        built = buildCanonicalBookFromEpub({ contentId: record.id, epubBuffer });
    } catch (e) {
        if (!changed) return skip(e.code || 'import_failed');
        throw new CanonicalIngestionError(422, 'canonical_import_failed', `No se pudo estructurar el EPUB del contenido (${e.code || e.message}). No se guardaron los cambios.`);
    }
    const fingerprint = built.book.contentFingerprint;
    let undo;
    try {
        undo = writeCanonicalArtifactsAtomic(UPLOAD_DIR, built);
    } catch (e) {
        log(`[CANONICAL_WRITE_FAIL] contentId=${record.id} err=${e.message}`, 'ERROR');
        if (!changed) return null;
        throw new CanonicalIngestionError(500, 'canonical_write_failed', 'No se pudo guardar la versión estructurada del EPUB. No se guardaron los cambios.');
    }
    Object.assign(record, nextContentTextVersion(previous, fingerprint), {
        canonicalBookUrl: canonicalBookUrlFor(record.id), canonicalSchemaVersion: CANONICAL_SCHEMA_VERSION, canonicalFingerprint: fingerprint,
    });
    log(`[CANONICAL_EPUB_WRITTEN] contentId=${record.id} fingerprint=${fingerprint} media=${built.media.length}`, 'INFO');
    return undo;
};

// 3F.1: un EPUB añadido con POST /api/content/:id/epub-edition es una EDICIÓN
// del contenido, no la fuente de su texto: el contenido conserva su texto
// propio (o ninguno). El EPUB solo es fuente cuando el texto del contenido ES
// su rendición canónica (contenido creado desde EPUB, 3C.2).
const canonicalTextUrlOrNull = (id) => { try { return canonicalTextUrlFor(id); } catch { return null; } };
const isAttachedEpubEdition = (record, previous) => !!previous?.epub_url
    && record.epub_url === previous.epub_url
    && previous.texto_plano_url !== canonicalTextUrlOrNull(previous.id);

const applyContentTextVersion = (record, previous) => {
    for (const f of CANONICAL_CONTENT_FIELDS) {
        if (previous && f in previous) record[f] = previous[f];
        else delete record[f];
    }
    if (record.epub_url && !isAttachedEpubEdition(record, previous)) return applyEpubTextVersion(record, previous);
    const hasVersionFields = !!previous && ('contentFingerprint' in previous || 'contentVersion' in previous);
    const keptVersion = Number.isInteger(previous?.contentVersion) && previous.contentVersion >= 1 ? previous.contentVersion : null;
    const textUrl = record.texto_plano_url || null;

    // A/B — texto nuevo o cambiado: obligatorio.
    if (textUrl && textUrl !== (previous?.texto_plano_url || null)) {
        const sourceText = readUploadTextForFingerprint(UPLOAD_DIR, textUrl);
        if (sourceText === null) {
            log(`[CANONICAL_INGEST_FAIL] contentId=${record.id} reason=source_unreadable`, 'WARN');
            throw new CanonicalIngestionError(422, 'source_unreadable', 'No se pudo leer el archivo de texto del contenido. No se guardaron los cambios.');
        }
        Object.assign(record, nextContentTextVersion(previous, computeContentFingerprint(sourceText)));
        return ensureCanonicalBook(record, sourceText);
    }
    if (!textUrl) {
        if (hasVersionFields) Object.assign(record, { contentFingerprint: null, contentVersion: keptVersion });
        return null;
    }
    if (hasVersionFields) {
        Object.assign(record, { contentFingerprint: previous.contentFingerprint ?? null, contentVersion: keptVersion });
    }

    // C — mismo TXT: adopción del artefacto si aún no hay uno vigente.
    if (isCanonicalBookCurrent(UPLOAD_DIR, record)) return null;
    const sourceText = readUploadTextForFingerprint(UPLOAD_DIR, textUrl);
    if (sourceText === null) {
        log(`[CANONICAL_ADOPT_SKIP] contentId=${record.id} reason=source_unreadable`, 'WARN');
        return null;
    }
    const fingerprint = computeContentFingerprint(sourceText);
    // Un fingerprint registrado que no coincide con el archivo NO es una
    // adopción: la versión textual solo cambia con un texto_plano_url nuevo.
    if (record.contentFingerprint && record.contentFingerprint !== fingerprint) {
        log(`[CANONICAL_ADOPT_SKIP] contentId=${record.id} reason=fingerprint_mismatch`, 'WARN');
        return null;
    }
    const candidate = { ...record, ...nextContentTextVersion(previous, fingerprint) };
    try {
        const undo = ensureCanonicalBook(candidate, sourceText);
        Object.assign(record, candidate);
        return undo;
    } catch (e) {
        log(`[CANONICAL_ADOPT_SKIP] contentId=${record.id} reason=${e.code}`, 'WARN');
        return null;
    }
};

app.post('/api/content', async (req, res) => {
    try {
        const newContent = req.body;

        // 1. Validar metadata base para evitar registros basura
        if (!newContent.id || !newContent.titulo) {
             return res.status(400).json({ error: 'Faltan campos obligatorios de Metadata (id, titulo)' });
        }

        // 2. Validar album_data si está presente
        if (newContent.tipo === 'libro_album' && Array.isArray(newContent.album_data) && newContent.album_data.length > 0) {
            const albumError = validateAlbumData(newContent.album_data);
            if (albumError) {
                return res.status(400).json({ error: `album_data inválido: ${albumError}` });
            }
        }

        // CHP-EDITORIAL-ROYALTIES F1-A: editorial responsable. Ausente ⇒ se
        // arrastra la guardada (dentro del lock); null o '' ⇒ se quita; un id ⇒
        // debe existir y, si cambia, estar activo.
        // F1-B: un libro no se guarda sin editorial y no puede perderla; cambiar
        // la de una obra que ya tiene una exige publisherReassignConfirmed:true
        // (que no se persiste). La decisión se repite dentro del lock.
        const publisherIdSent = Object.prototype.hasOwnProperty.call(newContent, 'publisherId');
        const publisherReassignConfirmed = newContent.publisherReassignConfirmed === true;
        delete newContent.publisherReassignConfirmed;
        if (publisherIdSent && newContent.publisherId === '') newContent.publisherId = null;
        if (publisherIdSent && newContent.publisherId !== null) {
            const pid = newContent.publisherId;
            let pub = null;
            try {
                pub = typeof pid === 'string' ? publishersStore.getPublisher(pid) : null;
            } catch (e) {
                log(`[PUBLISHERS] lookup failed on content save: ${e.message}`, 'ERROR');
                return res.status(503).json({ error: 'Registro de titulares no disponible', code: 'publishers_unavailable' });
            }
            if (!pub) return res.status(400).json({ error: 'La editorial indicada no existe', code: 'unknown_publisher' });
            const storedPid = readJSON(DB_FILE).find((c) => c.id === newContent.id)?.publisherId ?? null;
            if (pub.status !== 'active' && storedPid !== pid) {
                return res.status(400).json({ error: 'La editorial indicada está inactiva', code: 'inactive_publisher' });
            }
        }
        // F1-C: sello (`imprint`) opcional, validado contra los sellos de la
        // editorial resultante; ausente ⇒ se conserva el guardado (dentro del lock).
        const imprintSent = Object.prototype.hasOwnProperty.call(newContent, 'imprint');
        const imprintValue = newContent.imprint;
        const imprintsFor = (pid) => publishersStore.getPublisher(pid)?.imprints ?? [];
        try {
            const storedForPublisher = readJSON(DB_FILE).find((c) => c.id === newContent.id) ?? null;
            const preAssignment = publisherAssignment.resolvePublisherAssignment({
                sent: publisherIdSent, value: newContent.publisherId, next: newContent,
                stored: storedForPublisher, confirmed: publisherReassignConfirmed,
            });
            publisherAssignment.resolveImprint({
                sent: imprintSent, value: imprintValue, stored: storedForPublisher,
                publisherId: preAssignment.publisherId, imprintsFor,
            });
        } catch (e) {
            if (!(e instanceof publishersStore.PublisherError)) throw e;
            log(`[CONTENT_SAVE_REJECTED] contentId=${newContent.id} reason=${e.code}`, 'WARN');
            return res.status(e.status).json({ error: e.message, code: e.code });
        }

        const saveActorId = req.headers['x-user-id'] ?? 'unknown';

        // Idempotency guard: si llegan dos requests idénticos en ráfaga (retry de red),
        // el segundo sobreescribe al primero con los mismos datos — benigno en create/update.
        // El verdadero riesgo es títulos/IDs duplicados por race condition. Guard mínimo:
        // rechazar si el body no tiene ID válido (ya cubierto arriba) o si el ID existe
        // y el request parece un create accidental (título exactamente igual + mismo actor + <2s).
        // Implementamos un lock simple en memoria para la ventana de 2s.
        const lockKey = `${saveActorId}:${newContent.id}`;
        if (saveContentLocks.has(lockKey)) {
            log(`[CONTENT_SAVE_SKIP] contentId=${newContent.id} actor=${saveActorId} reason=idempotency_lock`, 'WARN');
            // Devolvemos 200 con el contenido actual — el cliente no nota la diferencia
            const currentList = readJSON(DB_FILE);
            const existing = currentList.find(c => c.id === newContent.id);
            return res.json({ success: true, content: existing || newContent, deduplicated: true });
        }
        saveContentLocks.set(lockKey, true);
        setTimeout(() => saveContentLocks.delete(lockKey), 2000);

        const contentList = readJSON(DB_FILE);

        // Check for text changes to trigger TTS
        const index = contentList.findIndex((c) => c.id === newContent.id);
        log(`[CONTENT_SAVE_START] contentId=${newContent.id} actor=${saveActorId} isUpdate=${index >= 0}`, 'INFO');
        let shouldGenerateTTS = false;

        const oldContent = index >= 0 ? contentList[index] : null;
        // F2-A (P15): sin TTS autorizado no se genera narración sintética.
        const ttsDeniedByRights = rightsGate(newContent.id, 'tts').deny;

        // CHP-CONTENT-CANONICAL-2026-01 1B: la versión textual es autoridad del
        // servidor. Lo que mande el cliente se descarta; se resuelve en el lock.
        delete newContent.contentFingerprint;
        delete newContent.contentVersion;
        // 2B: la metadata canónica también (applyContentTextVersion arrastra la guardada).
        for (const f of CANONICAL_CONTENT_FIELDS) delete newContent[f];
        // 3C.2: con fuente EPUB, texto_plano_url es la rendición canónica (no la del cliente).
        if (newContent.epub_url && !isAttachedEpubEdition(newContent, oldContent)) {
            if (!isSafeCanonicalContentId(newContent.id)) {
                return res.status(422).json({ error: 'El id del contenido no admite una fuente EPUB.', code: 'unsafe_content_id' });
            }
            newContent.texto_plano_url = canonicalTextUrlFor(newContent.id);
        }

        if (oldContent) {
            // Update existing
            if (newContent.texto_plano_url && newContent.texto_plano_url !== oldContent.texto_plano_url) {
                shouldGenerateTTS = true;
            } else if (newContent.texto_plano_url && (!fs.existsSync(path.join(UPLOAD_DIR, 'audio', newContent.id, 'manifest.json')))) {
                // Trigger if text exists but manifest is missing (Reprocess/Retry)
                shouldGenerateTTS = true;
            }
        } else {
            // New content
            if (newContent.texto_plano_url) {
                shouldGenerateTTS = true;
            }
        }

        if (shouldGenerateTTS && ttsDeniedByRights) {
            log(`[RIGHTS] tts generation skipped contentId=${newContent.id}`, 'ACCESS');
            shouldGenerateTTS = false;
        }

        // Apply Status
        if (shouldGenerateTTS) {
            newContent.status = 'disponible';
            newContent.ttsStatus = 'generando';
        } else if (!newContent.status && oldContent && oldContent.status) {
            // Keep existing status if not generating
            newContent.status = oldContent.status;
            newContent.ttsStatus = oldContent.ttsStatus || 'no_iniciado';
        } else if (!newContent.status) {
            // Default
            newContent.status = 'disponible';
            newContent.ttsStatus = 'no_iniciado';
        }

        // Save to List
        if (index >= 0) {
            contentList[index] = newContent;
        } else {
            contentList.push(newContent);
        }

        // 2. Transaccionalidad / Rollback Crítico (atomic cross-container lock)
        let publisherChangeRow = null;
        try {
            await withFileLock(DB_FILE, () => {
                _jsonCache.delete(DB_FILE);
                const freshList = readJSON(DB_FILE);
                const freshIdx = freshList.findIndex(c => c.id === newContent.id);
                // 3C.3B-R1: defaults mínimos contra el registro vigente (dentro del lock).
                applyContentDefaults(newContent, freshIdx >= 0 ? freshList[freshIdx] : null);
                // F1-A: sin publisherId en el cuerpo se conserva el guardado.
                // F1-B: contra el registro vigente (dentro del lock) y con historial.
                const assignment = publisherAssignment.resolvePublisherAssignment({
                    sent: publisherIdSent, value: newContent.publisherId, next: newContent,
                    stored: freshIdx >= 0 ? freshList[freshIdx] : null, confirmed: publisherReassignConfirmed,
                });
                if (assignment.publisherId) newContent.publisherId = assignment.publisherId;
                else delete newContent.publisherId;
                const { imprint } = publisherAssignment.resolveImprint({
                    sent: imprintSent, value: imprintValue, stored: freshIdx >= 0 ? freshList[freshIdx] : null,
                    publisherId: assignment.publisherId, imprintsFor,
                });
                if (imprint) newContent.imprint = imprint;
                else delete newContent.imprint;
                // 2B: artefacto canónico ANTES que content.json; si content.json
                // no llega a escribirse, se repone el artefacto previo.
                const undoCanonical = applyContentTextVersion(newContent, freshIdx >= 0 ? freshList[freshIdx] : null);
                // 3C.2: en EPUB la URL del texto es fija; un texto nuevo se
                // reconoce por su fingerprint (solo medios → mismo fingerprint → sin TTS).
                if (newContent.epub_url && !isAttachedEpubEdition(newContent, freshIdx >= 0 ? freshList[freshIdx] : null)
                    && !shouldGenerateTTS && !ttsDeniedByRights && newContent.contentFingerprint
                    && newContent.contentFingerprint !== (freshIdx >= 0 ? freshList[freshIdx].contentFingerprint ?? null : null)) {
                    shouldGenerateTTS = true;
                    newContent.status = 'disponible';
                    newContent.ttsStatus = 'generando';
                }
                if (freshIdx >= 0) {
                    freshList[freshIdx] = newContent;
                } else {
                    freshList.push(newContent);
                }
                try {
                    const persist = () => writeJSON(DB_FILE, freshList);
                    if (assignment.change) {
                        publisherChangeRow = publisherAssignment.recordPublisherChange(
                            { contentId: newContent.id, change: assignment.change, actor: publisherActorOf(req) }, persist);
                    } else persist();
                } catch (e) {
                    if (undoCanonical) {
                        try { undoCanonical(); } catch (undoErr) { log(`[CANONICAL_UNDO_FAIL] contentId=${newContent.id} err=${undoErr.message}`, 'ERROR'); }
                    }
                    throw e;
                }
            }, 'contentLock');
        } catch (dbWriteErr) {
            // 2B fail-closed: el texto no pudo canonicalizarse. No se publica la
            // versión, no se encola TTS y no se tocan los archivos subidos (una
            // URL deduplicada puede pertenecer a otro contenido).
            if (dbWriteErr instanceof CanonicalIngestionError || dbWriteErr instanceof publishersStore.PublisherError) {
                log(`[CONTENT_SAVE_REJECTED] contentId=${newContent.id} actor=${saveActorId} reason=${dbWriteErr.code}`, 'WARN');
                return res.status(dbWriteErr.status).json({ error: dbWriteErr.message, code: dbWriteErr.code });
            }
            // W4: Rollback physical files on DB write failure for BOTH create and update.
            if (index === -1) {
                // New record: rollback all uploaded files
                rollbackMetadataFiles(newContent);
                log('Rollback orfandad aplicado (nuevo registro).', 'WARN');
            } else {
                // Update: only rollback URLs that differ from the previous saved state
                const urlFields = ['portada_url', 'texto_plano_url', 'texto_ingles_url', 'texto_portugues_url', 'url_recurso', 'epub_url'];
                const changedUrls = {};
                urlFields.forEach(f => {
                    if (newContent[f] && newContent[f] !== (oldContent?.[f])) {
                        changedUrls[f] = newContent[f];
                    }
                });
                // Also handle ilustraciones_url arrays — rollback any new entries added this request
                if (Array.isArray(newContent.ilustraciones_url) && Array.isArray(oldContent?.ilustraciones_url)) {
                    const oldSet = new Set(oldContent.ilustraciones_url);
                    changedUrls.ilustraciones_url = newContent.ilustraciones_url.filter(u => !oldSet.has(u));
                }
                rollbackMetadataFiles(changedUrls);
                log('Rollback orfandad aplicado (actualización fallida).', 'WARN');
            }
            throw new Error('Fallo al escribir en la base JSON de Content');
        }

        // 3. Sync de acceso: propagar nuevo contenido a reglas org activas
        if (index === -1) {
            syncNewContentToOrgAccessRules(newContent.id);
        }

        if (publisherChangeRow) {
            const { id: historyId, from, to, actor, changedAt } = publisherChangeRow;
            writeAuditLog({ action: 'content_publisher_change', actor, details: { contentId: newContent.id, from, to, changedAt, historyId } });
            log(`[PUBLISHERS] content publisher changed contentId=${newContent.id} from=${from} to=${to} actor=${actor}`, 'INFO');
        }
        log(`[CONTENT_SAVE_SUCCESS] contentId=${newContent.id} actor=${saveActorId}`, 'SUCCESS');
        res.json({ success: true, content: newContent });

        // --- ASYNC TTS TRIGGER ---
        if (shouldGenerateTTS) {
            log(`Triggering TTS background generation for ${newContent.id}...`, 'TTS');
            const relativePath = newContent.texto_plano_url.replace(/^\/uploads\//, '');
            const textFullPath = path.join(UPLOAD_DIR, relativePath);

            // CHP-TTS-PROGRESS-CALLBACK-RACE-01: el escritor serializa por job y
            // protege el estado terminal. Antes cada callback lanzaba una tarea
            // desligada y el orden lo decidía el lock (polling, sin cola FIFO),
            // así que un `processing` rezagado pisaba el `completed` final.
            const onProgress = createTtsProgressWriter({
                contentId: newContent.id,
                persist: (status) => withFileLock(DB_FILE, () => {
                    _jsonCache.delete(DB_FILE);
                    const currentList = readJSON(DB_FILE);
                    const idx = currentList.findIndex(c => c.id === newContent.id);
                    if (idx !== -1) {
                        currentList[idx].processingStatus = status;
                        if (status.status === 'processing') currentList[idx].ttsStatus = 'generando';
                        if (status.status === 'error_proveedor') currentList[idx].ttsStatus = 'error_proveedor';
                        if (status.status === 'failed') currentList[idx].ttsStatus = 'error_proveedor';
                        if (status.status === 'completed') currentList[idx].ttsStatus = 'listo';
                        writeJSON(DB_FILE, currentList);
                    }
                }, 'contentLock'),
                onError: (err, status) => log(`[TTS_STATE_WRITE_FAIL] contentId=${newContent.id} status=${status?.status} err=${err?.message}`, 'ERROR'),
            });

            ttsQueue.enqueue(newContent.id, () => generateAudioForContent(newContent.id, textFullPath, UPLOAD_DIR, onProgress))
                .then(async result => {
                    if (result.success && !result.abortedByProvider) {
                        log(`TTS finished for ${newContent.id}`, 'SUCCESS');
                        const finalStatus = {
                            percentage: 100,
                            currentSentence: 0, // irrelevant
                            totalSentences: 0,
                            status: 'completed',
                            lastUpdated: new Date().toISOString()
                        };
                        // Se ESPERA: el estado terminal debe quedar persistido
                        // detrás de todos los progresos ya encolados.
                        await onProgress(finalStatus);
                        log(`TTS for ${newContent.id} marked as LISTO`, 'INFO');

                    } else if (result.abortedByProvider) {
                        log(`TTS for ${newContent.id} was aborted by provider. Preserving error state.`, 'WARN');
                    } else {
                        log(`TTS failed for ${newContent.id}: ${result.error}`, 'ERROR');
                        // Callback already called with 'failed' inside ttsService if catastrophic
                    }
                })
                .catch(async err => {
                    log(`TTS Crash: ${err?.message || String(err)}`, 'ERROR');
                    await onProgress({
                        percentage: 0, currentSentence: 0, totalSentences: 0, status: 'error_proveedor', error: err.message, lastUpdated: new Date().toISOString()
                    });
                });
        }
    } catch (error) {
        log(`Save Error: ${error.message}`, 'ERROR');
        res.status(500).json({ error: 'Failed to save content' });
    }
});

// --- AUDIT HELPERS ---

/**
 * writeAuditLog — Registra un evento de mutación de usuario en user_audit_log.json.
 * Nunca lanza: un fallo de auditoría jamás debe bloquear la operación principal.
 *
 * Campos estándar:
 *   action       — string: create_user | update_user | delete_user |
 *                          reset_password_request | reset_password_confirm | role_change
 *   targetUserId — string: ID del usuario afectado
 *   actor        — string | null: ID del admin que ejecuta la acción (null si es auto-servicio)
 *   details      — object: contexto mínimo relevante por evento
 */
const writeAuditLog = (entry) => {
    // Sync signature preservada. Write corre async+lock (fire-and-forget).
    //
    // Commit 5.5: auditReferenceId (ULID) — identidad operacional primaria
    // para cross-correlación forensic futura.
    //
    // Commit 5.5a (override-proof): spread del entry PRIMERO, luego asigna
    // auditReferenceId y timestamp. Este orden garantiza que el server es
    // dueño absoluto de ambos campos — si un caller pasa
    // `auditReferenceId: 'fake'` en su entry, queda overrideado por el ulid()
    // generado server-side. Mismo principio para timestamp.
    const enriched = {
        ...entry,
        auditReferenceId: ulid(),
        timestamp:        new Date().toISOString(),
    };
    (async () => {
        try {
            await mutateUserAudit((entries) => {
                entries.push(enriched);
                writeJSON(USER_AUDIT_DB, entries);
            });
        } catch (e) {
            log(`[AUDIT] Error escribiendo entrada de auditoría: ${e.message}`, 'WARN');
        }
    })();
};

// --- USER HELPERS ---

/**
 * isUserActive — Auth Pro
 * Retorna true si el usuario puede autenticarse.
 * Usuarios sin accountStatus (legacy) se tratan como 'active'.
 */
const isUserActive = (user) => {
    const status = user?.accountStatus;
    return !status || status === 'active';
};

// CHP-IDDB-M1-A-SESSION-IDENTITY-01 — servicio de sesión firmada. Autoridad de
// revocación = padrón FÍSICO (readCanonicalStoreForMutation, sin caché ni lag
// del espejo). En modo 'off' (default) NO se emite ni verifica sesión: el
// comportamiento actual (x-user-id) queda intacto. Cardinalidad de métricas fija.
const sessionAuth = createSessionAuth({
    readUsersPhysical: () => readCanonicalStoreForMutation(USERS_DB),
    isUserActive,
    log: (m, t) => log(m, t),
});
sessionAuth.attachMetrics({
    legacy: authSessionLegacyXUserId,
    mismatch: authSessionSubjectMismatch,
});

// CHP-M1A-EVENTS-COOKIE-AUTH-GAP-01 — escrituras de eventos SOLO con sesión
// firmada cuando la sesión está habilitada: el header x-user-id autoafirmado
// no es autoridad de atribución en events.db aunque compat lo acepte en otras
// rutas (sin esto, cookie-only recibía 401 y un header falsificado escribía
// eventos a nombre de otro usuario incluso bajo enforce). En 'off' el guard
// es un next() puro y el contrato legacy de cada handler queda intacto.
const requireEventsWriteAuth = createEventsWriteAuth({
    sessionEnabled: () => sessionIssuanceEnabled(),
    authenticate: (req) => sessionAuth.authenticate(req),
    onFailure: (reason) => { try { authSessionFailure.labels(reason).inc(); } catch { /* noop */ } },
});

// CHP-M1A-LU-ANALYTICS-401-LOOP-MITIGATION-01 — TEMPORAL, solo /api/analytics/events:
// en compat, header-only (app Android LU sin CookieJar) recibe 202 accept-and-drop
// en vez del 401 que dispara en el cliente un logout destructivo en loop (~30s).
// Nunca escribe, nunca atribuye identidad; se retira con la migración de LU a cookie.
const legacyAnalyticsAcceptAndDrop = createLegacyAnalyticsDropGuard({
    sessionMode: () => sessionAuthMode(),
    hasSessionCookie: (req) => !!parseCookies(req.headers?.cookie)[SESSION_COOKIE],
    onDrop: () => {
        try { authSessionFailure.labels('legacy_analytics_accept_drop').inc(); } catch { /* noop */ }
        try { log('[EVENTS] analytics header-only accept-and-drop (LU legacy, compat)', 'WARN'); } catch { /* noop */ }
    },
});

// CHP-IDDB-M1-A — identidad autenticada de un handler. Prioridad: sesión firmada
// (req.auth, M1-A) → req.user (poblado por los middlewares de auth) → x-user-id
// (solo transición/off; el navegador cookie-only ya no lo envía). Nunca es
// autoridad por sí mismo el header en compat/enforce: la sesión ya validó antes.
const reqUserId = (req) => req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];

/**
 * Emite cookie de sesión firmada tras un login válido (solo si el modo lo
 * habilita). Best-effort: un fallo de emisión NO rompe el login (se responde
 * igual; el cliente cae a compat legacy). Limpieza oportunista acotada.
 */
async function issueSessionCookie(res, user) {
    if (!sessionIssuanceEnabled()) return;
    try {
        const { token } = await sessionAuth.issueSession(user);
        res.cookie(SESSION_COOKIE, token, sessionCookieOptions({ isProd: IS_PROD, maxAgeSec: DEFAULT_TTL_SEC }));
        try { authSessionSuccess.labels('session').inc(); } catch { /* noop */ }
        try { cleanupExpiredSessions({ limit: 500 }); } catch { /* noop */ }
    } catch (e) {
        log(`[SESSION] issue failed (login continúa en compat): ${e.message}`, 'WARN');
    }
}

// V9 F3-D4S — identidad de las cuentas representadas en las respuestas al cliente.
// `representedBy.email` (contacto del adulto responsable) se queda en el servidor: lo usan la
// provisión B2C, el login (que nunca lo trata como identidad) y la administración de plataforma.
// El usuario de acceso (`loginId`) solo viaja a la propia cuenta; como nombre público se usa el
// nombre visible de la cuenta, nunca el usuario de acceso ni otro dato privado.
const publicHandleOf = (user) => (typeof user?.nombre_completo === 'string' && user.nombre_completo.trim()) || 'Lector';
const hasLoginIdAsHandle = (user) => typeof user?.loginId === 'string' && user.loginId !== '' && user.nombre_usuario === user.loginId;

/** `platformAdmin: true` solo para el listado administrativo de plataforma (registro completo, sin credenciales). */
const sanitizeUserForClient = (user, { platformAdmin = false } = {}) => {
    const { password, inviteToken, inviteExpiresAt, resetToken, resetExpiresAt, ...safeUser } = user;
    if (platformAdmin) return safeUser;
    delete safeUser.representedBy;
    delete safeUser.b2cOrigin; // F3-D5: clave interna del pedido (idempotencia); el lector no la necesita
    if (hasLoginIdAsHandle(safeUser)) safeUser.nombre_usuario = publicHandleOf(safeUser);
    return safeUser;
};
/**
 * V9 F3-D5 — cuenta B2C personal (comprada en la tienda, sin institución). Ningún mediador tiene
 * relación con ella: su progreso solo lo leen la propia cuenta y la administración.
 */
const isPersonalB2cAccount = (user) => !!user && user.b2c === true && !institutionalContextIdOf(normalizeUser(user));
/** Registro de OTRA cuenta dentro del ámbito de quien lista: sin su usuario de acceso. */
const withoutAccessIdentity = (user) => {
    if (typeof user?.loginId !== 'string') return user;
    const { loginId, ...rest } = user;
    return hasLoginIdAsHandle(user) ? { ...rest, nombre_usuario: publicHandleOf(user) } : rest;
};

// Campos de perfil público que un lector puede ver de otro usuario de su tenant.
const PUBLIC_USER_PROFILE_FIELDS = ['id', 'nombre_completo', 'nombre_usuario', 'avatar_url', 'bio_corta', 'roles',
    'mediatorKind', 'colegio', 'groupIds', 'libros_leidos', 'seguidores', 'seguidos', 'nivel_lectura'];
const publicUserProfile = (user) => {
    const profile = Object.fromEntries(PUBLIC_USER_PROFILE_FIELDS.filter(f => user?.[f] !== undefined).map(f => [f, user[f]]));
    if (hasLoginIdAsHandle(user)) profile.nombre_usuario = publicHandleOf(user); // F3-D4S: nunca el usuario de acceso
    return profile;
};

const sanitizeUsersForClient = (users, opts) => {
    return users.map((u) => sanitizeUserForClient(u, opts));
};

const normalizeEmail = (email) => {
    return email ? String(email).trim().toLowerCase() : '';
};

const normalizeRoles = (roles) => {
    if (!roles || !Array.isArray(roles) || roles.length === 0) {
        return ['lector'];
    }
    // DT-05: 'profesor' eliminado del modelo. Safety net: mapear → 'mediador' si llega de datos legacy.
    const mappedRoles = roles.map(r => r === 'admin' ? 'administrador' : r === 'profesor' ? 'mediador' : r);
    const validRoles = ['administrador', 'mediador', 'lector'];
    const filteredRoles = mappedRoles.filter(r => validRoles.includes(r));
    return filteredRoles.length > 0 ? filteredRoles : ['lector'];
};

// G4-PILOT-LOGIN-01 — hash de relleno (coste 10, como los reales) para que un email
// inexistente tarde lo mismo que una contraseña incorrecta. Aleatorio por proceso:
// no corresponde a ninguna contraseña conocida y nunca se guarda.
const LOGIN_TIMING_HASH = bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10);

const hashPasswordIfNeeded = async (password) => {
    if (!password) return undefined;
    if (password.startsWith('$2')) return password; // Already hashed by bcrypt
    return await bcrypt.hash(password, 10);
};

// SEC-USERS-01 — campos de credencial que solo fija el servidor. Un cliente
// (incluido un admin) no puede elegir su token de invitación/reset ni su
// credentialVersion: se descartan del body en creación y edición.
// V9 F3-D1: el usuario de acceso y el vínculo de una cuenta representada los fija solo la provisión B2C firmada.
const SERVER_OWNED_CREDENTIAL_FIELDS = ['inviteToken', 'inviteExpiresAt', 'resetToken', 'resetExpiresAt', 'credentialVersion', 'loginId', 'representedBy', 'b2cOrigin'];
const stripServerOwnedCredentialFields = (obj) => {
    for (const k of SERVER_OWNED_CREDENTIAL_FIELDS) delete obj[k];
    return obj;
};

// --- PROGRESS SYNC HELPERS (Fase 3.2) ---
const makeProgressKey = (userId, contentId) => `${userId}__${contentId}`;

const normalizeCanonicalProgress = (payload) => {
    const base = {
        sentenceIndex: Math.max(0, parseInt(payload?.sentenceIndex || 0, 10)),
        totalSentences: Math.max(0, parseInt(payload?.totalSentences || 0, 10)),
        globalPercentage: Math.max(0, Math.min(100, parseFloat(payload?.globalPercentage || 0.0))),
        contentAnchor: payload?.contentAnchor ? String(payload.contentAnchor).substring(0, 100) : null,
        // 1B: 128 caracteres caben 'sha256:' + 64 hex; con 50 se truncaba la identidad.
        contentFingerprint: payload?.contentFingerprint ? String(payload.contentFingerprint).substring(0, 128) : null,
        lastInteractedMode: ['pdf', 'text', 'accessible', 'immersive'].includes(payload?.lastInteractedMode)
            ? payload.lastInteractedMode : 'text'
    };
    // Fase E: pass through precision anchor if structurally valid.
    const a = payload?.anchor;
    if (a && ['text', 'sentence', 'page'].includes(a.type) && typeof a.value === 'number' && isFinite(a.value)) {
        base.anchor = { type: a.type, value: a.value };
    }
    // Fase F: pass through viewportHint (float 0–100) if valid.
    if (typeof payload?.viewportHint === 'number' && isFinite(payload.viewportHint) &&
        payload.viewportHint >= 0 && payload.viewportHint <= 100) {
        base.viewportHint = payload.viewportHint;
    }
    // 1B: versión textual sobre la que se produjo la posición, solo si viene y es
    // válida. No se exige a clientes legacy ni se compara con el Content aún.
    if (Number.isInteger(payload?.contentVersion) && payload.contentVersion >= 1) {
        base.contentVersion = payload.contentVersion;
    }
    return base;
};

// V9 65A — tolerancia entre el reloj de un dispositivo y el del servidor.
const PROGRESS_CLOCK_SKEW_MS = 5 * 60_000;
const dateMs = (v) => (typeof v === 'string' || typeof v === 'number' ? new Date(v).getTime() : NaN);

/**
 * V9 65A — marca de orden de un guardado (`updatedAt`). La declara el dispositivo y decide qué guardado gana. Una
 * marca que no es una fecha, o posterior al reloj del servidor, no puede ser cierta: guardada tal cual bloquearía
 * todos los guardados siguientes hasta que el reloj real la alcanzara (o para siempre, si no es una fecha). En esos
 * casos vale la hora del servidor. Una marca pasada se respeta: es la cronología legítima de una lectura sin conexión.
 */
const progressSaveStamp = (declared, nowMs = Date.now()) => {
    const ms = dateMs(declared);
    return Number.isFinite(ms) && ms <= nowMs + PROGRESS_CLOCK_SKEW_MS ? new Date(ms).toISOString() : new Date(nowMs).toISOString();
};

const shouldAcceptIncomingProgress = (incomingDateStr, existingDateStr, nowMs = Date.now()) => {
    if (!existingDateStr) return true; // No history, always accept
    const incoming = new Date(incomingDateStr).getTime();
    const existing = new Date(existingDateStr).getTime();
    // 65A: una marca imposible ya guardada (no es una fecha, o es futura) no bloquea los guardados siguientes.
    if (!Number.isFinite(existing) || existing > nowMs + PROGRESS_CLOCK_SKEW_MS) return true;
    return incoming > existing; // Last write wins strictly
};

/** 65A — sesión de un guardado, con forma comprobada: id acotado, fecha que es una fecha, duración que es un número. */
const normalizeProgressSession = (newSession) => {
    if (!newSession || typeof newSession !== 'object') return null;
    const sid = (typeof newSession.sessionId === 'string' || typeof newSession.sessionId === 'number') ? String(newSession.sessionId).slice(0, 128) : '';
    if (!sid) return null;
    const startMs = dateMs(newSession.startedAt);
    const dur = parseInt(newSession.durationSec || 0, 10);
    return {
        sessionId: sid,
        declaredStartTs: Number.isFinite(startMs) ? startMs : null,   // lo que declaró el dispositivo (null: nada utilizable)
        startedAt: Number.isFinite(startMs) ? new Date(startMs).toISOString() : new Date().toISOString(),
        mode: typeof newSession.mode === 'string' && newSession.mode ? newSession.mode.slice(0, 32) : 'text',
        durationSec: Number.isFinite(dur) ? Math.max(0, dur) : 0,
    };
};

const mergeHistoryWithLimit = (existingHistory, newSession) => {
    let history = Array.isArray(existingHistory) ? [...existingHistory] : [];
    const s = normalizeProgressSession(newSession);
    if (s) {
        const existingIdx = history.findIndex(h => h.sessionId === s.sessionId);
        const entry = { sessionId: s.sessionId, startedAt: s.startedAt, mode: s.mode, durationSec: s.durationSec };
        if (existingIdx >= 0) {
            // Update in-place — heartbeat keeps updating durationSec for the same session.
            // 65A: un reenvío o un guardado atrasado de la MISMA sesión no cambia su fecha ni reduce su duración.
            const prev = history[existingIdx];
            history[existingIdx] = { ...entry, startedAt: Number.isFinite(dateMs(prev.startedAt)) ? prev.startedAt : entry.startedAt,
                durationSec: Math.max(entry.durationSec, Number.isFinite(prev.durationSec) ? prev.durationSec : 0) };
        } else {
            history.push(entry);
        }
    }
    // FIFO limit exact 20
    if (history.length > 20) {
        history = history.slice(history.length - 20);
    }
    return history;
};

/**
 * V9 65A — constancia de recepción del guardado (reloj del servidor), para la atribución al curso. No altera el
 * progreso ni su historial; con el registro de procedencia apagado no hace nada. `existed`: el progreso ya existía.
 */
const noteProgressReceipt = (userId, contentId, payload, existed, { saved = true } = {}) => {
    if (!contextLedgerEnabled()) return;
    const s = normalizeProgressSession(payload?.session);
    if (!s && !saved) return;   // un guardado descartado y sin sesión no deja nada que anotar
    recordSessionReceipt({ userId, workId: contentId, sessionId: s ? s.sessionId : '', declaredStartTs: s ? s.declaredStartTs : null,
        durationSec: s ? s.durationSec : 0, mode: s ? s.mode : null, fromOrigin: !existed });
};

/**
 * V9 65A — guardado que llega DESPUÉS de uno más reciente (reintento de una lectura sin conexión, orden invertido).
 * La posición y el porcentaje no retroceden, pero su sesión es lectura real: se conserva en el historial del lector.
 */
const keepLateSession = (existing, payload) => {
    if (!normalizeProgressSession(payload?.session)) return existing;
    const history = mergeHistoryWithLimit(existing.history || [], payload.session);
    if (JSON.stringify(history) === JSON.stringify(existing.history || [])) return existing;
    const kept = { ...existing, history };
    upsertProgress(kept);
    return kept;
};

const ensureProgressDbShape = (db) => {
    if (!db || typeof db !== 'object' || Array.isArray(db)) return { progressMap: {} };
    if (!db.progressMap) db.progressMap = {};
    return db;
};

// ---------------------------------------------------------------------------
// READING PROGRESS — canonical computed model
// ---------------------------------------------------------------------------

const ABANDONED_THRESHOLD_DAYS = 30;

/**
 * Derive a canonical ReadingProgress record from a raw progress_db entry.
 * No fields are written back to the DB — this is a pure computation.
 *
 * Status rules:
 *   completed  — pct >= 90 OR isCompleted flag (legacy safety net)
 *   abandoned  — no activity for ABANDONED_THRESHOLD_DAYS AND pct < 50
 *   in_progress — has history and pct between 1 and 89
 *   not_started — no record (caller must handle) or no history and pct === 0
 */
function computeReadingProgress(raw) {
    const pct     = raw.canonicalProgress?.globalPercentage ?? 0;
    const history = Array.isArray(raw.history) ? raw.history : [];

    const totalReadingTimeMs = history.reduce((sum, h) => sum + Math.max(0, (h.durationSec ?? 0)) * 1000, 0);
    const totalSessions      = history.length;

    const firstReadAt = history.length > 0
        ? history.reduce((min, h) => (h.startedAt && h.startedAt < min ? h.startedAt : min), history[0].startedAt ?? raw.updatedAt)
        : (raw.updatedAt ?? null);

    const lastReadAt  = raw.updatedAt ?? null;
    const lastPosition = raw.canonicalProgress?.sentenceIndex ?? null;

    let status;
    if (pct >= 90 || raw.isCompleted === true) {
        status = 'completed';
    } else if (pct <= 0 && totalSessions === 0) {
        status = 'not_started';
    } else {
        const daysSince = lastReadAt
            ? (Date.now() - new Date(lastReadAt).getTime()) / (1000 * 60 * 60 * 24)
            : Infinity;
        status = (daysSince > ABANDONED_THRESHOLD_DAYS && pct < 50) ? 'abandoned' : 'in_progress';
    }

    return {
        userId:             raw.userId,
        contentId:          raw.contentId,
        progressPercentage: Math.round(pct),
        totalReadingTimeMs,
        totalSessions,
        firstReadAt,
        lastReadAt,
        lastPosition,
        status,
    };
}

/** Returns a not_started shell for a userId/contentId pair with no progress record. */
function notStartedProgress(userId, contentId) {
    return {
        userId, contentId,
        progressPercentage: 0,
        totalReadingTimeMs: 0,
        totalSessions: 0,
        firstReadAt: null,
        lastReadAt: null,
        lastPosition: null,
        status: 'not_started',
    };
}

const ensureLeoMemoryDbShape = (db) => {
    // Guard the DB container shape
    if (!db || typeof db !== 'object' || Array.isArray(db)) return { memoryMap: {} };
    if (!db.memoryMap || typeof db.memoryMap !== 'object') db.memoryMap = {};

    // Normalize existing records for type safety and array caps.
    // New optional fields are NOT injected into old records — they remain
    // absent until the frontend writes them for the first time.
    for (const key of Object.keys(db.memoryMap)) {
        const r = db.memoryMap[key];
        if (!r || typeof r !== 'object' || Array.isArray(r)) {
            db.memoryMap[key] = {};
            continue;
        }

        // lastSentenceIndex — coerce if recoverable, remove if corrupt
        if ('lastSentenceIndex' in r && typeof r.lastSentenceIndex !== 'number') {
            const n = Math.floor(Number(r.lastSentenceIndex));
            if (Number.isFinite(n) && n >= 0) r.lastSentenceIndex = n;
            else delete r.lastSentenceIndex;
        }

        // lastReadAt — must be a string; remove corrupt values
        if ('lastReadAt' in r && typeof r.lastReadAt !== 'string') {
            delete r.lastReadAt;
        }

        // behavior — must be an object with numeric pauses/replays
        if ('behavior' in r) {
            if (!r.behavior || typeof r.behavior !== 'object' || Array.isArray(r.behavior)) {
                r.behavior = { pauses: 0, replays: 0 };
            } else {
                if (typeof r.behavior.pauses  !== 'number') r.behavior.pauses  = 0;
                if (typeof r.behavior.replays !== 'number') r.behavior.replays = 0;
            }
        }

        // interactionHistory — must be array, keep last 10
        if ('interactionHistory' in r) {
            if (!Array.isArray(r.interactionHistory)) r.interactionHistory = [];
            else if (r.interactionHistory.length > 10) r.interactionHistory = r.interactionHistory.slice(-10);
        }

        // vocabularyAsked — must be array, keep last 10
        if ('vocabularyAsked' in r) {
            if (!Array.isArray(r.vocabularyAsked)) r.vocabularyAsked = [];
            else if (r.vocabularyAsked.length > 10) r.vocabularyAsked = r.vocabularyAsked.slice(-10);
        }
    }

    return db;
};

// Legacy JSON migration skipped — progress now uses SQLite (progressService.js).
// progress_db.json remains as read-only backup after migration script ran.

// --- PROGRESS SYNC ROUTES (Fase 3.2) ---
// * Auth temporal: Se omite requireAuth en desarrollo frontend, pero debe blindarse en producción Fase 4

// 1. GET ALL PROGRESS POR USUARIO (Útil para Admin/Dashboard)
// Auth: owner (mismo userId) OR admin secret OR rol administrador OR mediador del lector (V9 F5-A: grupo + A2 + C005)
app.get('/api/progress/user/:userId', async (req, res) => {
    try {
        const { userId } = req.params;
        const users = readJSON(USERS_DB);

        // 3E.5: misma identidad que POST …/sync (cookie de sesión; x-user-id solo
        // donde el modo vigente aún lo admite). resolveRequester no veía la cookie.
        const requester = await sessionRequesterOf(req, users);
        const isOwner = requester && requester.id === userId;
        const isAdmin = (await isAdminRequest(req)) || (requester && (requester.roles ?? []).includes('administrador'));
        // V9 F5-A: un mediador solo lee a los lectores de sus grupos, con A2 y C005 vigentes (y nunca a un B2C personal).
        const mediatorAccess = (!isOwner && !isAdmin) ? mediatorProgressAccess(requester, users, userId, { pilot: true }) : 'deny';
        if (mediatorAccess === 'unavailable') return res.status(503).json({ error: 'individual_access_unavailable' });
        if (!isOwner && !isAdmin && mediatorAccess !== 'allow') {
            log(`GET progress/user denied: param=${userId} requester=${requester?.id ?? 'none'}`, 'WARN');
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        // V9 BIII F5-DP: por administración, nunca la lectura personal (ver personalReadingBoundary).
        const adminView = (!isOwner && isAdmin) ? personalReadingBoundary(users, userId) : null;
        if (adminView?.account) return res.status(403).json(PERSONAL_READING_WITHHELD);

        if (!users.find(u => u.id === userId)) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }
        let userProgressList = getProgressByUser(userId);
        // V9 F7-C2: por mediación, solo la actividad de las obras asociadas a los grupos que comparte con el lector.
        // V9 F7-C2R-U3B: y solo el progreso cuya pertenencia temporal al curso consta. El que no puede acreditarse no se
        // entrega como cifra ni desaparece: va aparte, identificado.
        if (mediatorAccess === 'allow') {
            const a = attributeProgress(userProgressList, await mediatorPedagogicalContext(requester.id, userId));
            return res.json({ success: true, progressList: a.verified, historicalProgress: a.historical, courseAttribution: a.summary });
        }
        if (adminView) userProgressList = userProgressList.filter(p => !adminView.work(p.contentId));
        res.json({ success: true, progressList: userProgressList });
    } catch (e) {
        log(`GET User Progress Error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Failed' });
    }
});

// 2. GET SINGLE PROGRESS (Resolviendo colisión de rutas previa)
// Auth: owner OR admin secret OR rol administrador OR mediador del lector (V9 F5-A: grupo + A2 + C005)
app.get('/api/progress/item/:userId/:contentId', async (req, res) => {
    try {
        const { userId, contentId } = req.params;
        const users = readJSON(USERS_DB);

        // 3E.5: misma identidad que POST …/sync (ver GET /api/progress/user).
        const requester = await sessionRequesterOf(req, users);
        const isOwner = requester && requester.id === userId;
        const isAdmin = (await isAdminRequest(req)) || (requester && (requester.roles ?? []).includes('administrador'));
        const isMediator = requester && isMediatorRole(requester); // rol: solo cuenta para el progreso propio (más abajo)
        // V9 F5-A: un mediador solo lee a los lectores de sus grupos, con A2 y C005 vigentes (y nunca a un B2C personal).
        const mediatorAccess = (!isOwner && !isAdmin) ? mediatorProgressAccess(requester, users, userId, { pilot: true }) : 'deny';
        if (mediatorAccess === 'unavailable') return res.status(503).json({ error: 'individual_access_unavailable' });
        if (!isOwner && !isAdmin && mediatorAccess !== 'allow') {
            log(`GET progress/item denied: param=${userId} requester=${requester?.id ?? 'none'}`, 'WARN');
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        // V9 BIII F5-DP: por administración, nunca la lectura personal (ni la cuenta personal ni la obra comprada).
        if (!isOwner && isAdmin) {
            const adminView = personalReadingBoundary(users, userId);
            if (adminView.account || adminView.work(contentId)) return res.status(403).json(PERSONAL_READING_WITHHELD);
        }
        // V9 F7-C2: por mediación, una obra ajena a los grupos compartidos responde igual que un lector fuera de alcance.
        if (mediatorAccess === 'allow' && !mediatorContentScope(requester.id, userId).has(contentId)) {
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        // 3E.5: el dueño (no privilegiado) solo lee el progreso de un título al que
        // hoy tiene acceso — la MISMA autoridad que /api/content/:id/access.
        if (isOwner && !isAdmin && !isMediator) {
            const decision = await decideContentAccess(userId, contentId);
            if (decision.status !== 200 || !decision.body?.allowed) {
                log(`GET progress/item denied: param=${userId} content=${contentId} reason=no_content_access`, 'WARN');
                return res.status(403).json({ error: 'Acceso denegado' });
            }
        }

        const progress = getProgressItem(userId, contentId);

        if (mediatorAccess === 'allow') {   // V9 F7-C2R-U3B
            const a = attributeProgress(progress ? [progress] : [], await mediatorPedagogicalContext(requester.id, userId));
            if (a.verified.length) return res.json({ success: true, progress, attribution: 'verified_context' });
            if (a.historical.length) return res.json({ success: true, progress: null, ...a.historical[0] });
            return res.json({ success: true, progress: null, attribution: 'no_activity' });
        }
        if (!progress) return res.json({ success: true, progress: null });
        res.json({ success: true, progress });
    } catch (e) {
        log(`GET Progress Error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Failed to fetch progress' });
    }
});

// 3. POST SYNC HEARTBEAT
app.post('/api/progress/:userId/:contentId/sync', requireProgressOwner, async (req, res) => {
    try {
        const { userId, contentId } = req.params;
        const payload = req.body;
        const key = makeProgressKey(userId, contentId);

        if (!payload.canonicalProgress) {
             return res.status(400).json({ error: 'Falta objeto canonicalProgress' });
        }

        const existing = getProgressItem(userId, contentId);
        const incomingDate = progressSaveStamp(payload.updatedAt);   // 65A

        if (existing && !shouldAcceptIncomingProgress(incomingDate, existing.updatedAt)) {
             log(`Concurrencia: Progreso ignorado por ser más viejo (${key})`, 'DEBUG');
             noteProgressReceipt(userId, contentId, payload, true, { saved: false });
             return res.json({ success: true, ignored: true, progress: keepLateSession(existing, payload) });
        }

        // 3E.6: el merge conserva `canonicalProgress.epub` en guardados legacy y,
        // en guardados EPUB, solo toca `epub` + globalPercentage (ni isCompleted).
        const merged = mergeCanonicalProgress(existing?.canonicalProgress, payload.canonicalProgress,
            { normalize: normalizeCanonicalProgress, updatedAt: incomingDate });
        if (!merged.ok) return res.status(400).json({ error: 'canonicalProgress.epub inválido', reason: merged.reason });

        const newProgress = {
            id: key,
            userId,
            contentId,
            isCompleted: merged.epubSave
                ? (existing?.isCompleted || false)
                : (payload.isCompleted || (existing?.isCompleted || false)),
            canonicalProgress: merged.canonicalProgress,
            updatedAt: incomingDate,
            history: mergeHistoryWithLimit(existing?.history || [], payload.session)
        };

        upsertProgress(newProgress);
        noteProgressReceipt(userId, contentId, payload, !!existing);

        res.json({ success: true, progress: newProgress });
    } catch (e) {
        log(`POST Progress Sync Error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Failed to sync progress' });
    }
});

// 4. POST COMPLETE CONTENT
app.post('/api/progress/:userId/:contentId/complete', requireProgressOwner, async (req, res) => {
    try {
        const { userId, contentId } = req.params;

        const payload = req.body;
        const key = makeProgressKey(userId, contentId);

        const stored = getProgressItem(userId, contentId);
        const existing = stored || {
            id: key, userId, contentId, history: [],
            canonicalProgress: normalizeCanonicalProgress({})
        };

        existing.isCompleted = true;
        existing.canonicalProgress.globalPercentage = 100.0;

        // Conservar/Sobrescribir sentenceIndex si viene nuevo
        if (payload.canonicalProgress?.sentenceIndex !== undefined) {
             existing.canonicalProgress.sentenceIndex = normalizeCanonicalProgress(payload.canonicalProgress).sentenceIndex;
        }

        existing.updatedAt = progressSaveStamp(payload.updatedAt);   // 65A
        existing.history = mergeHistoryWithLimit(existing.history, payload.session);

        upsertProgress(existing);
        noteProgressReceipt(userId, contentId, payload, !!stored);

        log(`Contenido completado: ${key}`, 'SUCCESS');
        res.json({ success: true, progress: existing });
    } catch (e) {
        log(`POST Complete Error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Failed to complete content' });
    }
});
// ------------------------------------

// =====================================================================
// FASE 2 — OFFLINE BOOK ASSIGNMENT
// =====================================================================
// Fuente única de verdad para "el libro offline asignado a un usuario".
// Regla central: 1 usuario = máximo 1 libro offline. Enforcement a nivel
// schema (PRIMARY KEY user_id en SQLite WAL). LU consume vía GET, asigna
// vía POST cuando el usuario toca "Disponible sin conexión" en Chibalete+.
//
// Auth: requireUserAuth → x-user-id presente + usuario existe + cuenta activa.
// Aislamiento: cada endpoint opera SOLO sobre el userId de la sesión.
// No es posible consultar/asignar/borrar assignments de otro usuario.
// =====================================================================

/**
 * Decide si el usuario puede acceder al libro para fines offline.
 * Reutiliza canUserAccessContent (scope engine) + admin role check.
 * Se evalúa en cada POST; no se cachea.
 *
 * Nota: canUserAccessContent se inicializa más adelante en este archivo
 * (línea ~3300, `const { canUserAccessContent } = createAccessService(...)`).
 * Funciona porque esta función se INVOCA en runtime cuando ya bootstrapeó.
 *
 * @returns {{ allowed: boolean, reason: string }}
 */
function evaluateOfflineAccess(user, content) {
    const roles = user.roles || (user.role ? [user.role] : (user.rol ? [user.rol] : []));
    if (roles.includes('administrador')) {
        return { allowed: true, reason: 'admin_role' };
    }
    const scopeDecision = canUserAccessContent(user.id, content.id, content);
    if (scopeDecision.allowed) {
        return { allowed: true, reason: scopeDecision.reason || 'scope_engine' };
    }
    // legacyFallback === true en modo 'open' significa "sin reglas restrictivas".
    if (scopeDecision.legacyFallback) {
        return { allowed: true, reason: 'legacy_fallback_open' };
    }
    return { allowed: false, reason: scopeDecision.reason || 'no_access' };
}

/**
 * Construye la respuesta enriquecida del assignment.
 * Incluye metadata del libro (titulo, autor, portada, texto_plano_url) y
 * el progreso actual del usuario sobre ese libro (si existe).
 *
 * Si assignment es null → devuelve { assignment: null } (formato estable).
 *
 * @param {object|null} assignment - record de offlineAssignmentService.getAssignment
 * @returns {object}
 */
function buildOfflineAssignmentResponse(assignment) {
    if (!assignment) return { assignment: null };

    const contentList = readJSON(DB_FILE);
    const content = contentList.find(c => c.id === assignment.contentId) || null;
    const progress = getProgressItem(assignment.userId, assignment.contentId) || null;

    return {
        contentId:  assignment.contentId,
        version:    assignment.version,
        assignedAt: assignment.assignedAt,
        updatedAt:  assignment.updatedAt,
        book: content ? {
            id:            content.id,
            title:         content.titulo || content.title || null,
            author:        content.autor || content.author || null,
            coverUrl:      content.portada_url || null,
            summary:       content.descripcion_corta || content.descripcion || null,
            authorBio:     content.biografia_autor || null,
            textoPlanoUrl: content.texto_plano_url || null,
        } : null,
        progress: progress ? {
            percentage:        progress.canonicalProgress?.globalPercentage ?? null,
            updatedAt:         progress.updatedAt,
            isCompleted:       progress.isCompleted,
            canonicalProgress: progress.canonicalProgress,
        } : null,
    };
}

// --- GET: consultar libro offline asignado al usuario autenticado ---
app.get('/api/offline/assignment', requireUserAuth, (req, res) => {
    try {
        const userId = req.user.id;
        let assignment = getOfflineAssignment(userId);
        // F2-A (P15): una obra sin offline autorizado se responde como ausente.
        if (assignment && rightsGate(assignment.contentId, 'offline', { exempt: isRightsExempt(req.user) }).deny) assignment = null;
        log(`[OFFLINE] assignment_get userId=${userId} present=${!!assignment}`, 'ACCESS');
        res.json(buildOfflineAssignmentResponse(assignment));
    } catch (e) {
        log(`[OFFLINE] GET error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'No se pudo obtener el assignment offline.' });
    }
});

// --- POST: asignar libro offline (reemplaza el anterior si lo hay) ---
app.post('/api/offline/assignment',
    requireUserAuth,
    validate({ body: assignBookSchema }),
    (req, res) => {
        try {
            const userId = req.user.id;
            const { contentId } = req.body;

            // 1. Verificar que el contentId existe en el catálogo.
            const contentList = readJSON(DB_FILE);
            const content = contentList.find(c => c.id === contentId);
            if (!content) {
                log(`[OFFLINE] assignment_invalid_content userId=${userId} contentId=${contentId}`, 'ACCESS');
                return res.status(404).json({ error: 'Contenido no encontrado.', reason: 'content_not_found' });
            }

            // 2. Verificar que el usuario tiene acceso al libro.
            const access = evaluateOfflineAccess(req.user, content);
            if (!access.allowed) {
                log(`[OFFLINE] assignment_denied_access userId=${userId} contentId=${contentId} reason=${access.reason}`, 'ACCESS');
                return res.status(403).json({ error: 'Sin acceso al contenido.', reason: access.reason });
            }
            // F2-A (P15): sin offline autorizado no se asigna para descarga.
            if (rightsGate(contentId, 'offline', { exempt: isRightsExempt(req.user) }).deny) {
                log(`[OFFLINE] assignment_denied_rights userId=${userId} contentId=${contentId}`, 'ACCESS');
                return res.status(403).json({ error: 'Sin acceso al contenido.', reason: 'rights_not_authorized' });
            }

            // 3. Upsert atómico (reemplaza si difiere; idempotente si es el mismo).
            const result = upsertOfflineAssignment(userId, contentId);

            const auditType = result.sameAsBefore
                ? 'assignment_get'
                : result.replacedPrevious
                    ? 'assignment_replaced'
                    : 'assignment_created';
            log(`[OFFLINE] ${auditType} userId=${userId} contentId=${contentId} version=${result.version} prev=${result.previousContentId ?? 'none'}`, 'ACCESS');

            res.json(buildOfflineAssignmentResponse(result));
        } catch (e) {
            log(`[OFFLINE] POST error: ${e.message}`, 'ERROR');
            res.status(500).json({ error: 'No se pudo asignar el libro offline.' });
        }
    }
);

// --- DELETE: eliminar el assignment del usuario (idempotente) ---
app.delete('/api/offline/assignment', requireUserAuth, (req, res) => {
    try {
        const userId = req.user.id;
        const removed = deleteOfflineAssignment(userId);
        log(`[OFFLINE] assignment_deleted userId=${userId} removed=${removed}`, 'ACCESS');
        res.json({ assignment: null, removed });
    } catch (e) {
        log(`[OFFLINE] DELETE error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'No se pudo eliminar el assignment offline.' });
    }
});
// =====================================================================
// END FASE 2 — OFFLINE BOOK ASSIGNMENT
// =====================================================================

// ------------------------------------
// --- SUBFASE 2.1: Cache de escuelas para resolución de organizationId ---
// Se carga bajo demanda y se invalida al crear una escuela nueva.
// Permite que normalizeUser y normalizeGroup pueblen organizationId
// sin cambiar call sites ni endpoints existentes.
let _schoolsCache = null;

const getSchoolsForNormalization = () => {
    if (_schoolsCache === null) {
        try {
            _schoolsCache = readJSON(SCHOOLS_DB);
            if (!Array.isArray(_schoolsCache)) _schoolsCache = [];
        } catch (e) {
            _schoolsCache = [];
        }
    }
    return _schoolsCache;
};

const invalidateSchoolsCache = () => { _schoolsCache = null; };

/**
 * normalizeUser — Compatibilidad legacy + modelo extendido
 * Asegura que los campos array sean verdaderamente arrays para evitar crashes en el frontend.
 * SUBFASE 2.1: Puebla organizationId desde user.colegio si aún no está definido.
 */
const normalizeUser = (user) => {
    if (!user) return user;
    const normalized = { ...user };

    if (normalized.capabilities !== undefined && !Array.isArray(normalized.capabilities)) {
        normalized.capabilities = [];
    }
    if (normalized.groupIds !== undefined && !Array.isArray(normalized.groupIds)) {
        normalized.groupIds = [];
    }

    // SUBFASE 2.1: Resolver organizationId desde user.colegio (string legacy)
    // Solo actúa si organizationId está ausente y colegio tiene valor.
    // No elimina ni reemplaza user.colegio.
    if (!normalized.organizationId && normalized.colegio) {
        const schools = getSchoolsForNormalization();
        const match = schools.find(s => s.name === normalized.colegio);
        if (match) normalized.organizationId = match.id;
    }

    // SUBFASE 3.2: Normalizar mediatorKind para usuarios con rol mediador.
    // Si tienen rol mediador pero sin mediatorKind válido, se asigna 'teacher' por defecto.
    // No sobreescribe valores válidos ya almacenados.
    // DT-05: 'profesor' eliminado del modelo — solo 'mediador' es rol canónico.
    const VALID_MEDIATOR_KINDS = ['teacher', 'librarian', 'coordinator', 'parent'];
    const isMediatorRole = Array.isArray(normalized.roles) && normalized.roles.includes('mediador');
    if (isMediatorRole && !VALID_MEDIATOR_KINDS.includes(normalized.mediatorKind)) {
        normalized.mediatorKind = 'teacher';
    }

    // Auth Pro: default 'active' para usuarios legacy sin accountStatus.
    // Garantía de migración lazy — no requiere script ni write previo.
    if (!normalized.accountStatus) {
        normalized.accountStatus = 'active';
    }

    return normalized;
};

// --- USER MANAGEMENT ROUTES ---

// GET USERS
app.get('/api/users', requireAuth, async (req, res) => {
    try {
        // CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01 fase 2: el tenant lo decide el
        // servidor; el filtro por colegio del cliente deja de ser autoridad.
        const scope = await resolveListingScope(req, res);
        if (!scope) return;
        // CHP-IDDB-GAP2-01: superficie ADMIN/HISTÓRICA — bajo cutover sirve
        // canónico ∪ compat sintética atestada; con flags json = readJSON.
        const users = readUsersAdminHistorical();
        // Aplicamos normalizeUser en lectura para limpiar posibles estados corruptos pasados
        let normalizedUsers = users.map(normalizeUser);
        if (!scope.global) {
            normalizedUsers = normalizedUsers.filter(u =>
                u?.id === scope.callerId || (scope.orgId && u?.organizationId === scope.orgId));
            // CHP-CONTENT-CANONICAL-2026-01 3E.5-S1: un lector (sin rol mediador/
            // administrador) solo necesita el perfil público de los demás (nombre,
            // avatar, rol/mediatorKind en club, visor y Perfil). Su propio registro
            // va completo; correo, último acceso, estado y tenant ajenos no salen.
            if (!pedagogyRolesOf(scope.user).some(r => PEDAGOGY_PRIVILEGED_ROLES.includes(r))) {
                // V9 BIII F5-DP: alcance mínimo. Antes un lector recibía el perfil público de TODOS los lectores de su
                // institución. Ahora: su cuenta, las personas con quienes comparte un grupo (curso o club) y quienes
                // median esos grupos. Las nóminas de otras clases no le llegan.
                const near = new Set([scope.callerId]);
                for (const g of readJSON(GROUPS_DB) || []) {
                    if (!g) continue;
                    const members = unionGroupMemberIds(g);
                    if (!members.includes(scope.callerId)) continue;
                    for (const id of members) near.add(id);
                    for (const id of (Array.isArray(g.mediatorIds) ? g.mediatorIds : [])) near.add(id);
                }
                normalizedUsers = normalizedUsers.filter(u => near.has(u?.id)).map(u => (u?.id === scope.callerId ? u : publicUserProfile(u)));
            } else if (mediatorWithoutCommitment(scope)) {
                // V9 65E-A: un mediador sin C005 vigente no consulta a los lectores de su institución, ni siquiera su
                // perfil público: recibe su propia cuenta y el perfil público del resto del personal (no lectores).
                // V9R-DEP1: más los lectores de las nóminas que conserva por PILOT_LEGACY (sus cursos del piloto), con el
                // mismo registro que recibiría con C005; del resto de la institución, nada.
                const pilotOwn = new Set();
                for (const roster of pilotRostersOfMediator(scope.callerId).values()) for (const id of roster) pilotOwn.add(id);
                normalizedUsers = normalizedUsers.filter(u => u?.id === scope.callerId || pilotOwn.has(u?.id) || pedagogyRolesOf(u).some(r => PEDAGOGY_PRIVILEGED_ROLES.includes(r)))
                    .map(u => (u?.id === scope.callerId ? u : (pilotOwn.has(u?.id) && !isPersonalB2cAccount(u) ? withoutAccessIdentity(u) : publicUserProfile(u))));
            } else {
                // V9 F5-C3: el mediador recibe el registro (con correo) SOLO de los lectores de grupos que media (CIS);
                // del resto de su institución, el mismo perfil público que recibe un lector. Una cuenta B2C personal, nunca.
                // V9 F3-D4S: el usuario de acceso de otra cuenta tampoco sale hacia mediadores.
                const own = new Set();
                try { for (const roster of mediatedGroupRosters(scope.callerId).values()) for (const id of roster) own.add(id); }
                catch (e) {
                    if (!(e instanceof IdentityUnavailableError)) throw e;
                    return res.status(503).json({ error: 'identity_unavailable', cause: e.causeTag });
                }
                normalizedUsers = normalizedUsers.map(u => (u?.id === scope.callerId ? u
                    : (own.has(u?.id) && !isPersonalB2cAccount(u) ? withoutAccessIdentity(u) : publicUserProfile(u))));
            }
        }
        res.json(sanitizeUsersForClient(normalizedUsers, { platformAdmin: scope.global === true }));
    } catch (e) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// LOGIN
app.post('/api/auth/login', loginLimiters.ip, loginLimiters.ipFailures, validate({ body: loginSchema }), loginLimiters.account, async (req, res) => {
    const { email, password } = req.body;
    const normalizedEmail = normalizeEmail(email);

    const users = readCanonicalStoreForMutation(USERS_DB);
    // V9 F3-D2: el campo `email` admite el correo o el usuario de acceso (`loginId`) de una cuenta
    // representada. Solo cambia QUÉ cuenta se intenta (server/lib/loginIdentity.mjs): contraseña,
    // estado, sesión, respuestas y límites de intentos son los mismos. El contacto del representante
    // no identifica a nadie.
    const userIndex = findLoginIndex(users, normalizedEmail, normalizeEmail);

    // SEC-USERS-01 — un registro sin id no es una identidad direccionable: no
    // puede tener sesión firmada (sub = id) ni gestionarse desde Admin. Se
    // rechaza con la misma respuesta genérica ANTES de comparar la contraseña,
    // de modo que el login no escribe nada sobre él (ni lastLoginAt ni el
    // auto-upgrade de hash).
    if (userIndex !== -1 && !users[userIndex]?.id) {
        log('Login rechazado: registro sin id', 'ACCESS');
        return res.status(401).json({ error: 'Credenciales inválidas' });
    }

    if (userIndex !== -1) {
        const user = normalizeUser(users[userIndex]);
        const isBcrypt = !!user.password && user.password.startsWith('$2');
        // Legacy plain text comparison en la rama no bcrypt.
        const isValid = isBcrypt ? await bcrypt.compare(password, user.password) : user.password === password;

        if (isValid) {
            // Auth Pro: bloquear cuentas no activas DESPUÉS de validar credenciales.
            // SIEMPRE responder con el mismo mensaje genérico para no revelar:
            //   (a) que el email existe, (b) que la contraseña era correcta.
            // El detalle real queda solo en logs internos.
            if (!isUserActive(user)) {
                log(`Login bloqueado para user=${user.id}: accountStatus=${user.accountStatus}`, 'ACCESS');
                return res.status(401).json({ error: 'Credenciales inválidas' });
            }
            // Auto-upgrade security: se hashea fuera del lock para no retenerlo.
            const upgradedHash = isBcrypt ? null : await hashPasswordIfNeeded(password);

            // SEC-AUTH-ATOMIC-01 — bcrypt tarda y otra réplica pudo cambiar la cuenta
            // mientras tanto. Se relee bajo el lock y solo se escribe sobre el registro
            // vigente, en una única escritura esperada: un login jamás restaura estado,
            // credenciales ni roles antiguos. Si la cuenta cambió, la credencial
            // comprobada ya no vale y no se abre sesión.
            // Sprint Modo Accesible — lastLoginAt se persiste aquí porque
            // GET /api/students/:id/status lo lee; sin él, los estudiantes aparecen
            // como REGISTERED_NO_LOGIN aunque hayan ingresado.
            const current = await mutateUsers((freshUsers) => {
                const index = freshUsers.findIndex(u => u.id === user.id);
                const fresh = index === -1 ? null : normalizeUser(freshUsers[index]);
                if (!fresh || !matchesLoginIdentifier(fresh, normalizedEmail, normalizeEmail) || !isUserActive(fresh)
                    || fresh.password !== user.password
                    || credentialVersionOf(fresh) !== credentialVersionOf(user)) return null;
                const next = { ...fresh, ...(upgradedHash ? { password: upgradedHash } : {}), lastLoginAt: new Date().toISOString() };
                freshUsers[index] = next;
                writeJSON(USERS_DB, freshUsers);
                return next;
            });
            if (!current) {
                log(`Login rechazado: la cuenta cambió durante la verificación: user=${user.id}`, 'ACCESS');
                return res.status(401).json({ error: 'Credenciales inválidas' });
            }
            if (upgradedHash) log(`Auto-upgraded password hash for legacy user: user=${user.id}`, 'ACCESS');
            log(`Login exitoso: user=${user.id} ip=${req.ip}`, 'ACCESS');
            // CHP-IDDB-M1-A: emite sesión firmada (cookie HttpOnly) si el modo lo
            // habilita. En 'off' es no-op y el cliente sigue con x-user-id.
            await issueSessionCookie(res, current);
            return res.json({ success: true, user: sanitizeUserForClient(current) });
        }
    }

    // G4-PILOT-LOGIN-01: sin cuenta (o sin id) no se comparaba ninguna contraseña
    // y la respuesta llegaba antes que la de una contraseña incorrecta: el tiempo
    // revelaba qué emails existen. Se compara contra un hash de relleno del mismo coste.
    if (userIndex === -1 || !users[userIndex]?.id) await bcrypt.compare(String(password ?? ''), LOGIN_TIMING_HASH);

    // CHP-PRIVACY-LOGGING-01: sin identidad conocida, solo forma redactada.
    log(`Login fallido: ${redactEmail(normalizedEmail)} ip=${req.ip}`, 'ACCESS');
    res.status(401).json({ error: 'Credenciales inválidas' });
});

// ---------------------------------------------------------------------------
// AUTH PRO — INVITACIONES
// ---------------------------------------------------------------------------

// INVITE USER
// POST /api/invite-user
// Solo admin. Crea usuario en estado 'invited' con token de 48h.
// No requiere contraseña inicial — el usuario la elige al aceptar.
app.post('/api/invite-user', requireAuth, async (req, res) => {
    const { email, nombre_completo, roles, colegio, groupIds, mediatorKind } = req.body;

    if (!email || !nombre_completo) {
        return res.status(400).json({ error: 'email y nombre_completo son obligatorios' });
    }

    // GROUP_REQUIRED guard — Sprint membresías. Un lector no puede quedar
    // huérfano: tiene que llegar a Aula Viva con groupIds poblado. Si el
    // caller no envía groupIds, intentamos resolver vía single-group school
    // a partir del nombre de `colegio`. Si tampoco resuelve, rechazamos.
    const normalizedRoles = normalizeRoles(roles);
    const isLectorInvite  = normalizedRoles.includes('lector');
    let resolvedGroupIds  = Array.isArray(groupIds) ? groupIds.filter(g => typeof g === 'string' && g) : [];
    if (isLectorInvite && resolvedGroupIds.length === 0) {
        if (colegio) {
            // CHP-ID-CANON-01A — mismo contrato que POST /api/users: con varias
            // coincidencias se devuelve 409 + opciones, nunca la primera.
            const groupsAll = readJSON(GROUPS_DB) || [];
            const matches = findGroupsForSchool(colegio, groupsAll);
            if (matches.length > 1) {
                return res.status(409).json({
                    error:   GROUP_MEMBERSHIP_ERR.AMBIGUOUS_GROUP,
                    message: `La institución "${colegio}" tiene ${matches.length} grupos. Selecciona el grupo y envía groupIds.`,
                    choices: matches.map(groupChoice),
                });
            }
            if (matches.length === 1) resolvedGroupIds = [matches[0].id];
        }
    }
    if (isLectorInvite && resolvedGroupIds.length === 0) {
        return res.status(400).json({
            error:   GROUP_MEMBERSHIP_ERR.GROUP_REQUIRED,
            message: 'Todo lector debe estar asignado a un grupo para aparecer en Aula Viva. Envía groupIds o crea primero un grupo para esta institución.',
        });
    }

    const normalizedEmail = normalizeEmail(email);
    // Pre-generate outside lock (pure sync computation)
    const inviteToken     = crypto.randomBytes(32).toString('hex');
    const inviteExpiresAt = Date.now() + 48 * 60 * 60 * 1000;
    const newUser = normalizeUser({
        id:               `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        email:            normalizedEmail,
        nombre_completo,
        nombre_usuario:   normalizedEmail.split('@')[0],
        roles:            normalizedRoles,
        mediatorKind:     mediatorKind || undefined,
        colegio:          colegio || '',
        groupIds:         resolvedGroupIds,
        avatar_url:       '',
        bio_corta:        '',
        libros_leidos:    0,
        seguidores:       0,
        seguidos:         0,
        nivel_lectura:    'Novato',
        accountStatus:    'invited',
        inviteToken,
        inviteExpiresAt,
        // Sin password intencionalmente
    });

    // Lock anidado: groupsLock exterior, usersLock interior. Misma orden que
    // migrate-memberships.mjs (sin riesgo de deadlock con flujos sequential que
    // toman uno solo). La escritura bidireccional es ATÓMICA: si falla la
    // mitad-grupo, la mitad-usuario no se persiste. El antiguo try/catch que
    // creaba el user igual y solo emitía WARN era el bug histórico (lector
    // huérfano invisible en Aula Viva).
    let result = null;
    let outcome = null;
    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);

            const existingIndex = users.findIndex(u => normalizeEmail(u.email) === normalizedEmail);
            if (existingIndex !== -1) {
                const existing = users[existingIndex];
                if (existing.accountStatus !== 'invited') { outcome = { conflict: 'active' }; return; }
                // Re-invite: update token, preserve rest of profile (no membership write).
                users[existingIndex] = { ...existing, inviteToken, inviteExpiresAt };
                writeJSON(USERS_DB, users);
                result = { regenerated: true, userId: existing.id, email: existing.email };
                return;
            }

            // Mutación in-memory: primero grupos, luego user push.
            let groupsTouched = false;
            for (const gid of resolvedGroupIds) {
                const g = groups.find(x => x?.id === gid);
                if (g && addUserIdToGroup(g, newUser.id)) groupsTouched = true;
            }

            // Escribir GROUPS primero. Si falla, throw → lock libera, user no se crea.
            if (groupsTouched) writeJSON(GROUPS_DB, groups);
            users.push(newUser);
            writeJSON(USERS_DB, users);
            result = { regenerated: false, userId: newUser.id, email: newUser.email };
        });
    }, 'groupsLock');

    if (outcome?.conflict === 'active') {
        return res.status(409).json({ error: 'El email ya está registrado con una cuenta activa' });
    }

    if (result.regenerated) {
        log(`Invite regenerated: user=${result.userId} expires=${new Date(inviteExpiresAt).toISOString()}`, 'ACCESS');
        return res.status(200).json({
            success:       true,
            userId:        result.userId,
            email:         result.email,
            inviteToken,
            inviteExpiresAt,
            activationUrl: `/#/activar?token=${inviteToken}`,
            regenerated:   true,
        });
    }

    log(`Invite created: user=${newUser.id} expires=${new Date(inviteExpiresAt).toISOString()}`, 'ACCESS');
    res.status(201).json({
        success:       true,
        userId:        newUser.id,
        email:         newUser.email,
        inviteToken,
        inviteExpiresAt,
        activationUrl: `/#/activar?token=${inviteToken}`,
        regenerated:   false,
    });
});

// V8.1-CLOSE-06B — documentos aplicables a la activación: versión exigida, enlace
// publicado y si Dirección los declaró aprobados (CHP_ACCEPTANCE_DOCUMENTS). Público.
app.get('/api/acceptance/documents', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ documents: acceptanceDocumentsStatus() });
});

// ACCEPT INVITE
// POST /api/accept-invite
// Público (sin requireAuth). Valida token, fija contraseña, activa cuenta.
app.post('/api/accept-invite', acceptInviteLimiter, async (req, res) => {
    const { token, password } = req.body;

    if (!token || !password) {
        return res.status(400).json({ error: 'token y password son obligatorios' });
    }

    if (password.length < 8) {
        return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres' });
    }
    // SEC-USERS-01 — sin predeterminadas ni hashes aportados por el cliente.
    const policy = checkNewPassword(password);
    if (!policy.ok) return res.status(400).json({ error: policy.message, code: policy.code });

    // Hash BEFORE lock — async work must not run while holding the cross-process lock
    const hashedPassword = await hashNewPassword(password);

    // V8.1-CLOSE-05 (DIR-V81-01): la activación es el punto de vinculación. Exige
    // las decisiones de 002/004/005 explícitas (nada premarcado) y las deja en el
    // registro de decisiones ANTES de activar. Sin registro verificable no se
    // activa: la evidencia no se aplaza ni se presume.
    _jsonCache.delete(USERS_DB);
    const invited = (readJSON(USERS_DB) || []).find(u => u?.inviteToken === token);
    // V9 F7-C4: constancia de la declaración del representante (referencia y día de las decisiones anotadas).
    let representativeDeclaration = null;
    if (invited && invited.accountStatus === 'invited' && invited.inviteExpiresAt && Date.now() <= invited.inviteExpiresAt) {
        // V8.1-CLOSE-06B: solo con los documentos aplicables aprobados y publicados por Dirección.
        const docs = acceptanceDocumentsStatus();
        const pendingDocs = requiredDocumentIds(invited).filter(id => !docs.find(d => d.id === id)?.approved);
        if (pendingDocs.length) {
            return res.status(503).json({ error: 'La activación no está disponible: hay documentos pendientes de aprobación.', code: 'DOCUMENTS_NOT_APPROVED', documents: pendingDocs });
        }
        let gateNow = null;
        try { gateNow = decisionGate(); } catch { gateNow = null; }
        const acceptanceRef = `ACT-${crypto.randomUUID()}`;
        const plan = planActivationDecisions(invited, req.body?.acceptance, { today: a2DayOf(Date.now()), ref: acceptanceRef,
            // V9 BII-CLOSE-1: en la transición a titular adulto (mayoría de edad) los términos que aceptó su
            // representante no se dan por suyos: los acepta él mismo.
            termsAccepted: gateNow && !invited.titularTransition ? termsOnFile(gateNow, invited.id) : false,
            // V9R-DEP1: la Política 001 se acepta de forma propia; solo se omite si esta cuenta ya la aceptó en esa versión.
            policyAccepted: gateNow && !invited.titularTransition ? policyOnFile(gateNow, invited.id) : false });
        if (!plan.ok) {
            return res.status(422).json({ error: 'Faltan decisiones para activar la cuenta.', code: plan.code, ...(plan.required ? { required: plan.required } : {}) });
        }
        try {
            if (plan.decisions.length) appendDecisions(plan.decisions);
            else decisionGate(); // nada que anotar: el registro debe seguir verificable
        } catch (e) {
            log(`[ACCEPTANCE] registro no disponible: ${e?.code || 'ERROR'}`, 'ERROR');
            return res.status(503).json({ error: 'No pudimos registrar tus decisiones. Intenta más tarde.', code: 'ACCEPTANCE_REGISTRY_UNAVAILABLE' });
        }
        log(`[ACCEPTANCE] user=${invited.id} ref=${acceptanceRef} profile=${plan.profile} kinds=${plan.decisions.map(d => `${d.kind}:${d.status}`).join(',')}`, 'ACCESS');
        if (plan.profile === 'representative') representativeDeclaration = { ref: acceptanceRef, day: a2DayOf(Date.now()) };
    }

    // Lock: re-read -> validate token -> activate -> write (atomic across containers)
    let activated = null;
    const conflict = await mutateUsers((users) => {
        const index = users.findIndex(u => u.inviteToken === token);
        if (index === -1) return { conflict: 'not_found' };
        const user = users[index];
        if (user.accountStatus !== 'invited') return { conflict: 'already_active' };
        if (!user.inviteExpiresAt || Date.now() > user.inviteExpiresAt) {
            log(`Accept-invite rechazado — token expirado: user=${user.id}`, 'ACCESS');
            return { conflict: 'expired' };
        }
        const { inviteToken: _tok, inviteExpiresAt: _exp, ...rest } = user;
        activated = { ...rest, password: hashedPassword, accountStatus: 'active' };
        // V9 F7-C4: la cuenta representada guarda con qué declaración se activó. Une, sin datos nuevos de nadie, el
        // contacto del adulto del pedido (a quien se envió el enlace) con las decisiones del registro (misma referencia).
        if (representativeDeclaration && activated.representedBy && activated.id === invited?.id) {
            activated.representedBy = { ...activated.representedBy, declaration: representativeDeclaration };
        }
        users[index] = activated;
        writeJSON(USERS_DB, users);
        return null;
    });

    if (conflict?.conflict === 'not_found') return res.status(404).json({ error: 'Token inválido o ya utilizado' });
    if (conflict?.conflict === 'already_active') return res.status(409).json({ error: 'Esta cuenta ya fue activada' });
    if (conflict?.conflict === 'expired') return res.status(410).json({ error: 'El enlace de invitación expiró. Solicita uno nuevo a tu administrador.', code: 'TOKEN_EXPIRED' });

    log(`Account activated: user=${activated.id}`, 'ACCESS');
    // V9 F7-C3: activación efectiva. Si esta cuenta tiene una suscripción comprada y pendiente, sus doce meses empiezan
    // ahora. Un fallo aquí no deshace la activación de la cuenta: el inicio se reintenta cuando el lector consulta sus accesos o la tienda reenvía el pedido.
    const startedNow = await startPendingB2cAccess(activated.id, 'accept-invite');
    return res.status(200).json({
        success: true,
        user:    sanitizeUserForClient(activated),
        // V9 BII-CLOSE-1 (002 §3.4): fechas de inicio y terminación de la suscripción que empieza con esta activación.
        ...(startedNow.length ? { subscription: { startsAt: startedNow[0].b2c.activationAt, expiresAt: startedNow[0].expiresAt, plan: startedNow[0].b2c.plan ?? null } } : {}),
    });
});

// RESEND INVITE
// POST /api/resend-invite
// Admin regenera token para usuario en estado 'invited'.
// Acepta { email } o { userId } — al menos uno requerido.
app.post('/api/resend-invite', requireAuth, async (req, res) => {
    const { email, userId } = req.body;

    if (!email && !userId) {
        return res.status(400).json({ error: 'Se requiere email o userId' });
    }

    // Pre-generate outside lock (pure sync computation)
    const inviteToken     = crypto.randomBytes(32).toString('hex');
    const inviteExpiresAt = Date.now() + 48 * 60 * 60 * 1000;

    // Lock: re-read -> validate -> update -> write (atomic across containers)
    let sentUser = null;
    const conflict = await mutateUsers((users) => {
        const index = email
            ? users.findIndex(u => normalizeEmail(u.email) === normalizeEmail(email))
            : users.findIndex(u => u.id === userId);
        if (index === -1) return { conflict: 'not_found' };
        const user = users[index];
        if (user.accountStatus !== 'invited') return { conflict: 'wrong_status', status: user.accountStatus };
        sentUser = user;
        users[index] = { ...user, inviteToken, inviteExpiresAt };
        writeJSON(USERS_DB, users);
        return null;
    });

    if (conflict?.conflict === 'not_found') return res.status(404).json({ error: 'Usuario no encontrado' });
    if (conflict?.conflict === 'wrong_status') return res.status(409).json({ error: `No se puede reenviar: la cuenta está en estado '${conflict.status}'` });

    log(`Invite resent: user=${sentUser.id} expires=${new Date(inviteExpiresAt).toISOString()}`, 'ACCESS');
    return res.status(200).json({
        success:       true,
        userId:        sentUser.id,
        email:         sentUser.email,
        inviteToken,
        inviteExpiresAt,
        activationUrl: `/#/activar?token=${inviteToken}`,
    });
});

// ---------------------------------------------------------------------------
// CHP-B2C-PROVISIONING-01 (WEB-REORG P2-C) — tienda → Chibalete+, servidor a servidor.
// Autenticación: HMAC con secreto dedicado file-only (/app/secrets/b2c_provisioning_secret).
// Una regla de ámbito usuario por pedido, con caducidad; nunca se toca el grupo B2C compartido.
// Lógica pura y pruebas: server/b2c/b2cProvisioning.mjs.
// ---------------------------------------------------------------------------
const b2cGuard = createB2cGuard({ readSecret: readB2cProvisioningSecret, log });
/**
 * V9 F7-C3 — inicia la vigencia de las suscripciones B2C pendientes de una cuenta ACTIVA (ver «ACTIVACIÓN EFECTIVA» en
 * b2cProvisioning.mjs). Idempotente: sin reglas pendientes de esa cuenta no escribe nada. Nunca lanza.
 * @returns {Promise<object[]>} las reglas que inició (vacío si ninguna)
 */
async function startPendingB2cAccess(userId, via) {
    try {
        const cached = readJSON(ACCESS_DB);
        if (!(Array.isArray(cached) ? cached : []).some(r => isPendingB2cRule(r) && r.scope === 'user' && r.scopeId === userId)) return [];
        const nowMs = Date.now();
        const started = await mutateAccessRules((rules) => {
            const plan = planStartPending({ rules, userId, nowMs });
            if (plan.started.length) {
                for (const s of plan.started) rules[rules.findIndex(r => r && r.id === s.id)] = s;
                writeJSON(ACCESS_DB, rules);
            }
            return plan.started;
        });
        for (const r of started) log(`[B2C] access started ${r.b2c.source}:${r.b2c.orderId} user=${userId} via=${via} expires=${new Date(r.expiresAt).toISOString()}`, 'ACCESS');
        return started;
    } catch (e) {
        log(`[B2C] no se pudo iniciar la vigencia pendiente user=${userId} via=${via}: ${e?.code || e?.message || e}`, 'ERROR');
        return [];
    }
}
const b2cFail = (res, e) => {
    if (e instanceof B2cError) return res.status(e.status).json({ status: 'error', code: e.code });
    log(`[B2C] unexpected error: ${e?.message || e}`, 'ERROR');
    return res.status(500).json({ status: 'error', code: 'internal_error' });
};

app.post('/api/b2c/provision', b2cGuard, async (req, res) => {
    try {
        const nowMs = Date.now();
        const input = validateProvisionInput(req.body, nowMs);
        const newToken = crypto.randomBytes(32).toString('hex');
        const newUserId = `user-${nowMs}-${crypto.randomBytes(3).toString('hex')}`;
        const readRulesFresh = () => { _jsonCache.delete(ACCESS_DB); const r = readJSON(ACCESS_DB); return Array.isArray(r) ? r : []; };

        // V8.1-PROD-05B — precondiciones ANTES de cualquier escritura (cuenta, regla o decisión):
        // G1/G2: 001, 002 y 004 aprobados en CHP_ACCEPTANCE_DOCUMENTS; T solo del 002 aprobado.
        assertB2cDocumentsApproved({ docsStatus: acceptanceDocumentsStatus(), termsAcceptance: input.termsAcceptance });
        // Registro de decisiones verificable (para anotar la T del checkout o comprobar una previa, G3).
        let gate = null;
        try { gate = decisionGate(); } catch { gate = null; }
        if (input.termsAcceptance && !gate) throw new B2cError(503, 'acceptance_registry_unavailable');
        const termsOnFileFor = (userId) => (gate ? termsOnFile(gate, userId) : null);
        b2cTemplateRule(readRulesFresh());

        // Fase 1 — identidad (lock de usuarios). Sin regla todavía = sin acceso (modo restringido).
        const userPhase = await mutateUsers((users) => {
            const plan = planUserPhase({ users, rules: readRulesFresh(), input, nowMs, normalizeEmail, normalizeUser, newUserId, newToken, newLoginId: makeB2cLoginId, termsOnFileFor,
                authorizationWithdrawnFor: b2cAuthorizationWithdrawn });
            if (input.dryRun || plan.userOp === 'none') return plan;
            if (plan.userOp === 'create') users.push(plan.user);
            else users[users.findIndex(u => u.id === plan.userId)] = plan.user;
            writeJSON(USERS_DB, users);
            return plan;
        });

        // V8.1-CLOSE-06B: aceptación del checkout recibida por esta integración autenticada (HMAC).
        // Solo T (002) del comprador, con el pedido como referencia. Nunca A0/A1/A2: esas se
        // deciden en la activación. Reintentos de la tienda: la misma línea, sin efecto distinto.
        // V8.1-PROD-05B (G3): se anota ANTES de conceder la regla: nunca hay acceso nuevo sin su T.
        let termsRecorded = false;
        if (input.termsAcceptance && !input.dryRun) {
            try {
                appendDecisions([{ subjectId: userPhase.userId, kind: 'T', status: 'granted', actDay: a2DayOf(termsActDayMs(input.termsAcceptance.acceptedAt, nowMs)),
                    version: input.termsAcceptance.version, medium: 'checkout', capacity: 'titular', verification: 'verified',
                    requestRef: `WOO:${input.source}:order:${input.orderId}` }]);
                termsRecorded = true;
            } catch (e) {
                log(`[B2C] aceptación no registrada ${input.source}:${input.orderId}: ${e?.code || 'ERROR'}`, 'ERROR');
                return res.status(503).json({ status: 'error', code: 'acceptance_registry_unavailable' });
            }
        }

        // Fase 2 — regla personal con caducidad (lock de accesos).
        // V9 F7-C3: la vigencia empieza con la activación efectiva. Cuenta ya activa ⇒ ahora, al conceder la regla;
        // cuenta invitada ⇒ la regla queda pendiente (sin acceso ni plazo) hasta que la cuenta se active.
        const accountActive = (userPhase.user?.accountStatus || 'active') === 'active';
        const rulePhase = await mutateAccessRules((rules) => {
            const plan = planRulePhase({ rules, input, userId: userPhase.userId, nowMs, accountActive });
            if (!input.dryRun && plan.ruleOp === 'create') { rules.push(plan.rule); writeJSON(ACCESS_DB, rules); }
            if (!input.dryRun && plan.ruleOp === 'start') { rules[rules.findIndex(r => r && r.id === plan.rule.id)] = plan.rule; writeJSON(ACCESS_DB, rules); }
            // V9 BII-CLOSE-1: una consulta (`dryRun`) nunca informa un inicio que no quedó escrito: devuelve la regla tal como está.
            if (input.dryRun && plan.ruleOp === 'start') return { ...plan, ruleOp: 'none', rule: rules.find(r => r && r.id === plan.rule.id) };
            return plan;
        });
        const status = rulePhase.ruleOp === 'create' ? 'activated' : 'already_activated';
        const accessState = b2cAccessState(rulePhase.rule, nowMs);
        log(`[B2C] provision ${input.source}:${input.orderId} → ${input.dryRun ? 'dry_run:' : ''}${status} access=${accessState} user=${userPhase.userId} userOp=${userPhase.userOp}`, 'ACCESS');
        return res.status(200).json({
            status: input.dryRun ? `dry_run_${status}` : status,
            ruleId: rulePhase.rule.id,
            userId: userPhase.userId,
            // V9 F7-C3: `accessState` dice si el acceso ya corre. Pendiente de activación ⇒ sin fechas (null): los doce
            // meses empiezan cuando la cuenta se active. `requestedAt` es la fecha que envió la tienda.
            accessState,
            activationAt: accessState === 'pending_activation' ? null : (rulePhase.rule.b2c?.activationAt ?? null),
            expiresAt: accessState === 'pending_activation' ? null : rulePhase.rule.expiresAt,
            requestedAt: rulePhase.rule.b2c?.requestedAt ?? input.activationAt,
            accountStatus: userPhase.user?.accountStatus || 'active',
            activationUrl: userPhase.activationUrl,
            reusedAccount: userPhase.reusedAccount,
            termsRecorded,
            ...(input.reader ? { loginId: userPhase.loginId } : {}), // V9 F3-D1: solo con `reader`; sin él, respuesta idéntica
        });
    } catch (e) { return b2cFail(res, e); }
});

app.post('/api/b2c/revoke', b2cGuard, async (req, res) => {
    try {
        const nowMs = Date.now();
        const input = validateRevokeInput(req.body);
        const plan = await mutateAccessRules((rules) => {
            const p = planRevoke({ rules, input, nowMs });
            if (!input.dryRun && p.ruleOp === 'update') { rules[rules.findIndex(r => r.id === p.rule.id)] = p.rule; writeJSON(ACCESS_DB, rules); }
            return p;
        });
        log(`[B2C] revoke ${input.source}:${input.orderId} → ${plan.status}`, 'ACCESS');
        return res.status(200).json({ status: plan.status, ruleId: plan.rule.id, expiresAt: plan.rule.expiresAt });
    } catch (e) { return b2cFail(res, e); }
});

// V9 F4-A — recuperación de contraseña de una cuenta B2C, pedida por la tienda por el canal firmado.
// La app no tiene correo saliente: el token solo viaja en esta respuesta autenticada y la tienda lo
// entrega al destinatario que decide el servidor (correo propio, o contacto del adulto si la cuenta es
// representada). No cambia contraseña, sesiones ni versión de credencial: eso solo lo hace reset-confirm.
// Todo «no emitido» responde igual. Lógica pura y pruebas: server/b2c/b2cPasswordReset.mjs.
app.post('/api/b2c/password-reset', b2cGuard, async (req, res) => {
    try {
        const nowMs = Date.now();
        const input = validatePasswordResetInput(req.body, normalizeEmail);
        const token = crypto.randomBytes(32).toString('hex');
        const plan = await mutateUsers((users) => {
            const p = planPasswordReset({ users, input, nowMs, token, normalizeEmail });
            if (p.issue) { users[p.index] = p.user; writeJSON(USERS_DB, users); }
            return p;
        });
        if (!plan.issue) {
            log(`[B2C] password-reset ${input.source} → not_issued (${plan.reason})`, 'ACCESS');
            return res.status(200).json({ status: 'not_issued' });
        }
        log(`[B2C] password-reset ${input.source} → issued user=${plan.user.id} account=${plan.delivery.account.kind}`, 'ACCESS');
        writeAuditLog({ action: 'reset_password_request', targetUserId: plan.user.id, actor: null, details: { via: 'b2c', source: input.source, account: plan.delivery.account.kind } });
        return res.status(200).json(plan.delivery);
    } catch (e) { return b2cFail(res, e); }
});

// ---------------------------------------------------------------------------
// AUTH PRO — RESET PASSWORD
// ---------------------------------------------------------------------------

// REQUEST PASSWORD RESET
// POST /api/request-password-reset  (legacy path)
// POST /api/auth/reset-request      (path canónico — usar en clientes nuevos como LU)
// Público. Genera token temporal de 1h para usuarios activos.
// Respuesta siempre 200 independientemente de si el email existe (anti-oracle).
const handleResetRequest = async (req, res) => {
    const { email } = req.body;

    if (!email) {
        return res.status(400).json({ error: 'email es obligatorio' });
    }

    // CHP-SEC-PASSWORD-RESET-01 — contrato seguro del endpoint público.
    //
    // Este endpoint NO genera ningún token de recuperación. La aplicación no tiene
    // canal de correo saliente, así que un token creado aquí no podría entregarse a
    // su destinatario y no debe devolverse en la respuesta: sería un secreto sin
    // destino que solo amplía la superficie de ataque. Antes se devolvía en el
    // cuerpo HTTP, lo que permitía tomar cualquier cuenta activa conociendo su correo.
    //
    // La respuesta es IDÉNTICA exista o no la cuenta, sea admin o lector (anti-oracle):
    // mismo status, mismo cuerpo, sin token, sin identificadores, sin revelar existencia.
    // Tampoco se consulta el almacén de usuarios, de modo que no hay diferencia
    // observable de tiempo entre un correo registrado y uno que no lo está.
    //
    // La recuperación la gestiona un administrador mediante el flujo de invitación
    // (POST /api/invite-user -> POST /api/accept-invite), que NO se ve afectado.
    //
    // Sin PII en el registro: no se escribe el correo recibido.
    log('Password reset solicitado: no se emite token (sin canal de entrega seguro)', 'ACCESS');

    return res.status(202).json({
        success: true,
        message: 'Si existe una cuenta asociada, la recuperación se gestionará de forma segura con el equipo de Chibalete+.',
    });
};
app.post('/api/request-password-reset', resetRequestLimiter, validate({ body: resetRequestSchema }), handleResetRequest);
app.post('/api/auth/reset-request',     resetRequestLimiter, validate({ body: resetRequestSchema }), handleResetRequest);

// CONFIRM PASSWORD RESET
// POST /api/confirm-password-reset  (legacy path)
// POST /api/auth/reset-confirm      (path canónico — usar en clientes nuevos como LU)
// Público. Valida token, fija nueva contraseña, invalida token.
const handleResetConfirm = async (req, res) => {
    const { token, password } = req.body;

    if (!token || !password) {
        return res.status(400).json({ error: 'token y password son obligatorios' });
    }

    if (password.length < 8) {
        return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres' });
    }
    // SEC-USERS-01 — sin predeterminadas ni hashes aportados por el cliente.
    const policy = checkNewPassword(password);
    if (!policy.ok) return res.status(400).json({ error: policy.message, code: policy.code });

    // Hash BEFORE lock — async work must not run while holding the cross-process lock
    const hashedPassword = await hashNewPassword(password);

    // Lock: re-read -> validate token -> apply new password -> write (atomic across containers)
    let updated = null;
    const conflict = await mutateUsers((users) => {
        // V9 F4-A: los tokens emitidos por /api/b2c/password-reset se guardan como resumen SHA-256.
        const index = users.findIndex(u => resetTokenMatches(u?.resetToken, token));
        if (index === -1) return { conflict: 'not_found' };
        const user = users[index];
        if (!isUserActive(user)) {
            log(`Reset rechazado — cuenta no activa: user=${user.id} status=${user.accountStatus}`, 'ACCESS');
            return { conflict: 'not_active' };
        }
        if (!user.resetExpiresAt || Date.now() > user.resetExpiresAt) {
            log(`Reset rechazado — token expirado: user=${user.id}`, 'ACCESS');
            return { conflict: 'expired' };
        }
        const { resetToken: _rt, resetExpiresAt: _re, ...rest } = user;
        // CHP-IDDB-M1-A — un reset de password invalida toda sesión previa.
        updated = { ...rest, password: hashedPassword };
        bumpCredentialVersion(updated);
        users[index] = updated;
        writeJSON(USERS_DB, users);
        return null;
    });
    if (updated?.id) {
        try { sessionAuth.revokeAllUserSessions(updated.id); authSessionRevoked.labels('password_reset').inc(); }
        catch (e) { log(`[SESSION] revoke-on-reset error: ${e.message}`, 'WARN'); }
    }

    if (conflict?.conflict === 'not_found') return res.status(404).json({ error: 'Token inválido o ya utilizado' });
    if (conflict?.conflict === 'not_active') return res.status(409).json({ error: 'No se puede restablecer esta cuenta' });
    if (conflict?.conflict === 'expired') return res.status(410).json({ error: 'El enlace de restablecimiento expiró. Solicita uno nuevo.', code: 'TOKEN_EXPIRED' });

    log(`Password reset completed: user=${updated.id}`, 'ACCESS');
    writeAuditLog({
        action:       'reset_password_confirm',
        targetUserId: updated.id,
        actor:        null, // auto-servicio via token
        details:      { email: updated.email },
    });
    return res.status(200).json({
        success: true,
        user:    sanitizeUserForClient(updated),
    });
};
app.post('/api/confirm-password-reset', resetConfirmLimiter, validate({ body: resetConfirmSchema }), handleResetConfirm);
app.post('/api/auth/reset-confirm',     resetConfirmLimiter, validate({ body: resetConfirmSchema }), handleResetConfirm);

// CREATE USER
app.post('/api/users', requireAdminAccess, async (req, res) => {
    const newUser = req.body;
    if (!newUser.email || !newUser.nombre_completo || !newUser.password) {
        return res.status(400).json({ error: 'Faltan campos obligatorios' });
    }

    const normalizedEmail = normalizeEmail(newUser.email);

    // SEC-USERS-01 — tokens y credentialVersion los fija solo el servidor; la
    // contraseña inicial no puede ser predeterminada ni un hash aportado.
    stripServerOwnedCredentialFields(newUser);
    const policy = checkNewPassword(newUser.password, { email: normalizedEmail });
    if (!policy.ok) return res.status(400).json({ error: policy.message, code: policy.code });

    // Async work outside lock (hashing is slow, never hold lock during await)
    if (!newUser.id) newUser.id = `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    newUser.password = await hashNewPassword(newUser.password);
    newUser.roles = normalizeRoles(newUser.roles);
    newUser.email = normalizedEmail;
    const VALID_ACCOUNT_STATUSES = ['active', 'invited', 'disabled'];
    if (!VALID_ACCOUNT_STATUSES.includes(newUser.accountStatus)) newUser.accountStatus = 'active';
    // V8.1-CLOSE-06B: un lector o mediador nuevo no queda habilitado sin sus decisiones.
    // Activa solo si el registro ya tiene la decisión efectiva (regularización con ficha
    // C.1: A1 del lector, C005 del mediador); si no, queda invitada y se activa por la
    // vía existente (enlace de activación con decisiones).
    let activationRequired = false;
    if (newUser.accountStatus === 'active') {
        let gate = null;
        try { gate = decisionGate(); } catch { gate = null; }
        if (!adminActivationAllowed({ ...newUser, roles: newUser.roles }, gate)) {
            newUser.accountStatus = 'invited';
            newUser.inviteToken = crypto.randomBytes(32).toString('hex');
            newUser.inviteExpiresAt = Date.now() + 48 * 60 * 60 * 1000;
            activationRequired = true;
        }
    }

    // CONTRATO DE GRUPOS (CHP-ID-CANON-01A).
    //
    // La autoridad es el `groupId` estable, nunca el texto libre de `curso` ni
    // el nombre visible de la institución. Compatibilidad legacy acotada: si el
    // caller no envía groupIds y la institución tiene EXACTAMENTE un grupo, se
    // resuelve; con varios se responde 409 AMBIGUOUS_GROUP con las opciones para
    // que el cliente elija. Nunca se toma el primer resultado.
    //
    // La validación de los groupIds explícitos (existencia + pertenencia a la
    // institución) ocurre DENTRO del lock, antes de cualquier escritura.
    const isLectorCreate = newUser.roles.includes('lector');
    let resolvedGroupIds = Array.isArray(newUser.groupIds)
        ? newUser.groupIds.filter(g => typeof g === 'string' && g)
        : [];
    if (isLectorCreate && resolvedGroupIds.length === 0) {
        if (newUser.colegio) {
            const groupsAll = readJSON(GROUPS_DB) || [];
            const matches = findGroupsForSchool(newUser.colegio, groupsAll);
            if (matches.length > 1) {
                return res.status(409).json({
                    error:   GROUP_MEMBERSHIP_ERR.AMBIGUOUS_GROUP,
                    message: `La institución "${newUser.colegio}" tiene ${matches.length} grupos. Selecciona el grupo y envía groupIds.`,
                    choices: matches.map(groupChoice),
                });
            }
            if (matches.length === 1) resolvedGroupIds = [matches[0].id];
        }
    }
    if (isLectorCreate && resolvedGroupIds.length === 0) {
        return res.status(400).json({
            error:   GROUP_MEMBERSHIP_ERR.GROUP_REQUIRED,
            message: 'Todo lector debe estar asignado a un grupo para aparecer en Aula Viva. Envía groupIds o crea primero un grupo para esta institución.',
        });
    }
    newUser.groupIds = resolvedGroupIds;

    const userToSave = normalizeUser(newUser);

    // Lock anidado (groupsLock outer, usersLock inner) — escritura atómica
    // bidireccional. El try/catch silencioso anterior dejaba lectores huérfanos
    // si la escritura al grupo fallaba. Ahora cualquier fallo aborta la creación.
    let conflict = null;
    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);

            if (users.some(u => normalizeEmail(u.email) === normalizedEmail)) { conflict = { conflict: 'dup_email' }; return; }
            if (users.some(u => u.id === userToSave.id))                      { conflict = { conflict: 'dup_id' };    return; }

            // CHP-ID-CANON-01A — validar groupIds ANTES de mutar nada: un
            // groupId inexistente o de otra institución aborta la creación
            // completa. Se hace dentro del lock para que el store de grupos
            // leído sea el mismo que se escribirá (sin ventana de carrera).
            const gv = validateExplicitGroupIds(resolvedGroupIds, groups, userToSave.colegio);
            if (!gv.ok) { conflict = { conflict: 'group', ...gv }; return; }

            // Mutación in-memory primero, escritura después: groups → user.
            let groupsTouched = false;
            for (const gid of resolvedGroupIds) {
                const g = groups.find(x => x?.id === gid);
                if (g && addUserIdToGroup(g, userToSave.id)) groupsTouched = true;
            }
            if (groupsTouched) writeJSON(GROUPS_DB, groups);
            users.push(userToSave);
            writeJSON(USERS_DB, users);
        });
    }, 'groupsLock');
    if (conflict?.conflict === 'dup_email') return res.status(409).json({ error: 'El email ya está registrado' });
    if (conflict?.conflict === 'dup_id')    return res.status(409).json({ error: 'El ID de usuario ya existe' });
    if (conflict?.conflict === 'group') {
        if (conflict.error === GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND) {
            return res.status(400).json({
                error:   GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND,
                message: `groupIds inexistentes: ${conflict.missing.join(', ')}`,
            });
        }
        return res.status(400).json({
            error:   GROUP_MEMBERSHIP_ERR.GROUP_SCHOOL_MISMATCH,
            message: `Los grupos ${conflict.foreign.join(', ')} no pertenecen a la institución "${userToSave.colegio}".`,
        });
    }

    log(`User created: user=${userToSave.id}${activationRequired ? ' status=invited reason=decisions_required' : ''}`, 'ACCESS');
    writeAuditLog({
        action:       'create_user',
        targetUserId: userToSave.id,
        actor:        adminActorOf(req),
        details:      { email: userToSave.email, roles: userToSave.roles, colegio: userToSave.colegio || null },
    });

    res.json(activationRequired
        ? { ...sanitizeUserForClient(userToSave), activationRequired: true, activationUrl: `/#/activar?token=${userToSave.inviteToken}` }
        : sanitizeUserForClient(userToSave));
});

// UPDATE USER
app.put('/api/users/:id', requireAdminAccess, async (req, res) => {
    // V8.1-CLOSE-06B: puerta de decisiones leída antes del lock (activación administrativa).
    let putGate = null;
    try { putGate = decisionGate(); } catch { putGate = null; }
    const { id } = req.params;
    const updates = req.body;
    if (updates.id && updates.id !== id) return res.status(400).json({ error: 'No se puede cambiar el ID del usuario' });

    // Async work outside lock (never await while holding the cross-process lock)
    if (updates.roles)    updates.roles    = normalizeRoles(updates.roles);
    if (updates.email)    updates.email    = normalizeEmail(updates.email);
    // SEC-USERS-01 — tokens/credentialVersion solo los fija el servidor. Un
    // password vacío/nulo no es un cambio (antes sobrescribía el hash con '').
    // Un password nuevo pasa la política y se hashea siempre en el servidor.
    stripServerOwnedCredentialFields(updates);
    // Unidad A-PROD — para la cuenta protegida, solo ella misma o la autoridad
    // de máquina (admin-secret file-only, recuperación operativa) fijan contraseña.
    const canSetProtectedPassword = (req.auth?.userId === id) || (await isAdminRequest(req));
    if ('password' in updates && (updates.password === undefined || updates.password === null || updates.password === '')) {
        delete updates.password;
    }
    if (updates.password !== undefined) {
        const policy = checkNewPassword(updates.password, { email: updates.email });
        if (!policy.ok) return res.status(400).json({ error: policy.message, code: policy.code });
        updates.password = await hashNewPassword(updates.password);
    }

    // Sprint 021 — drift bidireccional cerrado.
    // Si updates.groupIds llega, calculamos diff oldGroupIds vs newGroupIds y
    // sincronizamos los grupos en el mismo lock anidado (groups outer, users inner).
    let mergedUser = null;
    let oldRoles   = [];
    let conflict   = null;
    let groupDelta = { added: [], removed: [], missingGroupIds: [] };
    let revokeUserSessions = false;
    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);
            const index  = users.findIndex(u => u.id === id);
            if (index === -1) { conflict = { conflict: 'not_found' }; return; }
            if (updates.email && updates.email !== normalizeEmail(users[index].email)) {
                if (users.some(u => normalizeEmail(u.email) === updates.email)) { conflict = { conflict: 'dup_email' }; return; }
            }
            oldRoles   = [...(users[index].roles || [])];
            const oldGroupIds = Array.isArray(users[index].groupIds) ? [...users[index].groupIds] : [];
            mergedUser = normalizeUser({ ...users[index], ...updates });
            if (isProtectedAdmin(users[index])) {
                const violation = protectedUpdateViolation(users[index], mergedUser, {
                    passwordChanged: updates.password !== undefined,
                    canSetPassword:  canSetProtectedPassword,
                    isUserActive,
                });
                if (violation) { conflict = { conflict: 'protected', reason: violation }; return; }
            }
            // V8.1-CLOSE-06B: una invitada no se activa por edición sin su decisión efectiva
            // (A1 del lector, C005 del mediador). Reactivar una cuenta desactivada no cambia.
            if (users[index].accountStatus === 'invited' && mergedUser.accountStatus === 'active' && !adminActivationAllowed(mergedUser, putGate)) {
                conflict = { conflict: 'decisions_required' }; return;
            }
            const newGroupIds = Array.isArray(mergedUser.groupIds) ? [...mergedUser.groupIds] : [];

            const { added, removed } = diffIds(oldGroupIds, newGroupIds);

            // CHP-ID-DEPLOY-PREFLIGHT-01A — contrato de grupos también en la
            // edición, con la misma fuerza que en la creación. Se valida ANTES
            // de mutar nada (ni en memoria) y dentro del lock, así que un
            // payload inválido no deja el store a medias.
            //
            // 1) Existencia: solo sobre los ids AÑADIDOS. Un id colgante
            //    preexistente no debe bloquear una edición ajena (p. ej.
            //    corregir el nombre); eso es reparación de datos, no de este
            //    endpoint. Preserva el contrato previo.
            const addedExist = validateExplicitGroupIds(added, groups, null);
            if (!addedExist.ok) { conflict = { conflict: 'group', ...addedExist }; return; }

            // 2) Institución: sobre TODO el conjunto resultante que exista. Así
            //    se cubre el caso en que cambia `colegio` y el grupo anterior
            //    deja de pertenecer a la institución del usuario.
            const groupIdSet   = new Set(groups.filter(g => g?.id).map(g => g.id));
            const resolvedNew  = newGroupIds.filter(g => groupIdSet.has(g));
            const schoolCheck  = validateExplicitGroupIds(resolvedNew, groups, mergedUser.colegio);
            if (!schoolCheck.ok) { conflict = { conflict: 'group', ...schoolCheck }; return; }

            const applied = applyUserGroupsChange(groups, id, added, removed);
            groupDelta = { added, removed, missingGroupIds: applied.missingGroupIds };

            // Escribir GROUPS primero, USERS después. Mismo principio que en create:
            // si la escritura del grupo falla, el user no queda con groupIds que
            // ningún grupo reconoce.
            if (applied.touched) writeJSON(GROUPS_DB, groups);
            // CHP-IDDB-M1-A — invalidación de sesión ante eventos de credencial:
            // un disable (active→no-active) o un cambio de password debe romper
            // toda sesión viva. credentialVersion++ (bajo este mismo users lock)
            // y se revocan las filas del store tras el lock.
            const becameDisabled = isUserActive(users[index]) && !isUserActive(mergedUser);
            const passwordChanged = updates.password !== undefined;
            if (becameDisabled || passwordChanged) {
                bumpCredentialVersion(mergedUser);
                revokeUserSessions = true;
            }
            users[index] = mergedUser;
            writeJSON(USERS_DB, users);
        });
    }, 'groupsLock');
    if (revokeUserSessions) {
        try { sessionAuth.revokeAllUserSessions(id); authSessionRevoked.labels('credential_change').inc(); }
        catch (e) { log(`[SESSION] revoke-on-update error: ${e.message}`, 'WARN'); }
    }
    if (conflict?.conflict === 'not_found')    return res.status(404).json({ error: 'Usuario no encontrado' });
    if (conflict?.conflict === 'decisions_required') {
        return res.status(409).json({ error: 'La cuenta se activa con sus decisiones (enlace de activación) o con una regularización registrada.', code: 'DECISIONS_REQUIRED' });
    }
    if (conflict?.conflict === 'dup_email')    return res.status(409).json({ error: 'El nuevo email ya está en uso' });
    if (conflict?.conflict === 'protected') {
        log(`User update rechazado: cuenta protegida user=${id} motivo=${conflict.reason}`, 'ACCESS');
        return res.status(409).json({ error: 'Cuenta administrativa protegida: no se puede desactivar, quitar el rol administrador, cambiar su email ni fijar su contraseña desde otra cuenta.', code: 'PROTECTED_ACCOUNT', reason: conflict.reason });
    }
    if (conflict?.conflict === 'group') {
        if (conflict.error === GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND) {
            return res.status(400).json({
                error:   GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND,
                message: `groupIds inexistentes: ${conflict.missing.join(', ')}`,
            });
        }
        return res.status(400).json({
            error:   GROUP_MEMBERSHIP_ERR.GROUP_SCHOOL_MISMATCH,
            message: `Los grupos ${conflict.foreign.join(', ')} no pertenecen a la institución del usuario.`,
        });
    }

    if (groupDelta.added.length || groupDelta.removed.length) {
        log(`User ${id} groupIds delta — added=${JSON.stringify(groupDelta.added)} removed=${JSON.stringify(groupDelta.removed)}`, 'ACCESS');
    }

    log(`User updated: ${id}`, 'ACCESS');

    const actor = req.headers['x-user-id'] || null;
    writeAuditLog({
        action:       'update_user',
        targetUserId: id,
        actor,
        details:      { fieldsUpdated: Object.keys(updates).filter(k => k !== 'password') },
    });

    // Evento adicional si los roles cambiaron
    const newRoles = mergedUser.roles || [];
    const rolesChanged = JSON.stringify([...oldRoles].sort()) !== JSON.stringify([...newRoles].sort());
    if (rolesChanged) {
        writeAuditLog({
            action:       'role_change',
            targetUserId: id,
            actor,
            details:      { oldRoles, newRoles },
        });
    }

    res.json(sanitizeUserForClient(mergedUser));
});

// SEC-USERS-01 — REINVITAR / DESACTIVAR cuentas existentes (solo administración).
//
// Reinvitar: invalida la credencial (se elimina el hash), pone la cuenta en
// 'invited' con un token nuevo de 32 bytes (48 h; un solo uso: accept-invite lo
// consume) y revoca toda sesión (credentialVersion++). El titular elige su
// contraseña en ActivarCuenta (/api/accept-invite).
// Desactivar: accountStatus 'disabled', credencial y tokens pendientes
// eliminados, sesiones revocadas. Solo un administrador la revierte, con una
// nueva reinvitación.
// En ambos casos id, roles, grupos, progreso y reglas de acceso quedan intactos.
// El token sale UNA vez, dentro de activationUrl, en la respuesta al admin
// (no-store); nunca va a logs ni a auditoría.
const REINVITE_TTL_MS = 48 * 60 * 60 * 1000;
async function applyCredentialAction(req, res, action) {
    const { id } = req.params;
    const actorId = req.auth?.userId || null;
    // Un admin no puede bloquearse a sí mismo por error desde su propia sesión.
    if (actorId && actorId === id) {
        return res.status(409).json({ error: 'No puedes aplicar esta acción a tu propia cuenta' });
    }
    const reinvite = action === 'reinvite';
    const inviteToken     = reinvite ? crypto.randomBytes(32).toString('hex') : null;
    const inviteExpiresAt = reinvite ? Date.now() + REINVITE_TTL_MS : null;

    let previousStatus = null;
    const conflict = await mutateUsers((users) => {
        const index = users.findIndex(u => u?.id === id);
        if (index === -1) return { conflict: 'not_found' };
        // Unidad A-PROD — la cuenta principal nunca se reinvita ni se desactiva
        // por esta vía, y ninguna acción puede dejar sin administrador utilizable.
        if (isProtectedAdmin(users[index])) return { conflict: 'protected' };
        if (wouldLeaveNoUsableAdmin(users, id, isUserActive)) return { conflict: 'last_admin' };
        const { password: _pw, inviteToken: _it, inviteExpiresAt: _ie, resetToken: _rt, resetExpiresAt: _re, ...rest } = users[index];
        previousStatus = rest.accountStatus || 'active';
        const next = reinvite
            ? { ...rest, accountStatus: 'invited', inviteToken, inviteExpiresAt }
            : { ...rest, accountStatus: 'disabled' };
        next.accountStatusChangedAt = new Date().toISOString();
        bumpCredentialVersion(next);
        users[index] = next;
        writeJSON(USERS_DB, users);
        return null;
    });
    if (conflict?.conflict === 'not_found') return res.status(404).json({ error: 'Usuario no encontrado' });
    if (conflict?.conflict === 'protected') {
        log(`User ${action} rechazado: cuenta protegida user=${id}`, 'ACCESS');
        return res.status(409).json({ error: 'Cuenta administrativa protegida: no se puede reinvitar ni desactivar.', code: 'PROTECTED_ACCOUNT' });
    }
    if (conflict?.conflict === 'last_admin') {
        return res.status(409).json({ error: 'No se puede dejar la plataforma sin otra cuenta administrativa activa.', code: 'LAST_ADMIN' });
    }

    // credentialVersion ya invalida cualquier sesión viva; la revocación del
    // store es la segunda barrera (y libera las filas).
    try { sessionAuth.revokeAllUserSessions(id); authSessionRevoked.labels('credential_change').inc(); }
    catch (e) { log(`[SESSION] revoke-on-${action} error: ${e.message}`, 'WARN'); }

    log(`User ${reinvite ? 'reinvited' : 'disabled'}: user=${id}`, 'ACCESS');
    writeAuditLog({
        action:       reinvite ? 'reinvite_user' : 'disable_user',
        targetUserId: id,
        actor:        adminActorOf(req),
        details:      { previousStatus },
    });

    res.set('Cache-Control', 'no-store');
    if (reinvite) {
        return res.status(200).json({
            success: true, userId: id, accountStatus: 'invited', inviteExpiresAt,
            activationUrl: `/#/activar?token=${inviteToken}`,
        });
    }
    return res.status(200).json({ success: true, userId: id, accountStatus: 'disabled' });
}
app.post('/api/users/:id/reinvite', requireAdminAccess, (req, res) => applyCredentialAction(req, res, 'reinvite'));
app.post('/api/users/:id/disable',  requireAdminAccess, (req, res) => applyCredentialAction(req, res, 'disable'));

/**
 * V9 BII-CLOSE-1 — representación de una cuenta de lector menor (solo Administración/operador, tras un trámite verificado por GVA):
 *   action 'change_contact' — cambio de representante: el contacto del adulto pasa a ser `email`;
 *   action 'majority'       — mayoría de edad: la cuenta pasa a ser de su titular, con `email` propio.
 * Nada se transfiere: exige que las autorizaciones dadas por el representante anterior (A0, A1 y, si existían, A3 y A5)
 * consten ya RETIRADAS en el registro de decisiones (las anota GVA con su evidencia, `ops/a2/decision_operator.mjs`).
 * La cuenta vuelve a «invitada», sin contraseña y con sus sesiones cerradas; el enlace nuevo se devuelve a quien opera
 * para entregarlo por el canal verificado. Quien lo use decide de nuevo, de forma expresa. La suscripción y sus fechas,
 * el historial y el progreso no cambian.
 */
const REPRESENTATION_REF_RX = /^[A-Za-z0-9._:-]{1,128}$/;
app.post('/api/users/:id/representation', requireAdminAccess, async (req, res) => {
    const { id } = req.params;
    const action = req.body?.action, requestRef = req.body?.requestRef;
    const email = normalizeEmail(typeof req.body?.email === 'string' ? req.body.email : '');
    if (!['change_contact', 'majority'].includes(action)) return res.status(400).json({ error: 'Acción no válida', code: 'INVALID_ACTION' });
    if (typeof requestRef !== 'string' || !REPRESENTATION_REF_RX.test(requestRef)) return res.status(400).json({ error: 'Falta la referencia del trámite', code: 'INVALID_REQUEST_REF' });
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Correo no válido', code: 'INVALID_EMAIL' });
    _jsonCache.delete(USERS_DB);
    const target = (readJSON(USERS_DB) || []).find(u => u?.id === id);
    if (!target) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (!isRepresentedMinorAccount(target)) return res.status(409).json({ error: 'No se puede aplicar a esta cuenta', code: 'NOT_REPRESENTED' });
    let gate = null;
    try { gate = decisionGate(); } catch { gate = null; }
    if (!gate) return res.status(503).json({ error: 'El registro de decisiones no está disponible', code: 'ACCEPTANCE_REGISTRY_UNAVAILABLE' });
    const standing = ['A0', 'A1', 'A3', 'A5'].filter((k) => ['effective', 'granted_unverified', 'expired'].includes(gate.status(k, id)));
    if (standing.length) return res.status(409).json({ error: 'Las autorizaciones del representante anterior deben constar retiradas antes de este cambio.', code: 'AUTHORIZATIONS_NOT_WITHDRAWN', kinds: standing });

    const inviteToken = crypto.randomBytes(32).toString('hex'), inviteExpiresAt = Date.now() + REINVITE_TTL_MS, day = a2DayOf(Date.now());
    const conflict = await mutateUsers((users) => {
        const index = users.findIndex(u => u?.id === id);
        if (index === -1) return { conflict: 'not_found' };
        const current = users[index];
        if (!isRepresentedMinorAccount(current)) return { conflict: 'not_represented' };
        if (!['active', 'invited'].includes(current.accountStatus || 'active')) return { conflict: 'not_available' };
        if (action === 'change_contact' && normalizeEmail(current.representedBy.email) === email) return { conflict: 'same_contact' };
        if (action === 'majority' && users.some(u => u && u.id !== id && (normalizeEmail(u.email) === email || u.loginId === email))) return { conflict: 'email_in_use' };
        const { password: _pw, inviteToken: _it, inviteExpiresAt: _ie, resetToken: _rt, resetExpiresAt: _re, ...rest } = current;
        // El contacto del adulto anterior no se conserva: solo las referencias de lo que declaró y del trámite que lo terminó.
        const ended = { declaration: rest.representedBy.declaration ?? null, endedRef: requestRef, endedDay: day };
        const previous = [...(Array.isArray(rest.representedBy.previous) ? rest.representedBy.previous : []), ended];
        let next;
        if (action === 'change_contact') {
            next = { ...rest, representedBy: { email, previous, changedRef: requestRef, changedDay: day } };
        } else {
            const { representedBy: _rb, loginId: _lid, ...own } = rest;
            next = { ...own, email, titularTransition: { ref: requestRef, day, previous } };
        }
        next.accountStatus = 'invited'; next.inviteToken = inviteToken; next.inviteExpiresAt = inviteExpiresAt;
        next.accountStatusChangedAt = new Date().toISOString();
        bumpCredentialVersion(next);
        users[index] = next;
        writeJSON(USERS_DB, users);
        return null;
    });
    if (conflict?.conflict === 'not_found') return res.status(404).json({ error: 'Usuario no encontrado' });
    if (conflict) {
        return res.status(409).json({ error: 'No se puede aplicar a esta cuenta', code: conflict.conflict.toUpperCase() });
    }
    try { sessionAuth.revokeAllUserSessions(id); authSessionRevoked.labels('credential_change').inc(); }
    catch (e) { log(`[SESSION] revoke-on-representation error: ${e.message}`, 'WARN'); }
    log(`Representation ${action}: user=${id} ref=${requestRef}`, 'ACCESS');
    writeAuditLog({ action: `representation_${action}`, targetUserId: id, actor: adminActorOf(req), details: { requestRef } });
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, userId: id, action, accountStatus: 'invited', inviteExpiresAt, activationUrl: `/#/activar?token=${inviteToken}` });
});

// DELETE USER
app.delete('/api/users/:id', requireAdminAccess, async (req, res) => {
    const { id } = req.params;
    // Sprint 021 — borrado atómico bidireccional. Antes de quitar el user,
    // limpiamos todas las referencias en groups.studentIds/memberIds para
    // que ningún grupo quede con un IDs huérfano apuntando al user borrado.
    let deletedUser = null;
    let conflict    = null;
    let detachedFromGroupIds = [];
    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);
            const index  = users.findIndex(u => u.id === id);
            if (index === -1) { conflict = { conflict: 'not_found' }; return; }
            // Unidad A-PROD — la cuenta administrativa principal no se elimina.
            if (isProtectedAdmin(users[index])) { conflict = { conflict: 'protected' }; return; }
            deletedUser = users[index];

            detachedFromGroupIds = detachUserFromAllGroups(groups, id);
            if (detachedFromGroupIds.length > 0) writeJSON(GROUPS_DB, groups);

            users.splice(index, 1);
            writeJSON(USERS_DB, users);
        });
    }, 'groupsLock');
    if (conflict?.conflict === 'not_found') return res.status(404).json({ error: 'Usuario no encontrado' });
    if (conflict?.conflict === 'protected') {
        log(`User delete rechazado: cuenta protegida user=${id}`, 'ACCESS');
        return res.status(409).json({ error: 'Cuenta administrativa protegida: no se puede eliminar.', code: 'PROTECTED_ACCOUNT' });
    }

    log(`User deleted: ${id} (detached from ${detachedFromGroupIds.length} groups)`, 'ACCESS');
    writeAuditLog({
        action:       'delete_user',
        targetUserId: id,
        actor:        adminActorOf(req),
        details:      { email: deletedUser.email, roles: deletedUser.roles, detachedFromGroupIds },
    });
    res.json({ success: true, detachedFromGroupIds });
});

// --- SCHOOL MANAGEMENT ROUTES ---

app.get('/api/schools', requireAuth, async (req, res) => {
    try {
        // Fase 2: el catálogo completo de instituciones es administrativo; el
        // resto de sesiones solo conoce la suya (la usa el bootstrap del cliente).
        const scope = await resolveListingScope(req, res);
        if (!scope) return;
        const schools = readJSON(SCHOOLS_DB);
        if (scope.global) return res.json(schools);
        res.json((Array.isArray(schools) ? schools : []).filter(s => scope.orgId && s?.id === scope.orgId));
    } catch (e) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

app.post('/api/schools', requireAdminAccess, async (req, res) => {
    const newSchool = req.body;
    if (!newSchool.name) {
        return res.status(400).json({ error: 'Name is required' });
    }

    if (!newSchool.id) {
        newSchool.id = `school-${Date.now()}`;
    }

    if (!newSchool.createdAt) {
        newSchool.createdAt = new Date().toISOString();
    }

    const conflict = await mutateSchools((schools) => {
        if (schools.some(s => s.name.toLowerCase() === newSchool.name.toLowerCase())) {
            return { conflict: 'exists' };
        }
        schools.push(newSchool);
        writeJSON(SCHOOLS_DB, schools);
        return null;
    });
    if (conflict) return res.status(409).json({ error: 'El Colegio ya existe' });
    invalidateSchoolsCache(); // SUBFASE 2.1: forzar recarga del cache tras nueva escuela
    log(`School created: ${newSchool.name}`, 'ACCESS');

    res.status(201).json(newSchool);
});

// --- GROUP MANAGEMENT ROUTES ---

/**
 * normalizeGroup — Compatibilidad legacy + modelo extendido
 *
 * Garantiza que un objeto de grupo tenga siempre los campos mínimos
 * necesarios para el modelo extendido, sin perder datos legacy:
 * - type     : 'course' por defecto si ausente
 * - mediatorIds: construido desde teacherId si mediatorIds vacío/ausente
 * - memberIds  : fusión de studentIds y memberIds existentes
 *
 * @param {object} group - Objeto de grupo raw (del DB o del payload)
 * @returns {object} - Grupo normalizado, compatible con frontend y backend
 */
function normalizeGroup(group) {
    if (!group) return group;

    const normalized = { ...group };

    // type: consolidación de course y club
    if (!['course', 'club'].includes(normalized.type)) {
        normalized.type = 'course';
    }

    // mediatorIds & teacherId: sincronización bidireccional
    if (!Array.isArray(normalized.mediatorIds) || normalized.mediatorIds.length === 0) {
        normalized.mediatorIds = normalized.teacherId ? [normalized.teacherId] : [];
    } else {
        // Compatibilidad legacy: forzar output de teacherId consistente con array
        normalized.teacherId = normalized.mediatorIds[0];
    }

    // memberIds & studentIds: fusión y sincronización bidireccional
    const legacyStudents = Array.isArray(normalized.studentIds) ? normalized.studentIds : [];
    const existingMembers = Array.isArray(normalized.memberIds) ? normalized.memberIds : [];
    normalized.memberIds = [...new Set([...legacyStudents, ...existingMembers])];

    // Output legacy: reflejar fielmente en studentIds para clientes viejos
    normalized.studentIds = [...normalized.memberIds];

    // SUBFASE 2.1: Resolver organizationId desde group.school (string legacy)
    // Solo actúa si organizationId está ausente y school tiene valor.
    // No elimina ni reemplaza group.school.
    if (!normalized.organizationId && normalized.school) {
        const schools = getSchoolsForNormalization();
        const match = schools.find(s => s.name === normalized.school);
        if (match) normalized.organizationId = match.id;
    }

    // SUBFASE 4.1: Derivar gradeLevel y section desde grade (string legacy)
    // Solo actúa en cursos (type !== 'club'), solo si los campos no están ya definidos.
    // Patrones soportados: "6" → gradeLevel:6 | "6A" o "6 A" → gradeLevel:6, section:"A"
    // Strings no numéricos ("Club", "Primero", etc.) son ignorados sin error.
    if (normalized.type !== 'club' && normalized.grade) {
        const gradeStr = String(normalized.grade).trim();
        const withSection = gradeStr.match(/^(\d+)\s*([A-Za-z])$/);
        if (withSection) {
            if (!normalized.gradeLevel) normalized.gradeLevel = parseInt(withSection[1], 10);
            if (!normalized.section)    normalized.section    = withSection[2].toUpperCase();
        } else {
            const pureNumeric = gradeStr.match(/^(\d+)$/);
            if (pureNumeric && !normalized.gradeLevel) {
                normalized.gradeLevel = parseInt(pureNumeric[1], 10);
            }
        }
    }

    return normalized;
}

// --- E6/E7: INICIALIZAR ACCESS SERVICE ---
// Debe ir después de normalizeUser y normalizeGroup (dependencias del servicio).
// Las variables son const en scope de módulo; las rutas las leen en tiempo de petición.
// CHP-CAT-01 B01 — exclusiones expresas de Gestión de Colegios → Catálogo
// (`school_configs.json` · `hiddenContentIds`, indexado por nombre). Ámbito:
// estudiantes del colegio — administración y mediación no se restringen aquí
// (su lectura la decide el rol). El colegio del usuario se resuelve con la
// MISMA identidad que ya autoriza leer esa configuración
// (ownSchoolConfigNames: colegio de su organizationId y su `colegio`). Un lector
// sin colegio (cuenta B2C) no hereda exclusiones. Si la configuración no puede
// leerse, rige lo de antes (sin exclusión en servidor) y se avisa.
function institutionalExclusionsFor(user, readStore = readJSON) {
    if (!user) return [];
    const roles = pedagogyRolesOf(user);
    if (roles.includes('administrador') || roles.includes('mediador')) return [];
    let configs;
    try { configs = readStore(SCHOOL_CONFIGS_DB); } catch (e) {
        log(`[ACCESS] school_configs no legible, sin exclusiones institucionales: ${e.message}`, 'WARN');
        return [];
    }
    if (!Array.isArray(configs) || configs.length === 0) return [];
    let schools = [];
    try { schools = readStore(SCHOOLS_DB); } catch { schools = []; }
    const names = ownSchoolConfigNames({ orgId: user.organizationId || null, user }, schools);
    if (names.size === 0) return [];
    const out = new Set();
    for (const c of configs) {
        if (!c || !names.has(c.schoolName) || !Array.isArray(c.hiddenContentIds)) continue;
        for (const id of c.hiddenContentIds) if (typeof id === 'string' && id) out.add(id);
    }
    return [...out];
}

const { resolveUserContentAccess, canUserAccessContent, getAccessibleContentIds } = createAccessService({
    readJSON,
    log,
    normalizeUser,
    normalizeGroup,
    USERS_DB,
    GROUPS_DB,
    ACCESS_DB,
    CONTENT_DB: DB_FILE,
    resolveInstitutionalExclusions: institutionalExclusionsFor,
    fallbackMode: ACCESS_FALLBACK_MODE,
});

app.get('/api/groups', requireAuth, async (req, res) => {
    try {
        // Fase 2: sin administrador, solo los grupos de la organización del
        // llamante más aquellos en los que tiene membresía explícita (CIS).
        const scope = await resolveListingScope(req, res);
        if (!scope) return;
        let groups = readJSON(GROUPS_DB);
        if (!scope.global) {
            const mine = new Set(getMemberships(scope.callerId).map(m => m.groupId));
            groups = groups.filter(g => mine.has(g?.id) || (scope.orgId && g?.organizationId === scope.orgId));
        }
        // V9 65E-A: un mediador sin C005 vigente sigue sabiendo qué grupos media, pero no recibe ninguna nómina. La
        // retención va declarada (`rosterWithheld`) para que la interfaz la explique y no la lea como «grupo vacío».
        if (mediatorWithoutCommitment(scope)) {
            // V9R-DEP1: de los grupos de un piloto anterior a V9 conserva la nómina del corte (PILOT_LEGACY); del resto, nada.
            const pilot = pilotRostersOfMediator(scope.callerId);
            return res.json(groups.map(normalizeGroup).map(g => {
                const kept = pilot.get(g.id);
                if (!kept) return { ...g, studentIds: [], memberIds: [], rosterWithheld: true };
                return { ...g, studentIds: (g.studentIds || []).filter(id => kept.has(id)), memberIds: (g.memberIds || []).filter(id => kept.has(id)), rosterPilotLegacy: true };
            }));
        }
        // V9 BIII F5-DP: un lector recibe sus grupos completos y, de su institución, solo los clubes abiertos, con lo
        // mínimo para descubrirlos y unirse: sin participantes (solo cuántos son). Los demás cursos no se listan.
        if (!scope.global && !pedagogyRolesOf(scope.user).some(r => PEDAGOGY_PRIVILEGED_ROLES.includes(r))) {
            const mine = new Set(getMemberships(scope.callerId).map(m => m.groupId));
            return res.json(groups.map(normalizeGroup)
                .filter(g => mine.has(g.id) || unionGroupMemberIds(g).includes(scope.callerId) || (g.type === 'club' && g.kind === 'open'))
                .map(g => ((mine.has(g.id) || unionGroupMemberIds(g).includes(scope.callerId)) ? g
                    : { ...g, studentIds: [], memberIds: [], memberCount: unionGroupMemberIds(g).length, membersWithheld: true })));
        }
        // Normalizar la salida para que el frontend siempre reciba datos consistentes
        res.json(groups.map(normalizeGroup));
    } catch (e) {
        if (e instanceof IdentityUnavailableError) {
            return res.status(503).json({ error: 'identity_unavailable', cause: e.causeTag });
        }
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

app.post('/api/groups', requireAdminAccess, async (req, res) => {
    const payload = req.body;
    if (!payload.name) {
        return res.status(400).json({ error: 'El nombre del grupo es obligatorio' });
    }
    if (!payload.id) {
        payload.id = `group-${Date.now()}`;
    }

    // Aceptar nuevos campos + normalizar legacy antes de persistir
    const newGroup = normalizeGroup({
        ...payload,
        type:        payload.type        || 'course',
        mediatorIds: payload.mediatorIds || (payload.teacherId ? [payload.teacherId] : []),
        memberIds:   payload.memberIds   || payload.studentIds || [],
        organizationId:       payload.organizationId       || undefined,
        availableContentIds:  payload.availableContentIds  || undefined,
        collectionIds:        payload.collectionIds        || undefined,
        accessStartsAt:       payload.accessStartsAt       || undefined,
        accessEndsAt:         payload.accessEndsAt         || undefined,
        accessRules:          payload.accessRules          || undefined,
        kind:                 payload.kind                 || undefined,
        mediationMessage:     payload.mediationMessage     || undefined,
        mediationQuestions:   Array.isArray(payload.mediationQuestions) ? payload.mediationQuestions : undefined,
        readingNow:           payload.readingNow           || undefined,
        weeklyFocus:          payload.weeklyFocus          || undefined,
        nextMilestone:        payload.nextMilestone        || undefined,
    });

    const conflict = await mutateGroups((groups) => {
        if (groups.some(g => g.id === payload.id)) {
            return { conflict: 'dup_id' };
        }
        groups.push(newGroup);
        writeJSON(GROUPS_DB, groups);
        return null;
    });
    if (conflict) return res.status(409).json({ error: 'El ID del grupo ya existe' });
    log(`Group created: ${newGroup.id} (type=${newGroup.type})`, 'ACCESS');
    await syncGroupCatalogEnablementRule(newGroup);
    // V9 BIII F5-D: el alta de un grupo y sus mediadores iniciales queda en la auditoría.
    writeAuditLog({ action: 'group.create', targetUserId: null, actor: adminActorOf(req),
        details: { groupId: newGroup.id, mediators: Array.isArray(newGroup.mediatorIds) ? newGroup.mediatorIds : [] },
        metadata: { toGroupId: newGroup.id, groupType: newGroup.type || null, organizationId: newGroup.organizationId || null, result: 'success' } });
    res.json(newGroup);
});

app.put('/api/groups/:id', requireAdminAccess, async (req, res) => {
    const { id } = req.params;
    const updates = req.body;
    const overrideFallbackExtinction = _readFallbackOverride(req);
    // Sprint 021 — drift bidireccional cerrado.
    // normalizeGroup ya sincroniza studentIds = memberIds; comparamos union vs union
    // y sincronizamos user.groupIds para los deltas (added/removed).
    let merged       = null;
    let conflict     = null;
    let memberDelta  = { added: [], removed: [], missingUserIds: [] };
    let fallbackRisk = null;     // sobre el grupo PRE-mutation (Commit 5)
    let mergedMeta   = null;     // capturado para audit log
    let mediatorDelta = { added: [], removed: [] }; // V9 BIII F5-D
    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);
            const index  = groups.findIndex(g => g.id === id);
            if (index === -1) { conflict = { conflict: 'not_found' }; return; }

            const oldMembers = unionGroupMemberIds(groups[index]);
            merged = normalizeGroup({ ...groups[index], ...updates });
            mergedMeta = _extractGroupMeta(merged);
            const newMembers = unionGroupMemberIds(merged);

            const { added, removed } = diffIds(oldMembers, newMembers);
            memberDelta = { added, removed, missingUserIds: [] };
            mediatorDelta = diffIds(Array.isArray(groups[index].mediatorIds) ? groups[index].mediatorIds : [], Array.isArray(merged.mediatorIds) ? merged.mediatorIds : []);

            // ── Fallback extinction guard (Commit 5) ──────────────────────────
            // PUT bulk-replace puede setear studentIds/memberIds desde 0 → N.
            // Si el grupo PRE-mutation era fallback-dependent y la nueva config
            // añade users, la mutación extingue fallback. Bloquear sin override.
            fallbackRisk = _assessFallbackExtinctionRisk(groups[index], groups, users, {
                addingCount: added.length,
            });
            if (fallbackRisk.atRisk && !overrideFallbackExtinction) {
                conflict = { conflict: 'fallback_extinction_blocked', risk: fallbackRisk };
                return;
            }

            const applied = applyGroupMembersChange(users, id, added, removed);
            memberDelta.missingUserIds = applied.missingUserIds;

            // Si el caller intentó añadir userIds inexistentes al grupo, rechazamos
            // antes de persistir — evita orphan_studentId/memberId.
            if (applied.missingUserIds.length > 0 && added.some(u => applied.missingUserIds.includes(u))) {
                conflict = { conflict: 'orphan_user', userIds: applied.missingUserIds };
                return;
            }

            groups[index] = merged;
            writeJSON(GROUPS_DB, groups);
            if (applied.touched) writeJSON(USERS_DB, users);
        });
    }, 'groupsLock');
    if (conflict?.conflict === 'not_found')   return res.status(404).json({ error: 'Grupo no encontrado' });
    if (conflict?.conflict === 'orphan_user') return res.status(400).json({ error: GROUP_MEMBERSHIP_ERR.USER_NOT_FOUND, message: `userIds inexistentes: ${conflict.userIds.join(', ')}` });
    if (conflict?.conflict === 'fallback_extinction_blocked') {
        log(`PUT /api/groups/${id} BLOCKED fallback_extinction visible=${fallbackRisk?.fallbackVisibleBefore} adding=${memberDelta.added.length}`, 'WARN');
        writeAuditLog({
            action:       'membership.fallback_guard_blocked',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { groupId: id, adding: memberDelta.added.length, reason: fallbackRisk?.reason || 'fallback_extinction', method: 'PUT' },
            metadata: {
                ..._truncateUserIdsForAudit(memberDelta.added),
                fromGroupId:                   null,
                toGroupId:                     id,
                fromSchool:                    null,
                toSchool:                      mergedMeta?.school || null,
                groupType:                     mergedMeta?.type || null,
                organizationId:                mergedMeta?.organizationId || null,
                result:                        'blocked',
                assignedCount:                 0,
                failedCount:                   memberDelta.added.length,
                failedReasons:                 { fallback_extinction_blocked: memberDelta.added.length },
                fallbackAffected:              true,
                fallbackExtinguishedAttempted: true,
                fallbackVisibleBefore:         fallbackRisk?.fallbackVisibleBefore ?? null,
                fallbackOverrideUsed:          false,
                // (sin fallbackStateTransition — blocked, no hubo transición real)
            },
        });
        return res.status(422).json({
            error:                  'fallback_extinction_guard',
            message:                'PUT bulk-replace extinguiría el fallback colegio del grupo. Materializar todos los lectores juntos o usar override explícito.',
            visibleFallbackUsers:   fallbackRisk?.fallbackVisibleBefore ?? null,
            explicitMembers:        0,
            requestedExplicitAdds:  memberDelta.added.length,
            recommendation:         'materialize_fallback_first',
            overrideHeader:         'X-Allow-Fallback-Extinction: true',
        });
    }

    log(`Group updated: ${id} (type=${merged.type}) members delta added=${memberDelta.added.length} removed=${memberDelta.removed.length}`, 'ACCESS');
    // CHP-CAT-01 B04: la regla se crea solo cuando la edición elige «Acceso total»; dejarlo la retira siempre.
    await syncGroupCatalogEnablementRule(merged, { allowCreate: !!updates && Object.prototype.hasOwnProperty.call(updates, 'availableContentIds') });
    res.json(merged);

    const fallbackOverrideApplied = !!(fallbackRisk?.atRisk && overrideFallbackExtinction && memberDelta.added.length > 0);
    if (fallbackOverrideApplied) {
        writeAuditLog({
            action:       'membership.fallback_extinction_allowed',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { groupId: id, reason: fallbackRisk.reason, visibleBefore: fallbackRisk.fallbackVisibleBefore, method: 'PUT' },
            metadata: {
                ..._truncateUserIdsForAudit(memberDelta.added),
                fromGroupId:                   null,
                toGroupId:                     id,
                fromSchool:                    null,
                toSchool:                      mergedMeta?.school || null,
                groupType:                     mergedMeta?.type || null,
                organizationId:                mergedMeta?.organizationId || null,
                result:                        'success',
                assignedCount:                 memberDelta.added.length,
                failedCount:                   0,
                failedReasons:                 {},
                fallbackAffected:              true,
                fallbackExtinguishedAttempted: true,
                fallbackVisibleBefore:         fallbackRisk.fallbackVisibleBefore,
                fallbackOverrideUsed:          true,
                fallbackStateTransition:       _createFallbackTransition('implicit', 'explicit'),
            },
        });
    }

    // V9 BIII F5-D: designar, sustituir o retirar mediadores cambia quién puede consultar a los lectores del grupo.
    // Antes no dejaba ninguna constancia (solo se auditaban las altas y bajas de lectores).
    if (mediatorDelta.added.length > 0 || mediatorDelta.removed.length > 0) {
        writeAuditLog({
            action:       'group.mediators_change',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { groupId: id, added: mediatorDelta.added, removed: mediatorDelta.removed },
            metadata:     { toGroupId: id, toSchool: mergedMeta?.school || null, groupType: mergedMeta?.type || null, organizationId: mergedMeta?.organizationId || null, result: 'success' },
        });
    }

    // Audit log — sólo si la mutación cambió memberships (PUT bulk-replace
    // puede usarse sólo para metadata del grupo, ej. renombrar; en ese caso
    // no genera audit). Cuando hay delta, registramos la lista combinada de
    // affectedUserIds (added ∪ removed) en metadata.targetUserIds.
    if (memberDelta.added.length > 0 || memberDelta.removed.length > 0) {
        const affectedUserIds = [...new Set([...memberDelta.added, ...memberDelta.removed])];
        writeAuditLog({
            action:       'group.update',
            targetUserId: null,
            actor:        adminActorOf(req),
            details: {
                groupId:        id,
                added:          memberDelta.added.length,
                removed:        memberDelta.removed.length,
                bulkReplace:    true,
            },
            metadata: {
                ..._truncateUserIdsForAudit(affectedUserIds),
                fromGroupId:                   null,
                toGroupId:                     id,
                fromSchool:                    null,
                toSchool:                      mergedMeta?.school || null,
                groupType:                     mergedMeta?.type || null,
                organizationId:                mergedMeta?.organizationId || null,
                result:                        'success',
                assignedCount:                 memberDelta.added.length,
                failedCount:                   memberDelta.removed.length,
                failedReasons:                 {},
                fallbackAffected:              !!fallbackRisk?.fallbackDependent,
                fallbackExtinguishedAttempted: fallbackOverrideApplied,
                fallbackVisibleBefore:         fallbackRisk?.fallbackVisibleBefore ?? null,
                fallbackOverrideUsed:          fallbackOverrideApplied,
                ...(fallbackOverrideApplied
                    ? { fallbackStateTransition: _createFallbackTransition('implicit', 'explicit') }
                    : {}),
            },
        });
    }
});

app.delete('/api/groups/:id', requireAdminAccess, async (req, res) => {
    const { id } = req.params;
    const overrideFallbackExtinction = _readFallbackOverride(req);
    // Sprint 021 — borrado atómico bidireccional. Antes de quitar el grupo,
    // limpiamos su id de user.groupIds en todos los users para que ninguno
    // quede con una referencia huérfana.
    let conflict     = null;
    let detachedFromUserIds = [];
    let groupMeta    = null;     // capturado dentro del lock (antes de splice) para audit
    let fallbackRisk = null;     // sobre el grupo a eliminar (Commit 5)
    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);
            const index  = groups.findIndex(g => g.id === id);
            if (index === -1) { conflict = { conflict: 'not_found' }; return; }
            groupMeta = _extractGroupMeta(groups[index]);

            // ── Fallback extinction guard (Commit 5) ──────────────────────────
            // Eliminar un grupo fallback-dependent con lectores visibles los
            // deja sin el contenedor que les daba visibilidad en Aula Viva.
            // Bloquear sin override.
            fallbackRisk = _assessFallbackExtinctionRisk(groups[index], groups, users, {
                deletingGroup: true,
            });
            if (fallbackRisk.atRisk && !overrideFallbackExtinction) {
                conflict = { conflict: 'fallback_extinction_blocked', risk: fallbackRisk };
                return;
            }

            detachedFromUserIds = detachGroupFromAllUsers(users, id);
            if (detachedFromUserIds.length > 0) writeJSON(USERS_DB, users);

            groups.splice(index, 1);
            writeJSON(GROUPS_DB, groups);
        });
    }, 'groupsLock');
    if (conflict?.conflict === 'not_found') return res.status(404).json({ error: 'Grupo no encontrado' });
    if (conflict?.conflict === 'fallback_extinction_blocked') {
        log(`DELETE /api/groups/${id} BLOCKED fallback_extinction visible=${fallbackRisk?.fallbackVisibleBefore}`, 'WARN');
        writeAuditLog({
            action:       'membership.fallback_guard_blocked',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { groupId: id, reason: fallbackRisk?.reason || 'group_deletion_extinguishes_fallback', method: 'DELETE_group' },
            metadata: {
                ..._truncateUserIdsForAudit([]),
                fromGroupId:                   id,
                toGroupId:                     null,
                fromSchool:                    groupMeta?.school || null,
                toSchool:                      null,
                groupType:                     groupMeta?.type || null,
                organizationId:                groupMeta?.organizationId || null,
                result:                        'blocked',
                assignedCount:                 0,
                failedCount:                   fallbackRisk?.fallbackVisibleBefore ?? 0,
                failedReasons:                 { fallback_extinction_blocked: 1 },
                fallbackAffected:              true,
                fallbackExtinguishedAttempted: true,
                fallbackVisibleBefore:         fallbackRisk?.fallbackVisibleBefore ?? null,
                fallbackOverrideUsed:          false,
                // (sin fallbackStateTransition — blocked, no hubo transición real)
            },
        });
        return res.status(422).json({
            error:                  'fallback_extinction_guard',
            message:                'Eliminar este grupo dejaría a sus lectores fallback sin visibilidad en Aula Viva. Materializar primero o usar override explícito.',
            visibleFallbackUsers:   fallbackRisk?.fallbackVisibleBefore ?? null,
            recommendation:         'materialize_fallback_first',
            overrideHeader:         'X-Allow-Fallback-Extinction: true',
        });
    }

    log(`Group deleted: ${id} (detached from ${detachedFromUserIds.length} users)`, 'ACCESS');
    res.json({ success: true, detachedFromUserIds });

    const fallbackOverrideApplied = !!(fallbackRisk?.atRisk && overrideFallbackExtinction);
    if (fallbackOverrideApplied) {
        writeAuditLog({
            action:       'membership.fallback_extinction_allowed',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { groupId: id, reason: fallbackRisk.reason, visibleBefore: fallbackRisk.fallbackVisibleBefore, method: 'DELETE_group' },
            metadata: {
                ..._truncateUserIdsForAudit(detachedFromUserIds),
                fromGroupId:                   id,
                toGroupId:                     null,
                fromSchool:                    groupMeta?.school || null,
                toSchool:                      null,
                groupType:                     groupMeta?.type || null,
                organizationId:                groupMeta?.organizationId || null,
                result:                        'success',
                assignedCount:                 0,
                failedCount:                   fallbackRisk.fallbackVisibleBefore,
                failedReasons:                 {},
                fallbackAffected:              true,
                fallbackExtinguishedAttempted: true,
                fallbackVisibleBefore:         fallbackRisk.fallbackVisibleBefore,
                fallbackOverrideUsed:          true,
                fallbackStateTransition:       _createFallbackTransition('implicit', 'extinct'),
            },
        });
    }

    // Audit log — DELETE /group cascade es membership mutation crítica:
    // borrar un grupo desconecta a TODOS sus members. Registramos affected
    // userIds completos para reconstrucción forense (quién perdió membresía
    // en este grupo) — incluso si el grupo ya no existe en groups_db.json.
    writeAuditLog({
        action:       'group.delete',
        targetUserId: null,
        actor:        adminActorOf(req),
        details: {
            groupId:       id,
            detachedCount: detachedFromUserIds.length,
        },
        metadata: {
            ..._truncateUserIdsForAudit(detachedFromUserIds),
            fromGroupId:                   id,
            toGroupId:                     null,
            fromSchool:                    groupMeta?.school || null,
            toSchool:                      null,
            groupType:                     groupMeta?.type || null,
            organizationId:                groupMeta?.organizationId || null,
            result:                        'success',
            assignedCount:                 0,
            failedCount:                   detachedFromUserIds.length,
            failedReasons:                 {},
            fallbackAffected:              !!fallbackRisk?.fallbackDependent,
            fallbackExtinguishedAttempted: fallbackOverrideApplied,
            fallbackVisibleBefore:         fallbackRisk?.fallbackVisibleBefore ?? null,
            fallbackOverrideUsed:          fallbackOverrideApplied,
            ...(fallbackOverrideApplied
                ? { fallbackStateTransition: _createFallbackTransition('implicit', 'extinct') }
                : {}),
        },
    });
});

// --- CLUBES EXTERNOS: JOIN ---
app.post('/api/groups/:id/join', requireUserAuth, async (req, res) => {
    const { id } = req.params;
    const userId = req.user.id;

    // Sprint 021 — drift bidireccional cerrado.
    // Antes solo se actualizaba group.memberIds/studentIds. Ahora también
    // user.groupIds en el mismo lock anidado (groups outer, users inner) para
    // que el lector quede correctamente conectado al club al unirse.
    //
    // CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01 fase 2B: sin administrador, solo se
    // puede unir a un grupo de SU organización. Tenant del actor = registro de
    // identidad (resolveListingScope, fase 2); tenant del grupo = store canónico
    // de grupos. Nada del cliente cuenta. La comparación va dentro del lock y
    // ANTES de cualquier escritura: un join denegado no deja rastro. Grupo ajeno
    // e id inexistente dan el mismo 403 (sin oráculo de existencia). El
    // administrador conserva el contrato previo (404 / 403 / join).
    const scope = await resolveListingScope(req, res);
    if (!scope) return;
    let resultGroup = null;
    let outcome     = null;
    try {
    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);
            const index  = groups.findIndex(g => g.id === id);
            if (!scope.global &&
                (!scope.orgId || index === -1 || groups[index].organizationId !== scope.orgId)) {
                outcome = { conflict: 'scope_denied' }; return;
            }
            if (index === -1) { outcome = { conflict: 'not_found' }; return; }
            const group = groups[index];
            if (group.type !== 'club' || group.kind !== 'open') { outcome = { conflict: 'not_open_club' }; return; }

            const u = users.find(x => x?.id === userId);
            // Si el usuario autenticado no existe en USERS_DB, abortamos —
            // sería el mismo bug histórico (membresía sin user real).
            if (!u) { outcome = { conflict: 'user_missing' }; return; }

            const groupChanged = addUserIdToGroup(group, userId);
            const userChanged  = addGroupIdToUser(u, id);
            if (!groupChanged && !userChanged) {
                resultGroup = normalizeGroup(group); // ya estaba unido en ambos lados
                outcome = { idempotent: true };
                return;
            }

            groups[index] = normalizeGroup(group);
            resultGroup   = groups[index];
            writeJSON(GROUPS_DB, groups);
            if (userChanged) writeJSON(USERS_DB, users);
        });
    }, 'groupsLock');
    } catch (e) {
        // Store canónico ilegible: la autoridad del tenant del grupo no está
        // disponible → 503 (CHP-ADR-01 §I-2), nunca allow ni deny silencioso.
        if (String(e?.message).startsWith('CANONICAL_MUTATION_READ_FAILED')) {
            log(`[AUTHZ] join: canonical store unavailable: ${e.message}`, 'ERROR');
            return res.status(503).json({ error: 'identity_unavailable' });
        }
        throw e;
    }
    if (outcome?.conflict === 'scope_denied') return res.status(403).json({ error: 'scope_access_denied', scope_type: 'group' });
    if (outcome?.conflict === 'not_found')    return res.status(404).json({ error: 'Grupo no encontrado' });
    if (outcome?.conflict === 'not_open_club') return res.status(403).json({ error: 'Este grupo no admite uniones directas' });
    if (outcome?.conflict === 'user_missing')  return res.status(404).json({ error: GROUP_MEMBERSHIP_ERR.USER_NOT_FOUND, message: 'Usuario autenticado no existe en USERS_DB' });
    if (outcome?.idempotent) return res.json(resultGroup);
    log(`User ${userId} joined open club ${id}`, 'ACCESS');
    res.json(resultGroup);
});

// ─────────────────────────────────────────────────────────────────────────────
// Sprint A — Asignación multi-grupo en colegios con varios grupos.
//
// Razón: hasta ahora el único camino para asignar miembros a un grupo era
// PUT /api/groups/:id con el array memberIds completo (bulk-replace). Eso
// no escala en colegios multi-grupo donde varios admins editan en paralelo
// (last-write-wins) y no permite reportar fallos por usuario.
//
// Estos 5 endpoints exponen el flujo operativo correcto:
//   GET    /api/groups/:groupId/candidates              → quiénes pueden entrar
//   GET    /api/groups/:groupId/members                 → quiénes ya son miembros
//   POST   /api/groups/:groupId/members                 → asignar N usuarios (atómico)
//   POST   /api/groups/:toGroupId/members/move          → mover N usuarios entre grupos (atómico whole-batch)
//   DELETE /api/groups/:groupId/members/:userId         → quitar 1 usuario
//
// Toda la lógica de membresía pasa por groupMembershipService → utils
// (fuente única de verdad establecida en Sprint 021 Fases 1 y 2).
// ─────────────────────────────────────────────────────────────────────────────

// Helper local para comparación normalizada de "misma institución".
// Usa la misma convención (lowercase + trim) del fallback colegio del service.
//
// MGL-M1: `_sameSchool` y `_validateSameInstitution` extraídos a
// utils/membershipGovernance.mjs (importados arriba con alias `_`).
// Hardening empty-string, semántica orgId-then-colegio y comentarios
// históricos se preservan en el módulo. Cero cambio funcional aquí.

// _extractGroupMeta — snapshot inmutable del grupo al momento de la mutación,
// para incluir en audit log. Capturamos school/type/organizationId DENTRO del
// lock body (antes de mutar) para que el log preserve la institución incluso
// si el grupo se renombra/elimina después. Defensive: tolera null/undefined.
const _extractGroupMeta = (group) => {
    if (!group || typeof group !== 'object') return null;
    return {
        school:         typeof group.school === 'string' ? group.school : null,
        type:           group.type === 'club' ? 'club' : 'course',
        organizationId: typeof group.organizationId === 'string' && group.organizationId.length > 0
            ? group.organizationId
            : null,
    };
};

// _tallyFailedReasons — cuenta failed[] por reason. Reduce write amplification
// y PII (no expone userIds en el log, sólo distribución de causas).
const _tallyFailedReasons = (failed) => {
    if (!Array.isArray(failed)) return {};
    const tally = {};
    for (const f of failed) {
        const reason = (f && typeof f.reason === 'string') ? f.reason : 'unknown';
        tally[reason] = (tally[reason] || 0) + 1;
    }
    return tally;
};

// ─────────────────────────────────────────────────────────────────────────────
// BOUNDED AUDIT CARDINALITY — Commit 5.5
//
// Invariant del sistema (Commit 5.5):
//   "Ningún audit event puede persistir payloads de cardinalidad no acotada."
//
// Razón: user_audit_log.json es JSON append-only que se rewrite completo en
// cada write (mutateUserAudit). Persistir arrays de cientos de userIds
// produce write amplification cuadrática y degrada el archivo a velocidades
// inviables (~6.5 KB por entry de 235 IDs).
//
// Strategy: cada entry guarda un sample bounded + total count + flag de
// truncation. Para forensic completo, el ULID auditReferenceId del entry
// permitirá correlación con un futuro snapshot store si se construye.
//
// FUTURE INVARIANT ASYMMETRY: extinction (implicit → explicit) hoy es
// observable vía fallbackStateTransition. Resurrection (explicit → implicit,
// cuando un DELETE deja al grupo con canales vacíos y reactiva fallback)
// NO se detecta en este commit. Es deuda explícitamente documentada como
// asimetría del modelo observacional. Commit dedicado futuro debe cerrar
// el ciclo cuando la operación se vuelva analíticamente relevante.
// ─────────────────────────────────────────────────────────────────────────────

const AUDIT_USER_IDS_SAMPLE_LIMIT = 10;

// _truncateUserIdsForAudit — Commit 5.5a: deterministic spread sampling.
//
// Anti-pattern previo: slice(0, LIMIT) producía sesgo estructural — siempre
// capturaba el principio del batch (users importados primero, IDs antiguos),
// dejando la cola jamás visible en sample. Forensic ciega para anomalías
// al final del batch.
//
// Strategy 3+4+3 deterministic:
//   total ≤ LIMIT (10) → todos los IDs (no truncation)
//   total > LIMIT:
//     - primeros 3:  índices 0, 1, 2
//     - 4 middle equidistantes: 3 + round(i × (total-6) / 5) para i ∈ {1,2,3,4}
//     - últimos 3:   índices total-3, total-2, total-1
//
// Propiedades:
//   - Determinístico: mismo input → mismo output (sólo Math.round, Set, sort)
//   - Bounded: output siempre ≤ LIMIT
//   - Reproducibilidad forensic: misma audit query produce mismo result
//   - Cobertura del batch: principio + middle + cola, no sólo principio
const _truncateUserIdsForAudit = (userIds) => {
    if (!Array.isArray(userIds)) {
        return {
            targetUserIdsSample:    [],
            targetUserIdsTotal:     0,
            targetUserIdsTruncated: false,
        };
    }
    const total = userIds.length;
    if (total <= AUDIT_USER_IDS_SAMPLE_LIMIT) {
        return {
            targetUserIdsSample:    [...userIds],
            targetUserIdsTotal:     total,
            targetUserIdsTruncated: false,
        };
    }
    // total > LIMIT: spread sampling 3+4+3 = 10
    const indices = new Set();
    // Primeros 3
    indices.add(0); indices.add(1); indices.add(2);
    // 4 equidistantes en middle range [3, total-4]
    for (let i = 1; i <= 4; i++) {
        const idx = 3 + Math.round(i * (total - 6) / 5);
        indices.add(idx);
    }
    // Últimos 3
    indices.add(total - 3); indices.add(total - 2); indices.add(total - 1);
    // Sort ascending y proyectar a userIds
    const sorted = [...indices].sort((a, b) => a - b);
    return {
        targetUserIdsSample:    sorted.map(i => userIds[i]),
        targetUserIdsTotal:     total,
        targetUserIdsTruncated: true,
    };
};

// ─── FALLBACK TRANSITION MODEL — Commit 5.5a ─────────────────────────────────
//
// Centralización del modelo de transición fallback. Anti-pattern previo:
// literales `{ from: 'implicit', to: 'explicit' }` regados en 8 callsites
// inline → drift potential alto cuando se introduzcan:
//   - resurrection (explicit → implicit) — deuda diferida documentada
//   - hybrid states (partial materialization)
//   - organization migration transitions
//   - club-specific transitions
//
// El helper centraliza:
//   - whitelist de estados válidos (FALLBACK_TRANSITION_STATES)
//   - validación defensiva (no-op transitions retornan null, callers spread
//     condicionalmente para omitir el field si hay error)
//   - punto único para evolucionar el modelo cuando los estados crezcan

const FALLBACK_TRANSITION_STATES = Object.freeze(['implicit', 'explicit', 'extinct']);

const _createFallbackTransition = (from, to) => {
    if (!FALLBACK_TRANSITION_STATES.includes(from) || !FALLBACK_TRANSITION_STATES.includes(to)) {
        log(`[AUDIT] Invalid fallbackTransition: from=${from} to=${to} — emitiendo null`, 'WARN');
        return null;
    }
    if (from === to) {
        log(`[AUDIT] Trivial fallbackTransition (from===to: ${from}) — emitiendo null`, 'WARN');
        return null;
    }
    return Object.freeze({ from, to });
};

// ─────────────────────────────────────────────────────────────────────────────
// FALLBACK EXTINCTION GUARD — Commit 5
//
// Defensa estructural contra extinción accidental del fallback colegio legacy.
// Los 467 lectores de Nuevo Bosque + Villas de Aranjuez aparecen en Aula Viva
// vía single-school fallback. La primera asignación explícita a esos grupos
// extingue el fallback como side effect → los demás lectores vanish.
//
// Estos helpers detectan el riesgo. La acción defensiva (bloqueo o pase con
// override) se aplica inline en cada endpoint, siguiendo el patrón establecido
// por _validateSameInstitution (precedente Commit 3).
//
// Helpers podrían moverse a utils/groupMembership.mjs si otros consumers los
// necesitan. Por ahora viven aquí para minimizar blast radius del Commit 5.
// ─────────────────────────────────────────────────────────────────────────────

// _isFallbackDependent — true si el grupo está en estado fallback-dependent
// EN ESTE MOMENTO. Tres condiciones (ver doc Commit 5):
//   1. studentIds y memberIds vacíos
//   2. school string no-vacía (post normalización)
//   3. school única en allGroups (single-school fallback condition)
const _isFallbackDependent = (group, allGroups) => {
    if (!group || typeof group !== 'object') return false;
    const studentIds = Array.isArray(group.studentIds) ? group.studentIds : [];
    const memberIds  = Array.isArray(group.memberIds)  ? group.memberIds  : [];
    if (studentIds.length > 0 || memberIds.length > 0) return false;
    if (typeof group.school !== 'string') return false;
    const targetSchool = group.school.trim().toLowerCase();
    if (targetSchool.length === 0) return false;
    let count = 0;
    for (const g of (allGroups || [])) {
        if (typeof g?.school !== 'string') continue;
        if (g.school.trim().toLowerCase() === targetSchool) count++;
        if (count > 1) return false; // early exit: school no es única
    }
    return count === 1;
};

// MGL-M1: `_countFallbackVisibleLectors` extraído a
// utils/membershipGovernance.mjs (importado arriba con alias `_`).
// Cero cambio funcional aquí.

// _assessFallbackExtinctionRisk — evaluación atómica del riesgo. Devuelve un
// objeto con la información completa para tomar decisión de bloquear/permitir
// y para llenar audit metadata.
//
// mutation: { addingCount: number, deletingGroup: bool }
//   addingCount > 0  → operación que añade users a studentIds/memberIds
//   deletingGroup    → operación que elimina el grupo entero
//
// Resultado:
//   atRisk:                bool — true si la mutación extinguiría fallback
//                                 con users observables (≥1 lector visible)
//   fallbackDependent:     bool — true si el grupo es fallback-dependent ahora
//   fallbackVisibleBefore: number — lectores visibles vía fallback pre-mutation
//   reason:                string|null — clave humana de la causa de bloqueo
const _assessFallbackExtinctionRisk = (group, allGroups, allUsers, mutation) => {
    const dependent = _isFallbackDependent(group, allGroups);
    if (!dependent) {
        return {
            atRisk:                false,
            fallbackDependent:     false,
            fallbackVisibleBefore: 0,
            reason:                null,
        };
    }
    const visible = _countFallbackVisibleLectors(group, allUsers);
    if (mutation?.deletingGroup) {
        return {
            atRisk:                visible > 0,
            fallbackDependent:     true,
            fallbackVisibleBefore: visible,
            reason:                visible > 0 ? 'group_deletion_extinguishes_fallback' : null,
        };
    }
    if (mutation?.addingCount > 0) {
        // El guard protege contra DESAPARICIÓN de usuarios visibles, no contra
        // pureza conceptual del estado fallback-dependent. Si visible === 0,
        // no hay blast radius real (nadie aparecía vía fallback que pueda
        // perderse) — la operación es inocua y debe permitirse.
        return {
            atRisk:                visible > 0,
            fallbackDependent:     true,
            fallbackVisibleBefore: visible,
            reason:                visible > 0 ? 'partial_explicitification' : null,
        };
    }
    return {
        atRisk:                false,
        fallbackDependent:     true,
        fallbackVisibleBefore: visible,
        reason:                null,
    };
};

// _readFallbackOverride — lee el header X-Allow-Fallback-Extinction de forma
// estricta. Sólo el literal 'true' habilita el override. Cualquier otro valor
// (incluido 'TRUE', '1', 'yes') NO override. Reduce risk de override accidental
// por sloppy-typing.
const _readFallbackOverride = (req) => {
    const h = req?.headers?.['x-allow-fallback-extinction'];
    return h === 'true';
};

// MGL-M1: `_resolveMaterializableUsers` extraído a
// utils/membershipGovernance.mjs (importado arriba con alias `_`).
// Sigue siendo la single source of truth del conjunto materializable —
// classifier, dryRun, execute path y audit metadata lo reusan vía import.
// Cero cambio funcional aquí.

// MGL-M1: `_detectGroupMaterializationState` extraído a
// utils/membershipGovernance.mjs (importado arriba con alias `_`).
// La taxonomía oficial, las 4 ramas de estado, mixedSeverity y la matriz
// completa se preservan literalmente en el módulo. Cero cambio funcional aquí.
//
// La definición eliminada de este lugar se conserva como bloque diff-only —
// el comportamiento del endpoint POST /materialize-fallback es idéntico.
// (Cuerpo legacy del classifier removido — vive ahora en
//  utils/membershipGovernance.mjs como detectGroupMaterializationState.
//  Cualquier referencia futura debe importarlo, no reimplementarlo.)

/**
 * V9 F5-C3 — qué se revela en nómina y candidatos de un grupo (funciones de gestión: no exigen A2, sí permiso real
 * sobre el grupo, que ya decidió `requireSubjectScope`). La administración recibe lo de siempre. Un mediador del
 * grupo recibe lo mínimo para gestionar: identificador, nombre y colegio; SIN correo, y de los demás grupos de cada
 * persona solo los que él mismo media. Devuelve null si ya respondió (identidad no verificable ⇒ 503).
 */
async function rosterDisclosure(req, res) {
    const callerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
    try {
        if (await isPlatformAdminCaller(req, callerId)) return { email: (u) => u.email || null, group: () => true, groups: (ids) => ids };
        const mediated = mediatedGroupRosters(callerId);
        return { email: () => null, group: (id) => mediated.has(id), groups: (ids) => ids.filter(id => mediated.has(id)) };
    } catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        log(`[AUTHZ] roster disclosure unavailable: ${e.causeTag}`, 'ERROR');
        res.status(503).json({ error: 'identity_unavailable' });
        return null;
    }
}

// GET /api/groups/:groupId/candidates
// Lista usuarios que pueden ser asignados al grupo. Disponible para mediadores
// y admins (requireAuth). Filtra por misma institución y excluye a los que
// ya son miembros (vía la fuente única getGroupMembers).
app.get('/api/groups/:groupId/candidates', requireAuth, async (req, res) => {
    try {
        const { groupId } = req.params;
        // CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01: los candidatos son personas del
        // tenant del grupo; mismo alcance que su nómina.
        if (!(await requireSubjectScope(req, res, 'group', groupId, { allowSelf: false }))) return;
        // V9 65E-A: y, para quien media, su C005 vigente (nombra a personas de la institución).
        if (!(await requireGroupMediatorCommitment(req, res, groupId))) return;
        const roster = await rosterDisclosure(req, res);
        if (!roster) return;
        const groups = readJSON(GROUPS_DB) || [];
        const users  = readJSON(USERS_DB)  || [];

        const group = groups.find(g => g?.id === groupId);
        if (!group) return res.status(404).json({ error: GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND, message: 'Grupo no encontrado' });

        // Miembros actuales por la fuente única — incluye fallback colegio
        // si los canales explícitos están vacíos. Lo necesitamos para EXCLUIR
        // correctamente a quienes ya cuentan como miembros (no solo memberIds raw).
        const currentMemberIds = new Set(getGroupMembers(group, users, { allGroups: groups, warnFn: () => {} }));

        // Index para responder con `currentGroups` por candidato sin re-resolver
        // por cada user.
        const groupsByUser = new Map(); // userId → [groupId, ...]
        for (const g of groups) {
            const ids = getGroupMembers(g, users, { allGroups: groups, warnFn: () => {} });
            for (const uid of ids) {
                if (!groupsByUser.has(uid)) groupsByUser.set(uid, []);
                groupsByUser.get(uid).push(g.id);
            }
        }

        const candidates = [];
        for (const u of users) {
            if (!u?.id) continue;
            // Solo lectores son candidatos pedagógicos para memberIds.
            // (mediadores se gestionan en mediatorIds — fuera de scope acá.)
            if (!Array.isArray(u.roles) || !u.roles.includes('lector')) continue;
            if (currentMemberIds.has(u.id)) continue; // ya es miembro
            // Misma institución: usar organizationId si ambos lo tienen,
            // sino caer a comparación normalizada de colegio ↔ school.
            const sameOrg = u.organizationId && group.organizationId && u.organizationId === group.organizationId;
            const sameStr = _sameSchool(u.colegio, group.school);
            if (!sameOrg && !sameStr) continue;

            candidates.push({
                userId:        u.id,
                name:          u.nombre_completo || (hasLoginIdAsHandle(u) ? publicHandleOf(u) : u.nombre_usuario) || roster.email(u) || u.id, // F3-D5: nunca el usuario de acceso
                email:         roster.email(u),
                colegio:       u.colegio || null,
                currentGroups: roster.groups(groupsByUser.get(u.id) || []),
            });
        }

        res.json({
            groupId,
            school:             group.school || null,
            currentMemberCount: currentMemberIds.size,
            candidates,
        });
    } catch (e) {
        log(`GET /api/groups/${req.params.groupId}/candidates error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// GET /api/groups/:groupId/members
// Espejo lectura de POST/DELETE members. Hidrata datos para la UI del
// Gestor de Membresías. Reutiliza getGroupMembers (incluye fallback colegio
// cuando los canales explícitos están vacíos), asegurando coherencia con
// /candidates y /diagnosis.
//
// healthState refleja la salud bidireccional de la membresía de cada user:
//   'ok'           → studentIds + memberIds + user.groupIds en sincronía
//   'incomplete'   → bidireccional roto en uno de los 3 canales (legacy parcial)
//   'inconsistent' → sólo aparece vía fallback colegio (legacy puro a reparar)
//
// groupType: 'course' | 'club' — type === undefined → 'course' legacy
// (modelo unificado: clubs y cursos son la misma entidad group).
app.get('/api/groups/:groupId/members', requireAuth, async (req, res) => {
    try {
        const { groupId } = req.params;
        // CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01: la nómina de un grupo es del
        // tenant del grupo; `allowSelf:false` — un grupo no es un sujeto propio.
        if (!(await requireSubjectScope(req, res, 'group', groupId, { allowSelf: false }))) return;
        // V9 65E-A: y, para quien media, su C005 vigente.
        // V9R-DEP1: o la condición PILOT_LEGACY de su pertenencia a este grupo; entonces, solo los lectores del corte.
        const commitment = await requireGroupMediatorCommitment(req, res, groupId, { pilot: true });
        if (!commitment) return;
        const roster = await rosterDisclosure(req, res);
        if (!roster) return;
        const groups = readJSON(GROUPS_DB) || [];
        const users  = readJSON(USERS_DB)  || [];

        const group = groups.find(g => g?.id === groupId);
        if (!group) return res.status(404).json({ error: GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND, message: 'Grupo no encontrado' });

        // Fuente única — incluye fallback colegio cuando los canales explícitos
        // están vacíos. Mismo helper que candidates/diagnosis.
        const currentMemberIds = new Set(getGroupMembers(group, users, { allGroups: groups, warnFn: () => {} }));

        // Index para `currentGroups` y `currentGroupsByType` por user, evitando
        // re-resolver getGroupMembers por cada miembro.
        const groupsByUser = new Map(); // userId → Array<{ id, type }>
        for (const g of groups) {
            const ids = getGroupMembers(g, users, { allGroups: groups, warnFn: () => {} });
            const groupType = g?.type === 'club' ? 'club' : 'course';
            for (const uid of ids) {
                if (!groupsByUser.has(uid)) groupsByUser.set(uid, []);
                groupsByUser.get(uid).push({ id: g.id, type: groupType });
            }
        }

        // Canales explícitos del grupo objetivo — para healthState por miembro
        // sin volver a tocar disco.
        const studentSet = new Set(Array.isArray(group.studentIds) ? group.studentIds : []);
        const memberSet  = new Set(Array.isArray(group.memberIds)  ? group.memberIds  : []);

        const members = [];
        for (const u of users) {
            if (!u?.id || !currentMemberIds.has(u.id)) continue;
            if (commitment.pilotReaders && !commitment.pilotReaders.has(u.id)) continue;

            const inStudent      = studentSet.has(u.id);
            const inMember       = memberSet.has(u.id);
            const inUserGroupIds = Array.isArray(u.groupIds) && u.groupIds.includes(groupId);

            let healthState;
            if (inStudent && inMember && inUserGroupIds)      healthState = 'ok';
            else if (inStudent || inMember || inUserGroupIds) healthState = 'incomplete';
            else                                              healthState = 'inconsistent';

            const userGroupsAll = (groupsByUser.get(u.id) || []).filter(x => roster.group(x.id));

            members.push({
                userId:        u.id,
                name:          u.nombre_completo || (hasLoginIdAsHandle(u) ? publicHandleOf(u) : u.nombre_usuario) || roster.email(u) || u.id, // F3-D5: nunca el usuario de acceso
                email:         roster.email(u),
                colegio:       u.colegio || null,
                currentGroups: userGroupsAll.map(x => x.id),
                currentGroupsByType: {
                    course: userGroupsAll.filter(x => x.type === 'course').map(x => x.id),
                    club:   userGroupsAll.filter(x => x.type === 'club').map(x => x.id),
                },
                healthState,
            });
        }

        res.json({
            groupId,
            groupType: group.type === 'club' ? 'club' : 'course',
            school:    group.school || null,
            members,
            count:     members.length,
        });
    } catch (e) {
        log(`GET /api/groups/${req.params.groupId}/members error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/groups/:groupId/members
// Asignación múltiple atómica. Body: { userIds: string[] }.
// Para cada userId: valida existencia y aplica add bidireccional.
// La transacción (groups + users) escribe AMBOS archivos en el mismo
// lock anidado o ninguno — ningún estado parcial inconsistente.
// Reporta por user: assigned (con alreadyMember si era idempotente) y failed.
app.post('/api/groups/:groupId/members', requireAdminAccess, async (req, res) => {
    const { groupId } = req.params;
    const body = req.body || {};
    if (!Array.isArray(body.userIds)) {
        return res.status(400).json({ error: 'userIds debe ser un array de strings' });
    }
    // Dedup + sanitización de entrada
    const userIds = [...new Set(body.userIds.filter(x => typeof x === 'string' && x.length > 0))];
    if (userIds.length === 0) {
        return res.status(400).json({ error: 'userIds vacío' });
    }
    // Cap defensivo — no esperamos batches gigantes desde la UI
    if (userIds.length > 500) {
        return res.status(400).json({ error: 'max 500 userIds por request' });
    }

    const overrideFallbackExtinction = _readFallbackOverride(req);
    let outcome     = null;
    let groupMeta   = null;     // capturado dentro del lock para audit log
    let fallbackRisk = null;    // capturado dentro del lock para audit metadata
    const assigned  = [];
    const failed    = [];

    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);

            const group = groups.find(g => g?.id === groupId);
            if (!group) { outcome = { conflict: 'group_not_found' }; return; }
            groupMeta = _extractGroupMeta(group);

            const userById = new Map(users.map(u => [u?.id, u]).filter(([id]) => id));

            // ── PHASE 1: per-user pre-validation (sin mutar) ──────────────────
            // Acumula failed[] por user inexistente y cross-school.
            const validUsers = [];
            for (const uid of userIds) {
                const u = userById.get(uid);
                if (!u) {
                    failed.push({ userId: uid, reason: GROUP_MEMBERSHIP_ERR.USER_NOT_FOUND });
                    continue;
                }
                if (!_validateSameInstitution(u, group)) {
                    failed.push({ userId: uid, reason: 'cross_school_assignment' });
                    continue;
                }
                validUsers.push(u);
            }

            // ── PHASE 2: fallback extinction guard ────────────────────────────
            // Evalúa SI el grupo destino es fallback-dependent y el batch
            // efectivamente extinguiría el fallback. Si sí + sin override,
            // bloquea TODOS los validUsers (los pasa a failed con reason
            // 'fallback_extinction_blocked'). El audit log refleja el bloqueo.
            fallbackRisk = _assessFallbackExtinctionRisk(group, groups, users, {
                addingCount: validUsers.length,
            });
            if (fallbackRisk.atRisk && !overrideFallbackExtinction && validUsers.length > 0) {
                for (const u of validUsers) {
                    failed.push({ userId: u.id, reason: 'fallback_extinction_blocked' });
                }
                outcome = { conflict: 'fallback_extinction_blocked', risk: fallbackRisk };
                return; // sin mutación, sin writeJSON
            }

            // ── PHASE 3: mutación in-memory (validados + guard pasado/override) ─
            let groupsTouched = false;
            let usersTouched  = false;
            for (const u of validUsers) {
                const groupChanged = addUserIdToGroup(group, u.id);
                const userChanged  = addGroupIdToUser(u, groupId);
                if (groupChanged) groupsTouched = true;
                if (userChanged)  usersTouched  = true;
                assigned.push({
                    userId:        u.id,
                    alreadyMember: !groupChanged && !userChanged,
                });
            }

            // normalizeGroup re-sincroniza studentIds = memberIds explícitamente.
            const idx = groups.findIndex(g => g?.id === groupId);
            groups[idx] = normalizeGroup(group);

            // Orden de escritura GROUPS_DB → USERS_DB (mismo principio que Fase 1).
            if (groupsTouched) writeJSON(GROUPS_DB, groups);
            if (usersTouched)  writeJSON(USERS_DB, users);
        });
    }, 'groupsLock');

    if (outcome?.conflict === 'group_not_found') {
        return res.status(404).json({ error: GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND, message: 'Grupo no encontrado' });
    }

    if (outcome?.conflict === 'fallback_extinction_blocked') {
        log(`POST /api/groups/${groupId}/members BLOCKED fallback_extinction visible=${fallbackRisk?.fallbackVisibleBefore} requested=${userIds.length}`, 'WARN');
        // Audit del bloqueo — mismo shape que las otras ops, action específica
        writeAuditLog({
            action:       'membership.fallback_guard_blocked',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { groupId, requested: userIds.length, reason: fallbackRisk?.reason || 'fallback_extinction' },
            metadata: {
                ..._truncateUserIdsForAudit(userIds),
                fromGroupId:                   null,
                toGroupId:                     groupId,
                fromSchool:                    null,
                toSchool:                      groupMeta?.school || null,
                groupType:                     groupMeta?.type || null,
                organizationId:                groupMeta?.organizationId || null,
                result:                        'blocked',
                assignedCount:                 0,
                failedCount:                   userIds.length,
                failedReasons:                 _tallyFailedReasons(failed),
                fallbackAffected:              true,
                fallbackExtinguishedAttempted: true,
                fallbackVisibleBefore:         fallbackRisk?.fallbackVisibleBefore ?? null,
                fallbackOverrideUsed:          false,
                // (sin fallbackStateTransition — blocked, no hubo transición real)
            },
        });
        return res.status(422).json({
            error:                  'fallback_extinction_guard',
            message:                'Esta asignación extinguiría el fallback colegio del grupo, dejando estudiantes sin visibilidad. Materializar todos los lectores del colegio juntos o usar override explícito.',
            visibleFallbackUsers:   fallbackRisk?.fallbackVisibleBefore ?? null,
            explicitMembers:        0,
            requestedExplicitAdds:  userIds.length,
            recommendation:         'materialize_fallback_first',
            overrideHeader:         'X-Allow-Fallback-Extinction: true',
            failed,
        });
    }

    log(`POST /api/groups/${groupId}/members assigned=${assigned.length} failed=${failed.length}`, 'ACCESS');
    res.json({ groupId, assigned, failed });

    // Audit log — fire-and-forget, post-response. result discrimina el outcome:
    //   success — todos los users válidos asignados (incluye alreadyMember idempotentes)
    //   partial — algunos OK + algunos failed (cross_school_assignment / USER_NOT_FOUND)
    //   failed  — todos en failed (típicamente 100% cross-school)
    const auditResult = failed.length === 0
        ? 'success'
        : (assigned.length === 0 ? 'failed' : 'partial');
    const fallbackOverrideApplied = !!(fallbackRisk?.atRisk && overrideFallbackExtinction && assigned.length > 0);

    // Si el override fue usado para PASAR un guard que habría bloqueado,
    // emitir audit dedicado ANTES del evento principal (señal de seguridad).
    if (fallbackOverrideApplied) {
        writeAuditLog({
            action:       'membership.fallback_extinction_allowed',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { groupId, reason: fallbackRisk.reason, visibleBefore: fallbackRisk.fallbackVisibleBefore },
            metadata: {
                ..._truncateUserIdsForAudit(userIds),
                fromGroupId:                   null,
                toGroupId:                     groupId,
                fromSchool:                    null,
                toSchool:                      groupMeta?.school || null,
                groupType:                     groupMeta?.type || null,
                organizationId:                groupMeta?.organizationId || null,
                result:                        'success',
                assignedCount:                 assigned.length,
                failedCount:                   failed.length,
                failedReasons:                 _tallyFailedReasons(failed),
                fallbackAffected:              true,
                fallbackExtinguishedAttempted: true,
                fallbackVisibleBefore:         fallbackRisk.fallbackVisibleBefore,
                fallbackOverrideUsed:          true,
                fallbackStateTransition:       _createFallbackTransition('implicit', 'explicit'),
            },
        });
    }

    writeAuditLog({
        action:       'membership.assign',
        targetUserId: assigned.length === 1 && failed.length === 0 ? assigned[0].userId : null,
        actor:        adminActorOf(req),
        details:      { groupId, requested: userIds.length, assigned: assigned.length, failed: failed.length },
        metadata: {
            ..._truncateUserIdsForAudit(userIds),
            fromGroupId:                   null,
            toGroupId:                     groupId,
            fromSchool:                    null,
            toSchool:                      groupMeta?.school || null,
            groupType:                     groupMeta?.type || null,
            organizationId:                groupMeta?.organizationId || null,
            result:                        auditResult,
            assignedCount:                 assigned.length,
            failedCount:                   failed.length,
            failedReasons:                 _tallyFailedReasons(failed),
            fallbackAffected:              !!fallbackRisk?.fallbackDependent,
            fallbackExtinguishedAttempted: fallbackOverrideApplied,
            fallbackVisibleBefore:         fallbackRisk?.fallbackVisibleBefore ?? null,
            fallbackOverrideUsed:          fallbackOverrideApplied,
            ...(fallbackOverrideApplied
                ? { fallbackStateTransition: _createFallbackTransition('implicit', 'explicit') }
                : {}),
        },
    });
});

// DELETE /api/groups/:groupId/members/:userId
// Remoción individual con bidireccional cerrado. 404 si grupo o user no
// existen; idempotente (responde 200 con removed:false si ya no era miembro).
app.delete('/api/groups/:groupId/members/:userId', requireAdminAccess, async (req, res) => {
    const { groupId, userId } = req.params;

    let outcome      = null;
    let groupChanged = false;
    let userChanged  = false;
    let groupMeta    = null;     // capturado dentro del lock para audit log

    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);

            const idx = groups.findIndex(g => g?.id === groupId);
            if (idx === -1) { outcome = { conflict: 'group_not_found' }; return; }
            groupMeta = _extractGroupMeta(groups[idx]);
            const u = users.find(x => x?.id === userId);
            if (!u) { outcome = { conflict: 'user_not_found' }; return; }
            // Cross-school gate defensivo: prevenir DELETE accidental sobre
            // grupo de otra institución (admin tipea wrong groupId). Si el
            // user no pertenece a la misma institución del grupo, rechazar
            // con 422 — admin debe verificar groupId/userId antes de retry.
            // Nota: si la situación es data drift legítima (user en grupo
            // equivocado por error histórico), la limpieza pasa por
            // syncGroupMembership, NO por DELETE bypass.
            if (!_validateSameInstitution(u, groups[idx])) {
                outcome = { conflict: 'cross_school_assignment' };
                return;
            }

            groupChanged = removeUserIdFromGroup(groups[idx], userId);
            userChanged  = removeGroupIdFromUser(u, groupId);

            if (groupChanged) groups[idx] = normalizeGroup(groups[idx]);
            if (groupChanged) writeJSON(GROUPS_DB, groups);
            if (userChanged)  writeJSON(USERS_DB, users);
        });
    }, 'groupsLock');

    if (outcome?.conflict === 'group_not_found') return res.status(404).json({ error: GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND, message: 'Grupo no encontrado' });
    if (outcome?.conflict === 'user_not_found')  return res.status(404).json({ error: GROUP_MEMBERSHIP_ERR.USER_NOT_FOUND,  message: 'Usuario no encontrado' });
    if (outcome?.conflict === 'cross_school_assignment') {
        log(`DELETE /api/groups/${groupId}/members/${userId} BLOCKED cross-school`, 'WARN');
        // Audit: cross-school blocked es señal de seguridad/intent — se loggea
        // antes del response 422 para preservar trazabilidad de attempts.
        writeAuditLog({
            action:       'membership.cross_school_blocked',
            targetUserId: userId,
            actor:        adminActorOf(req),
            details:      { groupId, reason: 'cross_school_assignment', method: 'DELETE' },
            metadata: {
                ..._truncateUserIdsForAudit([userId]),
                fromGroupId:    groupId,
                toGroupId:      null,
                fromSchool:     groupMeta?.school || null,
                toSchool:       null,
                groupType:      groupMeta?.type || null,
                organizationId: groupMeta?.organizationId || null,
                result:         'blocked',
                assignedCount:  0,
                failedCount:    1,
                failedReasons:  { cross_school_assignment: 1 },
                // DELETE no extingue fallback. Campos uniformes para shape consistency.
                fallbackAffected:              false,
                fallbackExtinguishedAttempted: false,
                fallbackVisibleBefore:         null,
                fallbackOverrideUsed:          false,
            },
        });
        return res.status(422).json({
            error:   'cross_school_assignment',
            message: `Usuario ${userId} no pertenece a la misma institución del grupo ${groupId}. Verificá groupId/userId antes de retry.`,
        });
    }

    log(`DELETE /api/groups/${groupId}/members/${userId} removed=${groupChanged || userChanged}`, 'ACCESS');
    res.json({ groupId, userId, removed: groupChanged || userChanged });

    // Audit log — sólo si la operación produjo cambio (idempotent no-op no
    // genera entry, igual que log() ACCESS no agrega ruido en idempotentes).
    if (groupChanged || userChanged) {
        writeAuditLog({
            action:       'membership.remove',
            targetUserId: userId,
            actor:        adminActorOf(req),
            details:      { groupId, removed: true },
            metadata: {
                ..._truncateUserIdsForAudit([userId]),
                fromGroupId:                   groupId,
                toGroupId:                     null,
                fromSchool:                    groupMeta?.school || null,
                toSchool:                      null,
                groupType:                     groupMeta?.type || null,
                organizationId:                groupMeta?.organizationId || null,
                result:                        'success',
                assignedCount:                 0,
                failedCount:                   0,
                failedReasons:                 {},
                // DELETE no extingue fallback (sólo puede activarlo — resurrection).
                // Resurrection no se detecta en este commit (asimetría documentada
                // como future invariant en el comment del helper).
                fallbackAffected:              false,
                fallbackExtinguishedAttempted: false,
                fallbackVisibleBefore:         null,
                fallbackOverrideUsed:          false,
            },
        });
    }
});

// POST /api/groups/:toGroupId/members/move
// Mueve N usuarios desde fromGroupId a toGroupId en una sola transacción.
// Body: { userIds: string[], fromGroupId: string }.
//
// ── Por qué este endpoint en lugar de DELETE+POST cliente ───────────────────
// Hacer move como dos requests independientes (DELETE de fromGroup + POST a
// toGroup) introduce una ventana donde el user puede quedar huérfano si la
// segunda llamada falla, o duplicado si la primera no completa pero el cliente
// reintenta el batch entero. El move atómico cierra esa ventana operacional.
//
// ── Atomicidad whole-batch (rollback completo si CUALQUIER user falla) ──────
// A diferencia de POST /members (que comitea las asignaciones válidas y
// reporta failed[] aparte), move adopta semántica all-or-nothing:
//   PHASE 1: pre-validación de TODOS los users sin mutar in-memory.
//   PHASE 2: si failed.length > 0 → return 422 con moved=[], nada se escribe.
//   PHASE 3: si todas pasaron → mutar in-memory + writeJSON ambos archivos.
// Razón: un move parcialmente comiteado deja al admin con un panorama
// confuso ("estos 3 se movieron pero estos 2 no"). Mejor fallar entero,
// devolver razones, y dejar que el admin corrija el batch.
//
// ── Reúsa los helpers atómicos de utils/groupMembership.mjs ────────────────
//   - removeUserIdFromGroup / removeGroupIdFromUser   → quitar de fromGroup
//   - addUserIdToGroup       / addGroupIdToUser       → añadir a toGroup
//   - normalizeGroup                                   → re-sincroniza studentIds === memberIds
// Lock anidado idéntico a POST /members (groups outer, users inner) — orden
// consistente cross-endpoint elimina el riesgo de deadlock entre handlers.
//
// ── Idempotencia ────────────────────────────────────────────────────────────
// La SEGUNDA llamada con los mismos userIds devuelve 422 con todos en failed=
// 'not_in_source_group' (ya no son miembros explícitos de fromGroup tras la
// primera). Sin corrupción de datos, sin duplicados, sin huérfanos. Es la
// definición operacional de idempotencia para esta operación.
//
// ── Fallback colegio (legacy) ───────────────────────────────────────────────
// Un user que sólo es miembro de fromGroup vía fallback colegio (no aparece
// en studentIds/memberIds ni en su user.groupIds) NO es un "miembro
// explícito" — el endpoint lo rechaza con reason='not_in_source_group'. El
// admin debe primero asignarlo explícitamente con POST /members, y luego
// moverlo. Esto preserva la semántica del fallback (es lectura, no mutación).
app.post('/api/groups/:toGroupId/members/move', requireAdminAccess, async (req, res) => {
    const { toGroupId } = req.params;
    const body = req.body || {};

    // ── Input validation (sin lock — falla rápido) ──────────────────────────
    if (typeof body.fromGroupId !== 'string' || body.fromGroupId.length === 0) {
        return res.status(400).json({ error: 'fromGroupId debe ser string no vacío' });
    }
    if (!Array.isArray(body.userIds)) {
        return res.status(400).json({ error: 'userIds debe ser un array de strings' });
    }
    const { fromGroupId } = body;
    if (fromGroupId === toGroupId) {
        return res.status(400).json({ error: 'fromGroupId y toGroupId no pueden ser iguales' });
    }
    // Dedup + sanitización
    const userIds = [...new Set(body.userIds.filter(x => typeof x === 'string' && x.length > 0))];
    if (userIds.length === 0) {
        return res.status(400).json({ error: 'userIds vacío' });
    }
    if (userIds.length > 500) {
        return res.status(400).json({ error: 'max 500 userIds por request' });
    }

    const overrideFallbackExtinction = _readFallbackOverride(req);
    let outcome           = null;
    let fromGroupMeta     = null;   // capturado dentro del lock para audit log
    let toGroupMeta       = null;
    let fallbackRisk      = null;   // sobre toGroup (destino del move)
    const moved           = [];
    const failed          = [];

    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);

            // Lookup ambos grupos en el MISMO lock — sin race con admin paralelo.
            const fromIdx = groups.findIndex(g => g?.id === fromGroupId);
            const toIdx   = groups.findIndex(g => g?.id === toGroupId);
            if (fromIdx === -1) { outcome = { conflict: 'from_group_not_found' }; return; }
            if (toIdx === -1)   { outcome = { conflict: 'to_group_not_found' };   return; }

            const fromGroup = groups[fromIdx];
            const toGroup   = groups[toIdx];
            fromGroupMeta = _extractGroupMeta(fromGroup);
            toGroupMeta   = _extractGroupMeta(toGroup);

            const userById    = new Map(users.map(u => [u?.id, u]).filter(([id]) => id));
            const fromStudent = new Set(Array.isArray(fromGroup.studentIds) ? fromGroup.studentIds : []);
            const fromMember  = new Set(Array.isArray(fromGroup.memberIds)  ? fromGroup.memberIds  : []);

            // ── PHASE 1: pre-validación, sin mutar in-memory ─────────────────
            // Acumula TODOS los failures antes de decidir commit/rollback.
            const validUsers = [];
            for (const uid of userIds) {
                const u = userById.get(uid);
                if (!u) {
                    failed.push({ userId: uid, reason: GROUP_MEMBERSHIP_ERR.USER_NOT_FOUND });
                    continue;
                }
                // "Miembro explícito" = en al menos uno de los 3 canales del
                // grupo origen. Fallback colegio NO cuenta (ver doc arriba).
                const isExplicitMember = fromStudent.has(uid)
                    || fromMember.has(uid)
                    || (Array.isArray(u.groupIds) && u.groupIds.includes(fromGroupId));
                if (!isExplicitMember) {
                    failed.push({ userId: uid, reason: 'not_in_source_group' });
                    continue;
                }
                // Cross-school gate: el user debe pertenecer a la misma
                // institución que el grupo DESTINO. Bloquea move accidental
                // entre instituciones distintas. Whole-batch rollback se
                // dispara más abajo si CUALQUIER user falla esta validación.
                if (!_validateSameInstitution(u, toGroup)) {
                    failed.push({ userId: uid, reason: 'cross_school_assignment' });
                    continue;
                }
                validUsers.push(u);
            }

            if (failed.length > 0) {
                // Whole-batch rollback: no se mutó nada, sólo se llenó failed[].
                outcome = { conflict: 'whole_batch_rollback' };
                return;
            }

            // ── PHASE 1.5: fallback extinction guard sobre toGroup ────────────
            // Move a un grupo destino fallback-dependent extingue su fallback
            // exactamente como POST /members. Whole-batch rollback se mantiene:
            // si el guard bloquea, todos los validUsers se reportan como
            // failed con reason 'fallback_extinction_blocked' y nada se muta.
            fallbackRisk = _assessFallbackExtinctionRisk(toGroup, groups, users, {
                addingCount: validUsers.length,
            });
            if (fallbackRisk.atRisk && !overrideFallbackExtinction) {
                for (const u of validUsers) {
                    failed.push({ userId: u.id, reason: 'fallback_extinction_blocked' });
                }
                outcome = { conflict: 'fallback_extinction_blocked', risk: fallbackRisk };
                return;
            }

            // ── PHASE 2: mutación in-memory (todas las validaciones pasaron) ──
            let groupsTouched = false;
            let usersTouched  = false;

            for (const u of validUsers) {
                const uid = u.id;
                // Remove explícito de fromGroup en los 3 canales bidireccionales.
                const fromGroupChanged = removeUserIdFromGroup(fromGroup, uid);
                const userRemoveChange = removeGroupIdFromUser(u, fromGroupId);
                // Add explícito a toGroup en los 3 canales (idempotente).
                const toGroupChanged   = addUserIdToGroup(toGroup, uid);
                const userAddChange    = addGroupIdToUser(u, toGroupId);

                if (fromGroupChanged || toGroupChanged) groupsTouched = true;
                if (userRemoveChange || userAddChange)  usersTouched  = true;

                moved.push({
                    userId: uid,
                    // True si el user ya estaba en toGroup en ambos canales
                    // (group + user.groupIds) — informativo, no afecta éxito.
                    alreadyInDestination: !toGroupChanged && !userAddChange,
                });
            }

            // ── PHASE 3: re-normalize + commit ────────────────────────────────
            // normalizeGroup re-sincroniza studentIds === memberIds en ambos.
            groups[fromIdx] = normalizeGroup(fromGroup);
            groups[toIdx]   = normalizeGroup(toGroup);
            // Orden de escritura GROUPS_DB → USERS_DB (consistente con
            // POST /members + DELETE /members/:userId).
            if (groupsTouched) writeJSON(GROUPS_DB, groups);
            if (usersTouched)  writeJSON(USERS_DB, users);
        });
    }, 'groupsLock');

    if (outcome?.conflict === 'from_group_not_found') {
        return res.status(404).json({ error: GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND, message: `fromGroupId no encontrado: ${fromGroupId}` });
    }
    if (outcome?.conflict === 'to_group_not_found') {
        return res.status(404).json({ error: GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND, message: `toGroupId no encontrado: ${toGroupId}` });
    }
    if (outcome?.conflict === 'fallback_extinction_blocked') {
        log(`POST /api/groups/${toGroupId}/members/move BLOCKED fallback_extinction visible=${fallbackRisk?.fallbackVisibleBefore} requested=${userIds.length}`, 'WARN');
        writeAuditLog({
            action:       'membership.fallback_guard_blocked',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { fromGroupId, toGroupId, requested: userIds.length, reason: fallbackRisk?.reason || 'fallback_extinction', method: 'move' },
            metadata: {
                ..._truncateUserIdsForAudit(userIds),
                fromGroupId,
                toGroupId,
                fromSchool:                    fromGroupMeta?.school || null,
                toSchool:                      toGroupMeta?.school || null,
                groupType:                     toGroupMeta?.type || null,
                organizationId:                toGroupMeta?.organizationId || null,
                result:                        'blocked',
                assignedCount:                 0,
                failedCount:                   userIds.length,
                failedReasons:                 _tallyFailedReasons(failed),
                fallbackAffected:              true,
                fallbackExtinguishedAttempted: true,
                fallbackVisibleBefore:         fallbackRisk?.fallbackVisibleBefore ?? null,
                fallbackOverrideUsed:          false,
                // (sin fallbackStateTransition — blocked, no hubo transición real)
            },
        });
        return res.status(422).json({
            error:                  'fallback_extinction_guard',
            message:                'El move extinguiría el fallback colegio del grupo destino. Materializar todos los lectores juntos o usar override explícito.',
            visibleFallbackUsers:   fallbackRisk?.fallbackVisibleBefore ?? null,
            explicitMembers:        0,
            requestedExplicitAdds:  userIds.length,
            recommendation:         'materialize_fallback_first',
            overrideHeader:         'X-Allow-Fallback-Extinction: true',
            moved:                  [],
            failed,
            rolledBack:             true,
        });
    }

    if (outcome?.conflict === 'whole_batch_rollback') {
        // 422 Unprocessable Entity — request sintácticamente válida pero
        // semánticamente no atomicable. moved=[] siempre cuando hay rollback.
        log(`POST /api/groups/${toGroupId}/members/move ROLLBACK from=${fromGroupId} failed=${failed.length}`, 'WARN');
        // Audit: rollback es señal operacional crítica (whole-batch). El
        // metadata incluye el tally de razones para detectar patterns
        // (cross-school recurrente, intentos sobre fallback-only, etc.).
        writeAuditLog({
            action:       'membership.move.rollback',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { fromGroupId, toGroupId, requested: userIds.length, failed: failed.length },
            metadata: {
                ..._truncateUserIdsForAudit(userIds),
                fromGroupId,
                toGroupId,
                fromSchool:                    fromGroupMeta?.school || null,
                toSchool:                      toGroupMeta?.school || null,
                groupType:                     toGroupMeta?.type || null,
                organizationId:                toGroupMeta?.organizationId || null,
                result:                        'rollback',
                assignedCount:                 0,
                failedCount:                   failed.length,
                failedReasons:                 _tallyFailedReasons(failed),
                fallbackAffected:              !!fallbackRisk?.fallbackDependent,
                fallbackExtinguishedAttempted: false,
                fallbackVisibleBefore:         fallbackRisk?.fallbackVisibleBefore ?? null,
                fallbackOverrideUsed:          false,
                // (sin fallbackStateTransition — rollback, no hubo transición real)
            },
        });
        return res.status(422).json({ moved: [], failed, rolledBack: true });
    }

    log(`POST /api/groups/${toGroupId}/members/move from=${fromGroupId} moved=${moved.length} failed=${failed.length}`, 'ACCESS');
    res.json({ moved, failed });

    const fallbackOverrideApplied = !!(fallbackRisk?.atRisk && overrideFallbackExtinction && moved.length > 0);
    if (fallbackOverrideApplied) {
        writeAuditLog({
            action:       'membership.fallback_extinction_allowed',
            targetUserId: null,
            actor:        adminActorOf(req),
            details:      { fromGroupId, toGroupId, reason: fallbackRisk.reason, visibleBefore: fallbackRisk.fallbackVisibleBefore, method: 'move' },
            metadata: {
                ..._truncateUserIdsForAudit(userIds),
                fromGroupId,
                toGroupId,
                fromSchool:                    fromGroupMeta?.school || null,
                toSchool:                      toGroupMeta?.school || null,
                groupType:                     toGroupMeta?.type || null,
                organizationId:                toGroupMeta?.organizationId || null,
                result:                        'success',
                assignedCount:                 moved.length,
                failedCount:                   0,
                failedReasons:                 {},
                fallbackAffected:              true,
                fallbackExtinguishedAttempted: true,
                fallbackVisibleBefore:         fallbackRisk.fallbackVisibleBefore,
                fallbackOverrideUsed:          true,
                fallbackStateTransition:       _createFallbackTransition('implicit', 'explicit'),
            },
        });
    }

    // Audit log — sólo si efectivamente se movió ≥1 user (idempotent no-op
    // donde todos eran alreadyInDestination genera entry porque sigue siendo
    // un acto admin con intent registrable).
    writeAuditLog({
        action:       'membership.move',
        targetUserId: null,
        actor:        adminActorOf(req),
        details:      { fromGroupId, toGroupId, moved: moved.length },
        metadata: {
            ..._truncateUserIdsForAudit(userIds),
            fromGroupId,
            toGroupId,
            fromSchool:                    fromGroupMeta?.school || null,
            toSchool:                      toGroupMeta?.school || null,
            groupType:                     toGroupMeta?.type || null,
            organizationId:                toGroupMeta?.organizationId || null,
            result:                        'success',
            assignedCount:                 moved.length,
            failedCount:                   0,
            failedReasons:                 {},
            fallbackAffected:              !!fallbackRisk?.fallbackDependent,
            fallbackExtinguishedAttempted: fallbackOverrideApplied,
            fallbackVisibleBefore:         fallbackRisk?.fallbackVisibleBefore ?? null,
            fallbackOverrideUsed:          fallbackOverrideApplied,
            ...(fallbackOverrideApplied
                ? { fallbackStateTransition: _createFallbackTransition('implicit', 'explicit') }
                : {}),
        },
    });
});

// POST /api/groups/:groupId/members/materialize-fallback
// ============================================================================
// Vía oficial, explícita, auditable y atómica para convertir el fallback colegio
// legacy implícito → memberships explícitas persistentes. Primera transición
// formal del modo legacy implícito → modelo explícito gobernado.
//
// NO es bulk-add. Es transition system: opera SÓLO sobre grupos fallback-
// dependent (studentIds + memberIds vacíos, school única, ≥1 lector con colegio
// matching). El conjunto materializable se computa por set difference formal:
//   materializable = applyLegacyColegioFallback(g).matched ∖ getExplicitGroupMembers(g)
//
// Aula Viva visibility queda PRESERVADA: los N lectores que aparecían vía
// fallback siguen siendo los MISMOS N visibles vía explicit channels. Conjunto
// idéntico, source diferente. Cero blast radius observable para el usuario.
//
// ── State machine (clasificador _detectGroupMaterializationState) ──────────
//   S1 fallback_dependent   → ejecuta materialization
//   S2 fully_explicit       → 200 noOp (sin audit)
//   S3 empty_inert          → 200 noOp (sin audit)
//   S4 mixed_legacy_state   → 422 (sin audit, requiere resolución manual)
//   404 si grupo no existe
//
// ── Optimistic concurrency ─────────────────────────────────────────────────
// expectedCount opcional. Si provisto y difiere del materializable real,
// 409 expected_count_mismatch — preview stale, no muta.
//
// ── DryRun ──────────────────────────────────────────────────────────────────
// Mismo lock path + mismo snapshot + misma resolución. Devuelve auditPreview
// con auditReferenceId:null + auditReferenceGeneratedOnExecute:true (contract
// explícito — no fake ULIDs).
//
// ── Hard runtime invariant ─────────────────────────────────────────────────
// PHASE 7.5 verifica: explicitMembersAfter === explicitMembersBefore + attempted.
// Si rompe → 409 materialization_invariant_breach (NO 500) + audit dedicado
// membership.fallback_materialization_invariant_breach. State NO se persiste.
//
// ── Lock & persistencia ────────────────────────────────────────────────────
// Lock ordering groups → users (idéntico cross-endpoint). Persistencia
// INVERTIDA vs assign/move: USERS_DB primero, GROUPS_DB después. Si GROUPS
// falla, group sigue fallback-dependent → Aula Viva mantiene visibility vía
// fallback (graceful degradation). Razón completa en comment in-body.
//
// ── Bypass legítimo del extinction guard ───────────────────────────────────
// _assessFallbackExtinctionRisk NO se invoca como gate. fallbackVisibleBefore
// se captura sólo informacionalmente (audit metadata). El guard existe para
// PARCIAL explicitification; materialization es FULL explicitification (mismo
// conjunto, source diferente) — blast radius zero, bypass documentado.
//
// ── Idempotencia conceptual ────────────────────────────────────────────────
// Primera ejecución: materializa N, transition implicit → explicit.
// Segunda ejecución inmediata: classifier devuelve fully_explicit → noOp.
// Cero duplicados, cero drift, cero double memberships.
//
// ── Audit ───────────────────────────────────────────────────────────────────
// Action: membership.fallback_materialized (success)
//         membership.fallback_materialization_invariant_breach (breach)
// Metadata: shape uniforme Commit 5.5 + campos Commit 6:
//   preMutationState, preMutationReasonCode,
//   explicitMembersBefore, explicitMembersAfter,
//   materializationAttempted (intent), materializationObservedDelta (observed),
//   materializationDelta (=== attempted, semantic intent),
//   invariantSatisfied.
//
// Auth: requireAdminAccess (operación con alcance institucional irreversible).
// ============================================================================
app.post('/api/groups/:groupId/members/materialize-fallback', requireAdminAccess, async (req, res) => {
    const { groupId } = req.params;
    const body = req.body || {};

    // ── PHASE 0 — Input validation (sin lock) ──────────────────────────────
    const dryRun = body.dryRun === true;
    let expectedCount = null;
    if (body.expectedCount !== undefined) {
        if (typeof body.expectedCount !== 'number'
            || !Number.isInteger(body.expectedCount)
            || body.expectedCount < 0) {
            return res.status(400).json({ error: 'expectedCount debe ser un entero ≥ 0' });
        }
        expectedCount = body.expectedCount;
    }

    let outcome                = null;
    let groupMeta              = null;
    let classification         = null;
    let materializableUserIds  = [];
    let explicitMembersBefore  = 0;
    let explicitMembersAfter   = 0;
    let fallbackVisibleBefore  = 0;

    await withFileLock(GROUPS_DB, async () => {
        _jsonCache.delete(GROUPS_DB);
        await withUsersLock(USERS_DB, () => {
            _jsonCache.delete(USERS_DB);
            const groups = readCanonicalStoreForMutation(GROUPS_DB);
            const users  = readCanonicalStoreForMutation(USERS_DB);
            const userById = new Map(users.map(u => [u?.id, u]).filter(([id]) => id));

            // ── PHASE 2 — Group resolution ─────────────────────────────────
            const idx = groups.findIndex(g => g?.id === groupId);
            if (idx === -1) { outcome = { conflict: 'group_not_found' }; return; }
            const group = groups[idx];
            groupMeta = _extractGroupMeta(group);

            // fallbackEligibleCount — total de lectores con colegio matching
            // (independiente de si fallback es la visibility path actual).
            // _countFallbackVisibleLectors está mal nombrado por Commit 5: cuenta
            // eligibles, NO sólo visibles. Lo dejamos sin renombrar por backward
            // compat con audit fields existentes. El endpoint distingue:
            //   - fallbackEligibleCount: total histórico de matching colegio
            //   - fallbackVisibleNow:    cuenta SÓLO si fallback es active path
            //
            // Materialization bypassa el extinction guard por construcción (full
            // explicitification, no parcial) — fallbackEligibleCount se captura
            // informacionalmente para audit + response shapes.
            fallbackVisibleBefore = _countFallbackVisibleLectors(group, users);

            // ── PHASE 3 — State classification ─────────────────────────────
            classification = _detectGroupMaterializationState(group, users, groups, userById);

            if (classification.state === 'mixed_legacy_state') {
                outcome = { conflict: 'mixed_legacy_state' };
                return;
            }
            if (classification.state === 'fully_explicit') {
                outcome = { noOp: true, sub: 'fully_explicit' };
                return;
            }
            if (classification.state === 'empty_inert') {
                outcome = { noOp: true, sub: 'empty_inert' };
                return;
            }
            // classification.state === 'fallback_dependent' → proceed

            // ── PHASE 4 — Materializable resolution (single source of truth) ─
            // _resolveMaterializableUsers es el ÚNICO authority. El classifier
            // ya lo invocó internamente — esta segunda invocación es defensive
            // (mismo snapshot por el lock, garantizamos consistencia).
            materializableUserIds = _resolveMaterializableUsers(group, users, groups);

            if (materializableUserIds.length === 0) {
                // CLASSIFIER EXECUTION DIVERGENCE — invariant violation conceptual.
                // El classifier indicó 'fallback_dependent' (que implica eligibles>0
                // por construcción), pero el resolver devuelve 0. Esto NO es un noOp
                // legítimo: significa que helpers (applyLegacyColegioFallback,
                // getExplicitGroupMembers, userIsLectorLike) divergieron entre la
                // ruta del classifier y la ruta del resolver.
                //
                // Bajo el SoT del resolver post-Commit 6 esto es literalmente
                // unreachable (mismo helper, mismo snapshot). Defendemos por:
                //   - refactor futuro que rompa el contract
                //   - corruption de datos in-memory
                //   - bug en applyLegacyColegioFallback bajo conditions edge
                outcome = {
                    conflict: 'classifier_execution_divergence',
                    classifierState: classification.state,
                    classifierEligibles: classification.fallbackEligibleNotExplicit,
                    resolverCount: 0,
                };
                return;
            }

            // ── PHASE 5 — expectedCount gate ───────────────────────────────
            if (expectedCount !== null && expectedCount !== materializableUserIds.length) {
                outcome = {
                    conflict:    'expected_count_mismatch',
                    expectedCount,
                    actualCount: materializableUserIds.length,
                };
                return;
            }

            // ── PHASE 6 — DryRun branch ────────────────────────────────────
            if (dryRun) {
                outcome = { dryRun: true };
                return;
            }

            // ── PHASE 7 — Execute mutation ─────────────────────────────────
            // Pre-mutation explicit count: por construcción del state machine,
            // en 'fallback_dependent' === 0 (classifier no llega aquí de otra
            // forma). Lectura defensive para evitar dependencia implícita
            // del scope previo del resolver.
            explicitMembersBefore = getExplicitGroupMembers(group, users).size;
            for (const uid of materializableUserIds) {
                addUserIdToGroup(group, uid);
                const u = userById.get(uid);
                if (u) addGroupIdToUser(u, groupId);
            }
            groups[idx] = normalizeGroup(group);
            // normalizeGroup — contract estrecho para materialization:
            //
            // DEPENDENCIA ÚNICA Y EXCLUSIVA:
            //   re-confirma studentIds === memberIds (invariante crítica que
            //   alimenta el invariant gate de PHASE 7.5).
            //
            // LEGACY TOLERATED SIDE EFFECTS (NO requeridos por materialization,
            // tolerados por convención con assign/move pre-existentes):
            //   - type default ('course' si missing/invalid)
            //   - mediatorIds ↔ teacherId sync bidireccional
            //   - organizationId lookup desde SCHOOLS_DB (sin lock — read-only)
            //   - gradeLevel/section derivation desde grade string legacy
            //
            // Estos son helper-legacy parcialmente peligrosos pero tolerados.
            // NO interpretar como "normalización segura universal". Cualquier
            // cambio futuro a normalizeGroup DEBE verificarse específicamente
            // contra materialization (no asumir blast radius cero).
            //
            // Migration target: extraer la garantía pura studentIds === memberIds
            // a un helper dedicado (_reconcileGroupMemberInvariant) e invocarlo
            // aquí en lugar de normalizeGroup. Deuda explícita para sprint
            // posterior — no se aborda en Commit 6 para minimizar blast radius.

            // ── PHASE 7.5 — HARD INVARIANT GATE ────────────────────────────
            explicitMembersAfter = getExplicitGroupMembers(groups[idx], users).size;
            const expected = explicitMembersBefore + materializableUserIds.length;
            if (explicitMembersAfter !== expected) {
                outcome = {
                    conflict:              'invariant_breach',
                    explicitMembersBefore,
                    explicitMembersAfter,
                    expected,
                    attempted:             materializableUserIds.length,
                };
                return;  // exit sin writeJSON — in-memory NO se persiste
            }

            // ── PHASE 7.7 — Persist (USERS first, GROUPS last) ─────────────
            //
            // ⚠️ ATOMICITY DISCLOSURE — Commit 6 NO provee atomicidad cross-file.
            // ─────────────────────────────────────────────────────────────────
            // Existe ventana lógica observable entre los dos writeJSON:
            //   USERS_DB persisted ✓
            //   GROUPS_DB write fails (disk full / process kill / I/O error)
            // → estado bidireccional inconsistente.
            //
            // writeJSON usa tmp+rename (atómico OS-level POR ARCHIVO), pero la
            // operación cross-archivo es secuencial. No hay 2PC, no hay WAL
            // cross-file, no hay rollback automático.
            //
            // Mitigaciones aplicadas (NO reemplazan atomicidad real):
            //   - Orden USERS → GROUPS minimiza blast radius observable
            //     (graceful degradation — ver explicación abajo)
            //   - lock anidado garantiza serialización vs otros endpoints
            //   - syncGroupMembership puede reconstruir desde la dirección
            //     que sobreviva al fallo
            //
            // Migration target FUTURO: persistence layer transaccional
            // (SQLite WAL, PostgreSQL, o equivalente). Deuda explícita
            // documentada — no se resuelve en Commit 6.
            //
            // ── ORDEN INVERTIDO vs assign/move (decisión Commit 6) ──────────
            //
            // Si USERS write OK + GROUPS write fails:
            //   - user.groupIds tiene ref → reconciliable trivialmente
            //   - group sigue fallback-dependent → Aula Viva mantiene
            //     visibility VIA FALLBACK durante ventana inconsistente
            //   - syncGroupMembership reconstruye desde user.groupIds
            //
            // Si invirtiéramos (GROUPS first), group "miente" sobre membresía
            // persistida — Aula Viva visibility cambia a explicit channel sin
            // espejo bidireccional. Degradación hard, no graceful.
            //
            // Esta es la PRIMERA mutación bulk del sistema (potencialmente
            // 235+ user records). Para mutaciones 1-N (assign/move) la
            // convención local sigue siendo GROUPS → USERS — no se propaga.
            writeJSON(USERS_DB, users);
            writeJSON(GROUPS_DB, groups);

            outcome = { success: true };
        });
    }, 'groupsLock');

    // ── PHASE 8 — Response dispatch ────────────────────────────────────────

    if (outcome?.conflict === 'group_not_found') {
        return res.status(404).json({
            error:   GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND,
            message: 'Grupo no encontrado',
        });
    }

    if (outcome?.conflict === 'mixed_legacy_state') {
        log(`POST /api/groups/${groupId}/members/materialize-fallback BLOCKED mixed_legacy_state severity=${classification.mixedSeverity} reason=${classification.reasonCode}`, 'WARN');
        // En mixed_legacy_state, fallback NO es active path (explicit > 0 lo
        // disqualifica), así que fallbackVisibleUsers === 0. Pero los eligibles
        // existen históricamente — fallbackEligibleUsers === fallbackVisibleBefore.
        return res.status(422).json({
            error:                       'mixed_legacy_state',
            mixedSeverity:               classification.mixedSeverity,
            reasonCode:                  classification.reasonCode,
            message:                     classification.mixedSeverity === 'corrupted'
                ? 'El grupo contiene miembros explícitos de instituciones distintas + fallback eligible lectores. Estado corrupto — requiere intervención manual antes de materializar.'
                : 'El grupo coexiste con fallback eligible lectores. Los miembros explícitos son del mismo colegio — el estado es reconciliable, pero requiere decisión operacional explícita.',
            groupId,
            state:                       'mixed_legacy_state',
            explicitMembers:             classification.explicitCount,
            fallbackEligibleNotExplicit: classification.fallbackEligibleNotExplicit,
            fallbackVisibleUsers:        0,
            fallbackEligibleUsers:       fallbackVisibleBefore,
            crossSchoolExplicitCount:    classification.crossSchoolExplicitCount,
            recommendation:              'manual_resolution_required',
        });
    }

    if (outcome?.conflict === 'classifier_execution_divergence') {
        log(`POST /api/groups/${groupId}/members/materialize-fallback CLASSIFIER_DIVERGENCE classifierState=${outcome.classifierState} classifierEligibles=${outcome.classifierEligibles} resolverCount=${outcome.resolverCount}`, 'ERROR');
        // Audit dedicado del divergence — forensic P0. Indica drift entre
        // helpers usados por classifier vs resolver. State NO se persistió.
        writeAuditLog({
            action:       'membership.fallback_materialization_classifier_divergence',
            targetUserId: null,
            actor:        adminActorOf(req),
            details: {
                groupId,
                classifierState:     outcome.classifierState,
                classifierEligibles: outcome.classifierEligibles,
                resolverCount:       outcome.resolverCount,
            },
            metadata: {
                ..._truncateUserIdsForAudit([]),
                preMutationState:               outcome.classifierState,
                preMutationReasonCode:          'classifier_execution_divergence',
                fromGroupId:                    null,
                toGroupId:                      groupId,
                fromSchool:                     null,
                toSchool:                       groupMeta?.school || null,
                groupType:                      groupMeta?.type || null,
                organizationId:                 groupMeta?.organizationId || null,
                result:                         'classifier_execution_divergence',
                assignedCount:                  0,
                failedCount:                    0,
                failedReasons:                  { classifier_execution_divergence: 1 },
                fallbackAffected:               true,
                fallbackExtinguishedAttempted:  false,
                fallbackExtinguished:           false,
                fallbackVisibleBefore,
                fallbackEligibleBefore:         fallbackVisibleBefore,
                fallbackOverrideUsed:           false,
                explicitMembersBefore:          classification?.explicitCount ?? 0,
                explicitMembersAfter:           classification?.explicitCount ?? 0,
                materializationAttempted:       0,
                materializationObservedDelta:   0,
                materializationDelta:           0,
                invariantSatisfied:             false,
                classifierExecutionDivergence:  true,
            },
        });
        return res.status(409).json({
            error:               'classifier_execution_divergence',
            message:             'Inconsistencia interna: el classifier indicó que el grupo era materializable, pero el resolver no encontró users. Esto NO es estado válido — reportar a plataforma. State NO persistido.',
            classifierState:     outcome.classifierState,
            classifierEligibles: outcome.classifierEligibles,
            resolverCount:       outcome.resolverCount,
        });
    }

    if (outcome?.conflict === 'expected_count_mismatch') {
        log(`POST /api/groups/${groupId}/members/materialize-fallback 409 expected=${outcome.expectedCount} actual=${outcome.actualCount}`, 'WARN');
        return res.status(409).json({
            error:             'expected_count_mismatch',
            message:           'El conteo materializable real difiere del expectedCount provisto. Preview stale — re-ejecutar dryRun.',
            expectedCount:     outcome.expectedCount,
            actualCount:       outcome.actualCount,
            currentState:      classification.state,
            currentReasonCode: classification.reasonCode,
            recommendation:    'rerun_dryrun_and_confirm_preview',
        });
    }

    if (outcome?.conflict === 'invariant_breach') {
        log(`POST /api/groups/${groupId}/members/materialize-fallback INVARIANT_BREACH expected=${outcome.expected} actual=${outcome.explicitMembersAfter} attempted=${outcome.attempted}`, 'ERROR');
        // Audit dedicado del breach — forensic P0. NO emite fallbackStateTransition
        // (la transición fue abortada, no persistió). Captura attempted vs observed
        // para diagnosis posterior.
        writeAuditLog({
            action:       'membership.fallback_materialization_invariant_breach',
            targetUserId: null,
            actor:        adminActorOf(req),
            details: {
                groupId,
                explicitMembersBefore: outcome.explicitMembersBefore,
                explicitMembersAfter:  outcome.explicitMembersAfter,
                expected:              outcome.expected,
                attempted:             outcome.attempted,
                delta:                 outcome.explicitMembersAfter - outcome.explicitMembersBefore,
            },
            metadata: {
                ..._truncateUserIdsForAudit(materializableUserIds),
                preMutationState:               'fallback_dependent',
                preMutationReasonCode:          'single_school_implicit',
                fromGroupId:                    null,
                toGroupId:                      groupId,
                fromSchool:                     null,
                toSchool:                       groupMeta?.school || null,
                groupType:                      groupMeta?.type || null,
                organizationId:                 groupMeta?.organizationId || null,
                result:                         'invariant_breach',
                assignedCount:                  0,
                failedCount:                    outcome.attempted,
                failedReasons:                  { invariant_breach: outcome.attempted },
                fallbackAffected:               true,
                fallbackExtinguishedAttempted:  true,
                fallbackExtinguished:           false,                              // REAL outcome
                fallbackVisibleBefore,
                fallbackEligibleBefore:         fallbackVisibleBefore,              // semantic clarity
                fallbackOverrideUsed:           false,
                // sin fallbackStateTransition — abortada, no persistió
                explicitMembersBefore:          outcome.explicitMembersBefore,
                explicitMembersAfter:           outcome.explicitMembersAfter,
                materializationAttempted:       outcome.attempted,
                materializationObservedDelta:   outcome.explicitMembersAfter - outcome.explicitMembersBefore,
                materializationDelta:           outcome.attempted,                  // semantic intent
                invariantSatisfied:             false,
                invariantBreach:                true,
            },
        });
        return res.status(409).json({
            error:     'materialization_invariant_breach',
            invariant: 'explicit_after_equals_before_plus_attempted',
            message:   'La transición de membresía fue abortada antes de persistir: el estado post-mutation no satisface la invariante de integridad. Sin corrupción de datos. Re-ejecutar implica diagnosticar drift en helpers (addUserIdToGroup / addGroupIdToUser / normalizeGroup) o mutación concurrente.',
            expected:  outcome.expected,
            actual:    outcome.explicitMembersAfter,
            attempted: outcome.attempted,
        });
    }

    if (outcome?.noOp === true) {
        log(`POST /api/groups/${groupId}/members/materialize-fallback NOOP sub=${outcome.sub} state=${classification.state} reason=${classification.reasonCode}`, 'ACCESS');
        // Semantic distinction Commit 6 obs.1:
        //   fallbackVisibleUsers  = currently visible VIA fallback path
        //                           (0 cuando state !== 'fallback_dependent')
        //   fallbackEligibleUsers = total lectores con colegio matching
        //                           (histórico, independiente del path activo)
        const fallbackVisibleUsersNow = classification.state === 'fallback_dependent'
            ? fallbackVisibleBefore
            : 0;
        return res.json({
            groupId,
            noOp:                   true,
            state:                  classification.state,
            reasonCode:             classification.reasonCode,
            explicitMembersBefore:  classification.explicitCount,
            fallbackVisibleUsers:   fallbackVisibleUsersNow,
            fallbackEligibleUsers:  fallbackVisibleBefore,
            materialized:           { count: 0, sampleUserIds: [], truncated: false },
        });
    }

    if (outcome?.dryRun === true) {
        const sample = _truncateUserIdsForAudit(materializableUserIds);
        log(`POST /api/groups/${groupId}/members/materialize-fallback DRYRUN count=${materializableUserIds.length}`, 'ACCESS');
        // dryRun siempre opera sobre state='fallback_dependent' por construcción
        // (las demás ramas no llegan a este branch). fallbackVisibleUsers ===
        // fallbackEligibleUsers en este path porque fallback ES el active path
        // pre-mutation.
        return res.json({
            groupId,
            dryRun:                          true,
            noOp:                            false,
            state:                           classification.state,
            reasonCode:                      classification.reasonCode,
            fallbackVisibleUsers:            fallbackVisibleBefore,
            fallbackEligibleUsers:           fallbackVisibleBefore,
            explicitMembersBefore:           classification.explicitCount,
            explicitMembersAfterIfExecuted:  classification.explicitCount + materializableUserIds.length,
            materializable: {
                count:         materializableUserIds.length,
                sampleUserIds: sample.targetUserIdsSample,
                truncated:     sample.targetUserIdsTruncated,
            },
            groupMeta: {
                school:         groupMeta?.school || null,
                type:           groupMeta?.type || null,
                organizationId: groupMeta?.organizationId || null,
            },
            auditPreview: {
                action:                            'membership.fallback_materialized',
                fallbackStateTransition:           _createFallbackTransition('implicit', 'explicit'),
                materializationAttempted:          materializableUserIds.length,
                materializationDelta:              materializableUserIds.length,  // === attempted
                explicitMembersBefore:             classification.explicitCount,
                explicitMembersAfter:              classification.explicitCount + materializableUserIds.length,
                auditReferenceId:                  null,
                auditReferenceGeneratedOnExecute:  true,
            },
        });
    }

    // outcome.success === true
    const sample = _truncateUserIdsForAudit(materializableUserIds);
    log(`POST /api/groups/${groupId}/members/materialize-fallback SUCCESS materialized=${materializableUserIds.length} before=${explicitMembersBefore} after=${explicitMembersAfter}`, 'ACCESS');
    // Pre-mutation state era 'fallback_dependent', donde fallback ERA active path.
    // Post-mutation, fallback ya no es active path (group ahora explicit).
    // fallbackVisibleUsers refleja el pre-mutation visibility (cuántos eran
    // visibles VIA fallback antes del cambio).
    res.json({
        groupId,
        dryRun:                false,
        noOp:                  false,
        state:                 'fallback_dependent',
        reasonCode:            'single_school_implicit',
        fallbackVisibleUsers:  fallbackVisibleBefore,
        fallbackEligibleUsers: fallbackVisibleBefore,
        explicitMembersBefore,
        explicitMembersAfter,
        materialized: {
            count:         materializableUserIds.length,
            sampleUserIds: sample.targetUserIdsSample,
            truncated:     sample.targetUserIdsTruncated,
        },
        fallbackStateTransition: _createFallbackTransition('implicit', 'explicit'),
    });

    // ── PHASE 9 — Audit (post-response, fire-and-forget) ───────────────────
    //
    // fallbackExtinguished (Commit 6 obs.6):
    //   - true: state realmente transitó implicit → explicit (success path)
    //   - false: intento fallado (invariant_breach, classifier_divergence)
    // Distinto de fallbackExtinguishedAttempted (intent), captura REAL outcome.
    writeAuditLog({
        action:       'membership.fallback_materialized',
        targetUserId: materializableUserIds.length === 1 ? materializableUserIds[0] : null,
        actor:        adminActorOf(req),
        details: {
            groupId,
            materializedCount:     materializableUserIds.length,
            explicitMembersBefore,
            explicitMembersAfter,
        },
        metadata: {
            ..._truncateUserIdsForAudit(materializableUserIds),
            preMutationState:               'fallback_dependent',
            preMutationReasonCode:          'single_school_implicit',
            fromGroupId:                    null,
            toGroupId:                      groupId,
            fromSchool:                     null,
            toSchool:                       groupMeta?.school || null,
            groupType:                      groupMeta?.type || null,
            organizationId:                 groupMeta?.organizationId || null,
            result:                         'success',
            assignedCount:                  materializableUserIds.length,
            failedCount:                    0,
            failedReasons:                  {},
            fallbackAffected:               true,
            fallbackExtinguishedAttempted:  true,
            fallbackExtinguished:           true,                              // REAL outcome
            fallbackVisibleBefore,
            fallbackEligibleBefore:         fallbackVisibleBefore,             // semantic clarity
            fallbackOverrideUsed:           false,
            fallbackStateTransition:        _createFallbackTransition('implicit', 'explicit'),
            explicitMembersBefore,
            explicitMembersAfter,
            materializationAttempted:       materializableUserIds.length,
            materializationObservedDelta:   explicitMembersAfter - explicitMembersBefore,
            materializationDelta:           materializableUserIds.length,      // semantic intent
            invariantSatisfied:             true,
        },
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Sprint 022 Fase A — endpoint de integridad de membresías.
//
// GET /api/admin/membership/validate
//
// Termómetro READ-ONLY del estado bidireccional user.groupIds ↔
// group.studentIds/memberIds. Invoca el validador puro
// `validateMembershipIntegrity` ya disponible en utils/groupMembership.mjs y
// devuelve la lista de issues + counts agregados.
//
// Diseñado para tres usos:
//   1. Pre-deploy: ejecutar contra el data/ del VPS antes de pm2 restart.
//      Si issues.length > 0, NO desplegar — limpiar primero.
//   2. Post-deploy: confirmar que el restart no introdujo regresión.
//   3. Auditoría continua: panel admin puede polletear este endpoint para
//      detectar drift cross-actor en producción.
//
// NO MUTA NADA. Es lectura pura. El response incluye `ok: true` cuando no
// hay issues — facilita parsear con jq / scripts de CI.
//
// Auth: requireAdminAccess — coherente con los demás endpoints administrativos
// del sprint. Lectores normales NO necesitan ver este detalle interno.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/admin/membership/validate', requireAdminAccess, requireAdminRead, (req, res) => {
    const actor = req.headers['x-user-id'] || 'unknown';
    log(`[MEMBERSHIP_VALIDATE_START] actor=${actor}`, 'INFO');
    try {
        const users  = readJSON(USERS_DB)  || [];
        const groups = readJSON(GROUPS_DB) || [];
        const result = validateMembershipIntegrity(users, groups);
        const ok = result.issues.length === 0;
        log(`[MEMBERSHIP_VALIDATE_RESULT] actor=${actor} ok=${ok} totalIssues=${result.issues.length} counts=${JSON.stringify(result.counts)}`, ok ? 'ACCESS' : 'WARN');
        res.json({
            ok,
            issues: result.issues,
            counts: result.counts,
        });
    } catch (e) {
        log(`[MEMBERSHIP_VALIDATE_ERROR] actor=${actor} error=${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Internal Server Error', message: 'No se pudo ejecutar la validación de integridad.' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// parseTsRobust — defensive timestamp parser para audit ordering.
//
// Sprint MGL M2.1a — antes el endpoint MGL comparaba timestamps via
// string compare (`a > b`). Eso funciona para ISO 8601 canónico, pero
// rompe ante formatos legacy / milisegundos inconsistentes / malformed.
// Devolvemos -Infinity para malformed → se descartan en max selection.
// ─────────────────────────────────────────────────────────────────────────────
function parseTsRobust(value) {
    if (typeof value !== 'string' || value.length === 0) return -Infinity;
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : -Infinity;
}

// ─────────────────────────────────────────────────────────────────────────────
// Sprint MGL Fase 1 / M2 — Membership Governance Snapshot
//
// GET /api/membership-governance/groups
//
// Snapshot operacional read-only del estado de memberships de Chibalete+.
// NO muta nada. NO repara nada. NO materializa nada. Solo observa y clasifica.
//
// Auth: requireAdminAccess (operación con alcance institucional).
//
// Query params:
//   ?school=<name>           — filtra al subset de esa escuela (normalizado)
//   ?state=<csv>             — filtra por state(s); CSV con valores oficiales
//   ?includeAudit=true       — hidrata lastAuditEvent por grupo (LAZY: si no
//                              es 'true' literal, NO se lee USER_AUDIT_DB)
//
// Response shape (M2):
//   {
//     snapshotVersion: 1,
//     generatedAt: ISO 8601,
//     totalGroups: number,                       — pre-filter (universo total)
//     counts: { fully_explicit, fallback_dependent, mixed_legacy_state, empty_inert },
//     groups: [{
//       id, name, type, school, organizationId,
//       state, reasonCode, mixedSeverity, isSingleSchool,
//       operationalRisk, governanceStatus,
//       explicitMembers, fallbackVisibleUsers, fallbackEligibleUsers,
//       fallbackEligibleNotExplicit, crossSchoolExplicitCount, totalVisibleUsers,
//       explicitCoverage,                        — float preciso, NO redondeado
//       fallbackExtinguished,
//       materializationReadiness: { ready, blocked, blockedReason },
//       transitionCapabilities: { canMaterialize, canRepairAutomatically, requiresManualResolution },
//       diagnosisSummary: { healthStatus, inconsistenciesCount, warningsCount },
//       lastAuditEvent: null | { ts, action, actor, auditReferenceId },
//     }]
//   }
//
// Sort: corrupted → recoverable → fallback_dependent → fully_explicit → empty_inert,
// alfabético dentro de cada bucket.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/membership-governance/groups', requireAdminAccess, requireAdminRead, (req, res) => {
    const actor = req.headers['x-user-id'] || 'unknown';
    log(`[MGL_SNAPSHOT_REQUEST] actor=${actor} school=${req.query.school || ''} state=${req.query.state || ''} includeAudit=${req.query.includeAudit || ''}`, 'INFO');

    try {
        const users  = readJSON(USERS_DB)  || [];
        const groups = readJSON(GROUPS_DB) || [];

        // Indexes precomputados — userById se reusa por TODOS los classifier calls.
        const indexes = buildGovernanceIndexes(users, groups);

        // ── PARSE FILTERS ──────────────────────────────────────────────────────
        const schoolFilter = typeof req.query.school === 'string'
            ? normalizeSchoolKey(req.query.school)
            : null;
        const stateFilterRaw = typeof req.query.state === 'string' ? req.query.state.trim() : '';
        const stateFilter = stateFilterRaw.length > 0
            ? new Set(stateFilterRaw.split(',').map(s => s.trim()).filter(Boolean))
            : null;
        const includeAudit = req.query.includeAudit === 'true';   // LAZY: estricto

        // ── LAZY AUDIT HYDRATION ───────────────────────────────────────────────
        // Solo leer USER_AUDIT_DB si includeAudit === true literal.
        // Index audit por groupId con timestamp más reciente.
        //
        // Sprint MGL M2.1a — comparación de timestamps via Date.parse(),
        // NO string compare. Razones:
        //   - ISO 8601 lexicográfico funciona en el camino feliz, pero rompe
        //     ante: milisegundos faltantes ('Z' vs '.000Z'), timezones legacy
        //     ('+00:00' vs 'Z'), formatos pre-ISO en logs antiguos, o
        //     malformed timestamps (string vacío, garbage).
        //   - Date.parse devuelve NaN para malformed → tratamos como -Infinity
        //     y se descartan en el max selection; nunca corruptan ordering.
        //   - El parsed timestamp se cachea junto con el entry para evitar
        //     re-parsear M veces durante el max-selection loop.
        let auditByGroupId = null;
        if (includeAudit) {
            try {
                const auditEntries = readJSON(USER_AUDIT_DB) || [];
                auditByGroupId = new Map();   // gid → { entry, tsNum }
                for (const e of auditEntries) {
                    const gid = e?.details?.groupId;
                    if (typeof gid !== 'string' || gid.length === 0) continue;
                    const tsNum = parseTsRobust(e?.timestamp);
                    if (tsNum === -Infinity) continue;   // malformed: skip
                    const prev = auditByGroupId.get(gid);
                    if (!prev || tsNum > prev.tsNum) {
                        auditByGroupId.set(gid, { entry: e, tsNum });
                    }
                }
            } catch (e) {
                // Audit ilegible NO debe romper el snapshot. Loguear y continuar.
                log(`[MGL_AUDIT_READ_FAIL] error=${e.message}`, 'WARN');
                auditByGroupId = new Map();
            }
        }

        // ── PRE-FILTER por school ──────────────────────────────────────────────
        const groupsToClassify = schoolFilter
            ? groups.filter(g => normalizeSchoolKey(g?.school) === schoolFilter)
            : groups;

        // ── BUILD ROWS ─────────────────────────────────────────────────────────
        // Counts globales: sobre TODOS los groups (no afectados por filter).
        const counts = {
            fully_explicit:     0,
            fallback_dependent: 0,
            mixed_legacy_state: 0,
            empty_inert:        0,
        };

        // Primero clasificamos TODOS los grupos (para counts globales correctos).
        // Luego filtramos por state si aplica.
        const classifiedAll = groups.map(g => {
            const c = detectGroupMaterializationState(g, users, groups, indexes.userById);
            counts[c.state] = (counts[c.state] || 0) + 1;
            return { group: g, classification: c };
        });

        // Subset que entra al response (post school filter + state filter).
        const groupSet = schoolFilter
            ? new Set(groupsToClassify.map(g => g.id))
            : null;

        const rows = [];
        for (const { group, classification } of classifiedAll) {
            if (groupSet && !groupSet.has(group.id)) continue;
            if (stateFilter && !stateFilter.has(classification.state)) continue;

            const {
                state, reasonCode, mixedSeverity, isSingleSchool,
                explicitCount, fallbackEligibleNotExplicit, crossSchoolExplicitCount,
            } = classification;

            // fallbackEligibleUsers — universo total fallback-matched (no excluye explicit).
            // Ya lo computa applyLegacyColegioFallback en su `matched`.
            const fbAll = applyLegacyColegioFallback(group, users, groups);
            const fallbackEligibleUsers = fbAll.matched.size;

            // fallbackVisibleUsers — active path: sólo si state habilita fallback como path.
            //   - fallback_dependent: sí; fallback es el active path.
            //   - mixed_legacy_state: NO; explicit > 0 disqualifica fallback como path.
            //   - fully_explicit, empty_inert: NO.
            const fallbackVisibleUsers = state === 'fallback_dependent'
                ? countFallbackVisibleLectors(group, users)
                : 0;

            const totalVisibleUsers = explicitCount + fallbackVisibleUsers;

            const explicitCoverage = computeExplicitCoverage(explicitCount, fallbackEligibleNotExplicit);

            const diagnosis = buildGroupDiagnosis(group, users, groups);

            const auditEntry = (includeAudit && auditByGroupId.has(group.id))
                ? auditByGroupId.get(group.id).entry
                : null;

            rows.push({
                id:             group.id,
                name:           typeof group.name === 'string' ? group.name : group.id,
                type:           group.type === 'club' ? 'club' : 'course',
                school:         typeof group.school === 'string' ? group.school : null,
                organizationId: typeof group.organizationId === 'string' ? group.organizationId : null,

                state,
                reasonCode,
                mixedSeverity,
                isSingleSchool,

                operationalRisk:    deriveOperationalRisk(state, mixedSeverity),
                governanceStatus:   deriveGovernanceStatus(state, mixedSeverity),

                explicitMembers:             explicitCount,
                fallbackVisibleUsers,
                fallbackEligibleUsers,
                fallbackEligibleNotExplicit,
                crossSchoolExplicitCount,
                totalVisibleUsers,

                explicitCoverage,
                fallbackExtinguished:    deriveFallbackExtinguished(state),

                materializationReadiness: deriveMaterializationReadiness(state, reasonCode),
                transitionCapabilities:   deriveTransitionCapabilities(state, mixedSeverity),

                diagnosisSummary: {
                    healthStatus:        diagnosis.healthStatus,
                    inconsistenciesCount: Array.isArray(diagnosis.inconsistencies) ? diagnosis.inconsistencies.length : 0,
                    warningsCount:        Array.isArray(diagnosis.warnings) ? diagnosis.warnings.length : 0,
                },

                lastAuditEvent: auditEntry ? {
                    ts:                auditEntry.timestamp,
                    action:            auditEntry.action,
                    actor:             auditEntry.actor || null,
                    auditReferenceId:  auditEntry.auditReferenceId || null,
                } : null,
            });
        }

        // ── SORT operacional risk-first, alfabético dentro de bucket ───────────
        rows.sort(comparePriority);

        log(`[MGL_SNAPSHOT_OK] actor=${actor} totalGroups=${groups.length} returned=${rows.length} counts=${JSON.stringify(counts)}`, 'ACCESS');

        res.json({
            snapshotVersion: SNAPSHOT_VERSION,
            generatedAt:     new Date().toISOString(),
            totalGroups:     groups.length,
            counts,
            groups:          rows,
        });
    } catch (e) {
        log(`[MGL_SNAPSHOT_ERROR] actor=${actor} error=${e.message}`, 'ERROR');
        res.status(500).json({
            error:   'Internal Server Error',
            message: 'No se pudo generar el snapshot de governance.',
        });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Sprint visibilidad — capa narrativa: el sistema explicándose a sí mismo.
//
// GET /api/groups/:id/diagnosis
//
// Devuelve el estado del grupo en lenguaje interpretable, listo para que la UI
// (Aula Viva explicativa, panel del estudiante, futura integración con Modo
// Accesible) muestre los mensajes tal cual sin re-interpretar.
//
// La respuesta es un GroupDiagnosis (ver utils/groupDiagnosis.d.ts):
// healthStatus OK | WARNING | ERROR, conteos por canal de membresía,
// inconsistencias e inconsistencias con message + cause + recommendedAction
// ya redactados, y un summary.headline de una sola frase para cabeceras.
//
// Toda la lógica de membresía pasa por la fuente única (getGroupMembers,
// getExplicitGroupMembers, applyLegacyColegioFallback) — este endpoint solo
// orquesta lectura + helper. requireAuth (mediadores y admins).
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/groups/:id/diagnosis', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        // CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01: el diagnóstico enumera canales y
        // miembros del grupo; mismo alcance que su nómina.
        if (!(await requireSubjectScope(req, res, 'group', id, { allowSelf: false }))) return;
        // V9 65D-2: quien accede por mediar el grupo necesita además su C005 vigente (como el resumen del grupo,
        // 65C-S): el diagnóstico enumera a los miembros. Se decide en cada petición; registro no verificable ⇒ 503.
        // La administración conserva su acceso y no se exige A2: es información administrativa de la nómina.
        if (!(await requireGroupMediatorCommitment(req, res, id))) return;
        const groups = readJSON(GROUPS_DB) || [];
        const users  = readJSON(USERS_DB)  || [];

        const group = groups.find(g => g?.id === id);
        if (!group) {
            return res.status(404).json({
                error:        GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND,
                healthStatus: 'ERROR',
                summary: {
                    headline: 'Grupo no encontrado.',
                    tone:     'error',
                },
            });
        }

        const diagnosis = buildGroupDiagnosis(group, users, groups);
        res.json(diagnosis);
    } catch (e) {
        log(`GET /api/groups/${req.params.id}/diagnosis error: ${e.message}`, 'ERROR');
        res.status(500).json({
            error:        'Internal Server Error',
            healthStatus: 'ERROR',
            summary: {
                headline: 'No se pudo obtener el diagnóstico del grupo.',
                tone:     'error',
            },
        });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// CHP-MAINT-AULA-VIVA-HISTORICAL-METRICS-01 (1A)
//
// GET /api/groups/:id/analytics-summary
//
// Resumen REAL del grupo para Aula Viva: cohorte lectora, tiempo efectivo
// (histórico y 28 d) sobre hot ∪ archive, interacciones Leo, libros iniciados/
// completados, y `readers[]` con el detalle por lector del mismo cálculo (para
// la tabla de Aula Viva, sin N+1). Tareas y PISA no tienen fuente de servidor
// y se declaran como tal (nunca 0). Solo lectura; la autoridad está en
// analytics/groupAnalyticsSummary.mjs. Mismo alcance que el diagnóstico del
// grupo; no acepta ids de usuario.
//
// 1C: caché por grupo en memoria de la réplica (TTL 5 min, single-flight). El
// scope se resuelve SIEMPRE antes de mirar la caché: un HIT nunca salta authz.
//
// V8.1-CLOSE-01 (G-02): `readers[]` solo incluye lectores con A2 vigente
// (`individualDisclosure`, registro CHP_A2_REGISTRY). Sin registro verificable,
// ninguno. `individualAccess` dice qué se aplicó, sin ids.
// ─────────────────────────────────────────────────────────────────────────────
const groupAnalyticsCache = createGroupAnalyticsCache();

/**
 * G4-UX-U4 — reconocimiento agregado del grupo para su mediador. Solo conteos:
 *  - `pedagogy`: entregas de la cohorte que esperan revisión (MOOK, sin ledger);
 *  - `ledger`: estudiantes con al menos una obra reconocida; suprimido con menos
 *    de 5 estudiantes; `unavailable` ante cualquier fallo (nunca 0 inventado);
 *  - `catalog`: obras con experiencias que hoy pueden sumar XP para el grupo.
 * Sin gamificación o sin XP ⇒ null y el campo no existe. Ni nombres, ni XP,
 * ni niveles, ni exclusiones.
 */
async function groupRecognitionBlock(studentIds) {
    let counts;
    try {
        counts = await gamificationMook.readGroupRecognition(studentIds, {
            ...gamificationRecognition,
            accessDecisionOf: async (userId, workRef) => {
                if (workBlock(readJSON(DB_FILE).find(c => c.id === workRef))) return null;
                return experienceStore.buildWorkAccess(workRef, await decideContentAccess(userId, workRef, { logDecision: false }));
            },
        });
        if (counts === null) return null;
    } catch (e) {
        log(`[gamification] reconocimiento de grupo no disponible: ${e?.code || 'ERROR'}`, 'WARN');
        counts = undefined;
    }
    const members = new Set(studentIds);
    let pendingReview = null;
    try {
        pendingReview = readMook().evidence.filter(e => e.requiresReview && members.has(e.userId)
            && ['SUBMITTED', 'RESUBMITTED'].includes(e.review?.status)).length;
    } catch { pendingReview = null; }
    return {
        pedagogy: { pendingReview },
        ledger: counts === undefined
            ? { status: 'unavailable', studentsWithRecognizedWork: null }
            : { status: counts.suppressed ? 'suppressed' : 'ok', studentsWithRecognizedWork: counts.studentsWithRecognizedWork },
        catalog: { eligibleWorks: counts === undefined ? null : counts.eligibleWorks },
        minGroupSize: 5,
    };
}
app.get('/api/groups/:id/analytics-summary', libraryViewNoStore, requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        if (!(await requireSubjectScope(req, res, 'group', id, { allowSelf: false }))) return;
        const groups = readJSON(GROUPS_DB) || [];
        const users  = readJSON(USERS_DB)  || [];
        const group = groups.find(g => g?.id === id);
        if (!group) return res.status(404).json({ error: GROUP_MEMBERSHIP_ERR.GROUP_NOT_FOUND });

        // V8.1-CLOSE-07B (G-07): si consulta un mediador, también su C005 vigente.
        let viewerMediatorId = null;
        if (!(await isAdminRequest(req))) {
            const viewerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
            try { if (evaluateScopeAccess(viewerId, 'group', id).via === 'mediator_of_group') viewerMediatorId = viewerId; } catch { viewerMediatorId = viewerId; }
        }
        // V9 BI-65C-S: sin su C005 vigente, quien media no consulta los indicadores del grupo. Antes solo se retiraba el
        // detalle por lector y los agregados de TODA la nómina seguían saliendo (con 5 o más lectores retenidos el
        // criterio de divulgación conserva el agregado de la cohorte). Se decide en cada petición, antes de mirar la
        // caché: una revocación rige de inmediato en todas las réplicas. Registro no verificable ⇒ 503, nunca cifras.
        // V9R-DEP1: o la condición PILOT_LEGACY de su pertenencia a este grupo; entonces el resumen (filas y agregados) se
        // limita a los lectores del corte que siguen en el grupo.
        let pilotReaders = null;
        if (viewerMediatorId) {
            let gate;
            try { gate = decisionGate(); } catch { return a2Unavailable(res); }
            if (!gate.effective('C005', viewerMediatorId)) {
                if (!pilotMediatorOf(gate, id, viewerMediatorId)) return res.status(403).json({ error: 'scope_access_denied', scope_type: 'group', scope_id: id });
                pilotReaders = pilotRosters(gate, viewerMediatorId).get(id) ?? new Set();
            }
        }
        // V9 F7-C2: para su mediador, el resumen cuenta solo la actividad de las obras asociadas a ESTE grupo. Se
        // cachea aparte del resumen completo (el de la administración), que no cambia.
        // V9 65E-B: también el resumen de la administración cuenta solo la actividad de las obras del grupo. Antes sumaba
        // toda la lectura de sus miembros (compras personales, obras de otros cursos) como actividad del grupo.
        const works = groupsContentScope([id]);
        // V9 F7-C2R-U3B: además, solo la actividad fechada dentro del curso; y cuánta lectura no puede acreditarse.
        const contextOf = viewerMediatorId ? await courseContextResolver([id]) : null;
        const includeContent = viewerMediatorId ? temporalContentPredicate(contextOf) : courseWorksPredicate(works);

        const t0 = performance.now();
        const cached = await groupAnalyticsCache.get(viewerMediatorId ? `${id} obras` : id, () => buildGroupAnalyticsSummary({
            group, users, allGroups: groups,
            leoInteractions: readJSON(LEO_INTERACTIONS_DB) || [],
            getProgressByUser,
            // V9 65D-2: la lectura de LU solo existe como telemetría heredada; el resumen la suma (ver luReadingRows).
            legacyEvents: readJSON(ANALYTICS_DB) || [],
            ...(includeContent ? { includeContent } : {}),
        }));
        // V9 BIII F5-D: el resumen se conserva hasta 5 minutos, pero QUIÉN está en el grupo se decide en cada petición.
        // Un lector trasladado o dado de baja deja de aparecer (fila y agregados) de inmediato, en todas las réplicas;
        // antes seguía en el resumen conservado del curso anterior. Quien entra aparece al renovarse el resumen.
        const currentCohort = new Set(resolveGroupLectorCohort(group, users, groups).filter(uid => !pilotReaders || pilotReaders.has(uid)));
        const currentOnly = (summary) => ((summary.readers || []).every(x => currentCohort.has(x.userId)) ? summary : restrictSummaryToReaders(summary, currentCohort));
        const r = { ...cached, data: currentOnly(cached.data) };
        const ms = Math.round(performance.now() - t0);
        log(r.cache === 'miss'
            ? `[GROUP_ANALYTICS] group=${id} cache=miss ms=${ms} computeMs=${Math.round(r.computeMs)} readers=${r.data.readerCount} rows=${r.rowsConsidered}`
            : `[GROUP_ANALYTICS] group=${id} cache=${r.cache} ms=${ms}`);
        // G4-UX-U4: bloque de reconocimiento, FUERA de la caché (las entregas
        // pendientes cambian a cada revisión) y sin tocar el objeto cacheado.
        // Es agregado: se calcula sobre la cohorte completa.
        // V8.1-CLOSE-01 (G-02): `readers[]` es detalle individual ⇒ solo lectores
        // con A2 vigente, según el criterio único; se evalúa en cada petición, fuera
        // de la caché, para que una revocación rija de inmediato. Con pocos
        // retenidos, los agregados (y el reconocimiento) se limitan a los visibles.
        const cohortIds = (r.data.readers || []).map(x => x.userId);
        const a2 = individualDisclosure(cohortIds, { mediatorId: viewerMediatorId, pilot: true }); // V9R-DEP1: función anterior a V9
        const shown = a2.aggregateOver === 'allowed'
            ? restrictSummaryToReaders(r.data, a2.allowed)
            : { ...r.data, readers: (r.data.readers || []).filter(x => a2.allowed.has(x.userId)) };
        // V9 65B: `computedAt` = cuándo se calcularon las cifras de actividad (el resumen se conserva hasta 5 minutos por
        // réplica). Un resumen servido de la caché no se presenta como recién calculado.
        let data = { ...shown, individualAccess: { status: a2.status, aggregateOver: a2.aggregateOver }, computedAt: r.fetchedAt ?? null,
            dataCoverage: activityDataCoverage() };
        if (!contextOf) {
            // 65E-B: la administración también sabe si el grupo no tiene obras asociadas (cifras en cero ≠ no leen) y
            // cuántos lectores tienen lectura de sus obras que no puede contarse (LU sin constancia de recepción).
            const population = new Set(a2.aggregateOver === 'allowed' ? [...a2.allowed] : cohortIds);
            data = { ...data, courseAttribution: { course_has_works: works.all || works.ids.length > 0,
                readers_with_unverifiable_history: (r.data.readers || []).filter(x => x.historicalActivity === true && population.has(x.userId)).length } };
            // V9 65E-C4: el resumen de la administración es actividad observada; la lectura acreditada (65A) va aparte,
            // con el mismo cálculo que recibe quien media (se conserva igual, 5 minutos por réplica).
            let creditedReading = { rule: '65A', available: false, reason: 'provenance_not_recorded' };
            if (contextLedgerEnabled()) {
                const creditedContextOf = await courseContextResolver([id]);
                const c = await groupAnalyticsCache.get(`${id}|credited`, () => buildGroupAnalyticsSummary({ group, users, allGroups: groups,
                    leoInteractions: readJSON(LEO_INTERACTIONS_DB) || [], getProgressByUser, legacyEvents: readJSON(ANALYTICS_DB) || [],
                    includeContent: temporalContentPredicate(creditedContextOf) }));
                const mine = (currentOnly(c.data).readers || []).filter(x => population.has(x.userId));
                creditedReading = { rule: '65A', available: true, readersWithActivity: mine.filter(x => (x.reading?.allEffectiveMs ?? 0) > 0).length,
                    totalEffectiveMs: mine.reduce((a, x) => a + (x.reading?.allEffectiveMs ?? 0), 0),
                    readers_with_unattributable_reading: mine.filter(x => x.historicalActivity === true).length };
            }
            data = { ...data, activityBasis: OBSERVED_ACTIVITY_BASIS, creditedReading };
        }
        if (contextOf) {
            // El recuento se hace sobre la MISMA población que los agregados (solo cifras); el detalle, sobre los visibles.
            const population = a2.aggregateOver === 'allowed' ? [...a2.allowed] : cohortIds;
            const { byReader, ...totals } = courseAttributionOf(population, contextOf);
            const dated = new Set((r.data.readers || []).filter(x => x.historicalActivity === true).map(x => x.userId));
            // También cuenta quien tiene LECTURA fechada de obras del curso que no cae en un periodo acreditado.
            totals.readers_with_unverifiable_history = population.filter(id => (byReader[id]?.unverifiable_history ?? 0) > 0 || dated.has(id)).length;
            // V9 F7-C2R-U3C: la marca de lectura fechada no atribuible viaja también en la fila del lector (la fila no dice «0 min»).
            const readers = (data.readers || []).map(x => ({ ...x, courseAttribution: byReader[x.userId] ?? { verified_context: 0, unverifiable_history: 0 },
                ...(dated.has(x.userId) ? { historicalActivity: true } : {}) }));
            data = { ...data, courseAttribution: totals, readers };
        }
        const recognition = await groupRecognitionBlock(a2.aggregateOver === 'allowed' ? [...a2.allowed] : cohortIds);
        res.json(recognition ? { ...data, recognition } : data);
    } catch (e) {
        log(`GET /api/groups/${req.params.id}/analytics-summary error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'group_analytics_unavailable' });
    }
});

/**
 * V8-UNIFIED-XP-01 — progreso individual de una persona del grupo, para SU mediador.
 * Solo lectura. Orden de puertas (cada una corta sin tocar las siguientes):
 *  1. sesión (`requireAuth`);
 *  2. sin GAMIFICATION_ENABLED + XP_EARNING_ENABLED ⇒ 404: la consulta no existe;
 *  3. el llamador debe MEDIAR el grupo según el CIS (`via: mediator_of_group`).
 *     Ni el secreto de máquina, ni el administrador de plataforma, ni un lector
 *     pasan: el alcance es «mis grupos», nada más ⇒ 403 tipificado (503 si la
 *     identidad no está disponible);
 *  4. la persona debe estar en la cohorte lectora de ESE grupo (la misma que usan
 *     los agregados) ⇒ si no, 404 idéntico al de una persona inexistente: no se
 *     puede sondear quién existe ni quién está en otro grupo;
 *  5. V8.1-CLOSE-01: A2 vigente (`individualDisclosure`) ⇒ si no, el mismo 404.
 * Solo XP, nivel y reconocimientos (`readStudentRecognition`): ni nombre, ni
 * claves, ni exclusiones, ni historial, ni rankings. Fallo ⇒ 503 genérico, nunca
 * 0 XP. El limitador general de /api/ (por cuenta) acota el volumen de consultas.
 */
app.get('/api/groups/:groupId/students/:studentId/progress', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const notFound = () => res.status(404).json({ error: 'Not Found' });
    try {
        if (!gamificationMook.isStudentProgressReadable()) return notFound();
        const groupId = String(req.params.groupId ?? '');
        const studentId = String(req.params.studentId ?? '');
        const callerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
        let d;
        try {
            d = evaluateScopeAccess(callerId, 'group', groupId);
        } catch (e) {
            log(`[AUTHZ] student progress scope failed: ${e.message}`, 'ERROR');
            return res.status(503).json({ error: 'identity_unavailable' });
        }
        if (d.decision === 'unavailable') return res.status(503).json({ error: 'identity_unavailable' });
        if (d.decision === 'unauthenticated') return res.status(401).json({ error: 'identity_not_established' });
        if (d.decision !== 'allow' || d.via !== 'mediator_of_group') {
            return res.status(403).json({ error: 'scope_access_denied' });
        }
        const groups = readJSON(GROUPS_DB) || [];
        const group = groups.find(g => g?.id === groupId);
        if (!group) return notFound();
        const cohort = resolveGroupLectorCohort(group, readJSON(USERS_DB) || [], groups);
        if (!studentId || studentId === callerId || !cohort.includes(studentId)) return notFound();
        // 5. V8.1-CLOSE-01 (G-02): A2 vigente del lector, con el criterio único.
        //    Denegada, revocada, vencida, pendiente o retenida ⇒ el MISMO 404 que
        //    una persona ajena; registro no verificable ⇒ 503 para todos.
        const a2 = individualDisclosure(cohort, { mediatorId: callerId }); // G-07: con su C005
        if (a2.status === 'unavailable') return res.status(503).json({ error: 'No pudimos cargar el progreso.', code: 'PROGRESS_UNAVAILABLE' });
        if (!a2.allowed.has(studentId)) return notFound();
        const out = await gamificationMook.readStudentProgress(studentId);
        if (out?.status === 404) return notFound();
        return res.json(out);
    } catch (e) {
        log(`[gamification] progreso individual no disponible: ${e?.code || 'ERROR'}`, 'WARN');
        return res.status(503).json({ error: 'No pudimos cargar el progreso.', code: 'PROGRESS_UNAVAILABLE' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Sprint Panel del estudiante — capa narrativa por lector.
//
// GET /api/students/:id/status
//
// Devuelve el estado del estudiante en lenguaje listo-para-UI (mismo patrón
// que /api/groups/:id/diagnosis). El frontend renderiza message/cause/
// recommendedAction directamente sin re-interpretar.
//
// Inputs que arma el endpoint:
//   metrics.inAnyGroup        ← getGroupMembers sobre cada grupo
//   metrics.hasContentAccess  ← accessService.getAccessibleContentIds()
//   metrics.lastReadingEventAt, .booksStarted, .booksCompleted, .progressPercentage
//                              ← getProgressByUser()
//   logs.lastLoginAt          ← user.lastLoginAt (campo opcional; null si no existe)
//   logs.recentErrorsCount    ← 0 hoy (no hay log per-user de errores)
//
// La lógica de transición de estado vive en utils/studentStatus.mjs (fuente
// única). Este endpoint solo orquesta lectura + helper.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/students/:id/status', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        // CHP-SEC-AUTHZ-AUTHENTICATED-GETS-01: expone nombre y lectura
        // pedagógica de un menor; exige alcance sobre el sujeto.
        // V8.1-CLOSE-02: para su mediador es consulta institucional ⇒ A2.
        if (!(await requireSubjectScope(req, res, 'user', id, { a2: true }))) return;
        const users  = readJSON(USERS_DB)  || [];
        const groups = readJSON(GROUPS_DB) || [];

        const user = users.find(u => u?.id === id);
        if (!user) {
            // Sentinel: shape mínimo compatible con StudentStatus para que la UI
            // pueda mostrar SIEMPRE algo. Tono ERROR.
            return res.status(404).json({
                userId:             id,
                name:               'Estudiante',
                state:              'TECH_ISSUE',
                tone:               'error',
                headline:           'No se encontró el estudiante.',
                message:            'No existe un estudiante con ese identificador.',
                cause:              'El identificador es inválido o el estudiante fue eliminado.',
                recommendedAction:  'Verificar el identificador o pedir apoyo al equipo técnico.',
                lastLoginAt:        null,
                lastReadingEventAt: null,
                progress:           { booksStarted: 0, booksCompleted: 0, percentage: 0 },
            });
        }

        // ── inAnyGroup: usa fuente única getGroupMembers (incluye fallback colegio)
        const inAnyGroup = groups.some(g =>
            getGroupMembers(g, users, { allGroups: groups, warnFn: () => {} }).includes(id)
        );

        // ── hasContentAccess: solo se evalúa si el user tiene grupo (sino NO_GROUP gana).
        //    Si accessService devuelve 0 títulos y 0 colecciones, no hay contenido habilitado.
        let hasContentAccess; // undefined = no calculado
        if (inAnyGroup) {
            try {
                const access = getAccessibleContentIds(id) || {};
                // V9 BIII F5-DP2: ante otra persona, «tiene contenido habilitado» es el acceso institucional. Una compra
                // propia no lo sustituye (ni se deja ver): sin obras del colegio, el estado es el de un lector sin acceso.
                const ownOnly = (req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id']) === id ? null : personalReadingBoundary(users, id);
                const titleIds = ownOnly?.personal && Array.isArray(access.titleIds) ? access.titleIds.filter(t => !ownOnly.work(t)) : access.titleIds;
                const titlesOk      = Array.isArray(titleIds)             && titleIds.length             > 0;
                const collectionsOk = Array.isArray(access.collectionIds) && access.collectionIds.length > 0;
                const broadAccess   = access.titleIds === 'all' || access.hasBroadAccess === true;
                hasContentAccess = broadAccess || titlesOk || collectionsOk;
            } catch (_) {
                // Si el accessService falla, dejamos hasContentAccess undefined
                // — el helper no activa NO_ACCESS y la UI no inventa estado.
            }
        }

        // ── progress: agregamos sobre las entries del user.
        // V9 F7-C2: quien consulta por mediación ve los totales de las obras de los grupos que comparte con el lector;
        // el propio lector, los de toda su lectura.
        // V9 BIII F5-DP2: la administración, los de su lectura institucional. Antes sumaba también la de las obras que el
        // lector compró por su cuenta: libros iniciados, porcentaje y última lectura cambiaban con su lectura personal.
        const statusCallerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
        let statusScope = null;
        try {
            if (statusCallerId !== id && !(await isPlatformAdminCaller(req, statusCallerId))) statusScope = mediatorContentScope(statusCallerId, id);
        } catch (e) {
            if (!(e instanceof IdentityUnavailableError)) throw e;
            return res.status(503).json({ error: 'identity_unavailable' });
        }
        const statusAdminWorks = (!statusScope && statusCallerId !== id) ? administrationContentPredicate(users, id) : null;
        let progressList = (getProgressByUser(id) || []).filter(p => (!statusScope || statusScope.has(p?.contentId)) && (!statusAdminWorks || statusAdminWorks(p?.contentId)));
        // V9 F7-C2R-U3B: por mediación, los totales salen del progreso con pertenencia temporal acreditada. La lectura que
        // no puede atribuirse al curso se cuenta aparte: no entra en el porcentaje y tampoco se presenta como «sin avance».
        let statusAttribution = null;
        if (statusScope) {
            const statusContext = await mediatorPedagogicalContext(statusCallerId, id);
            statusAttribution = attributeProgress(progressList, statusContext);
            statusAttribution.summary.course_has_works = statusContext.hasWorks === true;
            progressList = statusAttribution.verified;
            // V9 BIII F5-DP2: ante quien media, si los cursos compartidos no tienen obras ese es el estado, tenga o no el
            // lector una compra propia. Antes solo se llegaba a él cuando la compra contaba como «contenido habilitado».
            if (!statusAttribution.summary.course_has_works && hasContentAccess === false) hasContentAccess = undefined;
        }
        const booksStarted   = progressList.length;
        const booksCompleted = progressList.filter(p =>
            (p?.canonicalProgress?.globalPercentage ?? p?.porcentaje ?? 0) >= 90 || p?.isCompleted === true
        ).length;
        const progressPercentage = booksStarted === 0 ? 0 : Math.round(
            progressList.reduce((acc, p) =>
                acc + (p?.canonicalProgress?.globalPercentage ?? p?.porcentaje ?? 0), 0) / booksStarted
        );
        // lastReadingEventAt: el updatedAt más reciente de cualquier progreso
        let lastReadingEventAt = progressList.reduce((latest, p) => {
            const ts = p?.updatedAt || p?.fecha_actualizacion || null;
            if (!ts) return latest;
            if (!latest) return ts;
            return new Date(ts) > new Date(latest) ? ts : latest;
        }, null);
        // Las sesiones fechadas dentro del curso sí son actividad acreditada, aunque el acumulado de su obra no lo sea.
        for (const h of statusAttribution?.historical ?? []) {
            if (h.lastVerifiedAt && (!lastReadingEventAt || new Date(h.lastVerifiedAt) > new Date(lastReadingEventAt))) lastReadingEventAt = h.lastVerifiedAt;
        }

        const metrics = {
            inAnyGroup,
            hasContentAccess,
            lastReadingEventAt,
            booksStarted,
            booksCompleted,
            progressPercentage,
            ...(statusAttribution ? { unverifiableHistoryCount: statusAttribution.summary.unverifiable_history, courseHasWorks: statusAttribution.summary.course_has_works } : {}),
        };
        const logs = {
            lastLoginAt:       typeof user.lastLoginAt === 'string' ? user.lastLoginAt : null,
            recentErrorsCount: 0, // No hay log per-user de errores hoy. TECH_ISSUE preparado para integración futura.
        };

        const status = buildStudentStatus(user, metrics, logs);
        res.json(statusAttribution ? { ...status, courseAttribution: statusAttribution.summary } : status);
    } catch (e) {
        log(`GET /api/students/${req.params.id}/status error: ${e.message}`, 'ERROR');
        res.status(500).json({
            userId:             req.params.id,
            name:               'Estudiante',
            state:              'TECH_ISSUE',
            tone:               'error',
            headline:           'No se pudo obtener el estado del estudiante.',
            message:            'Ocurrió un error inesperado al consultar el estado.',
            cause:              'El sistema encontró un problema interno al armar la respuesta.',
            recommendedAction:  'Reintentar en unos momentos; si persiste, contactar al equipo técnico.',
            lastLoginAt:        null,
            lastReadingEventAt: null,
            progress:           { booksStarted: 0, booksCompleted: 0, percentage: 0 },
        });
    }
});

// --- SECTIONS ROUTES ---


// Ensure DBs exist
[SECTIONS_DB, SCHOOL_CONFIGS_DB].forEach(file => {
    if (!fs.existsSync(file)) {
        fs.writeFileSync(file, JSON.stringify([], null, 2));
    }
});

app.get('/api/sections', (req, res) => {
    try {
        res.json(readJSON(SECTIONS_DB));
    } catch (e) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// CHP-CAT-01 B03: un nombre que ya usa otra sección (sin distinguir mayúsculas,
// tildes ni espacios) se rechaza con 409 y el id existente, dentro del lock.
const sectionTitleConflictBody = (existing) => ({ error: 'Ya existe una sección con ese nombre.', code: 'section_title_exists', existingId: existing.id });

app.post('/api/sections', requireAuth, async (req, res) => {
    const newSection = req.body;
    if (!newSection.id) newSection.id = `section-${Date.now()}`;

    const existing = await mutateSections((sections) => {
        const clash = findSectionTitleConflict(sections, newSection.titulo, newSection.id);
        if (clash) return clash;
        sections.push(newSection);
        writeJSON(SECTIONS_DB, sections);
        return null;
    });
    if (existing) return res.status(409).json(sectionTitleConflictBody(existing));
    res.json(newSection);
});

app.put('/api/sections/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const updates = req.body;
    let updated = null;
    let clash = null;
    const conflict = await mutateSections((sections) => {
        const index = sections.findIndex(s => s.id === id);
        if (index === -1) return { conflict: 'not_found' };
        if (typeof updates?.titulo === 'string') {
            clash = findSectionTitleConflict(sections, updates.titulo, id);
            if (clash) return { conflict: 'title_exists' };
        }
        sections[index] = { ...sections[index], ...updates };
        updated = sections[index];
        writeJSON(SECTIONS_DB, sections);
        return null;
    });
    if (conflict?.conflict === 'title_exists') return res.status(409).json(sectionTitleConflictBody(clash));
    if (conflict) return res.status(404).json({ error: 'Section not found' });
    res.json(updated);
});

app.delete('/api/sections/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const conflict = await mutateSections((sections) => {
        const index = sections.findIndex(s => s.id === id);
        if (index === -1) return { conflict: 'not_found' };
        sections.splice(index, 1);
        writeJSON(SECTIONS_DB, sections);
        return null;
    });
    if (conflict) return res.status(404).json({ error: 'Section not found' });
    res.json({ success: true });
});

// --- LANDING BANNER ROUTES (CHP-LANDING-BANNER-02) ---
// Slides del banner de /bienvenida en data/landing_banner.json. Sin archivo se
// lee [] (readJSON) y la primera escritura administrativa lo crea (writeJSON).
// Las imágenes llegan por /api/upload; aquí solo se guarda su URL. Retirar un
// slide NUNCA borra el archivo: la URL pudo venir deduplicada y estar en uso.

const LANDING_BANNER_TEXT_FIELDS = ['title', 'text', 'linkLabel'];

const projectLandingSlide = (s) => {
    const out = { id: s.id, imageUrl: s.imageUrl };
    for (const k of [...LANDING_BANNER_TEXT_FIELDS, 'linkUrl']) {
        if (typeof s[k] === 'string' && s[k]) out[k] = s[k];
    }
    out.order = s.order;
    out.active = s.active === true;
    return out;
};

const isHttpsUrl = (value) => {
    try {
        const u = new URL(value);
        return u.protocol === 'https:' && !!u.hostname;
    } catch {
        return false;
    }
};

// Valida y normaliza el array completo. Devuelve { slides } o { error }.
function normalizeLandingBannerSlides(input, contentList) {
    if (!Array.isArray(input)) return { error: 'Se esperaba el array completo de slides.' };
    const seen = new Set();
    const slides = [];
    for (let i = 0; i < input.length; i++) {
        const raw = input[i];
        const n = i + 1;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: `Slide ${n}: formato inválido.` };

        const imageUrl = typeof raw.imageUrl === 'string' ? raw.imageUrl.trim() : '';
        if (!imageUrl.startsWith('/uploads/')) {
            return { error: `Slide ${n}: la imagen debe ser un archivo subido (/uploads/…).` };
        }
        const normalized = normalizeUploadRequestPath(imageUrl);
        if (!normalized.ok) return { error: `Slide ${n}: la ruta de la imagen no es válida.` };
        // Misma clasificación que /internal/uploads-authz: la landing es anónima,
        // así que un asset de pedagogía protegida jamás puede ir en el banner.
        if (classifyUploadPath(normalized.path, contentList) === 'PEDAGOGY_RESTRICTED') {
            return { error: `Slide ${n}: la imagen pertenece a contenido protegido y no puede mostrarse en la landing pública. Sube otra imagen.` };
        }

        const linkUrl = typeof raw.linkUrl === 'string' ? raw.linkUrl.trim() : '';
        if (linkUrl && !isHttpsUrl(linkUrl)) {
            return { error: `Slide ${n}: el enlace debe ser una URL https:// válida.` };
        }

        let id = typeof raw.id === 'string' ? raw.id.trim() : '';
        if (!id) id = `banner-${Date.now()}-${i}`;
        if (seen.has(id)) return { error: `Slide ${n}: id duplicado.` };
        seen.add(id);

        const slide = { id, imageUrl };
        for (const k of LANDING_BANNER_TEXT_FIELDS) {
            const v = typeof raw[k] === 'string' ? raw[k].trim() : '';
            if (v) slide[k] = v;
        }
        if (linkUrl) slide.linkUrl = linkUrl;
        slide.order = i;
        slide.active = raw.active === true;
        slides.push(slide);
    }
    return { slides };
}

const readLandingBanner = () => {
    const data = readJSON(LANDING_BANNER_DB);
    return (Array.isArray(data) ? data : [])
        .filter(s => s && typeof s === 'object' && typeof s.imageUrl === 'string')
        .map(projectLandingSlide)
        .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
};

app.get('/api/landing-banner', (req, res) => {
    try {
        res.json(readLandingBanner().filter(s => s.active));
    } catch (e) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// requireAdminRole deja pasar cualquier GET autenticado; esta lectura incluye
// slides inactivos, así que exige rol administrador con la misma resolución de
// principal que el autorizador de assets.
app.get('/api/admin/landing-banner', async (req, res) => {
    try {
        const viewer = await resolveViewerPrincipal(req);
        if (!viewer.machine && !viewer.user) return res.status(401).json({ error: 'Auth requerida' });
        if (!viewer.machine && !viewer.roles.includes('administrador')) {
            return res.status(403).json({ error: 'Acceso denegado: se requiere rol administrador' });
        }
        res.json(readLandingBanner());
    } catch (e) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

app.put('/api/admin/landing-banner', requireAdminRole, async (req, res) => {
    try {
        const result = normalizeLandingBannerSlides(req.body, readJSON(DB_FILE));
        if (result.error) return res.status(400).json({ error: result.error });
        await withFileLock(LANDING_BANNER_DB, () => {
            writeJSON(LANDING_BANNER_DB, result.slides);
        }, 'landingBannerLock');
        log(`[LANDING_BANNER_SAVE] actor=${req.user?.id ?? 'unknown'} slides=${result.slides.length}`, 'INFO');
        res.json(result.slides);
    } catch (e) {
        log(`[LANDING_BANNER_SAVE_FAIL] error=${e.message}`, 'ERROR');
        res.status(500).json({ error: 'No se pudo guardar el banner.' });
    }
});

// --- SCHOOL CONFIG ROUTES (Filtering) ---
app.get('/api/schools/:name/config', requireAuth, async (req, res) => {
    const { name } = req.params;
    try {
        // Fase 2: el nombre de la URL no es autoridad. Sin administrador, solo se
        // sirve la config de la institución del propio llamante; cualquier otro
        // nombre —exista o no— da el mismo 403 (no es oráculo de existencia).
        const scope = await resolveListingScope(req, res);
        if (!scope) return;
        if (!scope.global && !ownSchoolConfigNames(scope, readJSON(SCHOOLS_DB)).has(name)) {
            return res.status(403).json({ error: 'scope_access_denied', scope_type: 'school_config' });
        }
        const configs = readJSON(SCHOOL_CONFIGS_DB);
        const config = configs.find(c => c.schoolName === name) || { schoolName: name, hiddenContentIds: [] };
        res.json(config);
    } catch (e) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

app.post('/api/schools/:name/config', requireAdminAccess, async (req, res) => {
    const { name } = req.params;
    const newConfig = req.body; // Expect { hiddenContentIds: [...] }

    const updatedConfig = {
        schoolName: name,
        hiddenContentIds: newConfig.hiddenContentIds || []
    };

    await mutateSchoolConfigs((configs) => {
        const index = configs.findIndex(c => c.schoolName === name);
        if (index >= 0) {
            configs[index] = updatedConfig;
        } else {
            configs.push(updatedConfig);
        }
        writeJSON(SCHOOL_CONFIGS_DB, configs);
    });
    res.json(updatedConfig);
});

// RETRY/REPAIR ROUTE (Must be before static catch-all)
// requireAdminRole aplicado vía app.use('/api/content', requireAdminRole).
// requireAuth (x-admin-secret) fue removido: el frontend envía x-user-id, no el secret.
// ────────────────────────────────────────────────────────────────────────────
// CHP-CONTENT-CANONICAL-2026-01 3F.1 — Añadir una edición EPUB a un contenido
// EXISTENTE. ATTACH ≠ REIMPORT ≠ TTS: solo fija `epub_url`; no llama a
// applyContentTextVersion/applyEpubTextVersion, no genera canonical, no
// encola TTS y no toca progreso, acceso ni otros campos.
//   sin contenido → 404 · ya tiene epub_url → 409 (no se reemplaza)
//   EPUB fuera de /uploads/<contentId>/ (R4), no .epub o inexistente → 422
//   EPUB inválido o con scripts → 422
// Protegido por app.use('/api/content', requireAdminRole).
// ────────────────────────────────────────────────────────────────────────────
const EPUB_ALREADY_ATTACHED_MESSAGE = 'Este contenido ya tiene una edición EPUB.';
const EPUB_PUBLISHER_REQUIRED_MESSAGE = 'Asigna una editorial responsable a la obra antes de añadir su edición EPUB.';

/** Ruta absoluta de un .epub subido bajo /uploads/<contentId>/ (no canónico), o null. */
const ownedEpubUploadPath = (contentId, url) => {
    if (typeof url !== 'string' || !url.startsWith('/uploads/') || !/\.epub$/i.test(url)) return null;
    const abs = path.resolve(UPLOAD_DIR, url.slice('/uploads/'.length));
    const rel = path.relative(path.resolve(UPLOAD_DIR), abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (uploadOwnerOfRel(rel) !== contentId || isCanonicalArtifactUploadPath(rel)) return null;
    try { return fs.lstatSync(abs).isFile() ? abs : null; } catch { return null; }
};

app.post('/api/content/:id/epub-edition', async (req, res) => {
    const contentId = req.params.id;
    const actorId = req.headers['x-user-id'] ?? req.auth?.userId ?? 'unknown';
    const epubUrl = req.body?.epub_url;
    try {
        const current = readJSON(DB_FILE).find(c => c && c.id === contentId);
        if (!current) return res.status(404).json({ error: 'Contenido no encontrado.', code: 'content_not_found' });
        if (current.epub_url) return res.status(409).json({ error: EPUB_ALREADY_ATTACHED_MESSAGE, code: 'epub_already_attached' });
        // F1-B: un libro sin editorial (excepción histórica) se regulariza antes de añadirle edición.
        if (publisherAssignment.isBookContent(current) && !current.publisherId) return res.status(400).json({ error: EPUB_PUBLISHER_REQUIRED_MESSAGE, code: 'publisher_required' });

        const abs = ownedEpubUploadPath(contentId, epubUrl);
        if (!abs) {
            log(`[EPUB_ATTACH_REJECTED] contentId=${contentId} actor=${actorId} reason=not_owned url=${String(epubUrl).slice(0, 200)}`, 'SECURITY');
            return res.status(422).json({ error: 'El EPUB debe estar subido para este mismo contenido.', code: 'epub_not_owned' });
        }
        if (fs.statSync(abs).size > MAX_EPUB_SOURCE_BYTES) return res.status(422).json({ error: 'El EPUB supera el tamaño máximo admitido.', code: 'EPUB_TOO_LARGE' });
        let inspection;
        try {
            inspection = inspectEpubArchive(fs.readFileSync(abs));
        } catch (e) {
            return res.status(422).json({ error: 'El archivo no es un EPUB válido.', code: e.code || 'EPUB_INVALID' });
        }
        if (inspection.scripts) {
            log(`[EPUB_ATTACH_REJECTED] contentId=${contentId} actor=${actorId} reason=EPUB_SCRIPTED`, 'SECURITY');
            return res.status(422).json({ error: EPUB_SCRIPTED_MESSAGE, code: 'EPUB_SCRIPTED' });
        }

        let saved = null;
        await withFileLock(DB_FILE, () => {
            _jsonCache.delete(DB_FILE);
            const list = readJSON(DB_FILE);
            const i = list.findIndex(c => c && c.id === contentId);
            if (i < 0) throw Object.assign(new Error('content_not_found'), { httpStatus: 404 });
            if (list[i].epub_url) throw Object.assign(new Error('epub_already_attached'), { httpStatus: 409 });
            if (publisherAssignment.isBookContent(list[i]) && !list[i].publisherId) throw Object.assign(new Error('publisher_required'), { httpStatus: 400 });
            list[i] = { ...list[i], epub_url: epubUrl };
            writeJSON(DB_FILE, list);
            saved = list[i];
        }, 'contentLock');

        log(`[EPUB_ATTACH] contentId=${contentId} actor=${actorId} url=${epubUrl} bytes=${inspection.bytes}`, 'SUCCESS');
        const { scriptReasons: _internal, ...summary } = inspection;
        res.json({ success: true, content: saved, inspection: summary });
    } catch (e) {
        if (e.httpStatus === 409) return res.status(409).json({ error: EPUB_ALREADY_ATTACHED_MESSAGE, code: 'epub_already_attached' });
        if (e.httpStatus === 404) return res.status(404).json({ error: 'Contenido no encontrado.', code: 'content_not_found' });
        if (e.httpStatus === 400) return res.status(400).json({ error: EPUB_PUBLISHER_REQUIRED_MESSAGE, code: 'publisher_required' });
        log(`[EPUB_ATTACH_FAIL] contentId=${contentId} actor=${actorId} error=${e.message}`, 'ERROR');
        res.status(500).json({ error: 'No se pudo añadir la edición EPUB.' });
    }
});

app.post('/api/content/:id/retry', async (req, res) => {
    const { id } = req.params;
    const actorId = req.headers['x-user-id'] ?? 'unknown';
    log(`[RETRY_START] contentId=${id} actor=${actorId}`, 'INFO');

    try {
        const contentList = readJSON(DB_FILE);
        const index = contentList.findIndex(c => c.id === id);

        if (index === -1) return res.status(404).json({ error: 'Content not found' });

        const content = contentList[index];
        if (!content.texto_plano_url) return res.status(400).json({ error: 'No text file linked' });
        // F2-A (P15): sin TTS autorizado no se regenera narración sintética.
        if (rightsGate(id, 'tts').deny) return res.status(403).json(RIGHTS_DENIED_BODY);

        // Guard: evitar encolar un segundo job si ya hay uno en curso.
        // ttsStatus='generando' significa que el queue ya tiene un job activo.
        if (content.ttsStatus === 'generando') {
            log(`[RETRY_FAIL] contentId=${id} reason=already_running actor=${actorId}`, 'WARN');
            return res.status(409).json({ error: 'Ya hay un proceso de generación de audio en curso para este contenido. Espera a que termine.' });
        }

        // Reset Status (atomic cross-container lock)
        await withFileLock(DB_FILE, () => {
            _jsonCache.delete(DB_FILE);
            const freshList = readJSON(DB_FILE);
            const freshIdx = freshList.findIndex(c => c.id === id);
            if (freshIdx !== -1) {
                freshList[freshIdx].status = 'disponible';
                freshList[freshIdx].ttsStatus = 'generando';
                freshList[freshIdx].processingStatus = {
                    percentage: 0, currentSentence: 0, totalSentences: 0,
                    status: 'processing', lastUpdated: new Date().toISOString()
                };
                writeJSON(DB_FILE, freshList);
            }
        }, 'contentLock');

        // Async Trigger
        const relativePath = content.texto_plano_url.replace(/^\/uploads\//, '');
        const textFullPath = path.join(UPLOAD_DIR, relativePath);

        // CHP-TTS-PROGRESS-CALLBACK-RACE-01: mismo escritor serializado que en el
        // alta. Es un job NUEVO, con su propio escritor, así que la regeneración
        // sí puede volver legítimamente a `generando`.
        const onRetryProgress = createTtsProgressWriter({
            contentId: id,
            persist: (progress) => withFileLock(DB_FILE, () => {
                _jsonCache.delete(DB_FILE);
                const currentList = readJSON(DB_FILE);
                const idx = currentList.findIndex(c => c.id === id);
                if (idx !== -1) {
                    currentList[idx].processingStatus = progress;
                    if (progress.status === 'completed') currentList[idx].ttsStatus = 'listo';
                    if (progress.status === 'failed' || progress.status === 'error_proveedor') currentList[idx].ttsStatus = 'error_proveedor';
                    if (progress.status === 'processing') currentList[idx].ttsStatus = 'generando';
                    writeJSON(DB_FILE, currentList);
                }
            }, 'contentLock'),
            onError: (err, progress) => log(`[TTS_STATE_WRITE_FAIL] contentId=${id} status=${progress?.status} err=${err?.message}`, 'ERROR'),
        });

        ttsQueue.enqueue(content.id, () => generateAudioForContent(content.id, textFullPath, UPLOAD_DIR, onRetryProgress))
            .then(async r => {
                if (r.abortedByProvider) log(`[RETRY_FAIL] contentId=${id} reason=provider_abort`, 'WARN');
                else if (r.success) {
                    // `ttsService` solo emite `processing` y `error_proveedor`: el
                    // estado terminal lo pone SIEMPRE el llamador. Sin esto, una
                    // regeneración correcta se quedaba en `generando` para siempre
                    // — justo la vía por la que se remedian los registros atascados.
                    if (!r.duplicateSkipped) {
                        await onRetryProgress({
                            percentage: 100, currentSentence: 0, totalSentences: 0,
                            status: 'completed', lastUpdated: new Date().toISOString(),
                        });
                    }
                    log(`[RETRY_SUCCESS] contentId=${id}`, 'INFO');
                } else log(`[RETRY_FAIL] contentId=${id} success=false`, 'WARN');
            })
            .catch(e => log(`[RETRY_FAIL] contentId=${id} error=${e?.message || String(e)}`, 'ERROR'));

        res.json({ success: true, content });

    } catch (e) {
        log(`[RETRY_FAIL] contentId=${id} error=${e?.message}`, 'ERROR');
        res.status(500).json({ error: e.message });
    }
});

// --- TTS GLOBAL SEMAPHORE — max 12 concurrent AI calls ---
const _ttsSemaphore = (() => {
    let active = 0;
    const MAX_CONCURRENT = 12;
    const queue = [];
    return {
        acquire() {
            return new Promise(resolve => {
                if (active < MAX_CONCURRENT) { active++; resolve(); }
                else queue.push(resolve);
            });
        },
        release() {
            const next = queue.shift();
            if (next) { next(); } else { active--; }
        },
        get queueDepth() { return queue.length; },
        get activeCount() { return active; },
    };
})();

// --- TTS ON-DEMAND (Sprint 1 — Security) ---
// Centraliza la generación de audio en el backend.
// El frontend nunca llama a proveedores de IA directamente.
app.post('/api/tts', requireUserAuth, b2cEntitlementGuard, ttsUserLimiter, async (req, res) => {
    const { text } = req.body;

    if (!text || typeof text !== 'string' || text.trim().length === 0) {
        return res.status(400).json({ error: 'text requerido y no puede estar vacío' });
    }

    // Respetar el límite de tokens del engine para TTS (2000 chars)
    const trimmed = text.trim().substring(0, 2000);

    const userId = reqUserId(req);

    if (_ttsSemaphore.queueDepth >= 50) {
        return res.status(503).json({ error: 'TTS temporalmente no disponible' });
    }

    await _ttsSemaphore.acquire();
    try {
        log(`[TTS] on-demand request userId=${userId} chars=${trimmed.length} active=${_ttsSemaphore.activeCount}`);
        // HF4B-1 — cache persistente en disco antes de tocar cualquier provider.
        // Contrato binario INTACTO: devuelve los bytes de audio, no una URL.
        const result = await getOrGenerateImmersiveAudio(trimmed);
        // Solo contabilizar generaciones reales (cache miss), igual que /api/album/tts.
        if (!result.cached) recordTtsUsage(userId, trimmed.length, 'tts');

        // M-4.3.2 — usar el mimeType honesto que devolvió el engine:
        //   OpenAI → 'audio/mpeg' (MP3 real)
        //   Gemini → 'audio/wav'  (PCM L16 wrappeado en RIFF por aiEngine)
        //   mock   → 'audio/wav'  (silent WAV)
        // Default 'audio/mpeg' por backward compat si el engine no declara.
        const audioMime = (typeof result.mimeType === 'string' && result.mimeType.length > 0)
            ? result.mimeType
            : 'audio/mpeg';
        res.set('Content-Type', audioMime);
        res.set('Cache-Control', 'public, max-age=3600'); // 1h — mismo texto = mismo audio
        res.set('X-Audio-Provider', result.provider);    // 'openai' | 'gemini' — para normalización de volumen en frontend
        res.set('X-TTS-Cache', result.cached ? 'HIT' : 'MISS'); // HF4B-1 — diagnóstico no disruptivo
        res.send(result.buffer);
    } catch (err) {
        log(`[TTS] on-demand error userId=${userId}: ${err.message}`, 'ERROR');
        // 503 — el cliente debe degradar a texto sin audio, no bloquear
        res.status(503).json({ error: 'TTS temporalmente no disponible' });
    } finally {
        _ttsSemaphore.release();
    }
});

// ---------------------------------------------------------------------------
// POST /api/album/tts
// TTS con cache persistente en disco para libro álbum.
//
// Input:  { text: string, contentId?: string }
// Output: { url: string | null, provider: string }
//   provider: 'openai' | 'gemini' — usado por frontend para normalización de volumen.
//   url es ruta estática — el frontend la asigna directamente a audio.src.
// ---------------------------------------------------------------------------
app.post('/api/album/tts', requireUserAuth, rightsCapabilityGuard('tts'), albumTtsUserLimiter, async (req, res) => {
    const { text, contentId } = req.body ?? {};

    if (!text || typeof text !== 'string' || text.trim().length === 0) {
        return res.status(400).json({ error: 'text requerido' });
    }

    const trimmed = text.trim().substring(0, 500);
    const userId  = reqUserId(req);

    try {
        const { url, provider, cached } = await getOrGenerateAlbumRegionAudio(contentId ?? 'global', trimmed);
        if (!cached) recordTtsUsage(userId, trimmed.length, 'album_tts'); // solo contabilizar generaciones reales
        res.json({ url, provider });
    } catch (err) {
        log(`[ALBUM_TTS] userId=${userId} error: ${err.message}`, 'ERROR');
        res.json({ url: null, provider: 'openai' });
    }
});

// ---------------------------------------------------------------------------
// POST /api/gemini/analizar-ilustracion
// Proxy seguro para análisis de ilustraciones de libro álbum con Gemini multimodal.
// Reemplaza la llamada directa desde SubirContenido.tsx — VITE_GEMINI_API_KEY
// ya no necesita estar en el bundle del frontend para esta feature.
//
// Input:  { base64: string, mimeType: string }  (imagen como base64, max ~10MB)
// Output: { regions: AlbumRegion[] }
// Auth:   requireAdminAccess — solo administradores pueden analizar ilustraciones.
// ---------------------------------------------------------------------------
app.post('/api/gemini/analizar-ilustracion', requireAdminAccess, async (req, res) => {
    const { base64, mimeType } = req.body ?? {};

    if (!base64 || typeof base64 !== 'string') {
        return res.status(400).json({ error: 'base64 de imagen requerido' });
    }
    if (base64.length > 14_000_000) { // ~10MB decoded
        return res.status(413).json({ error: 'Imagen demasiado grande (máx ~10MB)' });
    }
    const safeMime = typeof mimeType === 'string' && mimeType.startsWith('image/')
        ? mimeType
        : 'image/jpeg';

    const gemini = getGemini();
    if (!gemini) {
        return res.status(503).json({ error: 'Gemini no disponible (GEMINI_API_KEY ausente en servidor)' });
    }

    const prompt = `Eres un asistente pedagógico que analiza ilustraciones de libros álbum infantiles para una plataforma de lectura mediada.

TAREA: Identifica entre 3 y 6 regiones visualmente distintas y narrativamente significativas en esta imagen.

REGLAS DE SALIDA:
- Devuelve ÚNICAMENTE JSON válido. Sin markdown, sin explicaciones.
- Entre 3 y 6 regiones. Nunca más de 6.
- Cada región debe corresponder a un elemento claramente visible.
- NO inventes elementos ausentes.

COORDENADAS: x, y = extremo superior izquierdo en % (0–100). width, height en %. Mínimo 10×10. Máximo 60×60.

PRIORIDAD: 1. Personaje(s) principal(es). 2. Acción central. 3. Objetos con carga emocional. 4. Elementos de fondo narrativos.

CAMPOS por región:
- text: descripción narrativa breve en español (máx 2 oraciones)
- type: "focus" (estándar) | "challenge" (elemento ambiguo u oculto)
- pedagogicalObjective: "literal" | "inferential" | "reflective" | "writing"
- leoHint: oración interna para IA (opcional, nunca visible al estudiante)
- x, y, width, height: números

Devuelve: {"regions": [...]}`;

    try {
        const response = await gemini.models.generateContent({
            // CHP-AI-RUNTIME-MODEL-COMPAT-01A — modelo central; ver aiEngine.js.
            model: GEMINI_TEXT_MODEL,
            contents: [{
                role: 'user',
                parts: [
                    { inlineData: { mimeType: safeMime, data: base64 } },
                    { text: prompt },
                ],
            }],
            config: { responseMimeType: 'application/json' },
        });

        let parsed;
        try { parsed = JSON.parse(response.text ?? '{}'); } catch { parsed = {}; }

        const raw = Array.isArray(parsed?.regions) ? parsed.regions : [];
        const VALID_TYPES = new Set(['focus', 'challenge', 'contemplative', 'audio', 'nav']);
        const VALID_OBJ   = new Set(['literal', 'inferential', 'reflective', 'writing']);

        const regions = raw
            .filter(r => r && typeof r.text === 'string' &&
                         typeof r.x === 'number' && typeof r.y === 'number' &&
                         typeof r.width === 'number' && typeof r.height === 'number')
            .slice(0, 6)
            .map(r => ({
                text:                 r.text.substring(0, 300),
                type:                 VALID_TYPES.has(r.type) ? r.type : 'focus',
                x:                    Math.max(0, Math.min(100, r.x)),
                y:                    Math.max(0, Math.min(100, r.y)),
                width:                Math.max(1, Math.min(100, r.width)),
                height:               Math.max(1, Math.min(100, r.height)),
                pedagogicalObjective: VALID_OBJ.has(r.pedagogicalObjective) ? r.pedagogicalObjective : 'literal',
                ...(r.leoHint ? { leoHint: String(r.leoHint).substring(0, 200) } : {}),
            }));

        log(`[GEMINI_PROXY] analizar-ilustracion → ${regions.length} regiones`);
        res.json({ regions });
    } catch (err) {
        log(`[GEMINI_PROXY] analizar-ilustracion error: ${err.message}`, 'ERROR');
        res.status(502).json({ error: 'El modelo no pudo analizar la imagen.' });
    }
});

// ---------------------------------------------------------------------------
// POST /api/gemini/sugerir-etiquetas
// Proxy seguro para sugerencia de etiquetas THEMA con Gemini.
// Reemplaza la llamada directa desde SubirContenido.tsx.
//
// Input:  { titulo: string, descripcion: string }
// Output: { tags: string[] }
// Auth:   requireAdminAccess
// ---------------------------------------------------------------------------
app.post('/api/gemini/sugerir-etiquetas', requireAdminAccess, async (req, res) => {
    const { titulo, descripcion } = req.body ?? {};

    if (!titulo || typeof titulo !== 'string') {
        return res.status(400).json({ error: 'titulo requerido' });
    }

    const gemini = getGemini();
    if (!gemini) {
        return res.status(503).json({ error: 'Gemini no disponible (GEMINI_API_KEY ausente en servidor)' });
    }

    const safeTitle = String(titulo).substring(0, 200);
    const safeDesc  = String(descripcion ?? '').substring(0, 500);

    try {
        const response = await gemini.models.generateContent({
            // CHP-AI-RUNTIME-MODEL-COMPAT-01A — modelo central; ver aiEngine.js.
            model: GEMINI_TEXT_MODEL,
            contents: `Analiza el siguiente libro y sugiere exactamente 4 etiquetas de clasificación (estilo THEMA simplificado para escuela).

Título: ${safeTitle}
Descripción: ${safeDesc}

Las etiquetas deben cubrir:
1. Tema Principal (ej. "Aventura", "Ciencia")
2. Género/Formato (ej. "Novela Gráfica", "Documental")
3. Público/Edad (ej. "Infantil", "Juvenil")
4. Un valor o tema transversal (ej. "Amistad", "Ecología")

Devuelve SOLO las 4 palabras o frases cortas separadas por comas.`,
        });

        const text = response.text ?? '';
        const tags = text.split(',').map(t => t.trim()).filter(Boolean).slice(0, 6);
        res.json({ tags });
    } catch (err) {
        log(`[GEMINI_PROXY] sugerir-etiquetas error: ${err.message}`, 'ERROR');
        res.status(502).json({ error: 'No se pudieron generar etiquetas.' });
    }
});

// ---------------------------------------------------------------------------
// ADMIN — TTS OBSERVABILITY & CACHE MANAGEMENT
// ---------------------------------------------------------------------------

/**
 * GET /api/admin/tts/stats
 * Devuelve métricas de consumo de TTS por usuario desde el último reinicio.
 * Útil para detectar abuso, planificar capacidad y revisar costos.
 *
 * Output: { updatedAt, totalUsers, totalReqs, totalChars, users: [...] }
 * Auth: requireAdminAccess
 */
app.get('/api/admin/tts/stats', requireAdminAccess, requireAdminRead, (req, res) => {
    const users = [];
    let totalReqs  = 0;
    let totalChars = 0;

    _ttsUsage.forEach((data, userId) => {
        totalReqs  += data.reqs;
        totalChars += data.chars;
        users.push({ userId, ...data });
    });

    // Ordenar por mayor consumo primero
    users.sort((a, b) => b.chars - a.chars);

    res.json({
        updatedAt:  new Date().toISOString(),
        note:       'Datos desde el último reinicio del servidor. No persisten entre reinicios.',
        totalUsers: _ttsUsage.size,
        totalReqs,
        totalChars,
        users,
    });
});

/**
 * DELETE /api/admin/album-cache/:contentId
 * Elimina todo el cache de audio TTS de un contenido específico.
 * Usar cuando el texto de un álbum cambió editorialmente y el cache está desactualizado.
 *
 * Output: { removed, bytes, contentId }
 * Auth: requireAdminAccess
 */
app.delete('/api/admin/album-cache/:contentId', requireAdminAccess, async (req, res) => {
    const { contentId } = req.params;
    if (!contentId) return res.status(400).json({ error: 'contentId requerido' });

    try {
        const result = await purgeAlbumCacheForContent(contentId);
        log(`[ADMIN] Album cache purged contentId=${contentId} removed=${result.removed} bytes=${result.bytes}`);
        res.json({ ...result, contentId });
    } catch (err) {
        log(`[ADMIN] Album cache purge error: ${err.message}`, 'ERROR');
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/admin/album-cache/gc
 * Dispara GC manual del cache de audio de álbum (elimina archivos > maxAgeDays).
 * Útil cuando el disco está cerca del límite sin esperar el ciclo de 24h.
 *
 * Body: { maxAgeDays?: number }  — default: 30
 * Output: { removed, bytes, maxAgeDays }
 * Auth: requireAdminAccess
 */
app.post('/api/admin/album-cache/gc', requireAdminAccess, async (req, res) => {
    const maxAgeDays = Math.max(1, parseInt(req.body?.maxAgeDays ?? 30, 10) || 30);
    try {
        const result = await cleanupAlbumCache(maxAgeDays);
        log(`[ADMIN] Manual GC: removed=${result.removed} bytes=${result.bytes} maxAgeDays=${maxAgeDays}`);
        res.json({ ...result, maxAgeDays });
    } catch (err) {
        log(`[ADMIN] Manual GC error: ${err.message}`, 'ERROR');
        res.status(500).json({ error: err.message });
    }
});

// --- LEO PEDAGOGICAL ENGINE (Fase 5 / D1) ---
// V8.1-PROD-02B — A3 (004 §6.1): Leo y el procesamiento con IA de un LECTOR exigen su A3 efectiva
// (registro de decisiones; no se presume por A1, A2, la compra ni la matrícula). Pendiente, negada,
// revocada o sin verificar ⇒ 403 sin llamar al proveedor ni guardar nada. Registro no verificable ⇒ 503.
// Mediadores y administración no son lectores: sin cambios. Va DESPUÉS de las guardias existentes (B2C y
// derechos editoriales), que conservan sus códigos, y ANTES del handler: sin A3 no se llama al proveedor.
const requireLeoAuthorization = (req, res, next) => {
    let p;
    try { p = optionalProcessingFor(req.user, decisionGate()); } catch { return res.status(503).json({ error: 'leo_authorization_unavailable' }); }
    if (!p.leo) return res.status(403).json({ error: 'leo_not_authorized', code: 'A3_REQUIRED' });
    next();
};
app.post('/api/leo/ask', requireUserAuth, b2cEntitlementGuard, rightsCapabilityGuard('ai_leo'), requireLeoAuthorization, async (req, res) => {
    try {
        const leoReq = normalizeRequest(req.body, 'companion', reqUserId(req));
        const result = await dispatchInteraction(leoReq);
        res.status(200).json({ success: true, answer: result.answer });

        // Persist Leo interaction metadata (fire-and-forget, never blocks response)
        (async () => {
            try {
                const userId = reqUserId(req);
                const contentId = req.body?.contentId ?? null;
                const interactionType = req.body?.interactionType ?? 'chat';
                const surface = req.body?.surface ?? 'reader';
                const entry = { userId, contentId, timestamp: Date.now(), interactionType, surface };
                await withFileLock(LEO_INTERACTIONS_DB, () => {
                    if (!leoSubjectWritable(userId)) return; // V8.1-CLOSE-09B
                    _jsonCache.delete(LEO_INTERACTIONS_DB); // V8.1-CLOSE-09B: sin caché dentro del lock (otra réplica pudo suprimir)
                    const existing = readJSON(LEO_INTERACTIONS_DB) || [];
                    const updated = [...existing, entry];
                    const capped = updated.length > ROLLING_EVENT_CAP ? updated.slice(updated.length - ROLLING_EVENT_CAP) : updated;
                    writeJSON(LEO_INTERACTIONS_DB, capped);
                }, 'leoInteractionsLock');
            } catch (persistErr) {
                log(`Leo interactions persist error: ${persistErr.message}`, 'WARN');
            }
        })();
    } catch (error) {
        log(`Leo ask error: ${error.message}`, 'WARN');
        const errStr = error.message.toLowerCase();
        let statusCode = error.statusCode ?? 500;
        if (errStr.includes("faltan parámetros") || errStr.includes("longitud permitida")) statusCode = 400;
        else if (errStr.includes("dominio autorizado") || errStr.includes("tipo de interacción")) statusCode = 403;
        res.status(statusCode).json({
            success: false,
            answer: errStr.includes('dominio autorizado')
                ? "¡Buena pregunta! Pero como estamos de exploración lectora, hablemos mejor sobre nuestra historia actual."
                : "¡Ups! Leo se distrajo. ¿Puedes intentarlo de nuevo?",
        });
    }
});

// --- LEO MEMORY (Fase 5.6) ---
// CHP-CONTENT-CANONICAL-2026-01 3E.5-S1: la memoria Leo es OWNER-ONLY (lectura
// y escritura, sin excepción de mediador ni admin). requireUserAuth establece la
// identidad de la sesión; el :userId del path se conserva por compatibilidad
// pero debe ser exactamente ese sujeto.
const leoMemoryOwnerDenied = (req, res) => {
    if (String(reqUserId(req)) === String(req.params.userId)) return false;
    res.status(403).json({ error: 'scope_access_denied', scope_type: 'user', scope_id: String(req.params.userId) });
    return true;
};

app.get('/api/leo/memory/:userId/:contentId', requireUserAuth, b2cEntitlementGuard, rightsCapabilityGuard('ai_leo'), requireLeoAuthorization, (req, res) => {
    try {
        const { userId, contentId } = req.params;
        if (leoMemoryOwnerDenied(req, res)) return;
        const key = makeProgressKey(userId, contentId);
        const db = ensureLeoMemoryDbShape(readJSON(LEO_MEMORY_DB));
        const memory = db.memoryMap[key];
        
        if (!memory) {
            return res.json({ 
                success: true, 
                memory: {
                    recentAnchors: [],
                    lastQuestionType: null,
                    sessionReadingProgress: 0,
                    difficultyLevel: "medio",
                    pedagogicalStage: 'comprehension'
                }
            });
        }
        res.json({ success: true, memory });
    } catch (e) {
        log(`GET Leo Memory Error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Failed to fetch Leo memory' });
    }
});

app.post('/api/leo/memory/:userId/:contentId', requireUserAuth, b2cEntitlementGuard, rightsCapabilityGuard('ai_leo'), requireLeoAuthorization, async (req, res) => {
    try {
        const { userId, contentId } = req.params;
        if (leoMemoryOwnerDenied(req, res)) return;
        const payload = req.body;
        const key = makeProgressKey(userId, contentId);

        let newMemory = null;
        await mutateLeoMemory((raw) => {
            if (!leoSubjectWritable(userId)) return; // V8.1-CLOSE-09B
            const db = ensureLeoMemoryDbShape(raw);
            const existing = db.memoryMap[key] || {
                recentAnchors: [],
                lastQuestionType: null,
                sessionReadingProgress: 0,
                difficultyLevel: "medio",
                pedagogicalStage: 'comprehension'
            };
            newMemory = {
                ...existing,
                ...payload,
                updatedAt: new Date().toISOString()
            };
            db.memoryMap[key] = newMemory;
            writeJSON(LEO_MEMORY_DB, db);
        });

        res.json({ success: true, memory: newMemory });
    } catch (e) {
        log(`POST Leo Memory Error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Failed to save Leo memory' });
    }
});

// --- LEO PEDAGOGICAL INGESTION (Fase 5.x) ---
app.post('/api/leo/ingest', requireAuth, upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded' });
        }

        // W2: Layer-2 magic-byte validation (same guard as /api/upload)
        const ingestFileTypeInfo = await fileTypeFromFile(req.file.path);
        const ingestRawExt = path.extname(req.file.originalname).toLowerCase().replace('.', '');
        const ingestCategory = getExpectedCategoryFromExtension(ingestRawExt);
        const ingestIsText = ingestCategory === 'text';
        const ingestTxtCheck = ingestIsText ? isTextFileSafe(req.file.path) : null;
        if (ingestTxtCheck && !ingestTxtCheck.ok && ingestTxtCheck.code !== 'TXT_BINARY') {
            safeUnlink(req.file.path);
            log(`Leo ingest: TXT rechazado (${ingestTxtCheck.code}) — ${req.file.originalname}`, 'WARN');
            return res.status(415).json({ error: TEXT_UPLOAD_MESSAGES[ingestTxtCheck.code], code: ingestTxtCheck.code });
        }
        const ingestIsValid = ingestIsText
            ? ingestTxtCheck.ok
            : (ingestCategory !== 'unknown' && matchesExpectedCategory(ingestCategory, ingestFileTypeInfo));
        if (!ingestIsValid) {
            safeUnlink(req.file.path);
            log(`Leo ingest: magic-byte spoofing rejected — ${req.file.originalname} (category: ${ingestCategory}, real mime: ${ingestFileTypeInfo?.mime ?? 'none'})`, 'SECURITY');
            return res.status(415).json({ error: 'El contenido real del archivo no coincide con su extensión. Ingesta rechazada.' });
        }

        const { contentId, documentType } = req.body;
        if (!contentId || !documentType) {
            safeUnlink(req.file.path);
            return res.status(400).json({ error: 'Faltan contentId o documentType en el formulario.' });
        }
        // F2-A (P15): no se procesa con IA una obra sin IA autorizada (sin exención:
        // la ingesta es procesamiento de la obra, no gestión).
        if (rightsGate(contentId, 'ai_leo').deny) {
            safeUnlink(req.file.path);
            return res.status(403).json(RIGHTS_DENIED_BODY);
        }

        const result = await ingestPedagogicalFile(req.file.path, req.file.originalname, contentId, documentType);

        safeUnlink(req.file.path);
        res.status(200).json(result);
    } catch (error) {
        log(`Leo Ingestion Error: ${error.message}`, 'ERROR');
        if (req.file && req.file.path) {
            safeUnlink(req.file.path);
        }
        
        let statusCode = 500;
        const errStr = error.message.toLowerCase();
        if (errStr.includes("no autorizado") || errStr.includes("no soportado") || errStr.includes("faltan")) {
            statusCode = 400;
        }

        res.status(statusCode).json({ error: error.message });
    }
});

// --- LEO CHAT (Fase 6 / D1) ---
app.post('/api/leo/chat', requireUserAuth, b2cEntitlementGuard, rightsCapabilityGuard('ai_leo'), requireLeoAuthorization, async (req, res) => {
    try {
        const leoReq = normalizeRequest(req.body, 'chatbot', reqUserId(req));
        const result = await dispatchInteraction(leoReq);
        res.status(200).json({ success: true, answer: result.answer });
    } catch (error) {
        log(`Leo chat error: ${error.message}`, 'WARN');
        const statusCode = error.statusCode ?? 500;
        res.status(statusCode).json({
            success: false,
            answer: statusCode === 400
                ? error.message
                : '¡Hola! Soy Leo 🦀. Mi conexión con la biblioteca central está fallando un poco. ¿Me repites eso?',
        });
    }
});

// --- LEO RECAP (Fase 6 / D1) ---
app.post('/api/leo/recap', requireUserAuth, b2cEntitlementGuard, requireLeoAuthorization, async (req, res) => {
    try {
        const leoReq = normalizeRequest(req.body, 'recap', reqUserId(req));
        const result = await dispatchInteraction(leoReq);
        res.status(200).json({ success: true, answer: result.answer });
    } catch (error) {
        log(`Leo recap error: ${error.message}`, 'WARN');
        const statusCode = error.statusCode ?? 500;
        res.status(statusCode).json({
            success: false,
            answer: statusCode === 400
                ? error.message
                : '¡Hola! 🦀 Te extrañé. ¡Sigamos leyendo!',
        });
    }
});

// --- LEO MEDIATOR VIEW (D6) ---
// CHP-LEO-MEDIATOR-CIS-SCOPE-01A: tras requireAuth (identidad), el alcance lo decide el
// CIS (server/identity/cis.mjs vía scopeAccess): admin global por política, mediador
// solo sobre miembros de sus grupos ACTIVE_REAL de su organización, lector jamás
// (salvo `allowSelf` para su propia activación). Nada del cliente amplía el alcance.
// La autoridad de máquina (admin-secret file-only) conserva su gate canónico existente.
async function requireLeoMediatorScope(req, res, studentId, { allowSelf = false } = {}) {
    if (await isAdminRequest(req)) {
        // V9 BIII F5-DP: la autoridad de máquina tampoco consulta el Leo de una cuenta personal.
        if (isPersonalB2cAccount((readJSON(USERS_DB) || []).find(u => u?.id === String(studentId)))) {
            res.status(403).json({ success: false, error: 'scope_access_denied', scope_type: 'user', scope_id: String(studentId) });
            return false;
        }
        return true;
    }
    const callerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
    // V9 F5-C2: por mediación se exige además A2 vigente del lector y C005 vigente del mediador
    // (`individualAccess`, el criterio de status/exportaciones/progreso); un B2C personal, nunca.
    // Sin ellos, el MISMO 403 que fuera de alcance; registro no verificable ⇒ 503 (fallo cerrado).
    let d = individualAccess(callerId, String(studentId));
    if (d.decision === 'allow' && d.via !== 'self' && !String(d.via).startsWith('policy:platform_admin') && isPersonalB2cAccount((readJSON(USERS_DB) || []).find(u => u?.id === String(studentId)))) {
        d = { decision: 'forbidden' };
    }
    if (d.decision === 'allow') {
        if (d.via === 'self' && !allowSelf) {
            res.status(403).json({ success: false, error: 'scope_access_denied', scope_type: 'user', scope_id: String(studentId) });
            return false;
        }
        return true;
    }
    if (d.decision === 'unavailable') { res.status(503).json({ success: false, error: 'identity_unavailable', cause: d.cause }); return false; }
    if (d.decision === 'unauthenticated') { res.status(401).json({ success: false, error: 'identity_not_established' }); return false; }
    res.status(403).json({ success: false, error: 'scope_access_denied', scope_type: 'user', scope_id: String(studentId) });
    return false;
}

/**
 * V9 F7-C2 — ámbito de obras de quien consulta a un lector por MEDIACIÓN, o null si no aplica (el propio lector, la
 * administración de plataforma o la autoridad de máquina). Se llama después de `requireLeoMediatorScope`.
 */
/**
 * V9 BIII F5-DP — quien consulta el Leo de OTRA persona por administración: predicado que deja fuera las obras que ese
 * lector tiene solo por una compra propia, o null si no hay nada que excluir (o si consulta el propio lector o su
 * mediador, que ya tiene su ámbito).
 */
async function leoAdminExclusion(req, studentId) {
    const callerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
    if (callerId === String(studentId)) return null;
    let admin = false;
    try { admin = await isPlatformAdminCaller(req, callerId); } catch (e) { if (!(e instanceof IdentityUnavailableError)) throw e; }
    if (!admin) return null;
    const boundary = personalReadingBoundary(readJSON(USERS_DB) || [], String(studentId));
    return { work: boundary.work, includeContent: (contentId) => !boundary.work(contentId) };
}
async function leoMediationScope(req, studentId) {
    const callerId = req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'];
    if (callerId === String(studentId)) return null;
    try { if (await isPlatformAdminCaller(req, callerId)) return null; }
    catch (e) { if (!(e instanceof IdentityUnavailableError)) throw e; return groupsContentScope([]); }
    return mediatorContentScope(callerId, studentId);
}

app.get('/api/leo/mediator/student/:userId', requireAuth, async (req, res) => {
    try {
        const { userId } = req.params;
        if (!userId) return res.status(400).json({ success: false, error: 'userId requerido' });
        if (!(await requireLeoMediatorScope(req, res, userId))) return;
        // V9 F7-C2: por mediación, solo sesiones y evidencias de las obras de los grupos compartidos.
        const works = await leoMediationScope(req, userId);
        // V9 F7-C2R-U3: por mediación, resumen CONTEXTUAL (perfil, ICDLI, alertas y acción con evidencias fechadas del curso).
        if (works) {
            const c = await leoContextFor(req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'], userId);
            if (!c.ok) return res.status(c.status).json({ success: false, ...c.body });
            return res.json({ success: true, summary: getMediatorStudentSummary(userId, { leoContext: c.leoContext }) });
        }
        const adminView = await leoAdminExclusion(req, userId);
        const summary = adminView && (readJSON(ACCESS_DB) || []).some(r => r?.b2c && r.scope === 'user' && String(r.scopeId) === String(userId))
            ? getMediatorStudentSummary(userId, { includeContent: adminView.includeContent })
            : getMediatorStudentSummary(userId);
        res.json({ success: true, summary });
    } catch (e) {
        log(`Leo mediator summary error: ${e.message}`, 'ERROR');
        res.status(500).json({ success: false, error: 'Error al construir resumen de mediador' });
    }
});

app.get('/api/leo/mediator/student/:userId/content/:contentId', requireAuth, async (req, res) => {
    try {
        const { userId, contentId } = req.params;
        if (!userId || !contentId) {
            return res.status(400).json({ success: false, error: 'userId y contentId requeridos' });
        }
        if (!(await requireLeoMediatorScope(req, res, userId))) return;
        // V9 F7-C2: una obra ajena a los grupos compartidos responde como un lector fuera de alcance.
        const works = await leoMediationScope(req, userId);
        if (works && !works.has(contentId)) {
            return res.status(403).json({ success: false, error: 'scope_access_denied', scope_type: 'user', scope_id: String(userId) });
        }
        if (works) {
            const c = await leoContextFor(req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'], userId);
            if (!c.ok) return res.status(c.status).json({ success: false, ...c.body });
            return res.json({ success: true, history: getMediatorContentHistory(userId, contentId, { leoContext: c.leoContext }) });
        }
        const adminView = await leoAdminExclusion(req, userId);
        if (adminView?.work(contentId)) return res.status(403).json({ success: false, error: 'personal_reading_withheld' });
        const history = getMediatorContentHistory(userId, contentId);
        res.json({ success: true, history });
    } catch (e) {
        log(`Leo mediator content history error: ${e.message}`, 'ERROR');
        res.status(500).json({ success: false, error: 'Error al construir historial por contenido' });
    }
});

// ── D7: ACTIVATION LAYER ──────────────────────────────────────────────────

/**
 * GET /api/leo/activation/:userId
 *
 * Returns activation outputs for a user: family summary, continuity nudge,
 * content recommendation, and/or production prompt.
 * Each output includes a `suppressUntil` advisory TTL for the caller.
 *
 * Auth: requireAuth (identidad) + CHP-LEO-MEDIATOR-CIS-SCOPE-01A: alcance CIS —
 * admin global, mediador solo sobre miembros de sus grupos activos, y el propio
 * estudiante sobre sí mismo (`allowSelf`, contrato previo conservado).
 */
app.get('/api/leo/activation/:userId', requireAuth, async (req, res) => {
    try {
        const { userId } = req.params;
        if (!userId) return res.status(400).json({ success: false, error: 'userId requerido' });
        if (!(await requireLeoMediatorScope(req, res, userId, { allowSelf: true }))) return;
        // V9 F7-C2: el propio lector ve lo suyo completo; su mediador, solo lo de las obras de los grupos compartidos.
        const works = await leoMediationScope(req, userId);
        // V9 F7-C2R-U3: por mediación, las cuatro salidas se calculan con las entradas contextuales de Leo.
        if (works) {
            const c = await leoContextFor(req.auth?.userId ?? req.user?.id ?? req.headers['x-user-id'], userId);
            if (!c.ok) return res.status(c.status).json({ success: false, ...c.body });
            const L = c.leoContext;
            return res.json({ success: true, outputs: getActivationOutputsForUser(userId, { leoContext: L }), data_state: L.data_state, reason: L.reason, context: L.context });
        }
        const adminView = await leoAdminExclusion(req, userId);
        const outputs = adminView && (readJSON(ACCESS_DB) || []).some(r => r?.b2c && r.scope === 'user' && String(r.scopeId) === String(userId))
            ? getActivationOutputsForUser(userId, { includeContent: adminView.includeContent })
            : getActivationOutputsForUser(userId);
        res.json({ success: true, outputs });
    } catch (e) {
        log(`Leo activation error userId=${req.params.userId}: ${e.message}`, 'ERROR');
        res.status(500).json({ success: false, error: 'Error al generar outputs de activación' });
    }
});

// ── EXPORTACIÓN ACADÉMICA ──────────────────────────────────────────────────

/**
 * Sanitiza un string para usarlo como nombre de carpeta/archivo en el ZIP.
 * Preserva caracteres latinos (acentos, ñ), números, guiones y espacios (convertidos a _).
 */
function sanitizeFileName(str) {
    return (str || 'sin_nombre')
        .replace(/[^\w\s\-\u00C0-\u017E]/g, '')
        .trim()
        .replace(/\s+/g, '_')
        .slice(0, 80);
}

/**
 * Escapa un valor para celda CSV (RFC 4180 simplificado).
 */
function csvCell(value) {
    const str = String(value ?? '');
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

/**
 * Genera el contenido del resumen.csv con una fila por entrega.
 */
function buildCSV(enriched) {
    const header = 'studentId,studentName,email,submittedAt,wordCount';
    const rows = enriched.map(({ sub, student }) => [
        csvCell(sub.studentId),
        csvCell(student?.nombre_completo || ''),
        csvCell(student?.email || ''),
        csvCell(sub.submittedAt || ''),
        csvCell(sub.wordCount ?? 0),
    ].join(','));
    return [header, ...rows].join('\r\n');
}

/**
 * Genera el contenido de respuesta.txt para un estudiante.
 */
function buildRespuesta(sub, student) {
    const name  = student?.nombre_completo || `Estudiante ${sub.studentId}`;
    const email = student?.email || '—';
    const fecha = sub.submittedAt
        ? new Date(sub.submittedAt).toLocaleDateString('es-ES', { timeZone: 'UTC' })
        : '—';
    return `Nombre: ${name}\nEmail: ${email}\nFecha: ${fecha}\n\n---\n\n${sub.responseText}`;
}

/**
 * Genera el objeto metadatos.json para un estudiante.
 */
function buildMetadatos(sub, student) {
    return {
        submissionId: sub.id,
        taskId:       sub.taskId,
        studentId:    sub.studentId,
        studentName:  student?.nombre_completo || '—',
        submittedAt:  sub.submittedAt || null,
        wordCount:    sub.wordCount ?? 0,
    };
}

// POST /api/submissions — el estudiante persiste su entrega en el servidor
// Complementa el guardado en localStorage; no reemplaza el flujo existente.
app.post('/api/submissions', requireUserAuth, async (req, res) => {
    try {
        const { taskId, studentId, groupId, responseText, contentId, source, taskTitle } = req.body;

        if (!taskId || !studentId || !groupId || typeof responseText !== 'string' || !responseText.trim()) {
            return res.status(400).json({ error: 'Campos obligatorios: taskId, studentId, groupId, responseText' });
        }

        // El usuario autenticado sólo puede enviar sus propias entregas
        if (req.user.id !== studentId) {
            return res.status(403).json({ error: 'No autorizado: solo puedes enviar entregas propias' });
        }

        const wordCount = responseText.trim().split(/\s+/).filter(Boolean).length;
        const newSub = {
            id:           `sub-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            taskId,
            studentId,
            groupId,
            responseText,
            status:       'submitted',
            submittedAt:  new Date().toISOString(),
            wordCount,
            ...(contentId  && { contentId }),
            ...(source     && { source }),
            ...(taskTitle  && { taskTitle }),
        };

        await mutateSubmissions((submissions) => {
            // Reemplazar entrega previa del mismo estudiante para la misma tarea
            const base = submissions.filter(s => !(s.taskId === taskId && s.studentId === studentId));
            base.push(newSub);
            writeJSON(SUBMISSIONS_DB, base);
        });

        log(`Submission saved: task=${taskId} student=${studentId} words=${wordCount}`);
        res.status(201).json({ success: true, submission: newSub });

    } catch (e) {
        log(`POST /api/submissions error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al guardar la entrega' });
    }
});

/**
 * SEC-EXPORT-AUTHZ-01 — alcance de las exportaciones de entregas. Se resuelve
 * ANTES de leer ninguna entrega, siempre desde la sesión y el CIS.
 *
 * Las tareas no existen como entidad en el servidor y `groupId` lo declara el
 * cliente al entregar. Por eso un mediador solo ve una entrega si media ese grupo
 * Y el estudiante pertenece hoy a él: un `groupId` falso no abre nada. Una
 * entrega fuera de alcance responde igual que una inexistente.
 *
 * @returns {Promise<null | {admin:boolean, rosters:Map<string,Set<string>>}>} null = ya se respondió
 */
async function resolveExportScope(req, res) {
    if (isSyntheticUser(req.user)) { exportDenied(res); return null; }
    try {
        if (await isAdminRequest(req) || getPrincipal(req.user.id)?.platformAdmin) return { admin: true, rosters: new Map() };
        // V8.1-CLOSE-02 (G-02): la nómina exportable de un mediador solo incluye
        // lectores con A2 vigente. Sin A2, la entrega responde como fuera de
        // alcance; registro no verificable ⇒ 503 antes de leer nada.
        // Sin nómina mediada (lector, rol sin grupo) la respuesta no cambia.
        const mediated = mediatedGroupRosters(req.user.id);
        if (mediated.size === 0) return { admin: false, rosters: mediated };
        let gate;
        try { gate = a2Gate(undefined, undefined, { mediatorId: req.user.id, pilot: true }); } catch { res.status(503).json({ error: 'individual_access_unavailable' }); return null; } // G-07 · V9R-DEP1: función anterior a V9
        const rosters = new Map();
        for (const [gid, members] of mediated) rosters.set(gid, new Set([...members].filter(id => gate.allows(id))));
        return { admin: false, rosters };
    } catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        log(`[AUTHZ] export scope unavailable: ${e.causeTag}`, 'ERROR');
        res.status(503).json({ error: 'identity_unavailable' });
        return null;
    }
}
const exportDenied = (res) => res.status(403).json({ error: 'scope_access_denied' });
const canExportSubmission = (scope, sub) => scope.admin || scope.rosters.get(sub.groupId)?.has(sub.studentId) === true;

// GET /api/tasks/:taskId/export-submissions — genera y descarga el ZIP de entregas
// ZIP colectivo: administrador, o mediador con las entregas de sus grupos. Nunca un lector.
app.get('/api/tasks/:taskId/export-submissions', requireUserAuth, async (req, res) => {
    try {
        const { taskId } = req.params;
        const scope = await resolveExportScope(req, res);
        if (!scope) return;
        if (!scope.admin && scope.rosters.size === 0) return exportDenied(res);

        // CHP-IDDB-GAP2-01: export = superficie ADMIN/HISTÓRICA (puede
        // referenciar identidades sintéticas retiradas en el histórico).
        const users       = readUsersAdminHistorical();
        const submissions = readJSON(SUBMISSIONS_DB);

        const taskSubs = submissions.filter(s => s.taskId === taskId && s.status === 'submitted' && canExportSubmission(scope, s));
        if (!scope.admin && taskSubs.length === 0) return exportDenied(res);

        // Enriquecer con perfil de estudiante y ordenar alfabéticamente por nombre
        const enriched = taskSubs
            .map(sub => ({ sub, student: users.find(u => u.id === sub.studentId) || null }))
            .sort((a, b) => {
                const na = a.student?.nombre_completo || a.sub.studentId;
                const nb = b.student?.nombre_completo || b.sub.studentId;
                return na.localeCompare(nb, 'es');
            });

        const dateStr    = new Date().toISOString().slice(0, 10);
        const taskLabel  = enriched[0]?.sub.taskTitle || taskId;
        const safeLabel  = sanitizeFileName(taskLabel);
        const folderName = `Tarea_${safeLabel}`;
        const zipName    = `Tarea_${safeLabel}_${dateStr}.zip`;

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);

        const archive = new ZipArchive({ zlib: { level: 9 } });

        archive.on('error', (err) => {
            log(`Archiver error for task ${taskId}: ${err.message}`, 'ERROR');
            res.destroy(err);
        });

        archive.pipe(res);

        if (enriched.length === 0) {
            archive.append(
                `No hay entregas enviadas para la tarea: ${taskId}\n`,
                { name: `${folderName}/sin_entregas.txt` }
            );
        } else {
            // resumen.csv en raíz del folder
            archive.append(buildCSV(enriched), { name: `${folderName}/resumen.csv` });

            // Una carpeta por estudiante
            for (const { sub, student } of enriched) {
                const nameRaw    = student?.nombre_completo || `Estudiante_${sub.studentId}`;
                const safeName   = sanitizeFileName(nameRaw);
                const dir        = `${folderName}/${safeName}_${sub.studentId}`;

                archive.append(
                    buildRespuesta(sub, student),
                    { name: `${dir}/respuesta.txt` }
                );
                archive.append(
                    JSON.stringify(buildMetadatos(sub, student), null, 2),
                    { name: `${dir}/metadatos.json` }
                );
            }
        }

        archive.finalize();
        log(`ZIP export: task=${taskId} submissions=${enriched.length} file=${zipName}`);

    } catch (e) {
        log(`GET /api/tasks/:taskId/export-submissions error: ${e.message}`, 'ERROR');
        if (!res.headersSent) {
            res.status(500).json({ error: 'Error al generar la exportación' });
        }
    }
});

// ── HELPERS PARA EXPORTACIÓN POR ESTUDIANTE ─────────────────────────────────

/**
 * CSV de resumen con una fila por tarea entregada por el estudiante.
 * Columnas: taskId, taskTitle, submittedAt, wordCount
 */
function buildStudentCSV(subs) {
    const header = 'taskId,taskTitle,submittedAt,wordCount';
    const rows = subs.map(sub => [
        csvCell(sub.taskId),
        csvCell(sub.taskTitle || ''),
        csvCell(sub.submittedAt || ''),
        csvCell(sub.wordCount ?? 0),
    ].join(','));
    return [header, ...rows].join('\r\n');
}

/**
 * Contenido de respuesta.txt para una tarea dentro del portfolio del estudiante.
 */
function buildStudentRespuesta(sub) {
    const taskLabel = sub.taskTitle || sub.taskId;
    const fecha = sub.submittedAt
        ? new Date(sub.submittedAt).toLocaleDateString('es-ES', { timeZone: 'UTC' })
        : '—';
    return `Tarea: ${taskLabel}\nFecha: ${fecha}\n\n---\n\n${sub.responseText}`;
}

/**
 * Objeto metadatos.json para una tarea dentro del portfolio del estudiante.
 */
function buildStudentMetadatos(sub, student) {
    return {
        submissionId: sub.id,
        taskId:       sub.taskId,
        taskTitle:    sub.taskTitle || '—',
        studentId:    sub.studentId,
        studentName:  student?.nombre_completo || '—',
        submittedAt:  sub.submittedAt || null,
        wordCount:    sub.wordCount ?? 0,
    };
}

// GET /api/students/:studentId/export-submissions — portfolio de tareas de un estudiante
// Ordenadas ascendente por fecha de entrega (cronología del estudiante).
// Administrador, el propio estudiante, o mediador de un grupo actual del estudiante.
app.get('/api/students/:studentId/export-submissions', requireUserAuth, async (req, res) => {
    try {
        const { studentId } = req.params;
        const scope = await resolveExportScope(req, res);
        if (!scope) return;
        const own = studentId === req.user.id;
        if (!scope.admin && !own && ![...scope.rosters.values()].some((members) => members.has(studentId))) return exportDenied(res);
        // V9 BIII F5-DP: las producciones de una cuenta personal solo las exporta su titular.
        if (!own && isPersonalB2cAccount((readJSON(USERS_DB) || []).find(u => u?.id === studentId))) return exportDenied(res);

        // CHP-IDDB-GAP2-01: export = superficie ADMIN/HISTÓRICA.
        const users       = readUsersAdminHistorical();
        const submissions = readJSON(SUBMISSIONS_DB);

        const student = users.find(u => u.id === studentId) || null;

        const studentSubs = submissions
            .filter(s => s.studentId === studentId && s.status === 'submitted' && (own || canExportSubmission(scope, s)))
            .sort((a, b) => new Date(a.submittedAt || 0) - new Date(b.submittedAt || 0)); // ascendente

        const dateStr     = new Date().toISOString().slice(0, 10);
        const studentName = student?.nombre_completo || `Estudiante_${studentId}`;
        const safeName    = sanitizeFileName(studentName);
        const zipName     = `${safeName}_${dateStr}.zip`;

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);

        const archive = new ZipArchive({ zlib: { level: 9 } });

        archive.on('error', (err) => {
            log(`Archiver error for student ${studentId}: ${err.message}`, 'ERROR');
            res.destroy(err);
        });

        archive.pipe(res);

        if (studentSubs.length === 0) {
            archive.append(
                `No hay entregas enviadas para: ${studentName}\n`,
                { name: `${safeName}/sin_entregas.txt` }
            );
        } else {
            archive.append(
                buildStudentCSV(studentSubs),
                { name: `${safeName}/resumen.csv` }
            );

            for (const sub of studentSubs) {
                const taskLabel    = sub.taskTitle || sub.taskId;
                const safeTaskLabel = sanitizeFileName(taskLabel);
                const dir          = `${safeName}/${safeTaskLabel}_${sub.taskId}`;

                archive.append(
                    buildStudentRespuesta(sub),
                    { name: `${dir}/respuesta.txt` }
                );
                archive.append(
                    JSON.stringify(buildStudentMetadatos(sub, student), null, 2),
                    { name: `${dir}/metadatos.json` }
                );
            }
        }

        archive.finalize();
        log(`ZIP export: student=${studentId} submissions=${studentSubs.length} file=${zipName}`);

    } catch (e) {
        log(`GET /api/students/:studentId/export-submissions error: ${e.message}`, 'ERROR');
        if (!res.headersSent) {
            res.status(500).json({ error: 'Error al generar la exportación' });
        }
    }
});




// --- BACKGROUND JOBS (Passive Audio Audit Only) ---
const checkMissingTTS = async () => {
    log('Running startup passive audit for missing TTS audio...', 'TTS');
    try {
        const contentList = readJSON(DB_FILE);
        let itemsPending = 0;
        let dbModified = false;
        const idsModificados = new Set();

        for (const content of contentList) {
            if (!content.texto_plano_url) continue;

            const relativePath = content.texto_plano_url.replace(/^\/uploads\//, '');
            const textFullPath = path.join(UPLOAD_DIR, relativePath);
            const manifestPath = path.join(UPLOAD_DIR, 'audio', content.id, 'manifest.json');

            // Purge stuck explicit main statuses if they exist and move failure state to TTS status implicitly
            if (content.status === 'procesando' || content.status === 'error') {
                content.status = 'disponible';
                if (content.ttsStatus === 'generando') {
                     content.ttsStatus = 'error_proveedor';
                     content.processingStatus = { ...content.processingStatus, status: 'error_proveedor', error: 'Server Restarted - Job Interrupted' };
                }
                dbModified = true; idsModificados.add(content.id);
            }

            if (fs.existsSync(textFullPath)) {
                let needsGen = false;
                if (!fs.existsSync(manifestPath)) {
                    needsGen = true;
                } else {
                    try {
                        const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                        if (Object.keys(m).length === 0) needsGen = true;
                    } catch (e) {
                        needsGen = true;
                    }
                }

                if (needsGen) {
                    itemsPending++;
                    log(`[Startup Audit] Missing or incomplete audio for ${content.id}. Marking as pendiente.`, 'TTS');

                    if (content.ttsStatus !== 'pendiente' && content.ttsStatus !== 'error_proveedor') {
                        content.ttsStatus = 'pendiente';
                        dbModified = true; idsModificados.add(content.id);
                    }

                    // W5: Catch false 'listo' — ttsStatus says ready but manifest is absent/empty.
                    // This can happen if the server crashed between the final onProgress callback and
                    // the manifest file being fully written.
                    if (content.ttsStatus === 'listo') {
                        log(`[Startup Audit] ttsStatus='listo' but manifest missing/incomplete for ${content.id}. Resetting to pendiente.`, 'WARN');
                        content.ttsStatus = 'pendiente';
                        dbModified = true; idsModificados.add(content.id);
                    }

                    // No longer launching generateAudioForContent to avoid Thundering Herd APIs rate limits.
                }
            } else {
                log(`[Startup Audit] Text file physically missing for ${content.id}: ${textFullPath}`, 'WARN');
            }
        }

        if (dbModified) {
            // CHP-CONTENT-STORE-RMW-01: contentList se leyó ANTES del lock y el
            // escaneo de ficheros puede durar segundos. Reescribirla entera
            // borraría cuanto la otra réplica haya creado entretanto, así que se
            // relee dentro del lock y se aplican SOLO los campos que esta
            // auditoría decidió cambiar, registro a registro.
            await withFileLock(DB_FILE, () => {
                _jsonCache.delete(DB_FILE);
                const freshList = readJSON(DB_FILE);
                const auditados = new Map(contentList.map(c => [c.id, c]));
                for (const id of idsModificados) {
                    const idx = freshList.findIndex(c => c.id === id);
                    const auditado = auditados.get(id);
                    if (idx === -1 || !auditado) continue; // eliminado por otra réplica: no se resucita
                    freshList[idx].status = auditado.status;
                    freshList[idx].ttsStatus = auditado.ttsStatus;
                    if (auditado.processingStatus !== undefined) freshList[idx].processingStatus = auditado.processingStatus;
                }
                writeJSON(DB_FILE, freshList);
            }, 'contentLock');
            log('[Startup Audit] DB updated with pending TTS states and restored reader availability.', 'INFO');
        }

        if (itemsPending === 0) {
            log('Startup TTS check complete. All content has full audio manifest.', 'SUCCESS');
        } else {
            log(`Startup TTS check identified ${itemsPending} content items needing manual retry.`, 'INFO');
        }

    } catch (e) {
        log(`Error in startup TTS check: ${e.message}`, 'ERROR');
    }
};






// ---------------------------------------------------------------------------
// ANALYTICS
// ---------------------------------------------------------------------------

// POST /api/analytics/events
// Accepts a JSON array of ReadingEvent objects from the frontend.
// Requires x-user-id header — events with a mismatching userId are discarded.
// Rate-limited by the global /api/ limiter. Capped at 50k events rolling.
app.post('/api/analytics/events', legacyAnalyticsAcceptAndDrop, requireEventsWriteAuth, async (req, res) => {
    try {
        const events = req.body;
        if (!Array.isArray(events) || events.length === 0) {
            return res.status(400).json({ error: 'Expected non-empty array of events' });
        }

        // Validate minimal shape to prevent junk writes
        const valid = events.every(e =>
            typeof e.event === 'string' &&
            typeof e.userId === 'string' &&
            typeof e.contentId === 'string' &&
            typeof e.timestamp === 'number'
        );
        if (!valid) {
            return res.status(400).json({ error: 'Malformed event objects' });
        }

        // Security: x-user-id header is required. Reject requests without it.
        // Events claiming a different userId than the header are discarded and logged.
        const headerUserId = reqUserId(req);
        if (!headerUserId) {
            return res.status(401).json({ error: 'x-user-id required' });
        }
        const securityFiltered = events.filter(e => {
            if (e.userId === headerUserId) return true;
            log(`Analytics: evento descartado — userId mismatch header=${headerUserId} event=${e.userId}`, 'WARN');
            return false;
        });

        if (securityFiltered.length === 0) {
            return res.status(200).json({ ok: true, received: 0, discarded: events.length });
        }

        // Validate userIds — discard events from unknown users to prevent DB contamination.
        const knownUsers = readJSON(USERS_DB);
        const validIds   = new Set(knownUsers.map(u => u.id));
        const validEvents = securityFiltered.filter(e => {
            if (validIds.has(e.userId)) return true;
            log(`Analytics: evento descartado — userId desconocido: ${e.userId}`, 'WARN');
            return false;
        });

        if (validEvents.length === 0) {
            return res.status(200).json({ ok: true, received: 0, discarded: events.length });
        }

        // V9 65A: `timestamp` lo declara el dispositivo. El servidor anota cuándo recibió cada evento (`receivedAt`,
        // que el cliente no puede fijar) y no guarda en este almacén uno fechado después de su propio reloj: esa
        // fecha no puede ser cierta. Quien atribuye actividad a un curso solo usa fechas con esa constancia.
        const receivedAt = Date.now();
        const datable = validEvents.filter(e => e.timestamp <= receivedAt + PROGRESS_CLOCK_SKEW_MS).map(e => ({ ...e, receivedAt }));
        if (datable.length < validEvents.length) log(`Analytics: ${validEvents.length - datable.length} evento(s) con fecha posterior al reloj del servidor, no guardados`, 'WARN');

        // V9 65E-C1: los hechos de sesión de LU (abrir, latido, cerrar) se copian al almacén canónico de eventos. Solo
        // existían en esta memoria rodante y se perdían al rodar (ver analytics/luSessionMirror.mjs). La copia se
        // deduplica por un identificador derivado del evento: un reenvío no crea otra fila. Nunca afecta a la respuesta.
        try {
            let kept = 0;
            for (const e of datable) {
                const m = toLuMirrorEvent(e);
                if (m && validateBackboneEvent(m, headerUserId).ok && insertBackboneEvent(m)) kept += 1;
            }
            if (kept > 0) log(`[EVENTS_V1] sesiones de LU conservadas: ${kept} hecho(s)`, 'INFO');
        } catch (e) {
            log(`[EVENTS_V1] copia de sesiones de LU fallida: ${e.message}`, 'WARN');
        }

        const { received, deduplicated } = await withFileLock(ANALYTICS_DB, () => {
            // V9 65B: lectura fresca dentro del candado (como los demás almacenes que se mutan). Con la copia en caché
            // de ESTE proceso, una réplica reescribía el archivo sin los eventos que la otra había guardado después.
            _jsonCache.delete(ANALYTICS_DB);
            const existing = readJSON(ANALYTICS_DB) || [];
            const existingEventIds = new Set(existing.map(e => e.eventId).filter(Boolean));
            const deduped = datable.filter(e => {
                if (!e.eventId) return true;
                if (existingEventIds.has(e.eventId)) {
                    log(`Analytics: evento duplicado descartado eventId=${e.eventId}`, 'DEBUG');
                    return false;
                }
                return true;
            });
            const updated = [...existing, ...deduped];
            const capped = updated.length > ROLLING_EVENT_CAP ? updated.slice(updated.length - ROLLING_EVENT_CAP) : updated;
            writeJSON(ANALYTICS_DB, capped);
            return { received: deduped.length, deduplicated: datable.length - deduped.length };
        }, 'analyticsLock');

        // ── DUAL-WRITE Backbone v1 (Fase 0) ──────────────────────────────────
        // Best-effort: intenta espejar los eventos legacy en events.db. Cualquier
        // fallo individual no afecta el response del endpoint legacy.
        try {
            const dualResult = dualWriteAnalyticsEventsToBackbone(validEvents, headerUserId);
            log(`[EVENTS_V1] dual-write analytics: accepted=${dualResult.accepted} dedup=${dualResult.deduplicated} rejected=${dualResult.rejected}`, 'INFO');
        } catch (e) {
            log(`[EVENTS_V1] dual-write analytics error: ${e.message}`, 'WARN');
        }

        res.json({ ok: true, received, deduplicated });
    } catch (e) {
        log(`Analytics write error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Failed to write analytics' });
    }
});

// ---------------------------------------------------------------------------
// METRICS API
// ---------------------------------------------------------------------------

/**
 * Load all required flat-file databases and initialize the metrics engine.
 * Called fresh on each request — data is always current without a server restart.
 * Returns the raw loaded data so callers can use it for auth checks too.
 */
function loadAndInitMetrics({ creditedLuOnly = false, luMirrorIds = null } = {}) {
    const groups = readJSON(GROUPS_DB) || [];
    // CHP-IDDB-GAP2-01: MÉTRICAS LEGACY = JSON físico SIEMPRE. El universo de
    // usuarios de las métricas existentes no cambia con el cutover de
    // identidad (METRICS_CUTOVER_DEFERRED_TO_PHASE2).
    const users  = readJSONMetricsLegacy(USERS_DB) || [];
    // V9 65E-B: la telemetría y las interacciones de Leo se leen UNA vez por petición y se devuelven, para que quien
    // arma la respuesta (cobertura declarada, lectura no atribuible) use exactamente lo mismo que el motor calculó.
    let allEvents = readJSON(ANALYTICS_DB) || [];
    const leoInteractions = readJSON(LEO_INTERACTIONS_DB) || [];
    // V9 65E-C1: `luMirrorIds(grupos)` da los lectores de quienes se calcula. A la telemetría heredada se le unen sus
    // hechos de sesión de LU conservados en events.db que ya no estén en la memoria rodante (por `eventId`, sin repetir).
    if (typeof luMirrorIds === 'function') {
        try { allEvents = withLuMirror(allEvents, readLuMirror(luMirrorIds(groups))); }
        catch (e) { log(`[METRICS] sesiones de LU conservadas no disponibles: ${e?.code || e?.message}`, 'WARN'); }
    }
    // V9 65E-C (A1): `creditedLuOnly` (tablero, informe y agregados de curso y colegio) deja fuera del cálculo la
    // telemetría de LU SIN constancia de recepción (anterior a 65A). El resumen de Aula Viva nunca la sumó y quien media
    // tampoco la recibe; la administración sí la contaba en el tablero, y el mismo curso daba un lector «activo» en una
    // pantalla y «lectura no atribuible» en la otra. No se acredita en ninguna; se anota (`withUnattributedTelemetry`).
    // La telemetría web sin constancia no cambia: esa lectura consta además en events.db, que es lo que Aula Viva mide.
    const events = creditedLuOnly ? allEvents.filter(e => !(e?.source === LU_ANALYTICS_SOURCE && !Number.isFinite(e?.receivedAt))) : allEvents;
    initMetrics({
        events,
        leoMemory:       readJSON(LEO_MEMORY_DB)      || { memoryMap: {} },
        leoInteractions,
        progress:        getAllProgressAsMap(),
        groups,
        users,
    });
    return { groups, users, events, allEvents, leoInteractions };
}

// ---------------------------------------------------------------------------
// METRICS AUTH HELPERS
// ---------------------------------------------------------------------------

// isAdminRequest se construye en la factoría createAdminAuth (arriba), junto con
// los demás consumidores: Promise<boolean> file-only. TODO call site debe await.

/**
 * Resolve the requesting user from x-user-id header.
 * Returns null if header is missing or user not found.
 */
/**
 * 3E.5 — requester autenticado como en requireProgressOwner: cookie de sesión
 * firmada (compat/enforce) o, donde el modo vigente aún lo admite, x-user-id
 * legacy (authenticatedUserIdOf → sessionAuth.authenticate). null si no hay.
 */
async function sessionRequesterOf(req, users) {
    const ident = await authenticatedUserIdOf(req);
    if (!ident.ok || !ident.userId) return null;
    return users.find(u => u.id === ident.userId) ?? null;
}

/**
 * V9 F5-A — ¿puede este mediador leer el progreso INDIVIDUAL de ese lector?
 * El rol por sí solo ya no basta. Se reutiliza el criterio de las demás rutas de mediación
 * (`individualAccess`, el de `requireSubjectScope({ a2: true })`): el CIS exige que el lector sea
 * miembro de un grupo que ese mediador media en su institución y, además, A2 vigente del lector y
 * C005 vigente del mediador. Un lector B2C personal sigue fuera de alcance (V9 F3-D5).
 * Devuelve 'allow' | 'deny' | 'unavailable' (registro o identidad no verificables ⇒ fallo cerrado).
 * No decide sobre el progreso propio ni sobre la administración: eso lo resuelve quien llama.
 */
function mediatorProgressAccess(requester, users, userId, { pilot = false } = {}) {
    if (!requester || !isMediatorRole(requester)) return 'deny';
    if (isPersonalB2cAccount(users.find(u => u?.id === userId))) return 'deny';
    let d;
    // V9R-DEP1: `pilot` solo desde las rutas de progreso de lectura (anteriores a V9). Los indicadores contextuales
    // y el motor de contexto de Aula Viva llaman sin él: exigen A2 y C005.
    try { d = individualAccess(requester.id, userId, { pilot }); } catch { return 'unavailable'; }
    if (d.decision === 'unavailable') return 'unavailable';
    return d.decision === 'allow' && d.via !== 'self' ? 'allow' : 'deny';
}

/**
 * V9 F7-C2 — ámbito pedagógico: las obras ASOCIADAS a unos grupos. CIS + A2 + C005 deciden si un mediador puede
 * acompañar a un lector; esto decide QUÉ actividad lectora entra en ese acompañamiento. La asociación es la que ya
 * usa el motor de acceso, sin modelo nuevo:
 *   - reglas de acceso vigentes de ámbito `group` de esos grupos (títulos y colecciones);
 *   - en datos heredados, `availableContentIds` / `collectionIds` del grupo, dentro de su vigencia.
 * Una regla de organización o de usuario (compra personal) no pertenece a ningún curso. Un grupo sin asociación
 * registrada no aporta obras: no se infiere pertenencia por lo que el lector haya leído.
 * @param {Iterable<string>} groupIds
 * @returns {{ all: boolean, ids: string[], has: (contentId: unknown) => boolean }}
 */
function groupsContentScope(groupIds) {
    const wanted = new Set([...groupIds].map(String));
    const titles = new Set();
    const collections = new Set();
    let all = false;
    if (wanted.size > 0) {
        const now = Date.now();
        for (const rule of readJSON(ACCESS_DB) || []) {
            if (rule?.scope !== 'group' || !wanted.has(String(rule.scopeId))) continue;
            if (typeof rule.expiresAt === 'number' && Number.isFinite(rule.expiresAt) && now > rule.expiresAt) continue;
            if (Array.isArray(rule.titleIds)) rule.titleIds.forEach(id => titles.add(String(id)));
            if (Array.isArray(rule.collectionIds)) rule.collectionIds.forEach(id => collections.add(String(id)));
            // CHP-CAT-01 B01: la asignación ordinaria del grupo es el catálogo general vigente.
            if (isGeneralCatalogGrant(rule)) universalCatalogIds().forEach(id => titles.add(id));
        }
        const within = (start, end) => (!start || now >= new Date(start).getTime()) && (!end || now <= new Date(end).getTime());
        for (const g of readJSON(GROUPS_DB) || []) {
            if (!g || !wanted.has(String(g.id)) || !within(g.accessStartsAt, g.accessEndsAt)) continue;
            if (g.availableContentIds === 'all') all = true;
            else if (Array.isArray(g.availableContentIds)) g.availableContentIds.forEach(id => titles.add(String(id)));
            if (Array.isArray(g.collectionIds)) g.collectionIds.forEach(id => collections.add(String(id)));
        }
        for (const id of resolveCollectionContentIds([...collections])) titles.add(String(id));
    }
    return { all, ids: [...titles], has: (contentId) => all || titles.has(String(contentId)) };
}
/**
 * V9 F7-C2 — ámbito pedagógico de ESE mediador sobre ESE lector: los grupos que media (CIS) y de los que el
 * lector es miembro hoy. No autoriza nada: se usa después de `mediatorProgressAccess` / `individualAccess`.
 * @throws {IdentityUnavailableError}
 */
function mediatorContentScope(mediatorId, readerId) {
    const shared = [];
    try {
        for (const [gid, roster] of mediatedGroupRosters(String(mediatorId ?? ''))) if (roster.has(String(readerId))) shared.push(gid);
    } catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        return groupsContentScope([]);   // sin identidad verificable no hay ámbito: nada entra
    }
    return groupsContentScope(shared);
}

/**
 * V9 F7-C2R-U1 — contexto pedagógico para indicadores derivados.
 *
 * F7-C2 decide qué obras pertenecen HOY a un curso. Para un indicador derivado hace falta además saber si la lectura
 * ocurrió mientras la obra estaba asociada y el lector era miembro: ni las reglas de acceso ni las membresías guardan
 * desde cuándo valen. El servidor lo anota hacia adelante (`aulaViva/contextLedger.mjs`): al arrancar, cada minuto y
 * tras cada escritura de grupos, accesos o usuarios. No reconstruye historia ni modifica esos almacenes.
 */
function pedagogicalContextSnapshot() {
    const groups = readJSON(GROUPS_DB), users = readJSON(USERS_DB);
    // Un padrón vacío es un fallo de lectura, no un colegio sin lectores: no se observa (cerraría membresías reales).
    if (!Array.isArray(groups) || !Array.isArray(users) || users.length === 0) throw new Error('context_sources_unreadable');
    // V9 65D-2F: solo cuentan como miembros las cuentas que EXISTEN en el padrón. Un id que la nómina del grupo todavía
    // lista pero cuya cuenta ya no existe (baja, supresión, nómina restaurada de una copia) no tiene vinculación
    // vigente: su membresía se cierra (y vence a los 12 meses) y nunca se le vuelve a abrir una fila.
    const accounts = new Set(users.map(u => u?.id).filter(id => typeof id === 'string' && id));
    return groups.filter(g => g && typeof g.id === 'string' && g.id).map(g => {
        const scope = groupsContentScope([g.id]);
        return {
            groupId: g.id,
            works: scope.all ? [ALL_WORKS, ...scope.ids] : scope.ids,
            members: getGroupMembers(g, users, { allGroups: groups, useLegacyColegioFallback: false, warnFn: () => {} }).filter(id => accounts.has(id)),
        };
    });
}
function observePedagogicalContext() {
    if (!observePedagogicalContext.ready || !contextLedgerEnabled()) return;
    try {
        const r = observeContext(pedagogicalContextSnapshot());
        if (r.opened || r.closed) log(`[CONTEXT] asociaciones observadas: ${r.opened} abiertas, ${r.closed} cerradas${r.baseline ? ' (línea base)' : ''}`, 'INFO');
        else if (r.skipped && r.skipped !== 'disabled') log(`[CONTEXT] observación omitida: ${r.skipped}`, 'WARN');
    } catch (e) { log(`[CONTEXT] observación fallida: ${e.message}`, 'WARN'); }
}
function queueContextObservation() {
    if (queueContextObservation.queued || !observePedagogicalContext.ready || !contextLedgerEnabled()) return;
    queueContextObservation.queued = true;
    setImmediate(() => { queueContextObservation.queued = false; observePedagogicalContext(); });
}
observePedagogicalContext.ready = true;
if (contextLedgerEnabled()) {
    setImmediate(observePedagogicalContext);
    setInterval(observePedagogicalContext, Number(process.env.AULA_VIVA_CONTEXT_OBSERVE_INTERVAL_MS) || 60_000).unref();
}
/**
 * Contexto de ESE mediador sobre ESE lector: los grupos que media y de los que el lector es miembro hoy, con las obras
 * de cada uno y su procedencia temporal. No autoriza: se llama después de `mediatorProgressAccess`.
 * @throws {IdentityUnavailableError}
 */
async function mediatorPedagogicalContext(mediatorId, readerId) {
    const shared = [];
    for (const [gid, roster] of mediatedGroupRosters(String(mediatorId ?? ''))) if (roster.has(String(readerId))) shared.push(gid);
    observePedagogicalContext();   // el registro se pone al día antes de leerlo
    const { buildPedagogicalContext } = await import('./aulaViva/pedagogicalContext.mjs');
    return buildPedagogicalContext({ readerId, groups: shared.map(gid => ({ groupId: gid, works: groupsContentScope([gid]) })), intervals: contextIntervals(shared) });
}
/**
 * V9 F7-C2R-U3B — atribución TEMPORAL del progreso al curso.
 *
 * Un progreso es un acumulado por lector y obra: el porcentaje no dice cuándo se leyó. Sí lo dicen sus sesiones
 * (`history[].startedAt`), aunque solo se conservan las últimas 20. Regla, la misma en todas las rutas de mediación:
 *   - `verified_context`     el historial de sesiones está completo y su primera sesión ocurrió con la obra asociada y
 *                            el lector en el curso (y eso consta): el acumulado es del curso y se entrega;
 *   - `unverifiable_history` hay progreso, pero no puede acreditarse que todo él sea del curso (empezó antes de la
 *                            asignación o del ingreso, antes de que se registrara la procedencia, sin sesiones fechadas,
 *                            o con el historial recortado). El porcentaje NO se entrega; sí las sesiones fechadas que
 *                            caen dentro del curso (cuántas, cuánto tiempo, la última);
 *   - sin registro           no hay actividad: `no_activity`.
 * El progreso del lector no se toca: él lo sigue viendo completo. Nada se reescribe ni se infiere.
 *
 * V9 65A — de qué sesiones se fía la regla. La fecha de una sesión la declara el dispositivo; con el registro de
 * procedencia encendido solo cuenta la que el servidor recibió y cuya fecha es coherente con esa recepción
 * (`pedagogicalContext.creditSessions`). Las sesiones salen de las constancias del servidor, no del historial recortado
 * a 20: un progreso con más de 20 sesiones se acredita si todas constan desde su primer guardado. Motivos nuevos:
 * `unverified_session_dates` (alguna sesión con fecha no acreditada). Con el registro apagado, la regla anterior.
 */
const PROGRESS_HISTORY_CAP = 20;
/** Sesiones acreditables de un progreso ante ese contexto; `null` con el registro apagado. `cache`: constancias por lector. */
function creditedSessionsOf(p, context, cache) {
    if (!contextLedgerEnabled() || typeof context?.creditSessions !== 'function') return null;
    const uid = String(p?.userId ?? context.readerId ?? '');
    if (!cache.has(uid)) {
        // Sin poder leer las constancias no hay recepción comprobable: todo queda sin acreditar, nunca al revés.
        try { cache.set(uid, sessionReceiptsOf(uid) ?? new Map()); } catch { cache.set(uid, new Map()); }
    }
    return context.creditSessions(p, cache.get(uid).get(String(p.contentId)));
}
function attributeProgress(records, context) {
    const verified = [], historical = [], receipts = new Map();
    for (const p of Array.isArray(records) ? records : []) {
        if (!p) continue;
        const credit = creditedSessionsOf(p, context, receipts);
        const sessions = credit ? credit.sessions : (Array.isArray(p.history) ? p.history : []);
        const stamps = sessions.map(h => Date.parse(h?.startedAt)).filter(Number.isFinite);
        const first = stamps.length ? Math.min(...stamps) : undefined;
        const cls = context.classify(p.contentId, first);
        if (cls === 'outside_context' || cls === 'no_work') continue;          // la obra no es del curso: no es de quien media
        const truncated = (p.history || []).length >= PROGRESS_HISTORY_CAP;
        const complete = credit ? credit.complete : (stamps.length > 0 && !truncated);
        if (cls === 'in' && complete) { verified.push(p); continue; }
        const inCourse = sessions.filter(h => context.classify(p.contentId, Date.parse(h?.startedAt)) === 'in');
        historical.push({
            contentId: p.contentId, attribution: 'unverifiable_history',
            reason: cls === 'outside_period' ? 'started_before_course'
                : credit && credit.unverified > 0 ? 'unverified_session_dates'
                : stamps.length === 0 || credit?.undatedSaves ? 'undated_progress'
                : cls === 'in' && (!credit || truncated) ? 'session_history_truncated' : 'provenance_not_verifiable',
            verifiedSessions: inCourse.length,
            verifiedReadingTimeMs: inCourse.reduce((sum, h) => sum + Math.max(0, h?.durationSec ?? 0) * 1000, 0),
            lastVerifiedAt: inCourse.map(h => h.startedAt).sort().pop() ?? null,
            ...(credit ? { unverifiedSessions: credit.unverified } : {}),
        });
    }
    return { verified, historical, summary: { verified_context: verified.length, unverifiable_history: historical.length } };
}
/**
 * Contexto de cada lector frente a unos cursos (los que comparte con ellos HOY), con una sola observación del registro.
 * Devuelve `(readerId) => context`. No autoriza: se usa después de los controles de mediación.
 */
async function courseContextResolver(groupIds) {
    const gids = [...new Set([...groupIds].map(String))];
    observePedagogicalContext();
    const { buildPedagogicalContext } = await import('./aulaViva/pedagogicalContext.mjs');
    const groups = readJSON(GROUPS_DB) || [], users = readJSON(USERS_DB) || [];
    const rosters = new Map(gids.map(gid => {
        const g = groups.find(x => x?.id === gid);
        return [gid, new Set(g ? getGroupMembers(g, users, { allGroups: groups, useLegacyColegioFallback: false, warnFn: () => {} }) : [])];
    }));
    const works = new Map(gids.map(gid => [gid, groupsContentScope([gid])]));
    const intervals = contextIntervals(gids);
    const memo = new Map();
    const hasWorks = gids.some(gid => works.get(gid).all || works.get(gid).ids.length > 0);
    return Object.assign((readerId) => {
        const id = String(readerId ?? '');
        if (!memo.has(id)) {
            memo.set(id, buildPedagogicalContext({ readerId: id, intervals,
                groups: gids.filter(gid => rosters.get(gid).has(id)).map(gid => ({ groupId: gid, works: works.get(gid) })) }));
        }
        return memo.get(id);
    }, { hasWorks });
}
const msOfStamp = (ts) => (typeof ts === 'number' ? ts : (typeof ts === 'string' ? Date.parse(ts) : NaN));
/**
 * Actividad FECHADA atribuible: de cada progreso, solo las sesiones que caen dentro del curso (los cálculos que usan
 * esto leen sesiones, no el porcentaje); de Leo, solo las interacciones fechadas dentro del curso.
 */
function attributableActivity(pAll, leoAll, contextOf) {
    const progressMap = {}, receipts = new Map();
    for (const [key, e] of Object.entries(pAll?.progressMap ?? {})) {
        const ctx = e?.userId ? contextOf(e.userId) : null;
        if (!ctx) continue;
        // 65A: las sesiones que el servidor recibió, con la fecha que puede acreditarse (no el historial recortado).
        const credit = creditedSessionsOf(e, ctx, receipts);
        const history = (credit ? credit.sessions : (Array.isArray(e.history) ? e.history : [])).filter(h => ctx.includeContent(e.contentId, Date.parse(h?.startedAt)));
        // 65E-B: `historyCapped` dice si esas sesiones salen del historial lleno (y no de las constancias del servidor).
        if (history.length > 0) progressMap[key] = { ...e, history, historyCapped: !credit && (e.history || []).length >= PROGRESS_HISTORY_CAP };
    }
    return { pDb: { ...pAll, progressMap }, leoRaw: (leoAll || []).filter(e => e?.userId && contextOf(e.userId).includeContent(e.contentId, msOfStamp(e.timestamp))) };
}
/** Predicado con fecha para `metricsService` y el resumen de grupo: (obra, fecha, lector). */
function temporalContentPredicate(contextOf) {
    // V9 65E-C3: `untilTs` (opcional) = cuándo recibió el servidor un dato fechado por el dispositivo. Con él, el dato
    // solo es del curso si el contexto consta vigente desde la fecha declarada hasta esa recepción (regla de 65A, la
    // misma en tablero, resumen de Aula Viva e indicadores contextuales); si cambió en medio, es historial no atribuible.
    const span = (untilTs) => (untilTs === undefined || untilTs === null ? undefined : msOfStamp(untilTs));
    const forUser = (userId) => (contentId, ts, untilTs) => contextOf(userId).includeContent(contentId, msOfStamp(ts), span(untilTs));
    // `historical`: el dato es de una obra del curso, pero su fecha no cae en un periodo acreditado (ni dentro ni fuera).
    const historical = (contentId, ts, userId, untilTs) => {
        if (!userId) return false;
        const at = msOfStamp(ts);
        const cls = contextOf(userId).classify(contentId, at, span(untilTs) ?? at);
        return cls === 'unverifiable' || cls === 'outside_period';
    };
    // 65A: fecha de inicio ACREDITADA de un progreso (su primera sesión, si todas constan recibidas por el servidor
    // desde el primer guardado y con fecha coherente). Sustituye a la lectura directa del historial recortado a 20.
    const receipts = new Map();
    const firstSessionTs = (p, userId) => {
        const uid = userId ?? p?.userId;
        if (!p || !uid) return undefined;
        const credit = creditedSessionsOf({ ...p, userId: uid }, contextOf(uid), receipts);
        if (!credit?.complete) return undefined;
        return Math.min(...credit.sessions.map(h => Date.parse(h.startedAt)));
    };
    // 65B: sesiones de Leo fechadas del lector en el curso, las mismas del ICDLI de Leo del mediador.
    const leoEntriesFor = (userId) => contextualLeoSessions(String(userId), contextOf(userId));
    // 65E-B: sesiones de un progreso con la fecha acreditada (las constancias, no el historial recortado a 20); null
    // con el registro apagado. Para sumar la lectura que solo consta en el progreso (lector EPUB).
    const creditedSessions = (p, userId) => {
        const uid = userId ?? p?.userId;
        if (!p || !uid) return null;
        return creditedSessionsOf({ ...p, userId: uid }, contextOf(uid), receipts)?.sessions ?? null;
    };
    return Object.assign((contentId, ts, userId, untilTs) => (userId ? forUser(userId)(contentId, ts, untilTs) : false),
        { strict: true, forUser, historical, leoEntriesFor, ...(contextLedgerEnabled() ? { firstSessionTs, creditedSessions } : {}) });
}
/**
 * V9 65E-B — predicado de la ADMINISTRACIÓN sobre un curso: la actividad de sus obras asociadas, sin condición de
 * fecha (la administración no necesita atribuir la lectura a un periodo de mediación). Sin él, el agregado
 * administrativo contaba como actividad del curso toda la lectura de sus miembros: compras personales y obras de otros
 * cursos. `null` si el curso tiene asociado todo el catálogo (no hay nada que excluir). `historical`: dato de una obra
 * del curso sin fecha comprobable.
 */
function courseWorksPredicate(works) {
    if (!works || works.all) return null;
    return Object.assign((contentId) => works.has(contentId),
        { strict: true, historical: (contentId, ts) => works.has(contentId) && !Number.isFinite(msOfStamp(ts)) });
}
/**
 * V9 65E-C4 — qué mide cada cifra de un curso, dicho en la propia respuesta.
 *
 * La administración ve la actividad de las obras del curso SIN condición de fecha (65E-B): es ACTIVIDAD OBSERVADA. No es
 * lectura acreditada del curso: una lectura hecha sin conexión cuya obra o membresía cambió antes de que el servidor la
 * recibiera cuenta ahí y no se acredita (65A). Antes las dos cosas llegaban con los mismos nombres de campo y una
 * pantalla de administración podía leerse como participación certificada. Ahora:
 *   - `activityBasis`   dice que las cifras son actividad observada, y con qué criterio;
 *   - `creditedReading` da, aparte, la lectura ACREDITADA con la misma regla 65A que recibe quien media (mismo cálculo,
 *                       mismas funciones): lectores activos acreditados y lectores con lectura no atribuible. Con el
 *                       registro de procedencia apagado no hay acreditación posible y se dice (`available: false`).
 * Ninguna fórmula cambia y nada se cuenta dos veces: son dos cálculos del mismo motor sobre predicados distintos.
 */
const OBSERVED_ACTIVITY_BASIS = Object.freeze({ kind: 'observed_activity', credited: false, scope: 'course_works', dated: false });
async function withCreditedContext(options, courseId) {
    return { ...options, creditedContextOf: contextLedgerEnabled() ? await courseContextResolver([String(courseId)]) : null };
}
/** Lectura acreditada (65A) de TODO el curso, con el cálculo de la mediación. Síncrono: usa el motor ya cargado. */
function creditedCourseReading(courseId, contextOf, loaded, users) {
    if (!contextOf) return { rule: '65A', available: false, reason: 'provenance_not_recorded' };
    const works = groupsContentScope([String(courseId)]);
    const opts = { includeContent: temporalContentPredicate(contextOf), contentScope: works, contextOf };
    const raw = computeCourseMetrics(courseId, opts);
    withProgressOnlyActivity(raw, courseProgressScope(opts).pDb, works);
    withAccessibleReaderActivity(raw, opts, works);
    withUnattributedTelemetry(raw, opts, loaded?.allEvents ?? null);
    const credited = formatCourseResponse(raw, users);
    applyCourseAttribution(credited, courseAttributionOf(raw.studentBreakdown.map(s => s.userId).filter(id => typeof id === 'string'), contextOf));
    return { rule: '65A', available: true, activeStudentCount: credited.summary?.activeStudentCount ?? 0,
        readers_with_unattributable_reading: credited.courseAttribution?.readers_with_unverifiable_history ?? 0 };
}

/** Opciones de cálculo de un curso para la administración (65E-B): solo las obras del curso. */
function adminCourseOptions(courseId) {
    const works = groupsContentScope([String(courseId)]);
    const includeContent = courseWorksPredicate(works);
    return { adminWorks: works, adminCourseId: String(courseId), ...(includeContent ? { includeContent, contentScope: works } : {}) };
}
/** Desde cuándo es completo lo que conservan las dos memorias rodantes de actividad (65E-B). Solo fechas. */
function activityDataCoverage(loaded = null) {
    return { telemetry: rollingCoverage(loaded?.allEvents ?? readJSON(ANALYTICS_DB), e => e?.receivedAt ?? e?.timestamp),
        leo: rollingCoverage(loaded?.leoInteractions ?? readJSON(LEO_INTERACTIONS_DB), e => e?.timestamp) };
}
/**
 * V9 65E-B — telemetría heredada de obras del curso que NO puede fecharse dentro de él ante quien media: sin constancia
 * de recepción (anterior a 65A, la de LU incluida) o fechada fuera del periodo acreditado. No entra en ninguna cifra y
 * no se acredita después; el lector se anota para no presentarlo como «sin actividad».
 */
const LEGACY_SESSION_EVENTS = new Set(['session_start', 'session_heartbeat', 'session_end']);
function withUnattributedTelemetry(raw, metricsOptions, events = null) {
    const historical = metricsOptions?.contextOf ? metricsOptions?.includeContent?.historical : null;
    // 65E-C (A1): la administración (sin condición de fecha) anota solo lo que tampoco cuenta: LU sin constancia de
    // recepción, de obras del curso.
    const adminWorks = typeof historical === 'function' ? null : (metricsOptions?.adminWorks ?? null);
    if (typeof historical !== 'function' && !adminWorks) return raw;
    const ids = new Set((raw.studentBreakdown ?? []).map(st => st.userId));
    const marked = new Set();
    for (const e of events ?? readJSON(ANALYTICS_DB) ?? []) {
        if (!e || !ids.has(e.userId) || marked.has(e.userId) || !LEGACY_SESSION_EVENTS.has(e.event) || typeof e.contentId !== 'string') continue;
        const hit = adminWorks ? (e.source === LU_ANALYTICS_SOURCE && !Number.isFinite(e.receivedAt) && adminWorks.has(e.contentId))
            : historical(e.contentId, Number.isFinite(e.receivedAt) ? e.timestamp : NaN, e.userId, e.receivedAt);
        if (hit) marked.add(e.userId);
    }
    if (marked.size > 0) raw.studentBreakdown = raw.studentBreakdown.map(st => (marked.has(st.userId) ? { ...st, unattributedReading: true } : st));
    return raw;
}
/**
 * Añade a la respuesta de un curso desde cuándo es completa la actividad conservada. Si la telemetría ya rodó, de un
 * lector sin sesiones solo se sabe que no las tiene DESDE esa fecha: la fila lo lleva (`activityKnownSince`) para que no
 * se lea como «nunca ha leído».
 */
function applyActivityCoverage(response, loaded = null) {
    const coverage = activityDataCoverage(loaded);
    response.dataCoverage = coverage;
    if (coverage.telemetry.rolling && Array.isArray(response.studentBreakdown)) {
        response.studentBreakdown = response.studentBreakdown.map(st => (st.hasData === false && st.readsWithoutTelemetry !== true
            ? { ...st, activityKnownSince: coverage.telemetry.from } : st));
    }
    return response;
}
/** Curso sin obras asociadas visto por la administración: se dice (las cifras en cero no son inactividad). */
function applyAdminCourseScope(response, metricsOptions, loaded = null, users = null) {
    const works = metricsOptions.adminWorks;
    if (!works) return response;
    // V9 65E-C4: estas cifras son actividad observada; la lectura acreditada (65A) va aparte y con su nombre.
    response.activityBasis = OBSERVED_ACTIVITY_BASIS;
    response.creditedReading = creditedCourseReading(metricsOptions.adminCourseId, metricsOptions.creditedContextOf ?? null, loaded, users ?? readJSONMetricsLegacy(USERS_DB) ?? []);
    const noWorks = !works.all && works.ids.length === 0;
    // 65E-C (A1): lectores con lectura de obras del curso que no se acredita (LU sin constancia de recepción). No son
    // «sin actividad»: la fila lo dice y el curso anuncia cuántos son, igual que el resumen de Aula Viva.
    let unattributed = 0;
    if (Array.isArray(response.studentBreakdown)) {
        const unknown = new Set();
        response.studentBreakdown = response.studentBreakdown.map(st => {
            if (st.unattributedReading !== true) return st;
            unattributed += 1;
            if (st.hasData !== false || st.readsWithoutTelemetry === true) return st;
            unknown.add(st.userId);
            return { ...st, needsAttention: false, dataState: 'unverifiable_history' };
        });
        if (Array.isArray(response.needsAttention)) response.needsAttention = response.needsAttention.filter(x => !unknown.has(x?.userId));
    }
    response.courseAttribution = { course_has_works: !noWorks, readers_with_unverifiable_history: unattributed };
    if (noWorks && Array.isArray(response.alerts)) response.alerts = [];
    return response;
}
/**
 * Añade a la respuesta de un curso (métricas o informe) el recuento de atribución, por lector y total. Un lector sin
 * actividad acreditada PERO con lectura que no puede atribuirse al curso no se marca como «necesita atención»: de él no
 * se sabe que no lea. Se identifica con `dataState: 'unverifiable_history'` y sale de la lista de atención.
 */
function applyCourseAttribution(response, attributionSummary) {
    const { byReader, ...totals } = attributionSummary;
    const unknown = new Set();
    if (Array.isArray(response.studentBreakdown)) {
        response.studentBreakdown = response.studentBreakdown.map(st => {
            const courseAttribution = byReader[st.userId] ?? { verified_context: 0, unverifiable_history: 0 };
            if (st.readsWithoutTelemetry === true) return { ...st, dataState: 'verified_context', courseAttribution };
            // V9 65D-2: también quien solo tiene lectura accesible (sin progreso) de obras del curso fuera de un periodo acreditado.
            if (st.hasData === false && (courseAttribution.unverifiable_history > 0 || st.unattributedReading === true)) {
                unknown.add(st.userId);
                return { ...st, needsAttention: false, dataState: 'unverifiable_history', courseAttribution };
            }
            return { ...st, dataState: st.hasData === false ? 'no_activity' : 'verified_context', courseAttribution };
        });
    }
    if (Array.isArray(response.needsAttention)) response.needsAttention = response.needsAttention.filter(x => !unknown.has(x?.userId));
    // Curso sin obras asociadas: no hay lectura del curso; las alertas (calculadas sobre nada) no se afirman.
    if (totals.course_has_works === false && Array.isArray(response.alerts)) response.alerts = [];
    // La alerta de baja participación no cuenta como inactivos a quienes tienen lectura que no puede atribuirse: se
    // recalcula sobre los lectores de actividad determinable y lo dice.
    const sc = response.summary?.studentCount, ac = response.summary?.activeStudentCount;
    const i = Array.isArray(response.alerts) ? response.alerts.findIndex(x => x?.type === 'low_engagement') : -1;
    if (unknown.size > 0 && i >= 0 && Number.isFinite(sc) && Number.isFinite(ac)) {
        const known = sc - unknown.size;
        if (known <= 0 || ac / known >= 0.50) response.alerts.splice(i, 1);
        else response.alerts[i] = { ...response.alerts[i], message: `Solo ${ac} de ${known} estudiantes con actividad determinable tienen sesiones registradas (otros ${unknown.size} tienen lectura que no puede atribuirse al curso).` };
    }
    // V9 65E-B: el recuento que la pantalla anuncia incluye a quien tiene lectura no atribuible por CUALQUIER fuente
    // (progreso, telemetría sin constancia, eventos fuera del periodo), no solo por el progreso: antes la fila decía
    // «lectura no atribuible» y el aviso del curso, «0 estudiantes».
    if (Array.isArray(response.studentBreakdown)) {
        totals.readers_with_unverifiable_history = Math.max(totals.readers_with_unverifiable_history ?? 0,
            response.studentBreakdown.filter(st => (st.courseAttribution?.unverifiable_history ?? 0) > 0 || st.unattributedReading === true).length);
    }
    response.courseAttribution = { ...totals, readers_without_verified_activity: unknown.size };
    return response;
}
/** Recuento de atribución de unos lectores frente a su contexto (para decir cuánta lectura no se puede acreditar). */
function courseAttributionOf(readerIds, contextOf) {
    const out = { verified_context: 0, unverifiable_history: 0, readers_with_unverifiable_history: 0, course_has_works: contextOf.hasWorks !== false, byReader: {} };
    for (const id of readerIds) {
        const a = attributeProgress(getProgressByUser(id) || [], contextOf(id));
        out.verified_context += a.summary.verified_context;
        out.unverifiable_history += a.summary.unverifiable_history;
        if (a.summary.unverifiable_history > 0) out.readers_with_unverifiable_history++;
        out.byReader[id] = a.summary;
    }
    return out;
}
/**
 * V9 65E-C2 — sesiones de Lector Único (LU) para el contexto pedagógico.
 *
 * Los indicadores contextuales (trayectoria, cohortes, patrones, recomendaciones) se calculan con la historia de
 * events.db del lector. La sesión de LU no está ahí como lectura: llega por la telemetría heredada y su copia conservada
 * (`lu.read_session_*`) queda fuera de esa historia. Un lector que solo lee en LU salía «sin actividad».
 *
 * Aquí no hay otra fuente ni otra regla: son las MISMAS filas con las que el resumen de Aula Viva ya mide la lectura de
 * LU (`luReadingRows` sobre telemetría heredada ∪ copia conservada, sin repetir por `eventId`): solo las que tienen
 * constancia de recepción, con la fecha del dispositivo. Las que no la tienen entran sin fecha acreditada: si la obra es
 * del curso el resultado es «información insuficiente», no inactividad. Ninguna de estas sesiones existe además como
 * lectura en events.db (ver `luReadingRows`), así que no se cuenta dos veces. El contexto decide después, como con
 * cualquier fila, si la obra es del curso y si la fecha cae en un periodo acreditado.
 *
 * @param {Iterable<string>} readerIds  lectores de quienes se va a calcular
 * @returns {(readerId:string, own:object[], sinceTs:number, nowTs:number) => object[]}  historia del lector con sus sesiones de LU
 */
function luContextHistory(readerIds) {
    const ids = [...new Set([...readerIds].map(String))];
    const wanted = new Set(ids);
    const legacy = (readJSON(ANALYTICS_DB) || []).filter(e => e?.source === LU_ANALYTICS_SOURCE && wanted.has(e.userId));
    const lu = luReadingRows(withLuMirror(legacy, readLuMirror(ids)), ids);
    return (readerId, own, sinceTs, nowTs) => {
        const id = String(readerId);
        // Sin fecha acreditada: la declarada solo sitúa la fila en la ventana (nunca después de ahora).
        const undated = (lu.undated.get(id) || []).map(r => ({ ...r, server_ts: Math.min(Number.isFinite(r.server_ts) ? r.server_ts : nowTs, nowTs) }));
        const extra = [...(lu.get(id) || []), ...undated].filter(r => r.server_ts >= sinceTs);
        if (extra.length === 0) return own;
        const merged = own.concat(extra).sort((a, b) => a.server_ts - b.server_ts);
        if (own.truncated === true) merged.truncated = true;
        return merged;
    };
}
/**
 * Indicadores contextuales de un lector para quien lo acompaña por mediación (CIS + A2 + C005, nunca un B2C personal).
 * Es la entrada que U2 y U3 usarán desde las rutas de Aula Viva y Leo. `{ status, body }`; no escribe la respuesta.
 */
async function contextualIndicatorsFor(requester, users, readerId) {
    const access = mediatorProgressAccess(requester, users, readerId);
    if (access === 'unavailable') return { status: 503, body: { ok: false, error: 'individual_access_unavailable' } };
    if (access !== 'allow') return { status: 403, body: { ok: false, error: 'scope_access_denied', scope_type: 'user', scope_id: String(readerId) } };
    let context;
    try { context = await mediatorPedagogicalContext(requester.id, readerId); }
    catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        return { status: 503, body: { ok: false, error: 'identity_unavailable' } };
    }
    const { computeContextualIndicators, CONTEXT_WINDOW_DAYS } = await import('./aulaViva/pedagogicalContext.mjs');
    const { readOwnEventHistory } = await import('./services/insightMaterializer.mjs');
    const nowTs = Date.now();
    const sinceTs = nowTs - CONTEXT_WINDOW_DAYS * 86_400_000;
    const { result } = computeContextualIndicators({ context, nowTs, events: luContextHistory([readerId])(readerId, readOwnEventHistory(readerId, sinceTs), sinceTs, nowTs) });
    return { status: 200, body: { ok: true, ...result } };
}
/**
 * V9 F7-C2R-U2 — acceso al contexto para las rutas de Aula Viva (se inyecta en sus routers).
 * `reader`: contexto y eventos fechados de UN lector para quien lo acompaña por mediación (mismos controles que el
 * resto de la mediación: rol, nunca un B2C personal, CIS + A2 + C005). `{ ok:false, status, body }` si no procede.
 */
async function aulaVivaContextReader(callerId, readerId, opts = {}) {
    const users = readJSON(USERS_DB) || [];
    const requester = users.find(u => u?.id === String(callerId ?? ''));
    const access = mediatorProgressAccess(requester, users, readerId);
    if (access === 'unavailable') return { ok: false, status: 503, body: { ok: false, error: 'individual_access_unavailable' } };
    if (access !== 'allow') return { ok: false, status: 403, body: { ok: false, error: 'scope_access_denied', scope_type: 'user', scope_id: String(readerId) } };
    let context;
    try { context = await mediatorPedagogicalContext(requester.id, readerId); }
    catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        return { ok: false, status: 503, body: { ok: false, error: 'identity_unavailable' } };
    }
    const { HISTORY_DAYS } = await import('./aulaViva/contextualView.mjs');
    const { readOwnEventHistory } = await import('./services/insightMaterializer.mjs');
    const nowTs = Date.now(), sinceTs = nowTs - (opts.historyDays ?? HISTORY_DAYS) * 86_400_000;
    return { ok: true, context, nowTs, mediatorIds: groupMediatorIds(context.groupIds),
        events: luContextHistory([readerId])(readerId, readOwnEventHistory(readerId, sinceTs), sinceTs, nowTs) };
}
/** Quienes median unos grupos (para saber qué intervenciones pertenecen al contexto de esos cursos). */
function groupMediatorIds(groupIds) {
    const wanted = new Set([...groupIds].map(String)), out = new Set();
    for (const g of readJSON(GROUPS_DB) || []) {
        if (!g || !wanted.has(String(g.id))) continue;
        for (const id of Array.isArray(g.mediatorIds) ? g.mediatorIds : []) out.add(String(id));
        if (g.teacherId) out.add(String(g.teacherId));
    }
    return [...out];
}
/**
 * Lectores que ese mediador puede acompañar HOY (miembros de los grupos que media, con A2 vigente y C005 del mediador;
 * nunca un B2C personal), cada uno con su contexto. `onlyGroup`: solo ese curso, y el contexto se limita a él (agregados
 * de curso). Registro de decisiones o identidad no verificables ⇒ 503 (fallo cerrado). Las asociaciones se observan una
 * sola vez por petición.
 */
async function aulaVivaContextReaders(callerId, { onlyGroup = null, historyDays = null } = {}) {
    const users = readJSON(USERS_DB) || [];
    const requester = users.find(u => u?.id === String(callerId ?? ''));
    if (!requester || !isMediatorRole(requester)) return { ok: false, status: 403, body: { ok: false, error: 'scope_access_denied' } };
    let rosters;
    try { rosters = mediatedGroupRosters(requester.id); }
    catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        return { ok: false, status: 503, body: { ok: false, error: 'identity_unavailable' } };
    }
    if (onlyGroup !== null) {
        const roster = rosters.get(String(onlyGroup));
        if (!roster) return { ok: false, status: 403, body: { ok: false, error: 'scope_access_denied', scope_type: 'group', scope_id: String(onlyGroup) } };
        rosters = new Map([[String(onlyGroup), roster]]);
    }
    const check = individualAccessChecker(requester.id);
    const shared = new Map();      // lector → grupos compartidos; null = no elegible
    for (const [gid, roster] of rosters) {
        for (const sid of roster) {
            if (!shared.has(sid)) {
                let eligible = !isPersonalB2cAccount(users.find(u => u?.id === sid));
                if (eligible) {
                    const d = check(sid);
                    if (d.decision === 'unavailable') return { ok: false, status: 503, body: { ok: false, error: d.cause === 'individual_access_unavailable' ? 'individual_access_unavailable' : 'identity_unavailable' } };
                    eligible = d.decision === 'allow' && d.via === 'mediator_of_member_group';
                }
                shared.set(sid, eligible ? [] : null);
            }
            shared.get(sid)?.push(gid);
        }
    }
    observePedagogicalContext();
    const { buildPedagogicalContext, CONTEXT_WINDOW_DAYS } = await import('./aulaViva/pedagogicalContext.mjs');
    const { readOwnEventHistory } = await import('./services/insightMaterializer.mjs');
    const works = new Map([...rosters.keys()].map(gid => [gid, groupsContentScope([gid])]));
    const intervals = contextIntervals(rosters.keys());
    const nowTs = Date.now(), sinceTs = nowTs - (historyDays ?? CONTEXT_WINDOW_DAYS) * 86_400_000;
    const withLu = luContextHistory([...shared].filter(([, gids]) => gids).map(([sid]) => sid));   // 65E-C2: una sola lectura para todos
    const readers = [];
    for (const [readerId, gids] of shared) {
        if (!gids) continue;
        readers.push({ readerId, groupIds: gids,
            context: buildPedagogicalContext({ readerId, groups: gids.map(gid => ({ groupId: gid, works: works.get(gid) })), intervals }),
            events: withLu(readerId, readOwnEventHistory(readerId, sinceTs), sinceTs, nowTs) });
    }
    // V9 F7-C2R-U3D: los cursos y clubes mediados (para las cohortes de nómina de quien media).
    const allGroups = readJSON(GROUPS_DB) || [];
    const groups = [...rosters.keys()].map(gid => { const g = allGroups.find(x => x?.id === gid); return { id: gid, type: g?.type === 'club' ? 'club' : 'course', name: g?.name ?? gid }; });
    return { ok: true, nowTs, readers, roster: shared.size, mediatorIds: groupMediatorIds(rosters.keys()), groups };
}
const aulaVivaContextOverview = (callerId) => aulaVivaContextReaders(callerId);
/**
 * V9 BIII F5-DP2 — lo que la ADMINISTRACIÓN recibe de un lector de colegio que además lee obras compradas por su cuenta.
 *
 * El almacén derivado (perfil, señales, riesgo, vector, recomendaciones, impacto) se calculó con toda su actividad y no
 * dice de qué obra salió cada cifra. Para ese lector la administración no lo recibe: recibe los mismos indicadores,
 * calculados al consultar con las funciones de Aula Viva sobre su lectura INSTITUCIONAL (las mismas filas que usa el
 * motor global, sin las de sus obras personales; el clasificador es `personalReadingBoundary`). No hay condición de
 * fecha: es la misma base de «actividad observada» de los tableros de la administración (65E-B).
 *   null                       no hay lectura personal que separar: se conserva el almacén derivado, sin cambios;
 *   { ok:false, personal }     cuenta personal: nada suyo es institucional;
 *   { ok:true, context, … }    entradas para `buildContextualView` / `contextualImpactRows`.
 * No autoriza: se llama después del control de alcance de cada ruta.
 */
async function aulaVivaAdministrationReader(readerId, opts = {}) {
    const rid = String(readerId ?? '');
    const boundary = personalReadingBoundary(readJSON(USERS_DB) || [], rid);
    if (boundary.account) return { ok: false, personal: true };
    if (!boundary.personal) return null;
    const groupIds = (readJSON(GROUPS_DB) || []).filter(g => g && unionGroupMemberIds(g).includes(rid)).map(g => String(g.id));
    const classify = (contentId) => (boundary.work(contentId) ? 'outside_context' : 'in');
    const context = { readerId: rid, groupIds, hasWorks: true, classify, includeContent: (contentId) => classify(contentId) === 'in',
        includeEvent: (row) => !!row && String(row.user_id) === rid && classify(row.content_id) === 'in',
        describe: () => ({ basis: 'institutional_reading', groups: groupIds.map(gid => ({ group_id: gid, works: null, all_works: false })) }) };
    const { HISTORY_DAYS } = await import('./aulaViva/contextualView.mjs');
    const { readOwnEventHistory } = await import('./services/insightMaterializer.mjs');
    const nowTs = Date.now(), sinceTs = nowTs - (opts.historyDays ?? HISTORY_DAYS) * 86_400_000;
    // 'credit': la lectura de LU conservada cuenta como lectura, igual que en el cálculo global que esto sustituye.
    return { ok: true, context, nowTs, mediatorIds: groupMediatorIds(groupIds), events: readOwnEventHistory(rid, sinceTs, undefined, 'credit') };
}
const aulaVivaContextGroup = (callerId, groupId, opts = {}) => aulaVivaContextReaders(callerId, { onlyGroup: groupId, ...opts });
/**
 * V9 F7-C2R-U3 — entradas CONTEXTUALES de Leo para quien media a un lector: evidencias fechadas del curso, y con ellas
 * el perfil, las sesiones por obra y el ICDLI. Mismos controles que el resto de la mediación.
 */
async function leoContextFor(callerId, readerId) {
    const a = await aulaVivaContextReader(callerId, readerId);
    if (!a.ok) return a;
    const { computeContextualIndicators } = await import('./aulaViva/pedagogicalContext.mjs');
    const { buildLeoContextInputs } = await import('./leoContextInputs.js');
    const reading = computeContextualIndicators({ context: a.context, events: a.events, nowTs: a.nowTs }).result;
    return { ok: true, leoContext: buildLeoContextInputs(String(readerId), a.context, { readingState: reading, provenanceRecorded: contextLedgerEnabled() }) };
}
// Ruta de VERIFICACIÓN del motor (laboratorio): apagada salvo AULA_VIVA_CONTEXT_PREVIEW_ENABLED=1. No reabre ninguna
// pantalla; las rutas de Aula Viva y Leo siguen reteniendo los indicadores individuales (F7-C2S) hasta U2 y U3.
app.get('/api/aula-viva/context/students/:userId/indicators', requireUserAuth, async (req, res) => {
    if (process.env.AULA_VIVA_CONTEXT_PREVIEW_ENABLED !== '1') return res.status(404).json({ ok: false, error: 'not_found' });
    try {
        const users = readJSON(USERS_DB) || [];
        const requester = await sessionRequesterOf(req, users);
        const out = await contextualIndicatorsFor(requester, users, String(req.params.userId || ''));
        res.set('Cache-Control', 'no-store');
        res.status(out.status).json(out.body);
    } catch (e) {
        log(`[CONTEXT] indicadores contextuales: ${e.message}`, 'ERROR');
        res.status(500).json({ ok: false, error: 'context_indicators_failed' });
    }
});

/**
 * True if user has the mediador role.
 * DT-05: 'profesor' eliminado del modelo. Safety net: también acepta 'profesor'
 * para datos legacy que no hayan pasado por la migración DT-04.
 */
function isMediatorRole(user) {
    return (user.roles ?? []).some(r => r === 'mediador' || r === 'profesor');
}

/**
 * True if `user` is assigned as mediator of `courseId`.
 * Checks: group.teacherId, group.mediatorIds, and user.groupIds (reverse lookup).
 */
function isMediatorOfCourse(user, courseId, groups) {
    const group = groups.find(g => g.id === courseId);
    if (!group) return false;
    return (
        group.teacherId === user.id ||
        (group.mediatorIds ?? []).includes(user.id) ||
        (user.groupIds    ?? []).includes(courseId)
    );
}

/**
 * V9 F5-C2 — lectores de un curso cuyos datos puede ver ese mediador en métricas y reportes de curso.
 * Antes bastaba estar asignado al curso: el desglose traía a TODOS los miembros, sin A2 ni C005.
 * Mismos controles que el resto de la mediación, sin motor nuevo:
 *  - curso: uno que el CIS reconoce como mediado por esa persona (`mediatedGroupRosters`);
 *  - lector: miembro HOY de ese curso + `individualAccessChecker` (A2 del lector y C005 del mediador); un B2C personal, nunca.
 * Devuelve { decision: 'deny' } | { decision: 'unavailable' } | { decision: 'allow', eligible: Set }.
 * Identidad o registro de decisiones no verificables ⇒ 'unavailable' (fallo cerrado). No decide sobre la administración.
 */
function mediatorCourseReaders(requester, courseId) {
    if (!requester || !isMediatorRole(requester)) return { decision: 'deny' };
    let roster;
    try { roster = mediatedGroupRosters(requester.id).get(String(courseId ?? '')); }
    catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        log(`[AUTHZ] course metrics scope unavailable: ${e.causeTag}`, 'ERROR');
        return { decision: 'unavailable' };
    }
    if (!roster) return { decision: 'deny' };
    // V9R-DEP1: SIN la condición de piloto. En la versión anterior a V9 el tablero y el informe del curso estaban
    // restringidos para quien media (403 `course_detail_restricted`, SEC-SESSION-IDENTITY-04U): no son una función
    // que el piloto tuviera. Exigen A2 del lector y C005 del mediador.
    const check = individualAccessChecker(requester.id);
    const users = readJSON(USERS_DB) || [];
    const eligible = new Set();
    for (const sid of roster) {
        if (isPersonalB2cAccount(users.find(u => u?.id === sid))) continue;
        const d = check(sid);
        if (d.decision === 'unavailable') return { decision: 'unavailable' };
        if (d.decision === 'allow' && d.via !== 'self') eligible.add(sid);
    }
    return { decision: 'allow', eligible };
}
/**
 * Autorización común de métricas y reporte de curso. Devuelve las opciones para `computeCourseMetrics`
 * (administración: sin filtro; mediador: solo sus lectores elegibles) o null si ya respondió (403/503, sin datos).
 */
async function courseMetricsOptions(req, res, requester, courseId) {
    // V9 65E-B: la administración ve el curso completo, pero solo la actividad de las obras del curso.
    if (await isAdminRequest(req)) return withCreditedContext(adminCourseOptions(courseId), courseId);
    const scope = mediatorCourseReaders(requester, courseId);
    // V9 F7-C2: además, solo la actividad de las obras asociadas a ESE curso (ni otras obras institucionales ni compras).
    if (scope.decision === 'allow') {
        const works = groupsContentScope([String(courseId)]);
        // V9 F7-C2R-U3B: y solo la actividad FECHADA dentro del curso (obra asociada y lector miembro en ese momento).
        const contextOf = await courseContextResolver([String(courseId)]);
        return { includeStudent: (id) => scope.eligible.has(id), includeContent: temporalContentPredicate(contextOf), contentScope: works,
            contextOf, eligibleIds: [...scope.eligible] };
    }
    // V9 F5-E4 — administrador de plataforma con sesión firmada y cuenta activa: el curso COMPLETO, pero solo en
    // agregados (`aggregateOnly`). El rol no concede por sí mismo el desglose individual: ese sigue siendo de la
    // autoridad de máquina y del mediador con A2 y C005. Va después del camino del mediador, que no cambia.
    let admin = null;
    try { admin = await administrativeActorOf(req); }
    catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        log(`[AUTHZ] course metrics admin scope unavailable: ${e.causeTag}`, 'ERROR');
        res.status(503).json({ error: 'identity_unavailable' });
        return null;
    }
    if (admin) return { aggregateOnly: true, ...(await withCreditedContext(adminCourseOptions(courseId), courseId)) };
    if (scope.decision === 'unavailable') { res.status(503).json({ error: 'individual_access_unavailable' }); return null; }
    res.status(403).json({ error: 'Acceso denegado' });
    return null;
}
/**
 * V9 F5-E4 — proyección AGREGADA de métricas o informe de curso para la administración humana: se retiran el
 * desglose por estudiante y las dos listas con nombre. Nada se sustituye por ceros ni por listas vacías: los campos
 * no van, y `aggregateOnly` lo declara. Los demás (resumen, promedios, niveles, distribuciones, alertas, backbone,
 * metadatos del informe) son del curso entero y no identifican a nadie.
 */
const COURSE_INDIVIDUAL_FIELDS = Object.freeze(['studentBreakdown', 'topPerformers', 'needsAttention']);
function aggregateCourseProjection(response) {
    const out = { ...response, aggregateOnly: true };
    for (const k of COURSE_INDIVIDUAL_FIELDS) delete out[k];
    return out;
}
/** Sin usuarios NO se consulta el backbone: una lista vacía equivale allí a «sin filtro» (agregado de la plataforma). */
function scopedBackboneMetrics(userIds, works = null) {
    // 65E-B: con ámbito de obras, solo ellas; un ámbito sin obras no consulta nada (lista vacía = «sin filtro»).
    const worksEmpty = works && !works.all && works.ids.length === 0;
    if (userIds.length > 0 && !worksEmpty) return safeLoadBackboneMetrics({ userIds, windowDays: 30, ...(works && !works.all ? { contentIds: works.ids } : {}) });
    const empty = emptyBackboneMetrics({ windowDays: 30 });
    empty.funnels  = emptyBackboneFunnels({ windowDays: 30 });
    empty.insights = emptyBackboneInsights({ windowDays: 30 });
    return empty;
}
/**
 * V9 F5-E4 — métricas e informe por COLEGIO: autoridad de máquina o administrador de plataforma con sesión firmada
 * y cuenta activa. La respuesta ya era solo agregada (totales, promedios y una fila por curso); no lleva estudiantes.
 * @returns {Promise<boolean>} false = ya respondió.
 */
async function requireSchoolMetricsAdmin(req, res) {
    try {
        if (await administrativeActorOf(req)) return true;
    } catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        log(`[AUTHZ] school metrics scope unavailable: ${e.causeTag}`, 'ERROR');
        res.status(503).json({ error: 'identity_unavailable' });
        return false;
    }
    res.status(403).json({ error: 'Acceso denegado: solo administradores' });
    return false;
}

// ---------------------------------------------------------------------------
// SCHOOL IDENTIFIER HELPERS
// ---------------------------------------------------------------------------

/**
 * Derive a stable URL-safe slug from a school name.
 * "Colegio Chibalete" → "colegio-chibalete"
 * Accent-stripped, lowercased, non-alphanumeric runs replaced with "-".
 */
function schoolNameToSlug(name) {
    return name
        .toLowerCase()
        .trim()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')   // strip combining accents
        .replace(/[^a-z0-9]+/g, '-')       // non-alphanumeric → hyphen
        .replace(/^-|-$/g, '');            // trim leading/trailing hyphens
}

/**
 * Resolve a school by slug OR by raw name (case-insensitive, backward-compatible).
 * Returns { schoolId: string (slug), schoolName: string (canonical) } or null.
 *
 * Accepts:
 *   - "colegio-chibalete"   (new stable slug form)
 *   - "Colegio Chibalete"   (legacy name form — still supported)
 */
function resolveSchoolRecord(input, groups) {
    const normalizedInput = input.toLowerCase().trim();
    const match = groups.find(g => {
        if (!g.school) return false;
        const name = g.school.trim();
        return (
            name.toLowerCase() === normalizedInput ||   // exact name match (case-insensitive)
            schoolNameToSlug(name) === normalizedInput  // slug match
        );
    });
    if (!match) return null;
    const schoolName = match.school.trim();
    return { schoolId: schoolNameToSlug(schoolName), schoolName };
}

// ---------------------------------------------------------------------------
// ALERT GENERATION
// ---------------------------------------------------------------------------

const ALERT_SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };

/**
 * Generate structured alerts from behavioral metrics and reading level scores.
 *
 * @param {object} behavioral   - BehavioralMetrics object
 * @param {object} readingLevels - ReadingLevelScores object
 * @param {'student'|'course'|'school'} context
 * @param {object} extras       - Optional: { studentCount, activeStudentCount }
 *                                for engagement alert at group level
 *
 * Alerts are deduplicated by type and sorted high → medium → low.
 */
function generateAlerts(behavioral, readingLevels, context = 'student', extras = {}) {
    const seen   = new Set();
    const alerts = [];

    const add = (type, severity, message) => {
        if (seen.has(type)) return; // deduplicate by type
        seen.add(type);
        alerts.push({ type, severity, message });
    };

    // low_sessions: sparse data — metrics may not be representative
    const sessionThreshold = context === 'student' ? 3 : 0;
    if (behavioral.totalSessions <= sessionThreshold) {
        add('low_sessions', 'low',
            context === 'student'
                ? 'El estudiante tiene pocas sesiones registradas. Las métricas pueden no ser representativas.'
                : 'El grupo tiene poca actividad registrada. Se necesitan más datos para métricas confiables.');
    }

    // low_trance: reader rarely enters sustained focus flow (streak >= 3)
    const tranceThreshold = context === 'school' ? 0.15 : 0.20;
    if (behavioral.totalSessions > 0 && behavioral.tranceEntryRate < tranceThreshold) {
        add('low_trance', context === 'school' ? 'high' : 'medium',
            'Baja tasa de flujo de concentración. Los lectores interrumpen la lectura con frecuencia antes de alcanzar ritmo sostenido.');
    }

    // low_continuity: high streak-break rate indicates fragmented reading
    const breakThreshold = context === 'student' ? 0.50 : 0.60;
    if (behavioral.totalSessions > 0 && behavioral.streakBreakRate > breakThreshold) {
        add('low_continuity', 'medium',
            'Alta tasa de interrupciones de racha. Indica lectura fragmentada o dificultad sostenida de atención.');
    }

    // low_inference: reader struggles beyond the literal level
    const inferThreshold = context === 'student' ? 30 : 25;
    if (readingLevels.inferential < inferThreshold) {
        add('low_inference', 'high',
            'Nivel inferencial bajo. El lector puede tener dificultad para derivar significado más allá del contenido explícito.');
    }

    // low_engagement: group-level only — fewer active students than expected
    const { studentCount, activeStudentCount, totalLeoInteractions, totalLeoOfflineAttempts } = extras;
    if (studentCount != null && activeStudentCount != null && studentCount > 0) {
        const engThreshold = context === 'school' ? 0.40 : 0.50;
        const engSeverity  = context === 'school' ? 'high' : 'medium';
        if (activeStudentCount / studentCount < engThreshold) {
            add('low_engagement', engSeverity,
                `Solo ${activeStudentCount} de ${studentCount} estudiantes tienen sesiones registradas.`);
        }
    }

    // leo_offline_barrier: significant offline Leo attempts detected
    if (totalLeoOfflineAttempts != null && totalLeoOfflineAttempts > 0) {
        const totalAttempts = (totalLeoInteractions ?? 0) + totalLeoOfflineAttempts;
        const offlineRatio  = totalAttempts > 0 ? totalLeoOfflineAttempts / totalAttempts : 1;
        if (offlineRatio > 0.40 || totalLeoOfflineAttempts >= 5) {
            add('leo_offline_barrier', 'medium',
                `${totalLeoOfflineAttempts} intento${totalLeoOfflineAttempts > 1 ? 's' : ''} de Leo sin conexión registrado${totalLeoOfflineAttempts > 1 ? 's' : ''}. Puede indicar una barrera de conectividad.`);
        }
    }

    // Sort: high → medium → low
    return alerts.sort((a, b) => ALERT_SEVERITY_ORDER[a.severity] - ALERT_SEVERITY_ORDER[b.severity]);
}

// ---------------------------------------------------------------------------
// RESPONSE FORMATTERS
// ---------------------------------------------------------------------------

/** Map a composite score (0–100) to a human-readable level label in Spanish. */
function compositeToLabel(score) {
    if (score >= 75) return 'Avanzado';
    if (score >= 55) return 'En desarrollo';
    if (score >= 30) return 'Básico';
    return 'Inicial';
}

/** Round a number to 1 decimal place. */
function r1(n) { return Math.round(n * 10) / 10; }

/** Return a reading-levels object with all scores rounded to 1 decimal. */
function roundReadingLevels(rl) {
    return {
        literal:     r1(rl.literal),
        inferential: r1(rl.inferential),
        critical:    r1(rl.critical),
        reflective:  r1(rl.reflective),
        composite:   r1(rl.composite),
    };
}

/**
 * Format raw StudentMetrics into the structured API response shape.
 */
function formatStudentResponse(raw) {
    const alerts = generateAlerts(raw.behavioral, raw.readingLevels, 'student');
    return {
        userId:     raw.userId,
        dataWindow: raw.dataWindow,
        computedAt: raw.computedAt,
        summary: {
            totalSessions:        raw.behavioral.totalSessions,
            totalReadingTimeMs:   raw.behavioral.totalReadingTimeMs,
            distinctContentsRead: raw.behavioral.distinctContentsRead,
            composite:            r1(raw.readingLevels.composite),
            level:                compositeToLabel(raw.readingLevels.composite),
        },
        productMetrics: raw.behavioral,
        readingLevels:  roundReadingLevels(raw.readingLevels),
        icdli:          raw.icdli,
        alerts,
    };
}

/**
 * Build a Map<contentId, { title, type }> from content.json.
 * Returns empty map on read failure — callers fall back to contentId display.
 */
function buildContentMap() {
    try {
        const items = readJSON(DB_FILE) || [];
        return new Map(
            (Array.isArray(items) ? items : []).map(c => [
                c.id,
                { title: c.titulo ?? c.id, type: c.tipo ?? null }
            ])
        );
    } catch { return new Map(); }
}

/** Resolve a human-readable title from contentId, falling back gracefully. */
function resolveContentTitle(contentId, contentMap) {
    return contentMap.get(contentId)?.title ?? `Contenido ${contentId.slice(-8)}`;
}

/**
 * Build a ReadingDetails object from student.contentStats, enriched with titles.
 * Caps at 2 in-progress, 3 completed, 2 abandoned — sorted by recency.
 */
function buildReadingDetails(contentStats, contentMap) {
    const contents = contentStats?.contents ?? [];
    const byRecency = (a, b) => (b.lastReadAt ?? '').localeCompare(a.lastReadAt ?? '');

    const inProgress = contents
        .filter(c => c.status === 'in_progress')
        .sort(byRecency)
        .slice(0, 2)
        .map(c => ({
            contentId:          c.contentId,
            title:              resolveContentTitle(c.contentId, contentMap),
            type:               contentMap.get(c.contentId)?.type ?? null,
            progressPercentage: c.progressPercentage,
            totalReadingTimeMs: c.totalReadingTimeMs,
        }));

    const completed = contents
        .filter(c => c.status === 'completed')
        .sort(byRecency)
        .slice(0, 3)
        .map(c => ({
            contentId: c.contentId,
            title:     resolveContentTitle(c.contentId, contentMap),
            type:      contentMap.get(c.contentId)?.type ?? null,
            lastReadAt: c.lastReadAt,
        }));

    const abandoned = contents
        .filter(c => c.status === 'abandoned')
        .sort(byRecency)
        .slice(0, 2)
        .map(c => ({
            contentId:          c.contentId,
            title:              resolveContentTitle(c.contentId, contentMap),
            type:               contentMap.get(c.contentId)?.type ?? null,
            progressPercentage: c.progressPercentage,
        }));

    return { inProgress, completed, abandoned };
}

/**
 * Build a single student row for the course breakdown table.
 * Adds needsAttention flag and hasData boolean for direct UI consumption.
 */
function buildStudentBreakdownRow(student, users, contentMap) {
    const user       = users.find(u => u.id === student.userId);
    const hasData    = student.behavioral.totalSessions > 0;
    // V9 65D-1: lectura registrada solo por el progreso (EPUB, Álbum… visores que no emiten telemetría): cuenta como
    // actividad, pero sin ella no hay nivel lector que calcular. `hasData` sigue significando «nivel calculable».
    const progressOnly = student.progressOnly ?? null;
    const readsWithoutTelemetry = !hasData && (progressOnly?.sessions ?? 0) > 0;
    // needsAttention: no activity OR composite score at the lowest ICDLI tier (quien lee sin telemetría no es «sin actividad»)
    const needsAttention = hasData ? student.readingLevels.composite < 30 : !readsWithoutTelemetry;
    return {
        userId:                  student.userId,
        name:                    user?.nombre_completo ?? student.userId,
        hasData,
        needsAttention,
        ...(readsWithoutTelemetry ? { readsWithoutTelemetry: true } : {}),
        ...(student.unattributedReading === true ? { unattributedReading: true } : {}),
        // V9 65E-B: sus sesiones salen de un historial lleno (últimas 20 por obra): el total es un mínimo.
        ...(progressOnly?.capped === true ? { sessionHistoryCapped: true } : {}),
        // Sesiones y tiempo: telemetría + progreso de las obras sin telemetría (nunca la misma obra por las dos vías).
        progressOnlySessions:    progressOnly?.sessions ?? 0,
        // V9 65D-2: de ellas, las del Visor Accesible (eventos nativos).
        accessibleReaderSessions: progressOnly?.accessibleSessions ?? 0,
        totalSessions:           student.behavioral.totalSessions + (progressOnly?.sessions ?? 0),
        composite:               r1(student.readingLevels.composite),
        literal:                 r1(student.readingLevels.literal),
        inferential:             r1(student.readingLevels.inferential),
        critical:                r1(student.readingLevels.critical),
        reflective:              r1(student.readingLevels.reflective),
        level:                   compositeToLabel(student.readingLevels.composite),
        totalLeoInteractions:    student.leoMetrics?.totalLeoInteractions ?? 0,
        totalLeoOfflineAttempts: student.leoMetrics?.totalLeoOfflineAttempts ?? 0,
        dominantLeoType:         student.leoMetrics?.dominantType ?? null,
        lastAccessAt:            student.lastAccessAt ?? null,
        totalReadingTimeMs:      student.behavioral.totalReadingTimeMs + (progressOnly?.readingTimeMs ?? 0),
        contentsInProgress:      student.contentStats?.inProgress ?? 0,
        contentsCompleted:       student.contentStats?.completed  ?? 0,
        contentsAbandoned:       student.contentStats?.abandoned  ?? 0,
        readingDetails:          buildReadingDetails(student.contentStats, contentMap ?? new Map()),
    };
}

/**
 * V9 65D-1 — progreso que el tablero y el informe de curso leen además de la telemetría: para quien media, solo las
 * sesiones fechadas dentro del curso (`attributableActivity`, 65A); sin mediación, el de las obras del ámbito o todo.
 */
function courseProgressScope(metricsOptions) {
    const works = metricsOptions.contentScope ?? null;
    const pAll  = getAllProgressAsMap();
    const leoAll = readJSON(LEO_INTERACTIONS_DB) || [];
    const scoped = metricsOptions.contextOf ? attributableActivity(pAll, leoAll, metricsOptions.contextOf) : null;
    const pDb = scoped ? scoped.pDb : works ? { ...pAll, progressMap: Object.fromEntries(Object.entries(pAll.progressMap ?? {}).filter(([, e]) => works.has(e?.contentId))) } : pAll;
    const leoRaw = scoped ? scoped.leoRaw : works ? leoAll.filter(e => works.has(e?.contentId)) : leoAll;
    return { pDb, leoRaw, works };
}

/**
 * V9 65D-1 — lectura que solo registró el progreso. El EPUB, el Álbum y LU sin telemetría guardan su progreso (con sus
 * sesiones) pero no emiten los eventos heredados de los que salen sesiones, tiempo y nivel del tablero: el lector
 * aparecía «Inactivo» / «Sin datos» con lectura registrada. A cada lector se le suman las sesiones del progreso de las
 * obras en las que NO hay sesiones de telemetría (la misma obra nunca por las dos vías), y quien solo tiene esas
 * sesiones cuenta como activo y sale de la lista de atención. Su nivel no se calcula: esa fuente no tiene bloques ni
 * interacciones. No cambia ninguna fórmula.
 */
function withProgressOnlyActivity(raw, pDb, courseWorks = null) {
    // Sin mediación (administración) el progreso no está acotado al curso: solo cuentan las obras del curso, nunca la
    // lectura personal (B2C) ni la de otros cursos.
    const inCourse = courseWorks && !courseWorks.all && typeof courseWorks.has === 'function' ? (c) => courseWorks.has(c) : () => true;
    const byUser = new Map();
    for (const e of Object.values(pDb?.progressMap ?? {})) {
        if (!e?.userId || typeof e.contentId !== 'string' || !Array.isArray(e.history) || e.history.length === 0) continue;
        if (!inCourse(e.contentId)) continue;
        if (!byUser.has(e.userId)) byUser.set(e.userId, []);
        byUser.get(e.userId).push(e);
    }
    const gained = new Set();
    raw.studentBreakdown = (raw.studentBreakdown ?? []).map(st => {
        const legacy = new Set(st.sessionContentIds ?? []);
        let sessions = 0, readingTimeMs = 0, capped = false;
        for (const e of byUser.get(st.userId) ?? []) {
            // V9 65E-B: en una obra con telemetría, las sesiones web del progreso ya están contadas por ella; las del
            // lector EPUB no (ese lector solo guarda progreso) y antes se perdían al leer la misma obra por las dos vías.
            const viaTelemetry = legacy.has(e.contentId);
            let counted = 0;
            for (const h of e.history) {
                if (!h || typeof h.sessionId !== 'string' || !h.sessionId) continue;
                if (viaTelemetry && !isProgressOnlySession(h)) continue;
                sessions += 1; counted += 1;
                readingTimeMs += Math.max(0, Number(h.durationSec) || 0) * 1000;
            }
            // Historial lleno leído tal cual (no las constancias del servidor): pudo haber sesiones anteriores.
            if (counted > 0 && (e.historyCapped ?? e.history.length >= PROGRESS_HISTORY_CAP)) capped = true;
        }
        if (sessions === 0) return st;
        if ((st.behavioral?.totalSessions ?? 0) === 0) gained.add(st.userId);
        return { ...st, progressOnly: { sessions, readingTimeMs, ...(capped ? { capped: true } : {}) } };
    });
    if (gained.size > 0) {
        raw.activeStudentCount = (raw.activeStudentCount ?? 0) + gained.size;
        if (Array.isArray(raw.needsAttention)) raw.needsAttention = raw.needsAttention.filter(id => !gained.has(id));
    }
    return raw;
}

/**
 * V9 65D-2 — lectura del Visor Accesible en el tablero y el informe. Ese visor registra su sesión solo por el hook
 * nativo (events.db): ni telemetría heredada ni progreso, las dos fuentes que estas superficies leen. Sus sesiones y
 * su tiempo se suman al lector con la misma marca que la lectura registrada solo por el progreso (activo, sin nivel
 * calculable: no hay bloques ni interacciones). No puede duplicar: ninguna otra fuente contiene esas sesiones.
 * Ámbito: para quien media, solo filas fechadas dentro del curso (reloj del servidor); sin mediación, obras del curso.
 */
function withAccessibleReaderActivity(raw, metricsOptions, courseWorks) {
    const ids = (raw.studentBreakdown ?? []).map(s => s.userId).filter(id => typeof id === 'string' && id);
    if (ids.length === 0) return raw;
    let activity;
    try {
        const inCourse = courseWorks && !courseWorks.all && typeof courseWorks.has === 'function' ? (c) => courseWorks.has(c) : () => true;
        const include = typeof metricsOptions?.includeContent === 'function' ? metricsOptions.includeContent : inCourse;
        activity = accessibleReaderActivity(readCohortHistoricalRows(ids).byUser, include);
    } catch (e) {
        // Sin poder leer los eventos, el tablero queda como estaba: nunca cifras inventadas.
        log(`[METRICS] lectura del visor accesible no disponible: ${e?.code || e?.message}`, 'WARN');
        return raw;
    }
    if (activity.size === 0 && activity.unattributed.size === 0) return raw;
    const gained = new Set();
    raw.studentBreakdown = raw.studentBreakdown.map(st => {
        const a = activity.get(st.userId);
        // Lectura accesible de obras del curso que no puede fecharse dentro de él: no se cuenta, pero se anota.
        if (!a) return activity.unattributed.has(st.userId) ? { ...st, unattributedReading: true } : st;
        if ((st.behavioral?.totalSessions ?? 0) === 0 && (st.progressOnly?.sessions ?? 0) === 0) gained.add(st.userId);
        return { ...st, lastAccessAt: Math.max(st.lastAccessAt ?? 0, a.lastTs),
            progressOnly: { ...(st.progressOnly ?? {}), sessions: (st.progressOnly?.sessions ?? 0) + a.sessions, readingTimeMs: (st.progressOnly?.readingTimeMs ?? 0) + a.readingTimeMs, accessibleSessions: a.sessions } };
    });
    if (gained.size > 0) {
        raw.activeStudentCount = (raw.activeStudentCount ?? 0) + gained.size;
        if (Array.isArray(raw.needsAttention)) raw.needsAttention = raw.needsAttention.filter(id => !gained.has(id));
    }
    return raw;
}

/**
 * Format raw CourseMetrics into the structured API response shape.
 */
function formatCourseResponse(raw, users) {
    const contentMap = buildContentMap();

    const totalLeoInteractions = raw.studentBreakdown.reduce(
        (sum, s) => sum + (s.leoMetrics?.totalLeoInteractions ?? 0), 0
    );
    const totalLeoOfflineAttempts = raw.studentBreakdown.reduce(
        (sum, s) => sum + (s.leoMetrics?.totalLeoOfflineAttempts ?? 0), 0
    );

    const alerts = generateAlerts(
        raw.averages.behavioral,
        raw.averages.readingLevels,
        'course',
        { studentCount: raw.studentCount, activeStudentCount: raw.activeStudentCount, totalLeoInteractions, totalLeoOfflineAttempts }
    );

    const engagementRate = raw.studentCount > 0
        ? Math.round((raw.activeStudentCount / raw.studentCount) * 100) / 100
        : 0;

    const topNames    = raw.topPerformers.map(id => {
        const u = users.find(u => u.id === id);
        return { userId: id, name: u?.nombre_completo ?? id };
    });
    const bottomNames = raw.needsAttention.map(id => {
        const u = users.find(u => u.id === id);
        return { userId: id, name: u?.nombre_completo ?? id };
    });

    return {
        courseId:   raw.courseId,
        courseName: raw.courseName,
        computedAt: raw.computedAt,
        summary: {
            studentCount:           raw.studentCount,
            activeStudentCount:     raw.activeStudentCount,
            engagementRate,
            avgComposite:           r1(raw.averages.readingLevels.composite),
            level:                  compositeToLabel(raw.averages.readingLevels.composite),
            totalLeoInteractions,
            totalLeoOfflineAttempts,
        },
        productMetrics:   raw.averages.behavioral,
        readingLevels:    roundReadingLevels(raw.averages.readingLevels),
        icdli:            raw.averages.icdli,
        distributions:    raw.distributions,
        studentBreakdown: raw.studentBreakdown.map(s => buildStudentBreakdownRow(s, users, contentMap)),
        topPerformers:    topNames,
        needsAttention:   bottomNames,
        alerts,
    };
}

/**
 * Format raw SchoolMetrics into the structured API response shape.
 * schoolRecord: { schoolId: slug, schoolName: canonical }
 */
function formatSchoolResponse(raw, schoolRecord) {
    const alerts = generateAlerts(
        raw.averages.behavioral,
        raw.averages.readingLevels,
        'school',
        { studentCount: raw.studentCount, activeStudentCount: raw.activeStudentCount }
    );

    const engagementRate = raw.studentCount > 0
        ? Math.round((raw.activeStudentCount / raw.studentCount) * 100) / 100
        : 0;

    return {
        schoolId:   schoolRecord.schoolId,
        schoolName: schoolRecord.schoolName,
        computedAt: raw.computedAt,
        summary: {
            courseCount:        raw.courseCount,
            studentCount:       raw.studentCount,
            activeStudentCount: raw.activeStudentCount,
            engagementRate,
            avgComposite:       r1(raw.averages.readingLevels.composite),
            level:              compositeToLabel(raw.averages.readingLevels.composite),
        },
        productMetrics:  raw.averages.behavioral,
        readingLevels:   roundReadingLevels(raw.averages.readingLevels),
        icdli:           raw.averages.icdli,
        distributions:   raw.distributions,
        courseBreakdown: raw.courseBreakdown,
        alerts,
    };
}

/**
 * Compute the dataWindow for a course report from the raw student breakdown.
 * Uses the engine's StudentMetrics[] (which carry dataWindow) before formatting.
 * Returns null if no student has any recorded events.
 */
function computeCourseDataWindow(studentBreakdown) {
    const windows = studentBreakdown.filter(s => s.dataWindow != null).map(s => s.dataWindow);
    if (windows.length === 0) return null;
    return {
        from: windows.reduce((min, w) => Math.min(min, w.from), Infinity),
        to:   windows.reduce((max, w) => Math.max(max, w.to),   -Infinity),
    };
}

// ---------------------------------------------------------------------------
// METRICS ENDPOINTS
// ---------------------------------------------------------------------------

// GET /api/metrics/schools
// Lists all schools with both stable schoolId (slug) and display schoolName.
// Mediators see only schools of their assigned groups.
// Requires: admin OR authenticated mediator/user.
// ── CHP-STATS-SHADOW-01A — frontera única de las rutas legacy de métricas ──
//
// `mountLegacyMetricsRoute` NO decide autorización: cada handler legacy sigue
// haciéndolo tal cual. Con el default `legacy` la frontera devuelve el handler
// intacto, así que el comportamiento productivo no cambia.
//
// El ejecutor canónico queda SIN enlazar en esta unidad: enlazarlo exige
// extraer de `metricsRouterV2` un cómputo canónico reutilizable y alineado por
// periodo, que es una refactorización de los handlers v2 y pertenece a su
// propia unidad. Hasta entonces, `shadow` responde legacy y no compara.
const legacyMetricsShadowExecutor = createShadowExecutor({ log: (o, lvl) => log(JSON.stringify(o), lvl || 'INFO') });

function mountLegacyMetricsRoute(routeKind, legacyHandler) {
    return async function legacyMetricsRoute(req, res) {
        return executeMetricsRoute({
            mode: metricsEngineMode(),
            routeKind,
            req, res,
            legacyHandler,
            canonicalExecutor: null,      // pendiente: enlace al proveedor canónico
            captureLegacy: null,
            shadowExecutor: legacyMetricsShadowExecutor,
            log: (o, lvl) => log(JSON.stringify(o), lvl || 'INFO'),
        });
    };
}

const legacyMetricsSchoolsHandler = async (req, res) => {
    const { groups } = loadAndInitMetrics();
    // V9 F5-C3: el directorio de instituciones es de la administración. Antes lo recibía completo cualquier sesión
    // (también un lector o una cuenta B2C). Un mediador ve solo las instituciones de los grupos que media (CIS).
    let relevantGroups = groups;
    try {
        if (!(await isAdminRequest(req))) {
            const ident = await authenticatedUserIdOf(req);
            const callerId = ident.ok ? ident.userId : null;
            if (!callerId || !getPrincipal(callerId)) return res.status(401).json({ error: 'Auth requerida' });
            // V9 F5-C3T: una cuenta desactivada no conserva autoridad administrativa ni de mediación sobre el directorio.
            const active = isUserActive((readJSON(USERS_DB) || []).find(u => u?.id === callerId));
            if (!active || !(await isPlatformAdminCaller(req, callerId))) {
                const mediated = active ? mediatedGroupRosters(callerId) : new Map();
                if (mediated.size === 0) return res.status(403).json({ error: 'Acceso denegado' });
                relevantGroups = groups.filter(g => mediated.has(g.id));
            }
        }
    } catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        log(`[AUTHZ] metrics schools scope unavailable: ${e.causeTag}`, 'ERROR');
        return res.status(503).json({ error: 'identity_unavailable' });
    }

    // Deduplicate by canonical name, return { schoolId (slug), schoolName } pairs
    const seen    = new Map(); // schoolName → slug
    for (const g of relevantGroups) {
        if (!g.school) continue;
        const name = g.school.trim();
        if (!seen.has(name)) seen.set(name, schoolNameToSlug(name));
    }

    const schools = [...seen.entries()]
        .map(([schoolName, schoolId]) => ({ schoolId, schoolName }))
        .sort((a, b) => a.schoolName.localeCompare(b.schoolName));

    res.json({ schools });
};

app.get('/api/metrics/schools', mountLegacyMetricsRoute('metrics.schools', legacyMetricsSchoolsHandler));

// GET /api/metrics/student/:userId
// Returns full structured metrics for a single student.
// Requires: admin secret OR the student's own x-user-id.
const legacyMetricsStudentHandler = async (req, res) => {
    const { userId }        = req.params;
    const users             = readJSONMetricsLegacy(USERS_DB) || [];
    const requester         = await sessionRequesterOf(req, users);
    const selfAccess        = requester?.id === userId;

    if (!(await isAdminRequest(req)) && !selfAccess) {
        return res.status(403).json({ error: 'Acceso denegado' });
    }

    try {
        // V9 BIII F5-DP2: el titular recibe sus métricas completas. La administración, las de su lectura institucional:
        // sesiones, tiempo, obras y embudos dejaban ver cuánto leía de lo que compró por su cuenta.
        // Una cuenta personal no tiene métricas institucionales: tampoco para la autoridad de máquina (como su progreso).
        if (!selfAccess && personalReadingBoundary(users, userId).account) return res.status(403).json(PERSONAL_READING_WITHHELD);
        const adminWorks = selfAccess ? null : administrationContentPredicate(users, userId);
        loadAndInitMetrics();   // 65E-A: sin ninguna espera entre la carga y el cálculo (ver legacyMetricsCourseHandler)
        const raw = adminWorks ? computeStudentMetrics(userId, { includeContent: (contentId) => adminWorks(contentId) }) : computeStudentMetrics(userId);
        const response = formatStudentResponse(raw);
        // Sprint Data Backbone Fase 3: augment additivo. Si events.db falla,
        // backboneMetrics es shape vacío válido (nunca rompe legacy).
        response.backboneMetrics = safeLoadBackboneMetrics({
            userIds: [userId],
            windowDays: 30,
            ...(adminWorks ? { includeEvent: (e) => adminWorks(e?.contentId) } : {}),
        });
        res.json(response);
    } catch (e) {
        log(`Metrics student error (${userId}): ${e.message}`, 'ERROR');
        res.status(500).json({ error: e.message });
    }
};

app.get('/api/metrics/student/:userId', mountLegacyMetricsRoute('metrics.student', legacyMetricsStudentHandler));

// ---------------------------------------------------------------------------
// DATA BACKBONE METRICS — helper compartido por endpoints
// ---------------------------------------------------------------------------
//
// Wrapper defensivo. Cualquier excepción al leer events.db (DB inexistente,
// archivo corrupto, statement con error) se traduce a `emptyBackboneMetrics`
// + log WARN. Los endpoints legacy nunca devuelven 500 por culpa del backbone.
//
function safeLoadBackboneMetrics(opts = {}) {
    const windowDays = typeof opts.windowDays === 'number' && opts.windowDays > 0 ? opts.windowDays : 30;
    try {
        const result = getBackboneEventsForMetrics({
            windowDays,
            userIds:    opts.userIds,
            contentIds: opts.contentIds,
            modes:      opts.modes,
        });
        const meta = {
            windowDays: result.windowDays,
            windowFrom: result.windowFrom,
            windowTo:   result.windowTo,
        };
        // V9 F7-C2R-U3B: filtro opcional por evento (pertenencia temporal al curso), antes de cualquier agregado.
        if (typeof opts.includeEvent === 'function') result.events = result.events.filter(opts.includeEvent);
        const metrics = aggregateBackboneMetrics(result.events, meta);

        // Sprint Data Backbone Fase 6A: funnels aditivos. Si el cómputo
        // falla por cualquier razón, devolvemos un shape vacío válido
        // para no romper consumidores ni la respuesta del endpoint legacy.
        try {
            metrics.funnels = computeBackboneFunnels(result.events, meta);
        } catch (e) {
            log(`[BACKBONE_FUNNELS] compute failed: ${e.message}`, 'WARN');
            metrics.funnels = emptyBackboneFunnels({ windowDays });
        }

        // Sprint Data Backbone Fase 6B: insights aditivos. Reglas puras
        // sobre metrics + funnels. Mismo contrato defensivo: nunca rompen.
        try {
            metrics.insights = computeBackboneInsights({
                metrics,
                funnels:    metrics.funnels,
                windowDays,
            });
        } catch (e) {
            log(`[BACKBONE_INSIGHTS] compute failed: ${e.message}`, 'WARN');
            metrics.insights = emptyBackboneInsights({ windowDays });
        }
        return metrics;
    } catch (e) {
        log(`[BACKBONE_METRICS] safeLoad failed: ${e.message}`, 'WARN');
        const empty = emptyBackboneMetrics({ windowDays });
        empty.funnels  = emptyBackboneFunnels({ windowDays });
        empty.insights = emptyBackboneInsights({ windowDays });
        return empty;
    }
}

/**
 * V9 65E-B — ámbito de obras de un colegio para sus agregados: de cada estudiante, la actividad de las obras asociadas
 * a los grupos de ESE colegio a los que pertenece. Antes el agregado del colegio sumaba toda su lectura (compras
 * personales, obras de otra institución). Si algún grupo tiene asociado todo el catálogo, sus miembros no se filtran.
 * @returns {{ options: object, works: {all:boolean, ids:string[]} }}  `works`: la unión, para acotar el backbone.
 */
function schoolWorksScope(schoolName, groups) {
    const users = readJSON(USERS_DB) || [];
    const byUser = new Map();      // estudiante → ámbitos de sus grupos en el colegio
    const membersOf = new Map();   // grupo → sus miembros (para contar activos por curso)
    const union = new Set(); let all = false;
    for (const g of groups) {
        if (typeof g?.school !== 'string' || g.school.toLowerCase() !== schoolName.toLowerCase()) continue;
        const works = groupsContentScope([g.id]);
        if (works.all) all = true;
        works.ids.forEach(id => union.add(id));
        const members = new Set([...(Array.isArray(g.studentIds) ? g.studentIds : []), ...(Array.isArray(g.memberIds) ? g.memberIds : []),
            ...getGroupMembers(g, users, { allGroups: groups, useLegacyColegioFallback: false, warnFn: () => {} })]);
        for (const id of members) { if (!byUser.has(id)) byUser.set(id, []); byUser.get(id).push(works); }
        membersOf.set(g.id, members);
    }
    const forUser = (userId) => { const scopes = byUser.get(userId) || []; return (contentId) => scopes.some(w => w.has(contentId)); };
    const includeContent = Object.assign((contentId, _ts, userId) => (userId ? forUser(userId)(contentId) : false), { strict: true, forUser });
    return { options: { includeContent }, works: { all, ids: [...union] }, membersOf };
}
/**
 * V9 65E-C — un colegio sin ningún lector activo no tiene promedios que interpretar: sus alertas (calculadas sobre
 * nada) no se afirman y la respuesta lo declara (`noActivity`), con el motivo si ninguno de sus cursos tiene obras.
 */
function applySchoolEvidence(response) {
    // V9 65E-C4: el agregado del colegio es actividad observada en las obras de sus cursos; la lectura acreditada se
    // consulta por curso (la acreditación depende del periodo de cada curso).
    response.activityBasis = OBSERVED_ACTIVITY_BASIS;
    response.creditedReading = { rule: '65A', available: false, reason: 'per_course_only' };
    if ((response.summary?.activeStudentCount ?? 0) > 0) return response;
    response.alerts = [];
    response.noActivity = true;
    const courses = Array.isArray(response.courseBreakdown) ? response.courseBreakdown : [];
    if (courses.length > 0 && courses.every(c => c.hasWorks === false)) response.noCourseWorks = true;
    return response;
}
/**
 * V9 65E-B — cálculo de un colegio con el mismo criterio de «activo» que el tablero de curso: además de la telemetría
 * heredada, cuenta a quien lee las obras de sus grupos por el lector EPUB (progreso) o por el Visor Accesible. Antes
 * esos lectores figuraban como inactivos en el agregado del colegio y activos en el de su curso.
 */
function schoolRawMetrics(schoolName, groups) {
    const scope = schoolWorksScope(schoolName, groups);
    const raw = computeSchoolMetrics(schoolName, scope.options);
    const pAll = getAllProgressAsMap();
    const pDb = { ...pAll, progressMap: Object.fromEntries(Object.entries(pAll.progressMap ?? {}).filter(([, e]) => e?.userId && scope.options.includeContent(e.contentId, undefined, e.userId))) };
    const view = { studentBreakdown: raw.students ?? [], activeStudentCount: raw.activeStudentCount, needsAttention: [] };
    withProgressOnlyActivity(view, pDb, null);
    withAccessibleReaderActivity(view, scope.options, null);
    raw.activeStudentCount = view.activeStudentCount;
    delete raw.students;
    // 65E-C (A2): un curso sin obras asociadas no tiene lectura del curso que medir: se dice, para que su promedio en
    // cero no se lea como «curso en riesgo».
    // Y cuántos de sus lectores tienen actividad (mismo criterio de «activo»): un promedio sobre ningún lector activo es
    // ausencia de evidencia, no un curso «en riesgo».
    const activeIds = new Set(view.studentBreakdown.filter(st => (st.behavioral?.totalSessions ?? 0) > 0 || (st.progressOnly?.sessions ?? 0) > 0).map(st => st.userId));
    if (Array.isArray(raw.courseBreakdown)) raw.courseBreakdown = raw.courseBreakdown.map(c => {
        const w = groupsContentScope([c.courseId]);
        const hasWorks = w.all || w.ids.length > 0;
        // «Activo» = con actividad en obras de sus cursos de este colegio; un curso sin obras no tiene actividad propia.
        const activeStudentCount = hasWorks ? [...(scope.membersOf.get(c.courseId) ?? [])].filter(id => activeIds.has(id)).length : 0;
        return { ...c, activeStudentCount, ...(hasWorks ? {} : { hasWorks: false }) };
    });
    return { raw, scope };
}

/** Miembros de un curso / de los grupos de un colegio (65E-C1: de quiénes se lee la copia conservada de LU). */
function courseMemberIds(groups, courseId) {
    const g = (groups || []).find(x => x?.id === courseId);
    return g ? [...new Set([...(Array.isArray(g.studentIds) ? g.studentIds : []), ...(Array.isArray(g.memberIds) ? g.memberIds : [])].filter(id => typeof id === 'string'))] : [];
}
function schoolMemberIdsOf(groups, rawSchoolId) {
    let rec = null;
    try { rec = resolveSchoolRecord(decodeURIComponent(rawSchoolId), groups); } catch { rec = null; }
    return rec ? collectSchoolUserIds(rec.schoolName, groups) : [];
}

// Devuelve userIds únicos para un school dado los grupos cargados en cache.
function collectSchoolUserIds(schoolName, groups) {
    const set = new Set();
    for (const g of groups) {
        if (typeof g.school === 'string' && g.school.toLowerCase() === schoolName.toLowerCase()) {
            const ids = [
                ...(Array.isArray(g.studentIds)   ? g.studentIds   : []),
                ...(Array.isArray(g.memberIds)    ? g.memberIds    : []),
            ];
            for (const id of ids) if (typeof id === 'string') set.add(id);
        }
    }
    return [...set];
}

// GET /api/metrics/course/:courseId
// Returns aggregated structured metrics for a course.
// Requires: admin secret OR mediator assigned to that course (x-user-id).
const legacyMetricsCourseHandler = async (req, res) => {
    const { courseId }      = req.params;
    const users             = readJSONMetricsLegacy(USERS_DB) || [];
    const requester         = await sessionRequesterOf(req, users);
    // V9 F5-C2: mediador ⇒ solo lectores de un curso que media, con A2 y C005 vigentes (desglose Y agregados).
    const metricsOptions    = await courseMetricsOptions(req, res, requester, courseId);
    if (!metricsOptions) return;

    try {
        // V9 65E-A: el motor de métricas guarda sus datos en estado global del módulo. Antes se cargaba al entrar y se
        // calculaba DESPUÉS de las esperas de autorización: otra petición atendida en ese hueco (el ICDLI contextual de
        // Leo lo reinicializa sin la memoria ni las interacciones de Leo) dejaba este cálculo con datos ajenos. Ahora
        // la carga y el cálculo van seguidos, sin ninguna espera entre ambos.
        const loaded   = loadAndInitMetrics({ creditedLuOnly: true, luMirrorIds: (gs) => courseMemberIds(gs, courseId) });
        const raw      = computeCourseMetrics(courseId, metricsOptions);
        // V9 65D-1: lectura registrada solo por el progreso (mismo ámbito que los perfiles de abajo).
        const progressScope = courseProgressScope(metricsOptions);
        withProgressOnlyActivity(raw, progressScope.pDb, groupsContentScope([courseId]));
        withAccessibleReaderActivity(raw, metricsOptions, groupsContentScope([courseId]));
        withUnattributedTelemetry(raw, metricsOptions, loaded.allEvents);
        const response = formatCourseResponse(raw, users);
        applyActivityCoverage(response, loaded);   // 65E-B
        applyAdminCourseScope(response, metricsOptions, loaded, users);

        // V9 F5-E4: administración humana ⇒ solo agregados. Ni se calculan perfiles individuales ni se entrega
        // el desglose; el backbone se acota a los miembros del curso (los ids no salen en la respuesta).
        if (metricsOptions.aggregateOnly) {
            const memberIds = raw.studentBreakdown.map(s => s.userId).filter(id => typeof id === 'string');
            const aggregate = aggregateCourseProjection(response);
            aggregate.backboneMetrics = scopedBackboneMetrics(memberIds, metricsOptions.adminWorks);
            return res.json(aggregate);
        }

        // Augment each student with their pedagogical profile (computed from session timelines)
        // V9 F7-C2: para el mediador, sobre el progreso y las interacciones de las obras del curso únicamente.
        // V9 F7-C2R-U3B: con mediación, sesiones e interacciones fechadas dentro del curso (no basta la asociación de hoy).
        const { pDb, leoRaw, works } = progressScope;
        const timelines = buildStudentSessionTimelines(pDb);
        const leoByUser = buildStudentLeoInteractionsMap(leoRaw);

        // Cuánta lectura de cada lector NO puede acreditarse como del curso: se dice, para que un tablero sin cifras no
        // se lea como «no leyó».
        const attributionSummary = metricsOptions.contextOf ? courseAttributionOf(metricsOptions.eligibleIds, metricsOptions.contextOf) : null;
        response.studentBreakdown = response.studentBreakdown.map(student => ({
            ...student,
            pedagogicalProfile: computePedagogicalProfile(
                timelines[student.userId] ?? [],
                leoByUser[student.userId] ?? []
            ),
        }));
        if (attributionSummary) applyCourseAttribution(response, attributionSummary);

        // Sprint Data Backbone Fase 3: backboneMetrics filtrado por los
        // alumnos del curso. Aditivo, no rompe shape existente.
        const courseUserIds = response.studentBreakdown
            .map(s => s.userId)
            .filter(id => typeof id === 'string');
        // V9 F5-C2: sin lectores (curso vacío o ninguno elegible) NO se consulta el backbone: una lista
        // vacía equivale allí a «sin filtro» y devolvería el agregado global de la plataforma.
        // V9 F7-C2: con ámbito de obras, el backbone se acota también a ellas; un ámbito sin obras no consulta nada
        // (una lista vacía equivaldría a «sin filtro»).
        const worksEmpty = works && !works.all && works.ids.length === 0;
        if (courseUserIds.length > 0 && !worksEmpty) {
            response.backboneMetrics = safeLoadBackboneMetrics({ userIds: courseUserIds, windowDays: 30, ...(works && !works.all ? { contentIds: works.ids } : {}),
                // V9 F7-C2R-U3B: solo los eventos fechados dentro del curso.
                ...(metricsOptions.contextOf ? { includeEvent: (e) => !!e?.userId && metricsOptions.contextOf(e.userId).includeContent(e.contentId, e.serverTs) } : {}) });
        } else {
            response.backboneMetrics = emptyBackboneMetrics({ windowDays: 30 });
            response.backboneMetrics.funnels  = emptyBackboneFunnels({ windowDays: 30 });
            response.backboneMetrics.insights = emptyBackboneInsights({ windowDays: 30 });
        }

        res.json(response);
    } catch (e) {
        log(`Metrics course error (${courseId}): ${e.message}`, 'ERROR');
        const status = e.message.includes('not found') ? 404 : 500;
        res.status(status).json({ error: e.message });
    }
};

app.get('/api/metrics/course/:courseId', mountLegacyMetricsRoute('metrics.course', legacyMetricsCourseHandler));

// GET /api/metrics/school/:schoolId
// Accepts schoolId as either a slug ("colegio-chibalete") or original name.
// Returns aggregated structured metrics for a school.
// Requires: admin secret only.
const legacyMetricsSchoolHandler = async (req, res) => {
    // V9 F5-E4: máquina o administrador de plataforma con sesión firmada y cuenta activa.
    if (!(await requireSchoolMetricsAdmin(req, res))) return;
    const loaded         = loadAndInitMetrics({ creditedLuOnly: true, luMirrorIds: (gs) => schoolMemberIdsOf(gs, req.params.schoolId) });
    const { groups }     = loaded;
    const input          = decodeURIComponent(req.params.schoolId);
    const schoolRecord   = resolveSchoolRecord(input, groups);

    if (!schoolRecord) {
        return res.status(404).json({ error: `No se encontraron grupos para: ${input}` });
    }

    try {
        const { raw, scope } = schoolRawMetrics(schoolRecord.schoolName, groups);   // 65E-B
        const response = applySchoolEvidence(formatSchoolResponse(raw, schoolRecord));
        response.dataCoverage = activityDataCoverage(loaded);

        // Sprint Data Backbone Fase 3: backboneMetrics agregado para todos
        // los alumnos de la escuela. Aditivo.
        const schoolUserIds = collectSchoolUserIds(schoolRecord.schoolName, groups);
        // V9 F5-E4: un colegio sin miembros no devuelve el agregado de toda la plataforma bajo su nombre.
        response.backboneMetrics = scopedBackboneMetrics(schoolUserIds, scope.works);

        res.json(response);
    } catch (e) {
        log(`Metrics school error (${schoolRecord.schoolName}): ${e.message}`, 'ERROR');
        res.status(500).json({ error: e.message });
    }
};

app.get('/api/metrics/school/:schoolId', mountLegacyMetricsRoute('metrics.school', legacyMetricsSchoolHandler));

// ---------------------------------------------------------------------------
// DATA BACKBONE — endpoint diagnóstico (admin only)
// ---------------------------------------------------------------------------
//
// GET /api/metrics/backbone?windowDays=30
//
// Devuelve métricas globales del backbone v1, sin filtros de usuario. Útil
// para validar el flujo end-to-end (events.db → aggregator → JSON) sin
// pasar por la lógica legacy de metricsService.
//
// Si events.db no existe o falla, responde con shape vacío + 200 (no 500).
//
app.get('/api/metrics/backbone', async (req, res) => {
    if (!(await requireGlobalMetricsAdmin(req, res))) return; // V9 F5-C3: solo administración

    const windowDays = (() => {
        const raw = parseInt(String(req.query.windowDays ?? '30'), 10);
        if (!Number.isFinite(raw) || raw <= 0) return 30;
        return Math.min(raw, 180); // cap defensivo: 6 meses máximo en una request
    })();

    try {
        const stats = (() => {
            try {
                return getBackboneEventStats({
                    sinceTs: Date.now() - windowDays * 86_400_000,
                });
            } catch (e) {
                log(`[BACKBONE_METRICS] stats failed: ${e.message}`, 'WARN');
                return { total: 0, byMode: {}, windowFrom: null, windowTo: null };
            }
        })();

        const backboneMetrics = safeLoadBackboneMetrics({ windowDays });
        res.json({
            ok: true,
            stats,
            backboneMetrics,
        });
    } catch (e) {
        log(`[BACKBONE_METRICS] endpoint error: ${e.message}`, 'ERROR');
        // Política Fase 3: nunca 500 por backbone — devolver vacío.
        res.json({
            ok: true,
            stats:           { total: 0, byMode: {}, windowFrom: null, windowTo: null },
            backboneMetrics: emptyBackboneMetrics({ windowDays }),
        });
    }
});

// ---------------------------------------------------------------------------
// DATA BACKBONE — funnels (Sprint 6A)
// ---------------------------------------------------------------------------
//
// GET /api/metrics/funnels?windowDays=30
//
// Devuelve embudos de conversión (LU, lectura, a11y, inmersivo, pdf, álbum)
// computados sobre eventos native del Backbone v1. Aditivo respecto al
// shape `backboneMetrics` que ya se inyecta en /api/metrics/{student,course,
// school,backbone} — este endpoint es la versión "diagnóstica" que devuelve
// solo el bloque de funnels para consumo de dashboards/herramientas internas.
//
// Nunca 500. Si events.db falla, responde con shape vacío + 200.
// Acceso: admin OR mediador autenticado (mismo gating que /api/metrics/backbone).
//
app.get('/api/metrics/funnels', async (req, res) => {
    if (!(await requireGlobalMetricsAdmin(req, res))) return; // V9 F5-C3: solo administración

    const windowDays = (() => {
        const raw = parseInt(String(req.query.windowDays ?? '30'), 10);
        if (!Number.isFinite(raw) || raw <= 0) return 30;
        return Math.min(raw, 180);
    })();

    try {
        const result = getBackboneEventsForMetrics({ windowDays });
        const funnels = computeBackboneFunnels(result.events, {
            windowDays: result.windowDays,
            windowFrom: result.windowFrom,
            windowTo:   result.windowTo,
        });
        res.json({ ok: true, funnels });
    } catch (e) {
        log(`[BACKBONE_FUNNELS] endpoint error: ${e.message}`, 'WARN');
        // Política Fase 3/6A: nunca 500 por backbone — devolver vacío.
        res.json({ ok: true, funnels: emptyBackboneFunnels({ windowDays }) });
    }
});

// ---------------------------------------------------------------------------
// DATA BACKBONE — insights (Sprint 6B)
// ---------------------------------------------------------------------------
//
// GET /api/metrics/insights?windowDays=30
//
// Devuelve el resultado del agregador interpretativo: severitySummary +
// lista de insights ordenados (critical → warning → info). Reglas puras
// sobre `aggregateBackboneMetrics` + `computeBackboneFunnels`. No persiste
// alertas; cada llamada recomputa.
//
// Acceso: admin OR mediador autenticado (mismo gating que funnels/backbone).
// Nunca 500. Si el pipeline falla, responde con shape vacío.
//
app.get('/api/metrics/insights', async (req, res) => {
    if (!(await requireGlobalMetricsAdmin(req, res))) return; // V9 F5-C3: solo administración

    const windowDays = (() => {
        const raw = parseInt(String(req.query.windowDays ?? '30'), 10);
        if (!Number.isFinite(raw) || raw <= 0) return 30;
        return Math.min(raw, 180);
    })();

    try {
        const result = getBackboneEventsForMetrics({ windowDays });
        const meta   = {
            windowDays: result.windowDays,
            windowFrom: result.windowFrom,
            windowTo:   result.windowTo,
        };
        const metrics  = aggregateBackboneMetrics(result.events, meta);
        const funnels  = computeBackboneFunnels(result.events, meta);
        const insights = computeBackboneInsights({ metrics, funnels, windowDays });

        // Sprint 6C: bloque `persisted` aditivo. Si insights.db falla,
        // available=false y no rompemos la respuesta principal.
        let persisted;
        try {
            const summary = getInsightsScopeSummary('global', null);
            persisted = { available: true, ...summary };
        } catch (e) {
            log(`[INSIGHTS_PERSISTED] read failed: ${e.message}`, 'WARN');
            persisted = { available: false, activeCount: 0, criticalCount: 0, warningCount: 0, lastSnapshotAt: null };
        }

        res.json({ ok: true, insights, persisted });
    } catch (e) {
        log(`[BACKBONE_INSIGHTS] endpoint error: ${e.message}`, 'WARN');
        res.json({
            ok: true,
            insights:  emptyBackboneInsights({ windowDays }),
            persisted: { available: false, activeCount: 0, criticalCount: 0, warningCount: 0, lastSnapshotAt: null },
        });
    }
});

// ---------------------------------------------------------------------------
// DATA BACKBONE — alertas persistidas (Sprint 6C)
// ---------------------------------------------------------------------------
//
// Cinco endpoints para gestionar el ciclo de vida de las alertas:
//   POST /api/metrics/insights/snapshot         → corre el state engine
//   GET  /api/metrics/insights/states           → lista states con filtros
//   POST /api/metrics/insights/:key/ack         → ack
//   POST /api/metrics/insights/:key/dismiss     → dismiss N días
//   GET  /api/metrics/insights/notifications    → cola pending
//
// Política de errores idéntica a /api/metrics/insights: nunca 500 si la
// telemetría base sigue funcionando. Si insights.db falla, devolvemos
// vacíos y log WARN.

// V9 F5-C3S: las tres ESCRITURAS (snapshot, ack, dismiss) modifican alertas globales de la plataforma. Antes las
// admitía el rol de mediador de cualquier institución (`requireAdminOrMediator`, retirado). Ahora usan el mismo
// control que los GET (`requireGlobalMetricsAdmin`: autoridad de máquina o administrador de plataforma según el CIS),
// resuelto ANTES de abrir insights.db o de cualquier efecto.

app.post('/api/metrics/insights/snapshot', async (req, res) => {
    const actorId = await requireGlobalMetricsAdmin(req, res); // V9 F5-C3S: solo administración, antes de escribir
    if (!actorId) return;                                      // V9 F5-C3T: el actor es el que autenticó el servidor
    const body = req.body ?? {};
    const windowDays = (() => {
        const raw = typeof body.windowDays === 'number' ? body.windowDays : 30;
        if (!Number.isFinite(raw) || raw <= 0) return 30;
        return Math.min(raw, 180);
    })();
    const scope = {
        level: typeof body.scope?.level === 'string' ? body.scope.level : 'global',
        id:    typeof body.scope?.id === 'string'    ? body.scope.id    : null,
    };

    try {
        ensureInsightsDbOpen();
        const result   = getBackboneEventsForMetrics({ windowDays });
        const meta     = { windowDays: result.windowDays, windowFrom: result.windowFrom, windowTo: result.windowTo };
        const metrics  = aggregateBackboneMetrics(result.events, meta);
        const funnels  = computeBackboneFunnels(result.events, meta);
        const insights = computeBackboneInsights({ metrics, funnels, windowDays });
        const r = processInsightsSnapshot({ insights, scope, windowDays, actorId });
        log(`[INSIGHTS_SNAPSHOT] actor=${actorId} scope=${scope.level} new=${r.statesNew} updated=${r.statesUpdated} resolved=${r.statesResolved} notif=${r.notificationsCreated}`, 'INFO');
        res.json({
            ok: true,
            snapshotId:           r.snapshotId,
            stateSummary:         r.stateSummary,
            notificationsCreated: r.notificationsCreated,
            insightsPersisted:    r.insightsPersisted,
        });
    } catch (e) {
        log(`[INSIGHTS_SNAPSHOT] error: ${e.message}`, 'WARN');
        res.status(200).json({ ok: false, error: e.message });
    }
});

app.get('/api/metrics/insights/states', async (req, res) => {
    if (!(await requireGlobalMetricsAdmin(req, res))) return; // V9 F5-C3: solo administración
    try {
        ensureInsightsDbOpen();
        const filters = {
            scopeLevel: typeof req.query.scopeLevel === 'string' ? req.query.scopeLevel : undefined,
            scopeId:    typeof req.query.scopeId    === 'string' ? req.query.scopeId    : undefined,
            status:     typeof req.query.status     === 'string' ? req.query.status     : undefined,
            severity:   typeof req.query.severity   === 'string' ? req.query.severity   : undefined,
            limit:      Math.min(parseInt(String(req.query.limit ?? '200'), 10) || 200, 1000),
        };
        const rows = listInsightStates(filters);
        // Mapeo a camelCase para el frontend; payload se rehidrata desde JSON.
        const states = rows.map(r => ({
            insightKey:        r.insight_key,
            scopeLevel:        r.scope_level,
            scopeId:           r.scope_id,
            type:              r.type,
            severity:          r.severity,
            title:             r.title,
            status:            r.status,
            firstSeenAt:       r.first_seen_at,
            lastSeenAt:        r.last_seen_at,
            lastValue:         r.last_value,
            previousValue:     r.previous_value,
            deltaValue:        r.delta_value,
            occurrences:       r.occurrences,
            dismissedUntil:    r.dismissed_until,
            acknowledgedAt:    r.acknowledged_at,
            acknowledgedBy:    r.acknowledged_by,
            insight:           safeJsonParse(r.last_payload_json),
            updatedAt:         r.updated_at,
        }));
        res.json({ ok: true, states, total: states.length });
    } catch (e) {
        log(`[INSIGHTS_STATES] error: ${e.message}`, 'WARN');
        res.json({ ok: false, states: [], total: 0, error: e.message });
    }
});

app.post('/api/metrics/insights/:insightKey/ack', async (req, res) => {
    // V9 F5-C3T: la confirmación se atribuye a quien autenticó el servidor; un actor declarado en el cuerpo o en una cabecera se ignora.
    const actorId = await requireGlobalMetricsAdmin(req, res); // V9 F5-C3S: solo administración, antes de escribir
    if (!actorId) return;
    const insightKey = String(req.params.insightKey ?? '');
    if (!insightKey) return res.status(400).json({ error: 'insightKey required' });

    try {
        ensureInsightsDbOpen();
        const ok = ackInsightState(insightKey, actorId, Date.now());
        if (!ok) return res.status(404).json({ ok: false, error: 'state not found' });
        log(`[INSIGHTS_ACK] actor=${actorId}`, 'INFO');
        res.json({ ok: true });
    } catch (e) {
        log(`[INSIGHTS_ACK] error: ${e.message}`, 'WARN');
        res.json({ ok: false, error: e.message });
    }
});

app.post('/api/metrics/insights/:insightKey/dismiss', async (req, res) => {
    const actorId = await requireGlobalMetricsAdmin(req, res); // V9 F5-C3S: solo administración, antes de escribir
    if (!actorId) return;
    const insightKey = String(req.params.insightKey ?? '');
    const days = (() => {
        const raw = (req.body && typeof req.body.days === 'number') ? req.body.days : 7;
        if (!Number.isFinite(raw) || raw <= 0) return 7;
        return Math.min(raw, 180);
    })();
    if (!insightKey) return res.status(400).json({ error: 'insightKey required' });

    try {
        ensureInsightsDbOpen();
        const dismissedUntil = Date.now() + days * 86_400_000;
        const ok = dismissInsightState(insightKey, dismissedUntil, Date.now());
        if (!ok) return res.status(404).json({ ok: false, error: 'state not found' });
        log(`[INSIGHTS_DISMISS] actor=${actorId}`, 'INFO'); // V9 F5-C3T: el almacén no guarda quién descarta; queda en el registro
        res.json({ ok: true, dismissedUntil });
    } catch (e) {
        log(`[INSIGHTS_DISMISS] error: ${e.message}`, 'WARN');
        res.json({ ok: false, error: e.message });
    }
});

app.get('/api/metrics/insights/notifications', async (req, res) => {
    if (!(await requireGlobalMetricsAdmin(req, res))) return; // V9 F5-C3: solo administración
    try {
        ensureInsightsDbOpen();
        const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
        const limit  = Math.min(parseInt(String(req.query.limit ?? '100'), 10) || 100, 500);
        const rows   = listInsightNotifications({ status, limit });
        const notifications = rows.map(r => ({
            notificationId: r.notification_id,
            insightKey:     r.insight_key,
            scopeLevel:     r.scope_level,
            scopeId:        r.scope_id,
            severity:       r.severity,
            channel:        r.channel,
            status:         r.status,
            createdAt:      r.created_at,
            sentAt:         r.sent_at,
            payload:        safeJsonParse(r.payload_json),
        }));
        res.json({ ok: true, notifications, total: notifications.length });
    } catch (e) {
        log(`[INSIGHTS_NOTIF] error: ${e.message}`, 'WARN');
        res.json({ ok: false, notifications: [], total: 0, error: e.message });
    }
});

function safeJsonParse(raw) {
    if (typeof raw !== 'string' || raw.length === 0) return null;
    try { return JSON.parse(raw); } catch { return null; }
}

// ---------------------------------------------------------------------------
// REPORT ENDPOINTS
// ---------------------------------------------------------------------------

// GET /api/reports/course/:courseId
// Report-ready version of course metrics. Adds reportMeta for direct rendering.
// Requires: admin OR mediator assigned to that course.
app.get('/api/reports/course/:courseId', async (req, res) => {
    const { courseId }      = req.params;
    const users             = readJSONMetricsLegacy(USERS_DB) || [];
    const requester         = await sessionRequesterOf(req, users);
    // V9 F5-C2: mismo alcance que /api/metrics/course (lectores elegibles; agregados solo sobre ellos).
    const metricsOptions    = await courseMetricsOptions(req, res, requester, courseId);
    if (!metricsOptions) return;

    try {
        const loaded = loadAndInitMetrics({ creditedLuOnly: true, luMirrorIds: (gs) => courseMemberIds(gs, courseId) });   // 65E-A: carga y cálculo seguidos (ver legacyMetricsCourseHandler)
        const { groups } = loaded;
        const raw      = computeCourseMetrics(courseId, metricsOptions);
        const group    = groups.find(g => g.id === courseId);
        // V9 65D-1: el informe cuenta la misma lectura que el tablero (también la que solo registró el progreso).
        withProgressOnlyActivity(raw, courseProgressScope(metricsOptions).pDb, groupsContentScope([courseId]));
        withAccessibleReaderActivity(raw, metricsOptions, groupsContentScope([courseId]));
        withUnattributedTelemetry(raw, metricsOptions, loaded.allEvents);
        const response = formatCourseResponse(raw, users);
        applyActivityCoverage(response, loaded);   // 65E-B
        applyAdminCourseScope(response, metricsOptions, loaded, users);

        // Compute dataWindow from engine's StudentMetrics[] (before formatting strips it)
        const dataWindow = computeCourseDataWindow(raw.studentBreakdown);

        response.reportMeta = {
            generatedAt: new Date().toISOString(),
            entityType:  'course',
            entityId:    raw.courseId,
            entityName:  raw.courseName,
            school:      group?.school          ?? null,
            schoolId:    group?.school ? schoolNameToSlug(group.school) : null,
            grade:       group?.grade           ?? null,
            groupType:   group?.type            ?? 'course',
            dataWindow,
        };
        // V9 F7-C2R-U3B: el informe dice cuánta lectura no pudo acreditarse como del curso (no entra en sus cifras).
        if (metricsOptions.contextOf) applyCourseAttribution(response, courseAttributionOf(metricsOptions.eligibleIds, metricsOptions.contextOf));

        // V9 F5-E4: administración humana ⇒ solo agregados (sin desglose ni listas con nombre).
        res.json(metricsOptions.aggregateOnly ? aggregateCourseProjection(response) : response);
    } catch (e) {
        log(`Report course error (${courseId}): ${e.message}`, 'ERROR');
        const status = e.message.includes('not found') ? 404 : 500;
        res.status(status).json({ error: e.message });
    }
});

// GET /api/reports/school/:schoolId
// Report-ready version of school metrics. Accepts slug or name.
// Requires: admin secret only.
app.get('/api/reports/school/:schoolId', async (req, res) => {
    // V9 F5-E4: máquina o administrador de plataforma con sesión firmada y cuenta activa.
    if (!(await requireSchoolMetricsAdmin(req, res))) return;
    const loaded       = loadAndInitMetrics({ creditedLuOnly: true, luMirrorIds: (gs) => schoolMemberIdsOf(gs, req.params.schoolId) });
    const { groups }   = loaded;
    const input        = decodeURIComponent(req.params.schoolId);
    const schoolRecord = resolveSchoolRecord(input, groups);

    if (!schoolRecord) {
        return res.status(404).json({ error: `No se encontraron grupos para: ${input}` });
    }

    try {
        const { raw }  = schoolRawMetrics(schoolRecord.schoolName, groups);   // 65E-B
        const response = applySchoolEvidence(formatSchoolResponse(raw, schoolRecord));
        response.dataCoverage = activityDataCoverage(loaded);

        response.reportMeta = {
            generatedAt: new Date().toISOString(),
            entityType:  'school',
            entityId:    schoolRecord.schoolId,
            entityName:  schoolRecord.schoolName,
            courseCount: raw.courseCount,
            dataWindow:  null, // school-level window not computed (too expensive for sparse data)
        };

        res.json(response);
    } catch (e) {
        log(`Report school error (${schoolRecord.schoolName}): ${e.message}`, 'ERROR');
        res.status(500).json({ error: e.message });
    }
});

// ---------------------------------------------------------------------------
// CHIBALETE LU — CONTRATOS CANÓNICOS
// Endpoints estables para Chibalete LU como cliente liviano del mismo backend.
// Auth: requireUserAuth (x-user-id con cuenta activa).
// ---------------------------------------------------------------------------

// GET /api/auth/me
// Devuelve identidad, roles y colegio del usuario autenticado.
// LU lo usa al arranque para saber qué experiencia mostrar.
app.get('/api/auth/me', requireUserAuth, (req, res) => {
    const u = req.user;
    const roles = Array.isArray(u.roles) ? u.roles : (u.rol ? [u.rol] : []);
    res.json({
        id: u.id,
        nombre: u.nombre_completo ?? u.nombre ?? null,
        email: u.email,
        roles,
        colegio: u.colegio ?? null,
        accountStatus: u.accountStatus ?? 'active',
        // V8.1-PROD-02B: tratamientos opcionales del 004 (A3 Leo, A5 transcripción de voz), decididos en
        // el servidor. Registro no verificable ⇒ ambos false (fallo cerrado). Solo la cuenta propia.
        optionalProcessing: (() => { try { return optionalProcessingFor(u, decisionGate()); } catch { return { leo: false, voiceTranscription: false }; } })(),
    });
});

// CHP-IDDB-M1-A — LOGOUT: revoca SOLO la sesión actual + borra cookie.
// Autoridad = sesión humana válida (requireUserAuth resuelve req.auth). En modo
// 'off' no hay sesión que revocar: solo limpia la cookie por si existiera.
app.post('/api/auth/logout', requireUserAuth, (req, res) => {
    try {
        const sid = req.auth?.sessionId;
        if (sid) {
            sessionAuth.revokeSession(sid);
            try { authSessionRevoked.labels('logout').inc(); } catch { /* noop */ }
        }
    } catch (e) {
        log(`[SESSION] logout revoke error: ${e.message}`, 'WARN');
    }
    res.clearCookie(SESSION_COOKIE, sessionCookieOptions({ isProd: IS_PROD }));
    // CP-3 (R7): vacía la caché HTTP del navegador (copias editoriales de la
    // época `public, immutable`). No "storage": borraría preferencias y la cola
    // de progreso pendiente; el cliente limpia sus stores editoriales él mismo.
    res.set('Clear-Site-Data', '"cache"');
    res.json({ success: true });
});

// CHP-IDDB-M1-A — LOGOUT-ALL: invalida TODAS las sesiones del usuario
// (credentialVersion++ en el padrón físico + revoca sus filas vivas).
app.post('/api/auth/logout-all', requireUserAuth, async (req, res) => {
    const userId = req.user.id;
    try {
        await mutateUsers((users) => {
            const idx = users.findIndex(u => u.id === userId);
            if (idx >= 0) { bumpCredentialVersion(users[idx]); writeJSON(USERS_DB, users); }
        });
        sessionAuth.revokeAllUserSessions(userId);
        try { authSessionRevoked.labels('logout_all').inc(); } catch { /* noop */ }
    } catch (e) {
        log(`[SESSION] logout-all error: ${e.message}`, 'ERROR');
        return res.status(500).json({ error: 'No se pudo cerrar todas las sesiones' });
    }
    res.clearCookie(SESSION_COOKIE, sessionCookieOptions({ isProd: IS_PROD }));
    // CP-3 (R7): vacía la caché HTTP del navegador (copias editoriales de la
    // época `public, immutable`). No "storage": borraría preferencias y la cola
    // de progreso pendiente; el cliente limpia sus stores editoriales él mismo.
    res.set('Clear-Site-Data', '"cache"');
    res.json({ success: true });
});

// SEC-ACCOUNT-01 — CAMBIO DE CONTRASEÑA PROPIA (Perfil → Seguridad), todos los roles.
// La identidad sale SOLO de la sesión firmada verificada: ni x-user-id ni un id
// en el cuerpo. Exige la contraseña actual (bcrypt), aplica la política de
// contraseñas nuevas con mínimo de 12, rechaza reutilizar la actual, hashea en el
// servidor, credentialVersion++ y revoca TODAS las sesiones (incluida la actual).
// Solo cambian password y credentialVersion (y se anula un reset pendiente): id,
// roles, email, colegio, grupos, progreso y reglas de acceso quedan intactos.
// La cuenta principal protegida puede usarlo: es su propia credencial.
const SELF_PASSWORD_MIN_LENGTH = 12;
const BCRYPT_MAX_BYTES = 72; // bcrypt ignora lo que pase de 72 bytes: se rechaza.
const requireVerifiedSession = async (req, res, next) => {
    if (!sessionIssuanceEnabled()) return res.status(403).json({ error: 'Requiere sesión firmada', code: 'session_required' });
    const d = await sessionAuth.authenticate(req);
    if (!d.ok || d.authMethod !== 'session' || !d.req_auth?.sessionId) {
        try { authSessionFailure.labels(d.reason || 'session_required').inc(); } catch { /* noop */ }
        return res.status(d.ok ? 401 : d.status).json({ error: 'No autorizado: se requiere sesión activa' });
    }
    req.auth = d.req_auth;
    return next();
};
const isBcryptHash = (h) => typeof h === 'string' && /^\$2[aby]\$\d\d\$/.test(h);
app.post('/api/auth/change-password', changePasswordIpLimiter, requireVerifiedSession, changePasswordAccountLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const userId = req.auth.userId;
    const { currentPassword, newPassword, confirmPassword } = req.body || {};
    const bad = (code, error) => res.status(400).json({ error, code });
    if (typeof currentPassword !== 'string' || !currentPassword
        || typeof newPassword !== 'string' || typeof confirmPassword !== 'string') {
        return bad('invalid', 'Completa la contraseña actual, la nueva y su confirmación.');
    }
    if (newPassword !== confirmPassword) return bad('confirm_mismatch', 'La confirmación no coincide con la nueva contraseña.');
    if (newPassword.length < SELF_PASSWORD_MIN_LENGTH) {
        return bad('too_short', `La nueva contraseña debe tener al menos ${SELF_PASSWORD_MIN_LENGTH} caracteres.`);
    }
    if (Buffer.byteLength(newPassword, 'utf8') > BCRYPT_MAX_BYTES) return bad('too_long', 'La nueva contraseña es demasiado larga.');

    // Async (bcrypt) fuera del lock; dentro solo se confirma que nada cambió.
    let current;
    try { current = readCanonicalStoreForMutation(USERS_DB).find(u => u?.id === userId); }
    catch { return res.status(503).json({ error: 'Servicio no disponible. Intenta más tarde.' }); }
    if (!current || !isUserActive(current) || !isBcryptHash(current.password)) {
        return res.status(401).json({ error: 'No autorizado' });
    }
    const policy = checkNewPassword(newPassword, { email: current.email, minLength: SELF_PASSWORD_MIN_LENGTH });
    if (!policy.ok) return bad(policy.code, policy.message);
    if (!(await bcrypt.compare(currentPassword, current.password))) {
        res.locals.pwFailure = true;
        log(`Cambio de contraseña rechazado (actual incorrecta): user=${userId}`, 'ACCESS');
        return bad('current_password_invalid', 'La contraseña actual no es correcta.');
    }
    if (newPassword === currentPassword || await bcrypt.compare(newPassword, current.password)) {
        return bad('password_reused', 'La nueva contraseña debe ser distinta de la actual.');
    }
    const hashed = await hashNewPassword(newPassword);

    const conflict = await mutateUsers((users) => {
        const index = users.findIndex(u => u?.id === userId);
        if (index === -1 || !isUserActive(users[index])) return { conflict: 'gone' };
        // Otro cambio de credencial ganó la carrera mientras se hasheaba.
        if (users[index].password !== current.password
            || credentialVersionOf(users[index]) !== credentialVersionOf(current)) return { conflict: 'concurrent' };
        const { resetToken: _rt, resetExpiresAt: _re, ...rest } = users[index];
        const next = { ...rest, password: hashed };
        bumpCredentialVersion(next);
        users[index] = next;
        writeJSON(USERS_DB, users);
        return null;
    });
    if (conflict?.conflict === 'gone') return res.status(401).json({ error: 'No autorizado' });
    if (conflict?.conflict === 'concurrent') {
        return res.status(409).json({ error: 'Tu contraseña cambió mientras se procesaba la solicitud. Inicia sesión de nuevo.', code: 'concurrent_change' });
    }

    try { sessionAuth.revokeAllUserSessions(userId); authSessionRevoked.labels('password_change').inc(); }
    catch (e) { log(`[SESSION] revoke-on-password-change error: ${e.message}`, 'WARN'); }
    log(`Contraseña propia cambiada: user=${userId}`, 'ACCESS');
    writeAuditLog({ action: 'change_own_password', targetUserId: userId, actor: userId, details: {} });

    res.clearCookie(SESSION_COOKIE, sessionCookieOptions({ isProd: IS_PROD }));
    res.set('Clear-Site-Data', '"cache"');
    return res.json({ success: true, reauthRequired: true });
});

// F1-C: editoriales públicas de un conjunto ya autorizado. Un fallo del
// registro de titulares no puede tumbar el catálogo: se responde sin nombres.
function myCatalogPublishers(catalog) {
    // Sin libros con editorial en el conjunto no hay nada que nombrar (ni se abre royalties.db).
    if (!catalog.some((c) => publisherAssignment.isBookContent(c) && c.publisherId)) return [];
    try {
        return publisherAssignment.publicPublishersForCatalog(catalog, publishersStore.listPublishers());
    } catch (e) {
        log(`[PUBLISHERS] my-catalog publishers unavailable: ${e.message}`, 'WARN');
        return [];
    }
}

// GET /api/content/my-catalog
// Devuelve solo el contenido accesible para el usuario autenticado.
// LU no reimplementa lógica de permisos: consulta este endpoint.
app.get('/api/content/my-catalog', libraryViewNoStore, requireUserAuth, (req, res) => {
    try {
        // CHP-ACCESS-PEDAGOGY-01D-B: mismo predicate que /api/content. Una regla
        // explícita no convierte a un lector en destinatario de material
        // pedagógico independiente; el preflight lo denegaría igualmente.
        // CHP-V6-LIBRARY-INSTITUTIONAL-01 (11B-2): ese predicate vive ahora en
        // visibleCatalogForUser — UNA sola definición, compartida con las capas
        // INSTITUTIONAL/PERSONAL de Biblioteca, que intersectan exactamente
        // contra el mismo conjunto (sin replicar la regla de acceso).
        // F2-A (P15): sin cubierta y metadatos autorizados la obra no se lista.
        const rightsExempt = isRightsExempt(req.user);
        const catalog = visibleCatalogForUser(req.user, readJSON(DB_FILE))
            .filter(item => !rightsGate(item?.id, 'cover_metadata', { exempt: rightsExempt, silent: true }).deny);

        res.json({
            success: true,
            catalog: catalog.map(item => ({
                id: item.id,
                title: item.title ?? item.titulo ?? null,
                type: item.type ?? item.tipo ?? null,
                coverImage: item.coverImage ?? item.portada ?? null,
                collectionId: item.collectionId ?? null,
            })),
            // F1-C (aditivo): nombres públicos de las editoriales con libros en
            // ESTE conjunto; no cambia `catalog`. Sin registro de titulares → [].
            publishers: myCatalogPublishers(catalog),
        });
    } catch (e) {
        log(`GET my-catalog error (userId=${req.user.id}): ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al obtener catálogo' });
    }
});

// GET /api/reading/my-effective-time — CHP-MAINT-ACCESSIBLE-NAV-AUTOADVANCE-01.
//
// Desbloqueo del avance automático del Modo Accesible (120 min de lectura
// efectiva). SELF-ONLY: el sujeto sale SIEMPRE de la sesión (`req.user.id`);
// la ruta no acepta userId por query, body ni path. No hay contador paralelo:
// es `computeEffectiveReadingMs` (la misma agregación de la señal
// `tiempo_efectivo_lectura`) sobre la historia lógica hot ∪ archive, leyendo
// solo las filas del sujeto por índice (userEffectiveReadingTime.mjs).
// La respuesta es mínima: ni eventos, ni contenidos, ni timestamps.
const AUTO_ADVANCE_UNLOCK_MS = 120 * 60 * 1000;
app.get('/api/reading/my-effective-time', libraryViewNoStore, requireUserAuth, (req, res) => {
    let principal;
    try {
        principal = getPrincipal(String(req.user?.id ?? ''));
    } catch (e) {
        if (!(e instanceof IdentityUnavailableError)) {
            log(`GET my-effective-time error: ${e.message}`, 'ERROR');
            return res.status(500).json({ error: 'Error al calcular tiempo de lectura' });
        }
        return res.status(503).json({ error: 'identity_unavailable', cause: e.causeTag });
    }
    if (!principal) return res.status(401).json({ error: 'identity_not_established' });
    try {
        const ms = userEffectiveReadingMs(principal.id);
        res.json({
            effectiveReadingMs: ms,
            autoAdvanceUnlocked: ms >= AUTO_ADVANCE_UNLOCK_MS,
        });
    } catch (e) {
        log(`GET my-effective-time error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al calcular tiempo de lectura' });
    }
});

// GET /api/store/catalog — CHP-MAINT-STORE-WOOCOMMERCE-CATALOG-01.
//
// Libros publicados en la tienda WooCommerce de Chibalete Editores (categoría
// explícita `libros`). WooCommerce es la fuente de verdad y el checkout es
// suyo: aquí solo se presenta. La URL remota es FIJA en wooCatalog.mjs; nada de
// la petición la elige. Caché en memoria por réplica (10 min, copia real ≤ 6 h
// si WooCommerce falla); el navegador no cachea (no-store): la frescura la
// controla el servidor. Requiere sesión, sin autorización adicional por rol.
const storeCatalog = createWooCatalog();
app.get('/api/store/catalog', libraryViewNoStore, requireUserAuth, async (req, res) => {
    try {
        res.json(await storeCatalog.get());
    } catch (e) {
        const cause = e instanceof WooCatalogUnavailableError ? e.causeTag : 'unexpected';
        log(`GET /api/store/catalog unavailable: ${cause}`, 'WARN');
        res.status(503).json({ error: 'store_catalog_unavailable' });
    }
});

// GET /api/progress/my/:contentId
// Devuelve el progreso del usuario autenticado para un contenido.
// LU usa x-user-id en header; no expone userId en la URL.
app.get('/api/progress/my/:contentId', requireUserAuth, (req, res) => {
    try {
        const userId = req.user.id;
        const { contentId } = req.params;
        const progress = getProgressItem(userId, contentId) ?? null;
        res.json({ success: true, progress });
    } catch (e) {
        log(`GET progress/my error (userId=${req.user?.id}): ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al obtener progreso' });
    }
});

// POST /api/progress/my/:contentId
// Sincroniza el progreso del usuario autenticado para un contenido.
// Misma lógica que /api/progress/:userId/:contentId/sync pero con userId desde sesión.
app.post('/api/progress/my/:contentId', requireUserAuth, (req, res) => {
    try {
        const userId = req.user.id;
        const { contentId } = req.params;
        const payload = req.body;

        if (!payload.canonicalProgress) {
            return res.status(400).json({ error: 'Falta objeto canonicalProgress' });
        }

        const key = makeProgressKey(userId, contentId);
        const existing = getProgressItem(userId, contentId);
        const incomingDate = progressSaveStamp(payload.updatedAt);   // 65A

        if (existing && !shouldAcceptIncomingProgress(incomingDate, existing.updatedAt)) {
            log(`LU concurrencia: progreso ignorado por ser más viejo (${key})`, 'DEBUG');
            noteProgressReceipt(userId, contentId, payload, true, { saved: false });
            return res.json({ success: true, ignored: true, progress: keepLateSession(existing, payload) });
        }

        // 3E.6: mismo merge que …/sync (conserva `canonicalProgress.epub`).
        const merged = mergeCanonicalProgress(existing?.canonicalProgress, payload.canonicalProgress,
            { normalize: normalizeCanonicalProgress, updatedAt: incomingDate });
        if (!merged.ok) return res.status(400).json({ error: 'canonicalProgress.epub inválido', reason: merged.reason });

        const newProgress = {
            id: key,
            userId,
            contentId,
            isCompleted: merged.epubSave
                ? (existing?.isCompleted || false)
                : (payload.isCompleted || (existing?.isCompleted || false)),
            canonicalProgress: merged.canonicalProgress,
            updatedAt: incomingDate,
            history: mergeHistoryWithLimit(existing?.history || [], payload.session),
        };

        upsertProgress(newProgress);
        noteProgressReceipt(userId, contentId, payload, !!existing);

        res.json({ success: true, progress: newProgress });
    } catch (e) {
        log(`POST progress/my error (userId=${req.user?.id}): ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al sincronizar progreso' });
    }
});

// ---------------------------------------------------------------------------
// INTERVENTIONS — mediator intervention log
// ---------------------------------------------------------------------------

function readInterventionsDb() {
    try {
        const data = readJSON(INTERVENTIONS_DB);
        return Array.isArray(data?.interventions) ? data : { interventions: [] };
    } catch { return { interventions: [] }; }
}

/**
 * V9 F7-C2R-U3C — intervenciones anotadas desde el tablero del curso (`interventions_db.json`) sobre un lector, por los
 * mediadores indicados, con la forma de `pedagogical_interventions`. Solo lectura: no se migran ni se copian. Sirve para
 * que la evaluación de impacto contextual cubra TODAS las intervenciones registradas en la interfaz, no solo las que
 * nacen de una recomendación de Aula Viva.
 */
function dashboardInterventionsOf(readerId, mediatorIds) {
    const who = new Set([...mediatorIds].map(String));
    return readInterventionsDb().interventions
        .filter(i => i && String(i.studentId) === String(readerId) && who.has(String(i.mediatorId)) && Number.isFinite(Date.parse(i.createdAt)))
        .map(i => ({ intervention_id: `dash_${i.id}`, teacher_id: String(i.mediatorId), student_id: String(i.studentId), intervention_type: String(i.type),
            created_at: Date.parse(i.createdAt), recommendation_origin: null, outcome: null, outcome_at: null, origin: 'dashboard' }));
}

function writeInterventionsDb(data) {
    writeJSON(INTERVENTIONS_DB, data);
}

/**
 * POST /api/interventions
 * Create a new pedagogical intervention record.
 * Body: { studentId, courseId, type, note, contentId?, patternsAtIntervention[], readingTimeMsAtIntervention }
 * Auth: mediador or administrador
 */
/**
 * V9 F5-C1 — alcance de quien consulta o registra intervenciones. Antes bastaba el ROL de mediador.
 * Se reutilizan los controles de la mediación, sin motor nuevo:
 *  - grupos: los que el CIS reconoce como mediados por esa persona (`mediatedGroupRosters`, los mismos de las exportaciones);
 *  - lector: `individualAccessChecker` (miembro de un grupo que media + A2 del lector + C005 del mediador); un B2C personal, nunca.
 * La administración conserva el acceso que ya tenía. Devuelve null si ya respondió (403 sin rol, 503 si la identidad no es verificable).
 * `reader(courseId, studentId)` → 'allow' | 'deny' | 'unavailable': exige que el curso sea uno que media, que el lector
 * pertenezca HOY a ese curso y que el acceso individual esté concedido. Sin datos del lector en ninguna respuesta de rechazo.
 */
const INTERVENTION_DENIED = { error: 'Acceso denegado' };
function interventionScope(req, res) {
    const requester = req.user;
    // V9 BIII F5-DP: la administración no registra ni consulta seguimiento de una cuenta personal.
    if ((requester.roles ?? []).includes('administrador')) {
        const all = readJSON(USERS_DB) || [];
        return { admin: true, mediates: () => true, reader: (_courseId, studentId) => (isPersonalB2cAccount(all.find(u => u?.id === String(studentId ?? ''))) ? 'deny' : 'allow') };
    }
    if (!isMediatorRole(requester)) { res.status(403).json(INTERVENTION_DENIED); return null; }
    let rosters;
    try { rosters = mediatedGroupRosters(requester.id); }
    catch (e) {
        if (!(e instanceof IdentityUnavailableError)) throw e;
        log(`[AUTHZ] intervention scope unavailable: ${e.causeTag}`, 'ERROR');
        res.status(503).json({ error: 'identity_unavailable' });
        return null;
    }
    const check = individualAccessChecker(requester.id, { pilot: true }); // V9R-DEP1: intervenciones del tablero, anteriores a V9
    const users = readJSON(USERS_DB) || [];
    const reader = (courseId, studentId) => {
        const sid = String(studentId ?? '');
        if (!rosters.get(String(courseId ?? ''))?.has(sid)) return 'deny';
        if (isPersonalB2cAccount(users.find(u => u?.id === sid))) return 'deny';
        const d = check(sid);
        if (d.decision === 'unavailable') return 'unavailable';
        return d.decision === 'allow' && d.via !== 'self' ? 'allow' : 'deny';
    };
    // V9 F7-C2: los indicadores que acompañan a una intervención (tiempo de lectura antes y después, perfil) se
    // calculan solo con la actividad de las obras asociadas a los grupos que media.
    return { admin: false, mediates: (courseId) => rosters.has(String(courseId ?? '')), reader, courses: [...rosters.keys()], works: groupsContentScope(rosters.keys()) };
}
/** V9 F7-C2 — progreso e interacciones de Leo que ese alcance puede usar en sus cálculos (la administración, todo). */
async function interventionActivity(scope) {
    const pAll = getAllProgressAsMap();
    const leoAll = readJSON(LEO_INTERACTIONS_DB) || [];
    if (scope.admin || !scope.works) return { pDb: pAll, leoRaw: leoAll };
    // V9 F7-C2R-U3B: sesiones e interacciones fechadas dentro de los cursos que media (antes bastaba la asociación de hoy).
    return attributableActivity(pAll, leoAll, await courseContextResolver(scope.courses));
}
/** Filtra intervenciones a las que ese alcance puede ver. Devuelve null si el registro no es verificable (ya respondió 503). */
function visibleInterventions(scope, interventions, res) {
    if (scope.admin) return interventions;
    const memo = new Map(), out = [];
    for (const iv of interventions) {
        const k = `${iv.courseId}\u0000${iv.studentId}`;
        if (!memo.has(k)) memo.set(k, scope.reader(iv.courseId, iv.studentId));
        const d = memo.get(k);
        if (d === 'unavailable') { res.status(503).json({ error: 'individual_access_unavailable' }); return null; }
        if (d === 'allow') out.push(iv);
    }
    return out;
}

app.post('/api/interventions', requireUserAuth, async (req, res) => {
    try {
        const requester = req.user;
        if (!isMediatorRole(requester) && !(requester.roles ?? []).includes('administrador')) {
            return res.status(403).json({ error: 'Solo mediadores pueden registrar intervenciones' });
        }
        const { studentId, courseId, type, note, contentId, patternsAtIntervention, readingTimeMsAtIntervention } = req.body;
        if (!studentId || !courseId || !type) {
            return res.status(400).json({ error: 'Faltan campos: studentId, courseId, type' });
        }
        // V9 F5-C1: solo sobre un lector de un grupo que media, con A2 y C005 vigentes. Se decide ANTES de escribir.
        const scope = interventionScope(req, res);
        if (!scope) return;
        if (!scope.admin) {
            const d = scope.reader(courseId, studentId);
            if (d === 'unavailable') return res.status(503).json({ error: 'individual_access_unavailable' });
            if (d !== 'allow') return res.status(403).json(INTERVENTION_DENIED);
        } else if (scope.reader(courseId, studentId) !== 'allow') {
            return res.status(403).json(INTERVENTION_DENIED);   // V9 BIII F5-DP: cuenta personal
        }
        const intervention = {
            id:                          crypto.randomUUID(),
            mediatorId:                  requester.id,
            studentId,
            courseId,
            type:                        String(type).slice(0, 60),
            note:                        note ? String(note).slice(0, 500) : '',
            contentId:                   contentId ?? null,
            patternsAtIntervention:      Array.isArray(patternsAtIntervention) ? patternsAtIntervention : [],
            readingTimeMsAtIntervention: Number(readingTimeMsAtIntervention) || 0,
            createdAt:                   new Date().toISOString(),
        };
        await mutateInterventions((db) => {
            db.interventions.push(intervention);
            writeJSON(INTERVENTIONS_DB, db);
        });
        log(`Intervention created: mediator=${requester.id} student=${studentId} type=${type}`, 'INFO');
        res.status(201).json({ success: true, intervention });
    } catch (e) {
        log(`POST /api/interventions error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al guardar intervención' });
    }
});

/**
 * GET /api/interventions/course/:courseId
 * Get all interventions for students in a course.
 * Auth: mediador or administrador
 */
app.get('/api/interventions/course/:courseId', requireUserAuth, async (req, res) => {
    try {
        const requester = req.user;
        if (!isMediatorRole(requester) && !(requester.roles ?? []).includes('administrador')) {
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        const { courseId } = req.params;
        // V9 F5-C1: solo un grupo que media; de él, solo las intervenciones de lectores con A2 (y con su C005 vigente).
        const scope = interventionScope(req, res);
        if (!scope) return;
        if (!scope.mediates(courseId)) return res.status(403).json(INTERVENTION_DENIED);
        const db = readInterventionsDb();
        const visible = visibleInterventions(scope, db.interventions.filter(i => i.courseId === courseId), res);
        if (!visible) return;
        // V9 65B: cada intervención lleva su evaluación, calculada aquí con la misma función que la efectividad del curso
        // y que el historial del lector. La pantalla ya no la recalcula por su cuenta con otra fórmula.
        const { pDb }   = await interventionActivity(scope);
        const timeMap   = buildStudentReadingTimeMap(pDb);
        const timelines = buildStudentSessionTimelines(pDb);
        const interventions = visible
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt)) // most recent first
            .map(iv => ({ ...iv, impact: computeImpact(iv, timeMap, timelines) }));
        res.json({ success: true, courseId, interventions });
    } catch (e) {
        log(`GET /api/interventions/course error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al obtener intervenciones' });
    }
});

/**
 * GET /api/interventions/student/:studentId
 * Full intervention history for one student with computed impact.
 * Auth: mediador or administrador
 */
app.get('/api/interventions/student/:studentId', requireUserAuth, async (req, res) => {
    try {
        const requester = req.user;
        if (!isMediatorRole(requester) && !(requester.roles ?? []).includes('administrador')) {
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        const { studentId } = req.params;
        // V9 F5-C1: el historial de un lector solo lo ve quien lo media, con A2 y C005 vigentes, y solo las intervenciones
        // de los grupos que media. Lector ajeno, B2C o inexistente: el mismo rechazo.
        const scope = interventionScope(req, res);
        if (!scope) return;
        if (scope.admin && scope.reader(null, studentId) !== 'allow') return res.status(403).json(INTERVENTION_DENIED); // V9 BIII F5-DP
        const iDb      = readInterventionsDb();
        const visible  = visibleInterventions(scope, iDb.interventions.filter(i => i.studentId === studentId), res);
        if (!visible) return;
        if (!scope.admin && !scope.courses.some(c => scope.reader(c, studentId) === 'allow')) return res.status(403).json(INTERVENTION_DENIED);
        const { pDb }  = await interventionActivity(scope);
        const timeMap  = buildStudentReadingTimeMap(pDb);
        const timelines = buildStudentSessionTimelines(pDb);
        const history  = buildStudentInterventionHistory(visible, studentId, timeMap, timelines);
        res.json({ success: true, studentId, history });
    } catch (e) {
        log(`GET /api/interventions/student error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al obtener historial' });
    }
});

/**
 * GET /api/interventions/effectiveness
 * Aggregated effectiveness analytics.
 * Query params: courseId (optional, scopes to one course)
 * Auth: mediador or administrador
 */
app.get('/api/interventions/effectiveness', requireUserAuth, async (req, res) => {
    try {
        const requester = req.user;
        if (!isMediatorRole(requester) && !(requester.roles ?? []).includes('administrador')) {
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        const { courseId } = req.query;
        // V9 F5-C1: un mediador ya no recibe el agregado global. Con courseId, debe mediar ese grupo; sin él, el agregado
        // es el de SUS grupos. En ambos casos solo cuentan los lectores con A2 (y su C005): los excluidos no se suman.
        const scope = interventionScope(req, res);
        if (!scope) return;
        if (courseId && !scope.mediates(courseId)) return res.status(403).json(INTERVENTION_DENIED);
        const iDb = readInterventionsDb();
        const { pDb, leoRaw } = await interventionActivity(scope);

        let interventions = iDb.interventions;
        if (courseId) {
            interventions = interventions.filter(iv => iv.courseId === courseId);
        }
        interventions = visibleInterventions(scope, interventions, res);
        if (!interventions) return;

        const timeMap      = buildStudentReadingTimeMap(pDb);
        const timelines    = buildStudentSessionTimelines(pDb);
        const leoByUser    = buildStudentLeoInteractionsMap(leoRaw);

        // Pass timelines to get temporal + dimension breakdowns in per-type stats
        const effectivenessByType = computeEffectivenessByType(interventions, timeMap, timelines);
        const successPatterns     = computeSuccessPatterns(interventions, timeMap, timelines);

        // V9 65B: «efectivas» se dice sobre las intervenciones EVALUADAS. Una de hace menos de tres días (pendiente) o de
        // un lector sin lectura fechada que comparar (no comparable) no es una intervención sin efecto.
        const totalInterventions     = interventions.length;
        const totalImproved          = effectivenessByType.reduce((s, e) => s + e.improved, 0);
        const totalEvaluated         = effectivenessByType.reduce((s, e) => s + e.evaluated, 0);
        const totalPending           = effectivenessByType.reduce((s, e) => s + e.pending, 0);
        const totalNotComparable     = effectivenessByType.reduce((s, e) => s + e.insufficient, 0);
        const overallImprovementRate = totalEvaluated > 0 ? totalImproved / totalEvaluated : 0;

        // Temporal aggregate rates — exclude interventions < 3 days old (too early)
        const NOW           = Date.now();
        const MS_3_DAYS     = 3 * 86_400_000;
        const assessable    = interventions.filter(iv => NOW - new Date(iv.createdAt).getTime() >= MS_3_DAYS);
        const totalAssessed = assessable.length;

        let overallImmediateRate = 0;
        let overallSustainedRate = 0;

        if (totalAssessed > 0) {
            let immediate = 0;
            let sustained = 0;
            for (const iv of assessable) {
                const sessions = timelines[iv.studentId] ?? [];
                const { temporalImpact } = computeTemporalImpact(iv, sessions);
                if (temporalImpact === 'immediate_improvement') immediate++;
                else if (temporalImpact === 'sustained_improvement') sustained++;
            }
            overallImmediateRate = immediate / totalAssessed;
            overallSustainedRate = sustained / totalAssessed;
        }

        // Pedagogical profiles — compute for all students who have interventions in scope
        const studentIds = [...new Set(interventions.map(iv => iv.studentId))];
        const studentPedagogicalProfiles = {};
        for (const uid of studentIds) {
            studentPedagogicalProfiles[uid] = computePedagogicalProfile(
                timelines[uid] ?? [],
                leoByUser[uid] ?? []
            );
        }
        const coursePedagogicalProfile = aggregateCoursePedagogicalProfile(studentPedagogicalProfiles);

        // Top 2 most effective types (need >=2 samples to include)
        const topTypes = effectivenessByType
            .filter(e => e.evaluated >= 2)
            .slice(0, 2);

        res.json({
            success: true,
            courseId:                    courseId ?? null,
            totalInterventions,
            totalImproved,
            totalEvaluated,
            totalPending,
            totalNotComparable,
            overallImprovementRate,
            overallImmediateRate,
            overallSustainedRate,
            totalAssessed,
            effectivenessByType,
            topTypes,
            successPatterns:             successPatterns.slice(0, 15),
            coursePedagogicalProfile,
            computedAt:                  Date.now(),
        });
    } catch (e) {
        log(`GET /api/interventions/effectiveness error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al calcular efectividad' });
    }
});

// ---------------------------------------------------------------------------
// READING PROGRESS — new canonical endpoints
// ---------------------------------------------------------------------------

// GET /api/reading-progress/:userId
// Returns computed ReadingProgress for every content this user has touched.
// Auth: owner OR admin OR mediador del lector (V9 F5-A: grupo + A2 + C005)
app.get('/api/reading-progress/:userId', async (req, res) => {
    try {
        const { userId } = req.params;
        const users = readJSON(USERS_DB);
        const requester  = await sessionRequesterOf(req, users);
        const isOwner    = requester?.id === userId;
        const isAdmin    = (await isAdminRequest(req)) || (requester && (requester.roles ?? []).includes('administrador'));
        // V9 F5-A: mismo criterio que /api/progress/user|item (antes bastaba el rol de mediador).
        const mediatorAccess = (!isOwner && !isAdmin) ? mediatorProgressAccess(requester, users, userId, { pilot: true }) : 'deny';
        if (mediatorAccess === 'unavailable') return res.status(503).json({ error: 'individual_access_unavailable' });
        if (!isOwner && !isAdmin && mediatorAccess !== 'allow') {
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        if (!users.find(u => u.id === userId)) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }
        const db  = getAllProgressAsMap();
        const cMap = buildContentMap();
        // V9 F7-C2: por mediación, solo las obras asociadas a los grupos compartidos (también el resumen).
        const scope = mediatorAccess === 'allow' ? mediatorContentScope(requester.id, userId) : null;
        // V9 BIII F5-DP: por administración, nunca la lectura personal.
        const adminView = (!isOwner && isAdmin) ? personalReadingBoundary(users, userId) : null;
        if (adminView?.account) return res.status(403).json(PERSONAL_READING_WITHHELD);
        let entries = Object.values(db.progressMap).filter(p => p.userId === userId && (!scope || scope.has(p.contentId)) && !(adminView && adminView.work(p.contentId)));
        // V9 F7-C2R-U3B: por mediación, solo el progreso con pertenencia temporal acreditada; el resto, identificado aparte.
        const attribution = mediatorAccess === 'allow' ? attributeProgress(entries, await mediatorPedagogicalContext(requester.id, userId)) : null;
        if (attribution) entries = attribution.verified;
        const readingProgress = entries.map(raw => {
            const rp = computeReadingProgress(raw);
            rp.title = resolveContentTitle(rp.contentId, cMap);
            rp.type  = cMap.get(rp.contentId)?.type ?? null;
            return rp;
        });
        const summary = {
            total:      readingProgress.length,
            inProgress: readingProgress.filter(p => p.status === 'in_progress').length,
            completed:  readingProgress.filter(p => p.status === 'completed').length,
            abandoned:  readingProgress.filter(p => p.status === 'abandoned').length,
        };
        if (attribution) {
            const historicalProgress = attribution.historical.map(h => ({ ...h, title: resolveContentTitle(h.contentId, cMap), type: cMap.get(h.contentId)?.type ?? null }));
            return res.json({ success: true, userId, summary: { ...summary, unverifiableHistory: historicalProgress.length }, readingProgress, historicalProgress, courseAttribution: attribution.summary });
        }
        res.json({ success: true, userId, summary, readingProgress });
    } catch (e) {
        log(`GET reading-progress/${req.params.userId} error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al obtener progreso de lectura' });
    }
});

// GET /api/reading-progress/:userId/:contentId
// Returns computed ReadingProgress for a single content.
app.get('/api/reading-progress/:userId/:contentId', async (req, res) => {
    try {
        const { userId, contentId } = req.params;
        const users = readJSON(USERS_DB);
        const requester  = await sessionRequesterOf(req, users);
        const isOwner    = requester?.id === userId;
        const isAdmin    = (await isAdminRequest(req)) || (requester && (requester.roles ?? []).includes('administrador'));
        // V9 F5-A: mismo criterio que /api/progress/user|item (antes bastaba el rol de mediador).
        const mediatorAccess = (!isOwner && !isAdmin) ? mediatorProgressAccess(requester, users, userId, { pilot: true }) : 'deny';
        if (mediatorAccess === 'unavailable') return res.status(503).json({ error: 'individual_access_unavailable' });
        if (!isOwner && !isAdmin && mediatorAccess !== 'allow') {
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        // V9 F7-C2: misma respuesta que fuera de alcance para una obra ajena a los grupos compartidos.
        if (mediatorAccess === 'allow' && !mediatorContentScope(requester.id, userId).has(contentId)) {
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        // V9 BIII F5-DP: por administración, nunca la lectura personal.
        if (!isOwner && isAdmin) {
            const adminView = personalReadingBoundary(users, userId);
            if (adminView.account || adminView.work(contentId)) return res.status(403).json(PERSONAL_READING_WITHHELD);
        }
        const key = makeProgressKey(userId, contentId);
        const db  = getAllProgressAsMap();
        const raw = db.progressMap[key];
        if (mediatorAccess === 'allow') {   // V9 F7-C2R-U3B
            const a = attributeProgress(raw ? [raw] : [], await mediatorPedagogicalContext(requester.id, userId));
            if (a.verified.length) return res.json({ success: true, readingProgress: computeReadingProgress(raw), attribution: 'verified_context' });
            if (a.historical.length) return res.json({ success: true, readingProgress: null, ...a.historical[0] });
            return res.json({ success: true, readingProgress: notStartedProgress(userId, contentId), attribution: 'no_activity' });
        }
        const readingProgress = raw ? computeReadingProgress(raw) : notStartedProgress(userId, contentId);
        res.json({ success: true, readingProgress });
    } catch (e) {
        log(`GET reading-progress/${req.params.userId}/${req.params.contentId} error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Error al obtener progreso de lectura' });
    }
});

// ---------------------------------------------------------------------------
// POST /api/playback-events
// Recibe batch de eventos de ritmo narrativo y los persiste en JSONL.
// Formato por línea: { event, ts, serverTs, userId, sessionId, contentId, ...campos }
// Append-only — nunca lee, nunca modifica. Analizable offline con analyze_rhythm.js.
// ---------------------------------------------------------------------------
app.post('/api/playback-events', requireEventsWriteAuth, (req, res) => {
    try {
        const userId = reqUserId(req);
        if (!userId) return res.status(401).end();

        const events = req.body?.events;
        if (!Array.isArray(events) || events.length === 0) {
            return res.status(400).json({ error: 'events[] required' });
        }
        // Cap por request — previene abuso sin complejidad de rate-limit adicional
        if (events.length > 50) return res.status(400).json({ error: 'max 50 events per request' });

        const serverTs = Date.now();
        const lines = events
            .filter(e => typeof e?.event === 'string' && e.event.length > 0 && e.event.length < 64)
            .map(e => JSON.stringify({ ...e, userId, serverTs }))
            .join('\n');

        if (!lines) return res.json({ ok: true, received: 0 });

        // appendFile es async — la respuesta va antes de que el disco confirme.
        // Aceptable: un evento perdido en un crash es preferible a bloquear el event loop.
        fs.appendFile(PLAYBACK_EVENTS_LOG, lines + '\n', err => {
            if (err) log(`[PLAYBACK_EVENTS] Write error: ${err.message}`, 'WARN');
        });

        // ── DUAL-WRITE Backbone v1 (Fase 0) ──────────────────────────────────
        // Espejo en events.db. Best-effort, no bloquea el response.
        try {
            const dualResult = dualWritePlaybackEventsToBackbone(events, userId);
            log(`[EVENTS_V1] dual-write playback: accepted=${dualResult.accepted} dedup=${dualResult.deduplicated} rejected=${dualResult.rejected}`, 'INFO');
        } catch (e) {
            log(`[EVENTS_V1] dual-write playback error: ${e.message}`, 'WARN');
        }

        res.json({ ok: true, received: events.length });
    } catch (e) {
        // Falla silenciosa intencionada: analytics nunca debe interrumpir la experiencia
        log(`[PLAYBACK_EVENTS] Unexpected error: ${e.message}`, 'WARN');
        res.json({ ok: true });
    }
});

// POST /api/events
// Recibe eventos de playback y los escribe al log del servidor.
// Fire-and-forget desde el cliente — nunca bloquea el flujo de audio.
// Requiere x-user-id para correlación — rechaza sin él (evita spam anónimo).
app.post('/api/events', requireEventsWriteAuth, (req, res) => {
    try {
        const userId = reqUserId(req);
        if (!userId) return res.status(400).end();
        const { event, ts, ...rest } = req.body ?? {};
        if (typeof event !== 'string') return res.status(400).json({ error: 'event required' });
        // CHP-EVENT-REQUEST-LOG-PAYLOAD-MINIMIZATION-01A: el cuerpo de la solicitud
        // (payload, ids, texto libre) ya NO se escribe en el log del proceso. Método,
        // ruta y estado los registra el access-log HTTP (pino); la señal de dual-write
        // de abajo solo lleva contadores fijos generados por el servidor.

        // ── DUAL-WRITE Backbone v1 (Fase 0) ──────────────────────────────────
        // Antes los eventos warn-level del Inmersivo (manifest_fail, tts_fail,
        // blob_invalid, autoplay_blocked, etc.) sólo iban al log del proceso y se
        // perdían en cada reinicio. Ahora también se persisten en events.db.
        try {
            const dualResult = dualWriteSingleEventToBackbone(event, ts, rest, userId);
            if (dualResult.accepted || dualResult.deduplicated) {
                log(`[EVENTS_V1] dual-write event: accepted=${dualResult.accepted} dedup=${dualResult.deduplicated}`, 'INFO');
            } else if (dualResult.rejected) {
                log('[EVENTS_V1] dual-write event: rejected=1', 'WARN');
            }
        } catch (e) {
            log('[EVENTS_V1] dual-write event: error=1', 'WARN');
        }

        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: 'Error logging event' });
    }
});

// ---------------------------------------------------------------------------
// DATA BACKBONE v1 — POST /api/v1/events
// Endpoint nuevo, en paralelo a los 3 endpoints legacy.
// Recibe eventos canonicalizados ya con shape BackboneEvent. Valida estricto,
// dedupa por event_id UNIQUE en SQLite (atomic INSERT OR IGNORE), responde
// contadores. Nunca rompe el batch entero por un evento malformed.
// ---------------------------------------------------------------------------
// CHP-EDITORIAL-ROYALTIES F3-A2: ingesta de `econ_tick` (ECONOMIC_INGEST_MODE=on).
// Identidad solo de la sesión firmada; contenido existente y accesible ahora;
// atribución F2-B en el primer tick de la sesión. Persiste en `econ_events`
// (events.db), fuera de las tablas que leen las métricas.
async function ingestEconTicks(req, userId, items) {
    const out = { accepted: 0, deduplicated: 0, rejected: 0, errors: [] };
    const rejectAll = (list, code) => { for (const it of list) { out.rejected++; out.errors.push({ eventId: it?.eventId ?? null, error: `econ ${code}` }); } };
    if (req.auth?.authMethod !== 'session' || req.auth.userId !== userId) { rejectAll(items, 'session_required'); return out; }
    const now = Date.now();
    const valid = [];
    for (const it of items) {
        const n = econEvents.normalizeEconTick(it, { userId, now });
        if (n.ok) valid.push(n.tick); else rejectAll([it], n.code);
    }
    if (!valid.length) return out;
    const user = readJSON(USERS_DB).find((u) => u && u.id === userId) || null;
    const rules = readJSON(ACCESS_DB);
    const appliedRuleIds = resolveUserContentAccess(userId, { logDecision: false }).appliedRules;
    const internalUserIds = econEvents.internalUserIdsFromEnv();
    const attributionByContent = new Map();
    const denied = new Map();
    for (const contentId of new Set(valid.map((t) => t.contentId))) {
        const content = findCatalogContent(contentId);
        if (!content) { denied.set(contentId, 'content_not_found'); continue; }
        const d = await decideContentAccess(userId, contentId, { logDecision: false });
        if (d.status !== 200 || d.body?.allowed !== true) { denied.set(contentId, 'access_denied'); continue; }
        attributionByContent.set(contentId, commercialClass.resolveCommercialAttribution({ rules, appliedRuleIds, content, user, at: now, internalUserIds }));
    }
    const allowed = [];
    for (const t of valid) {
        if (denied.has(t.contentId)) rejectAll([t], denied.get(t.contentId)); else allowed.push(t);
    }
    if (!allowed.length) return out;
    const r = econEvents.recordEconTicks(getEventsDb(), { userId, ticks: allowed, now, attributionByContent });
    out.accepted += r.accepted;
    out.deduplicated += r.deduplicated;
    out.rejected += r.rejected;
    for (const e of r.errors) out.errors.push({ eventId: e.eventId, error: `econ ${e.code}` });
    return out;
}

app.post('/api/v1/events', requireEventsWriteAuth, async (req, res) => {
    try {
        const headerUserId = reqUserId(req);
        if (!headerUserId) {
            return res.status(401).json({ error: 'x-user-id required' });
        }

        const events = req.body?.events;
        if (!Array.isArray(events) || events.length === 0) {
            return res.status(400).json({ error: 'events array required' });
        }
        if (events.length > 50) {
            return res.status(400).json({ error: 'max 50 events per batch' });
        }

        let accepted     = 0;
        let deduplicated = 0;
        let rejected     = 0;
        const errors     = [];
        const econOn     = econEvents.econIngestMode() === 'on';
        const econItems  = [];

        for (const incoming of events) {
            if (econOn && incoming?.event === ECON_TICK_EVENT) { econItems.push(incoming); continue; }
            // Si el cliente no envió eventId, generamos uno en backend.
            // Sprint 5A: marcar payload._source = 'native' por defecto. Si el
            // cliente ya viene con _source (por ejemplo replays internos) no
            // se sobrescribe.
            const evt = incoming && typeof incoming === 'object'
                ? {
                    ...incoming,
                    eventId: incoming.eventId || ulid(),
                    payload: {
                        ...(incoming.payload || {}),
                        _source: incoming.payload?._source || 'native',
                    },
                }
                : incoming;

            const v = validateBackboneEvent(evt, headerUserId);
            if (!v.ok) {
                rejected += 1;
                errors.push({ eventId: evt?.eventId ?? null, error: v.error });
                continue;
            }
            // CHP-V6-READING-CANONICAL-PRODUCER-01: un evento de lectura con
            // equivalencia declarada se persiste con su nombre del registry v2
            // (validado por schema), no con el nombre v1. El resto sigue igual.
            const canonical = toCanonicalReadingEnvelope(evt);
            if (canonical) {
                const r = recordCanonicalReading(canonical.envelope, recordReadingOnce, log);
                if (r.status === 'accepted') accepted += 1;
                else if (r.status === 'deduplicated') deduplicated += 1;
                else {
                    rejected += 1;
                    errors.push({ eventId: evt.eventId, error: `canonical ${r.code}` });
                }
                continue;
            }
            try {
                const wasInserted = insertBackboneEvent(evt);
                if (wasInserted) accepted += 1;
                else            deduplicated += 1;
            } catch (e) {
                rejected += 1;
                errors.push({ eventId: evt.eventId, error: 'insert failed' });
                log(`[EVENTS_V1] insert error eventId=${evt.eventId}: ${e.message}`, 'WARN');
            }
        }

        if (econItems.length) {
            const econ = await ingestEconTicks(req, headerUserId, econItems);
            accepted += econ.accepted;
            deduplicated += econ.deduplicated;
            rejected += econ.rejected;
            errors.push(...econ.errors);
            log(`[ECON] econ_tick accepted=${econ.accepted} dedup=${econ.deduplicated} rejected=${econ.rejected}`, 'INFO');
        }

        log(`[EVENTS_V1] POST /api/v1/events accepted=${accepted} dedup=${deduplicated} rejected=${rejected}`, 'INFO');
        const response = { ok: true, accepted, deduplicated, rejected };
        if (errors.length > 0 && !IS_PROD) response.errors = errors;
        res.json(response);
    } catch (e) {
        log(`[EVENTS_V1] handler error: ${e.message}`, 'ERROR');
        res.status(500).json({ error: 'Failed to ingest events' });
    }
});

// ---------------------------------------------------------------------------
// Helpers internos del Backbone v1 — transformación legacy → BackboneEvent.
//
// La inferencia de `mode` desde un evento legacy es heurística: el shape
// histórico no tiene un campo `mode` explícito, así que mapeamos por
// `source`, por nombre del evento y por presencia de campos típicos. El
// resultado puede no coincidir 100% con la realidad (un block_complete
// indistinguible entre Texto e Inmersivo, por ejemplo), pero es la mejor
// señal disponible sin tocar el frontend en Fase 0.
//
// Cuando los visores migren al endpoint v1, mandarán `mode` explícito y
// estos helpers dejarán de usarse. Los mantenemos solo como shim.
// ---------------------------------------------------------------------------

const ALBUM_LEGACY_EVENT_NAMES = new Set([
    'route_selected', 'route_completed', 'region_visited', 'page_advance',
    'leo_intervention_shown', 'leo_intervention_dismissed', 'leo_intervention_engaged',
    'overlay_opened', 'overlay_closed', 'reread_started', 'reread_completed',
    'album_session_start', 'album_session_end',
]);

const IMMERSIVE_LEGACY_EVENT_NAMES = new Set([
    'transition_to_next_content', 'streak_break', 'level_up',
]);

function inferModeFromLegacyAnalyticsEvent(legacyEvent) {
    // 1. Pista explícita
    if (legacyEvent?.source === 'pdf') return 'pdf';

    // 2. Nombres únicos de cada visor
    if (legacyEvent?.event === 'page_change' || typeof legacyEvent?.pageNumber === 'number') {
        return 'pdf';
    }
    if (legacyEvent?.event === 'session_heartbeat') {
        // Hoy solo VisorPDF arranca heartbeat (analyticsService.startHeartbeat).
        return 'pdf';
    }
    if (IMMERSIVE_LEGACY_EVENT_NAMES.has(legacyEvent?.event)) {
        return 'immersive';
    }
    if (ALBUM_LEGACY_EVENT_NAMES.has(legacyEvent?.event)) {
        return 'album';
    }
    // 3. Default conservador: VisorTexto es el caso más común sin pista explícita.
    return 'text';
}

function legacyEventNameToBackbone(mode, legacyName) {
    // Ya cumple {mode}.{action} si el legacy era prefijado (no es el caso hoy).
    if (typeof legacyName === 'string' && /^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*$/.test(legacyName)) {
        return legacyName;
    }
    // Sanitización mínima: minúsculas, espacios → _, no-letras → quitar.
    const action = String(legacyName || 'unknown')
        .toLowerCase()
        .replace(/\s+/g, '_')
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '') || 'unknown';
    return `${mode}.${action}`;
}

function transformAnalyticsLegacyToBackbone(legacyEvent, headerUserId) {
    const mode = inferModeFromLegacyAnalyticsEvent(legacyEvent);
    // sessionId: si trae uno (createAlbumEmitter lo agrega), úsalo. Si no, genera
    // uno por evento — la correlación se pierde, pero los datos llegan.
    const sessionId = typeof legacyEvent.sessionId === 'string' && legacyEvent.sessionId
        ? legacyEvent.sessionId
        : `legacy-${ulid()}`;

    const eventId = isValidUlid(legacyEvent.eventId) ? legacyEvent.eventId : ulid();

    // Campos canónicos quedan en columnas; el resto va al payload.
    const {
        event: _event, userId: _userId, contentId: _contentId, timestamp: _timestamp,
        sessionId: _sessionId, eventId: _eventId, sessionDuration, elapsedMs,
        progressPercentage, ...rest
    } = legacyEvent;

    return {
        eventId,
        schemaVersion: 1,
        event: legacyEventNameToBackbone(mode, legacyEvent.event),
        mode,
        userId: legacyEvent.userId,
        contentId: legacyEvent.contentId ?? null,
        sessionId,
        clientTs: typeof legacyEvent.timestamp === 'number' ? legacyEvent.timestamp : Date.now(),
        elapsedMs: typeof elapsedMs === 'number' ? elapsedMs
                  : typeof sessionDuration === 'number' ? sessionDuration
                  : undefined,
        progressFraction: typeof progressPercentage === 'number'
            ? Math.max(0, Math.min(1, progressPercentage / 100))
            : undefined,
        // Sprint 5A: dual-write siempre marca _source='legacy' para que el
        // agregador pueda priorizar eventos nativos cuando coexisten.
        payload: { ...rest, _source: 'legacy' },
    };
}

function dualWriteAnalyticsEventsToBackbone(legacyEvents, headerUserId) {
    let accepted = 0, deduplicated = 0, rejected = 0;
    for (const legacy of legacyEvents) {
        try {
            const backbone = transformAnalyticsLegacyToBackbone(legacy, headerUserId);
            const v = validateBackboneEvent(backbone, headerUserId);
            if (!v.ok) { rejected += 1; continue; }
            // CHP-V6-READING-CANONICAL-PRODUCER-01: abrir/latido/cerrar ya los
            // persiste el hook nativo (/api/v1/events) con su modo real; aquí
            // se duplicaban (y el modo se infería). Siguen en analytics_db.json.
            const canonical = toCanonicalReadingEnvelope(backbone);
            if (canonical && SESSION_FACTS_OWNED_BY_NATIVE.has(canonical.event)) continue;
            if (canonical) {
                const r = recordCanonicalReading(canonical.envelope, recordReadingOnce, log);
                if (r.status === 'accepted') accepted += 1;
                else if (r.status === 'deduplicated') deduplicated += 1;
                else rejected += 1;
                continue;
            }
            const inserted = insertBackboneEvent(backbone);
            if (inserted) accepted += 1; else deduplicated += 1;
        } catch (e) {
            rejected += 1;
        }
    }
    return { accepted, deduplicated, rejected };
}

function dualWritePlaybackEventsToBackbone(legacyEvents, userId) {
    let accepted = 0, deduplicated = 0, rejected = 0;
    for (const legacy of legacyEvents) {
        try {
            // /api/playback-events viene del Modo Inmersivo (usePlaybackAnalytics).
            // mode es siempre 'immersive'.
            const sessionId = typeof legacy.sessionId === 'string' && legacy.sessionId
                ? legacy.sessionId
                : `legacy-${ulid()}`;
            const eventId = isValidUlid(legacy.eventId) ? legacy.eventId : ulid();
            const {
                event: _event, sessionId: _sessionId, eventId: _eventId,
                userId: _u, contentId: _c, ts, serverTs, ...rest
            } = legacy;
            const backbone = {
                eventId,
                schemaVersion: 1,
                event: legacyEventNameToBackbone('immersive', legacy.event),
                mode: 'immersive',
                userId,
                contentId: typeof legacy.contentId === 'string' ? legacy.contentId : null,
                sessionId,
                clientTs: typeof ts === 'number' ? ts : Date.now(),
                payload: { ...rest, _source: 'legacy' },
            };
            const v = validateBackboneEvent(backbone, userId);
            if (!v.ok) { rejected += 1; continue; }
            const inserted = insertBackboneEvent(backbone);
            if (inserted) accepted += 1; else deduplicated += 1;
        } catch (e) {
            rejected += 1;
        }
    }
    return { accepted, deduplicated, rejected };
}

function dualWriteSingleEventToBackbone(eventName, ts, rest, userId) {
    try {
        // /api/events lo usa useImmersivePlayback.pbLog para warn-level
        // (manifest_fail, tts_fail, blob_invalid, autoplay_blocked, etc.).
        // mode = 'immersive' siempre.
        const sessionId = typeof rest?.sessionId === 'string' && rest.sessionId
            ? rest.sessionId
            : `legacy-${ulid()}`;
        const eventId = isValidUlid(rest?.eventId) ? rest.eventId : ulid();
        const contentId = typeof rest?.contentId === 'string' ? rest.contentId : null;
        const {
            sessionId: _s, eventId: _e, contentId: _c, ...payload
        } = rest || {};
        const backbone = {
            eventId,
            schemaVersion: 1,
            event: legacyEventNameToBackbone('immersive', eventName),
            mode: 'immersive',
            userId,
            contentId,
            sessionId,
            clientTs: typeof ts === 'number' ? ts : Date.now(),
            payload: { ...payload, _source: 'legacy' },
        };
        const v = validateBackboneEvent(backbone, userId);
        if (!v.ok) return { accepted: 0, deduplicated: 0, rejected: 1, reason: v.error };
        // CHP-V6-READING-CANONICAL-PRODUCER-01: `session_completed` (único
        // productor de la terminación inmersiva) se persiste canónico. Los
        // hechos de sesión, si llegaran por aquí, ya los cubre el hook nativo.
        const canonical = toCanonicalReadingEnvelope(backbone);
        if (canonical && SESSION_FACTS_OWNED_BY_NATIVE.has(canonical.event)) {
            return { accepted: 0, deduplicated: 0, rejected: 0 };
        }
        if (canonical) {
            const r = recordCanonicalReading(canonical.envelope, recordReadingOnce, log);
            return { accepted: r.status === 'accepted' ? 1 : 0,
                     deduplicated: r.status === 'deduplicated' ? 1 : 0,
                     rejected: r.status === 'rejected' ? 1 : 0 };
        }
        const inserted = insertBackboneEvent(backbone);
        return inserted
            ? { accepted: 1, deduplicated: 0, rejected: 0 }
            : { accepted: 0, deduplicated: 1, rejected: 0 };
    } catch (e) {
        return { accepted: 0, deduplicated: 0, rejected: 1, reason: e.message };
    }
}


// --- STATIC FILES ---
// 3E.3: mismo bloqueo del EPUB fuente que el autorizador del edge.
app.use('/uploads', (req, res, next) => (/\.epub$/i.test(req.path) ? res.status(403).end() : next()));
// CP-1: en modo estricto Node aplica el MISMO veredicto que el edge (ruta
// paralela del contenedor front y desarrollo local sin edge).
if (UPLOADS_AUTHZ_STRICT) {
    app.use('/uploads', async (req, res, next) => {
        try {
            const normalized = normalizeUploadRequestPath(req.originalUrl);
            if (!normalized.ok) return res.status(404).end();
            const v = await strictUploadVerdict(req, normalized.path);
            if (v.status !== 204) return res.status(v.status).end();
            if (v.private) res.set('Cache-Control', 'private, no-store');
            return next();
        } catch (e) {
            log(`[uploads-static] Error inesperado: ${e.message}`, 'ERROR');
            return res.status(500).end();
        }
    });
}
app.use('/uploads', express.static(UPLOAD_DIR));

if (IS_PROD) {
    const DIST_DIR = path.join(__dirname, '../dist');
    const INDEX_HTML = path.join(DIST_DIR, 'index.html');
    app.use(express.static(DIST_DIR));
    app.use((req, res) => {
        // R4: fs.existsSync guard — si dist no existe (api container sin front),
        // devolver 404 JSON en vez de 500 ENOENT al intentar sendFile.
        if (req.accepts('html') && fs.existsSync(INDEX_HTML)) {
            res.sendFile(INDEX_HTML);
        } else {
            res.status(404).json({ error: 'Not Found' });
        }
    });
}

// CHP-EDITORIAL-ROYALTIES F1-A: en producción royalties.db existe desde el
// arranque (el inventario de respaldos la exige). Fuera de producción la
// apertura es perezosa para que tests y desarrollo no creen la base real.
if (process.env.NODE_ENV === 'production') {
    try { publishersStore.getRoyaltiesDb((m) => log(m)); log(`[PUBLISHERS] royalties.db ready`); }
    catch (e) { log(`[PUBLISHERS] royalties.db unavailable at boot: ${e.message}`, 'ERROR'); }
}
// F3-A2: esquema econ_events presente desde el arranque; la ingesta sigue
// gobernada por ECONOMIC_INGEST_MODE (off por defecto).
try { if (econEvents.ensureEconSchemaAtBoot(getEventsDb)) log(`[ECON] econ_events schema ready (ingest=${econEvents.econIngestMode()})`); }
catch (e) { log(`[ECON] econ_events schema unavailable at boot: ${e.message}`, 'ERROR'); }

app.listen(PORT, '0.0.0.0', () => {
    log(`Server running on port ${PORT}`);
    setTimeout(checkMissingTTS, 2000);
    // G3-03: reconciliación MOOK programada. No programa nada sin
    // GAMIFICATION_ENABLED y GAMIFICATION_MOOK_SINCE; una sola réplica por barrido.
    gamificationMook.startMookReconciler(
        { ...gamificationRecognition, readUsers: () => readJSON(USERS_DB), isUserActive, isSyntheticUser },
        { log: (m) => log(m, 'WARN') });
    // V8.1-CLOSE-01 (G-02): el registro A2 se verifica con la clave de sujeto. Sin
    // registro configurado o sin clave, toda consulta individual queda cerrada.
    if (process.env.CHP_A2_REGISTRY) loadA2Key().catch((e) => log(`[A2] clave no disponible: ${e?.code || 'ERROR'}`, 'WARN'));
    // Build upload dedup index in background — never blocks startup
    buildHashIndex(UPLOAD_DIR, UPLOAD_DIR)
        .then(() => log(`[HASH_INDEX] Built: ${uploadHashIndex.size} entries`, 'INFO'))
        .catch(e => log(`[HASH_INDEX] Build failed (dedup disabled): ${e.message}`, 'WARN'));
});
