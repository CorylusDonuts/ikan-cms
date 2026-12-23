var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx, extraExtensions, ignoreCase) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        if (extraExtensions) {
            for (var extension in extraExtensions) {
                var suffix = path.slice(-extension.length);
                if (suffix === extension || ignoreCase && suffix.toLowerCase() === extension.toLowerCase()) {
                    var output = extraExtensions[extension];
                    return output === extension ? path : path.slice(0, -extension.length) + output;
                }
            }
        }
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
// Host-side client plugin build helper. See PLUGIN_SYSTEM.md §9.
//
// Builds each plugin client entry as a self-contained browser ESM bundle with
// hashed asset keys under `assets/plugins/<id>/`, auto-detects package
// dependencies used by multiple entries and emits versioned shared chunks
// under `assets/shared/auto/`, and automatically reuses the panel Svelte
// runtime via the import map when compatible. Emits a deterministic generated
// TS asset module.
import { build as viteBuild } from 'vite';
import { randomBytes, createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const AUTO_SHARED_GROUP = 'auto';
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const BUILTIN_MODULES = new Set(builtinModules.map((name) => (name.startsWith('node:') ? name.slice(5) : name)));
class SharedDeferredBuildError extends Error {
    planKey;
    constructor(planKey) {
        super(`deferred shared chunk until dependency build completes: ${planKey}`);
        this.name = 'SharedDeferredBuildError';
        this.planKey = planKey;
    }
}
class SharedFacadeFallbackError extends Error {
    specifiers;
    constructor(specifiers, message) {
        super(message);
        this.name = 'SharedFacadeFallbackError';
        this.specifiers = specifiers;
    }
}
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function errorMessage(err) {
    if (err instanceof Error)
        return err.message;
    return String(err);
}
function isRelativeSpecifier(specifier) {
    return specifier.startsWith('./') || specifier.startsWith('../');
}
function isBareSpecifier(specifier) {
    return (specifier.length > 0 &&
        !specifier.startsWith('.') &&
        !specifier.startsWith('/') &&
        !specifier.startsWith('\0') &&
        !specifier.startsWith('#'));
}
function isSvelteRuntimeSpecifier(specifier) {
    return specifier === 'svelte' || specifier.startsWith('svelte/');
}
function isSvelteRuntimeModulePath(id) {
    return /(?:^|[\\/])node_modules[\\/]svelte(?:[\\/]|$)/.test(id);
}
async function packageDirForFile(filePath, identityCache, cache) {
    const clean = filePath.split('?')[0];
    if (clean.startsWith('\0') || !path.isAbsolute(clean))
        return undefined;
    if (cache.has(clean))
        return cache.get(clean);
    let dir;
    try {
        const identity = await resolvePackageIdentityForResolvedId(clean, undefined, identityCache);
        dir = identity?.dir;
    }
    catch {
        dir = undefined;
    }
    cache.set(clean, dir);
    return dir;
}
async function findNearestPackageDir(filePath) {
    let dir = path.dirname(path.resolve(filePath));
    while (true) {
        try {
            const info = await stat(path.join(dir, 'package.json'));
            if (info.isFile()) {
                try {
                    return await realpath(dir);
                }
                catch {
                    return dir;
                }
            }
        }
        catch {
            // Keep walking up.
        }
        const parent = path.dirname(dir);
        if (parent === dir)
            return undefined;
        dir = parent;
    }
}
function packageNameOf(specifier) {
    if (specifier.startsWith('@')) {
        const parts = specifier.split('/');
        return parts.slice(0, 2).join('/');
    }
    return specifier.split('/')[0] ?? specifier;
}
function isSveltePackageSpecifier(specifier) {
    const name = packageNameOf(specifier);
    return name === 'svelte' || name.startsWith('@sveltejs/');
}
function importMetaResolve(specifier) {
    const meta = import.meta;
    if (typeof meta.resolve !== 'function')
        return null;
    try {
        const resolved = meta.resolve(specifier);
        return typeof resolved === 'string' && resolved.length > 0 ? resolved : null;
    }
    catch {
        return null;
    }
}
function moduleSpecifierIsResolvable(specifier) {
    if (importMetaResolve(specifier) !== null)
        return true;
    try {
        createRequire(import.meta.url).resolve(specifier);
        return true;
    }
    catch {
        // Fall through to host project resolution context.
    }
    try {
        createRequire(path.join(process.cwd(), '__ikan_package_resolve__.js')).resolve(specifier);
        return true;
    }
    catch {
        return false;
    }
}
async function nearestOwnPackageName() {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    while (true) {
        try {
            const parsed = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
            if (typeof parsed.name === 'string' && parsed.name.trim() !== '') {
                return parsed.name;
            }
        }
        catch {
            // Keep walking up.
        }
        const parent = path.dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return '@ikan/cms';
}
// Prefer the documented scoped name when it resolves (host alias), otherwise
// the package's actual self-reference name (in this repo `ikan-cms`).
async function resolveImportablePackageRoot() {
    for (const candidate of ['@ikan/cms', 'ikan-cms']) {
        if (moduleSpecifierIsResolvable(`${candidate}/assets`))
            return candidate;
    }
    return await nearestOwnPackageName();
}
function isValidPackageName(name) {
    return /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name);
}
function isSafeAssetPath(key) {
    if (key.length === 0 || key.startsWith('/') || key.includes('\\') || key.includes('\0')) {
        return false;
    }
    return key.split('/').every((segment) => {
        if (segment === '' || segment === '.' || segment === '..')
            return false;
        return SAFE_SEGMENT_RE.test(segment);
    });
}
function isNodeBuiltinSpecifier(specifier) {
    if (specifier.startsWith('node:'))
        return true;
    if (BUILTIN_MODULES.has(specifier))
        return true;
    const head = specifier.split('/')[0] ?? '';
    return head.length > 0 && BUILTIN_MODULES.has(head);
}
function emptyBindingUsage() {
    return {
        sideEffect: false,
        defaultBinding: false,
        named: new Set(),
        wildcard: false,
    };
}
function unknownBindingUsage() {
    return {
        sideEffect: true,
        defaultBinding: false,
        named: new Set(),
        wildcard: true,
    };
}
function mergeBindingUsage(target, usage) {
    target.sideEffect = target.sideEffect || usage.sideEffect;
    target.defaultBinding = target.defaultBinding || usage.defaultBinding;
    target.wildcard = target.wildcard || usage.wildcard;
    for (const name of usage.named)
        target.named.add(name);
}
function validateOptions(opts) {
    if (!isRecord(opts)) {
        throw new Error('buildPluginAssets: options must be an object');
    }
    for (const removed of ['shared', 'sharePanelSvelte']) {
        if (Object.prototype.hasOwnProperty.call(opts, removed)) {
            throw new Error(`buildPluginAssets: options.${removed} is no longer supported; shared packages and Svelte runtime reuse are auto-detected`);
        }
    }
    if (!isRecord(opts.entries)) {
        throw new Error('buildPluginAssets: options.entries must be an object');
    }
    if (typeof opts.outFile !== 'string' || opts.outFile.trim() === '') {
        throw new Error('buildPluginAssets: options.outFile must be a non-empty string');
    }
    if (opts.vitePlugins !== undefined && !Array.isArray(opts.vitePlugins)) {
        throw new Error('buildPluginAssets: options.vitePlugins must be an array');
    }
    if (opts.minify !== undefined && typeof opts.minify !== 'boolean') {
        throw new Error('buildPluginAssets: options.minify must be a boolean');
    }
    if (opts.panelRuntime !== undefined) {
        // Validated (and normalized) later; keep runtime error plain.
        validatePanelRuntime(opts.panelRuntime);
    }
}
function validatePanelRuntime(value) {
    if (!isRecord(value) || !isRecord(value.svelte)) {
        throw new Error('buildPluginAssets: panelRuntime must be metadata ({ svelte: { version, specifiers } })');
    }
    const version = value.svelte.version;
    const specifiers = value.svelte.specifiers;
    if (typeof version !== 'string' || version.trim() === '') {
        throw new Error('buildPluginAssets: panelRuntime.svelte.version must be a non-empty string');
    }
    if (!isRecord(specifiers)) {
        throw new Error('buildPluginAssets: panelRuntime.svelte.specifiers must be an object');
    }
    const cleaned = {};
    const keys = Object.keys(specifiers);
    if (keys.length === 0) {
        throw new Error('buildPluginAssets: panelRuntime.svelte.specifiers must not be empty');
    }
    for (const key of keys) {
        const assetKey = specifiers[key];
        if (typeof key !== 'string' || key.trim() === '' || typeof assetKey !== 'string' || assetKey.trim() === '') {
            throw new Error('buildPluginAssets: panelRuntime.svelte.specifiers must map non-empty specifier strings to asset keys');
        }
        if (!isSvelteRuntimeSpecifier(key)) {
            throw new Error(`buildPluginAssets: panelRuntime.svelte.specifiers key ${JSON.stringify(key)} must be "svelte" or start with "svelte/"`);
        }
        if (!isSafeAssetPath(assetKey) ||
            !assetKey.startsWith('assets/shared/svelte/') ||
            assetKey.length === 'assets/shared/svelte/'.length) {
            throw new Error(`buildPluginAssets: panelRuntime.svelte.specifiers[${JSON.stringify(key)}] must be a safe asset key under "assets/shared/svelte/", got ${JSON.stringify(assetKey)}`);
        }
        cleaned[key] = assetKey;
    }
    return { svelte: { version, specifiers: cleaned } };
}
async function tryLoadPanelRuntime() {
    const resolvedName = await resolveImportablePackageRoot();
    const names = [resolvedName, '@ikan/cms', 'ikan-cms'].filter((name, index, all) => all.indexOf(name) === index);
    const specifiers = names.map((name) => `${name}/assets`);
    for (const specifier of specifiers) {
        try {
            const mod = await import(__rewriteRelativeImportExtension(specifier));
            const runtime = isRecord(mod) ? mod.panelRuntime : undefined;
            if (runtime === undefined)
                continue;
            try {
                return validatePanelRuntime(runtime);
            }
            catch {
                continue;
            }
        }
        catch {
            continue;
        }
    }
    return undefined;
}
async function resolvePackageVersion(specifier, fromFile, cache) {
    const packageName = packageNameOf(specifier);
    const cacheKey = `${path.dirname(fromFile)}\0${packageName}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined)
        return cached;
    let packageJsonPath;
    // `findPackageJSON` (Node >=22.14) respects package `exports` maps. Use a
    // dynamic import so older Node runtimes still load this module.
    try {
        const nodeModule = await import('node:module');
        const finder = nodeModule
            .findPackageJSON;
        if (typeof finder === 'function') {
            const found = finder(packageName, fromFile);
            if (typeof found === 'string')
                packageJsonPath = found;
        }
    }
    catch {
        // Fall through to createRequire-based resolution.
    }
    if (packageJsonPath === undefined) {
        try {
            const nodeModule = await import('node:module');
            const require = nodeModule.createRequire(fromFile);
            try {
                packageJsonPath = require.resolve(`${packageName}/package.json`);
            }
            catch {
                const entry = require.resolve(packageName);
                let dir = path.dirname(entry);
                while (true) {
                    const candidate = path.join(dir, 'package.json');
                    try {
                        const parsed = JSON.parse(await readFile(candidate, 'utf8'));
                        if (parsed.name === packageName) {
                            packageJsonPath = candidate;
                            break;
                        }
                    }
                    catch {
                        // Keep walking up.
                    }
                    const parent = path.dirname(dir);
                    if (parent === dir)
                        break;
                    dir = parent;
                }
            }
        }
        catch {
            // Reported below with context.
        }
    }
    if (packageJsonPath === undefined) {
        throw new Error(`unable to resolve installed package ${JSON.stringify(packageName)} from ${fromFile}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(await readFile(packageJsonPath, 'utf8'));
    }
    catch (err) {
        throw new Error(`unable to read ${packageJsonPath}: ${errorMessage(err)}`);
    }
    const version = isRecord(parsed) ? parsed.version : undefined;
    if (typeof version !== 'string' || version.trim() === '') {
        throw new Error(`package ${JSON.stringify(packageName)} has no valid version in ${packageJsonPath}`);
    }
    cache.set(cacheKey, version);
    return version;
}
function isCjsResolvedModule(resolvedId, packageType) {
    const clean = resolvedId.split('?')[0];
    const ext = path.extname(clean).toLowerCase();
    if (ext === '.mjs')
        return false;
    if (ext === '.cjs')
        return true;
    return packageType !== 'module';
}
async function resolvePackageIdentityForResolvedId(resolvedId, packageJsonPath, cache) {
    if (!resolvedId || resolvedId.startsWith('\0'))
        return undefined;
    const cleanId = resolvedId.split('?')[0];
    if (!path.isAbsolute(cleanId))
        return undefined;
    if (isNodeBuiltinSpecifier(cleanId))
        return undefined;
    let pkgJsonPath;
    if (packageJsonPath && path.isAbsolute(packageJsonPath)) {
        pkgJsonPath = packageJsonPath;
    }
    else {
        let dir = path.dirname(cleanId);
        while (true) {
            const candidate = path.join(dir, 'package.json');
            try {
                const info = await stat(candidate);
                if (info.isFile()) {
                    pkgJsonPath = candidate;
                    break;
                }
            }
            catch {
                // Keep walking up.
            }
            const parent = path.dirname(dir);
            if (parent === dir)
                break;
            dir = parent;
        }
    }
    if (pkgJsonPath === undefined)
        return undefined;
    let realDir;
    try {
        realDir = await realpath(path.dirname(pkgJsonPath));
    }
    catch {
        return undefined;
    }
    let cached = cache.get(realDir);
    if (cached === undefined) {
        let parsed;
        try {
            parsed = JSON.parse(await readFile(path.join(realDir, 'package.json'), 'utf8'));
        }
        catch {
            return undefined;
        }
        if (!isRecord(parsed))
            return undefined;
        const name = parsed.name;
        const version = parsed.version;
        if (typeof name !== 'string' || name.trim() === '')
            return undefined;
        if (typeof version !== 'string' || version.trim() === '')
            return undefined;
        cached = {
            name,
            version,
            dir: realDir,
            packageType: typeof parsed.type === 'string' ? parsed.type : undefined,
        };
        cache.set(realDir, cached);
    }
    return {
        name: cached.name,
        version: cached.version,
        dir: cached.dir,
        key: `${cached.name}\0${cached.version}\0${cached.dir}`,
        isCjs: isCjsResolvedModule(cleanId, cached.packageType),
    };
}
function extractBalancedRegion(code, openIndex) {
    const open = code[openIndex];
    if (open !== '(' && open !== '{')
        return '';
    const close = open === '(' ? ')' : '}';
    let depth = 0;
    let quote = null;
    for (let i = openIndex; i < code.length; i++) {
        const ch = code[i];
        if (quote !== null) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            continue;
        }
        if (ch === '/' && code[i + 1] === '/') {
            i += 2;
            while (i < code.length && code[i] !== '\n' && code[i] !== '\r')
                i++;
            continue;
        }
        if (ch === '/' && code[i + 1] === '*') {
            i += 2;
            while (i < code.length && !(code[i] === '*' && code[i + 1] === '/'))
                i++;
            i++;
            continue;
        }
        if (ch === open)
            depth++;
        else if (ch === close) {
            depth--;
            if (depth === 0)
                return code.slice(openIndex, i + 1);
        }
    }
    return code.slice(openIndex);
}
function hasDynamicCjsExportsPattern(code) {
    if (/\b(?:exports|module\s*\.\s*exports)\s*\.\s*__defineGetter__\s*\(/.test(code)) {
        return true;
    }
    const propertyRe = /\bObject\s*\.\s*definePropert(?:y|ies)\s*\(/g;
    let match;
    while ((match = propertyRe.exec(code)) !== null) {
        const openParen = code.indexOf('(', match.index);
        if (openParen === -1)
            break;
        const region = extractBalancedRegion(code, openParen);
        if (/^\(\s*(?:module\s*\.\s*)?exports\b/.test(region) &&
            /\bget\s*(?::|\()/.test(region)) {
            return true;
        }
    }
    const exportObjectAssignment = /(?:^|[^\w$])(?:module\s*\.\s*)?exports\s*=\s*\{/.exec(code);
    if (exportObjectAssignment !== null) {
        const openBrace = code.indexOf('{', exportObjectAssignment.index);
        if (openBrace !== -1) {
            const region = extractBalancedRegion(code, openBrace);
            if (/\bget\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\(/.test(region) || /\bget\s*:/.test(region)) {
                return true;
            }
        }
    }
    return false;
}
function scanCjsRequireSpecifiers(code) {
    const tokens = tokenizeForImports(code);
    const specifiers = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.type !== 'ident' || token.value !== 'require')
            continue;
        const prev = tokens[i - 1];
        if (prev !== undefined &&
            prev.type === 'punct' &&
            (prev.value === '.' || prev.value === '?.')) {
            continue;
        }
        const next = tokens[i + 1];
        const arg = tokens[i + 2];
        if (next !== undefined &&
            next.type === 'punct' &&
            next.value === '(' &&
            arg !== undefined &&
            arg.type === 'string') {
            specifiers.push(arg.value);
        }
    }
    return specifiers;
}
function makeAnalysisPlugins(analysis, moduleBindings, identityCache, capturedModuleExports, trackedPackageModuleIds, dynamicCjsPackageDirs, hostPackageDirs, svelteImportingPackageDirs, packageImportEdges, importerDirCache) {
    const resolvePlugin = {
        name: 'ikan-plugin-build-analysis-resolve',
        enforce: 'pre',
        async resolveId(source, importer) {
            if (importer === undefined)
                return null;
            if (source.startsWith('\0'))
                return null;
            if (!isBareSpecifier(source))
                return null;
            if (isNodeBuiltinSpecifier(source))
                return null;
            if (isSvelteRuntimeSpecifier(source))
                analysis.usedSvelte.add(source);
            if (isSvelteRuntimeModulePath(importer) && !isSvelteRuntimeSpecifier(source)) {
                return null;
            }
            let resolved = null;
            try {
                resolved = (await this.resolve(source, importer, { skipSelf: true }));
            }
            catch {
                resolved = null;
            }
            if (resolved === null || resolved.id === undefined || resolved.external)
                return null;
            if (resolved.id.startsWith('\0'))
                return null;
            const identity = await resolvePackageIdentityForResolvedId(resolved.id, resolved.packageJsonPath, identityCache);
            if (identity === undefined)
                return null;
            // Skip user aliases / virtual bare ids that resolve outside the matching
            // installed package (e.g. `@/util` or `app/util` -> host src file).
            if (identity.name !== packageNameOf(source))
                return null;
            if (hostPackageDirs.has(identity.dir))
                return null;
            const cleanResolvedId = resolved.id.split('?')[0];
            if (!/[/\\]node_modules[/\\]/.test(cleanResolvedId)) {
                for (const hostRoot of hostPackageDirs) {
                    if (cleanResolvedId === hostRoot ||
                        cleanResolvedId.startsWith(`${hostRoot}${path.sep}`)) {
                        return null;
                    }
                }
            }
            const importerDir = await packageDirForFile(importer, identityCache, importerDirCache);
            if (importerDir !== undefined) {
                if (isSvelteRuntimeSpecifier(source)) {
                    svelteImportingPackageDirs.add(importerDir);
                }
                let edges = packageImportEdges.get(importerDir);
                if (edges === undefined) {
                    edges = new Set();
                    packageImportEdges.set(importerDir, edges);
                }
                edges.add(identity.dir);
            }
            const usage = moduleBindings.get(importer)?.get(source) ?? unknownBindingUsage();
            let record = analysis.packages.get(source);
            if (record === undefined) {
                record = {
                    identities: new Map(),
                    usage: emptyBindingUsage(),
                    moduleIds: new Set(),
                    resolutionContexts: new Map(),
                };
                analysis.packages.set(source, record);
            }
            record.identities.set(identity.key, identity);
            record.moduleIds.add(resolved.id);
            if (!record.resolutionContexts.has(identity.key)) {
                record.resolutionContexts.set(identity.key, importer);
            }
            trackedPackageModuleIds.add(resolved.id);
            mergeBindingUsage(record.usage, usage);
            return null;
        },
        moduleParsed(info) {
            if (trackedPackageModuleIds.has(info.id)) {
                capturedModuleExports.set(info.id, new Set(info.exports ?? []));
            }
        },
    };
    const transformPlugin = {
        name: 'ikan-plugin-build-analysis-bindings',
        enforce: 'post',
        async transform(code, id) {
            if (id.startsWith('\0'))
                return null;
            try {
                moduleBindings.set(id, parseImportUsage(code));
            }
            catch {
                moduleBindings.set(id, new Map());
            }
            const inSveltePackage = isSvelteRuntimeModulePath(id);
            if (!inSveltePackage) {
                const requires = scanCjsRequireSpecifiers(code);
                if (requires.length > 0) {
                    const importerDir = await packageDirForFile(id, identityCache, importerDirCache);
                    const seen = new Set();
                    for (const specifier of requires) {
                        if (seen.has(specifier))
                            continue;
                        seen.add(specifier);
                        if (!isBareSpecifier(specifier) || isNodeBuiltinSpecifier(specifier))
                            continue;
                        analysis.cjsRequires.push({ specifier, importerId: id });
                        if (isSvelteRuntimeSpecifier(specifier)) {
                            analysis.usedSvelte.add(specifier);
                            if (importerDir !== undefined)
                                svelteImportingPackageDirs.add(importerDir);
                        }
                    }
                }
                if (hasDynamicCjsExportsPattern(code)) {
                    try {
                        const importerDir = await packageDirForFile(id, identityCache, importerDirCache);
                        if (importerDir !== undefined)
                            dynamicCjsPackageDirs.add(importerDir);
                    }
                    catch {
                        // Best-effort detection.
                    }
                }
            }
            return null;
        },
    };
    return [resolvePlugin, transformPlugin];
}
function makeExternalPlugin(args) {
    const { externalMap } = args;
    return {
        name: 'ikan-plugin-build-external',
        enforce: 'pre',
        resolveId(source, importer) {
            if (importer === undefined)
                return null;
            if (source.startsWith('\0'))
                return null;
            const mapped = externalMap.get(source);
            if (mapped !== undefined) {
                return { id: mapped, external: true };
            }
            return null;
        },
    };
}
function sanitizeFileBaseName(value, fallback) {
    const normalized = value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    const cleaned = normalized
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^[.-]+|[.-]+$/g, '');
    return cleaned === '' ? fallback : cleaned;
}
function sanitizedAssetFilePattern(assetInfo) {
    const original = (Array.isArray(assetInfo.names) && assetInfo.names.length > 0 ? assetInfo.names[0] : undefined) ??
        assetInfo.name ??
        'asset';
    const baseName = path.posix.basename(original);
    const ext = path.posix.extname(baseName);
    const rawStem = ext === '' ? baseName : baseName.slice(0, -ext.length);
    const stem = sanitizeFileBaseName(rawStem, 'asset');
    const rawExt = ext.startsWith('.') ? ext.slice(1) : ext;
    const safeExt = rawExt.normalize('NFKD').replace(/[^A-Za-z0-9]/g, '');
    return safeExt === '' ? `${stem}-[hash]` : `${stem}-[hash].${safeExt}`;
}
async function runBuild(config) {
    const { cwd, root, plugins, input, preserveEntrySignatures, minify, prefix } = config;
    const result = await viteBuild({
        configFile: false,
        root: root ?? cwd,
        base: './',
        mode: 'production',
        logLevel: 'silent',
        plugins,
        build: {
            write: false,
            minify,
            target: 'es2022',
            cssCodeSplit: false,
            cssMinify: minify,
            assetsInlineLimit: 0,
            sourcemap: false,
            emptyOutDir: false,
            rollupOptions: {
                input,
                preserveEntrySignatures,
                output: {
                    format: 'es',
                    entryFileNames: (chunkInfo) => `${prefix}${sanitizeFileBaseName(chunkInfo.name ?? 'index', 'index')}-[hash].js`,
                    chunkFileNames: (chunkInfo) => `${prefix}${sanitizeFileBaseName(chunkInfo.name ?? 'chunk', 'chunk')}-[hash].js`,
                    assetFileNames: (assetInfo) => `${prefix}${sanitizedAssetFilePattern(assetInfo)}`,
                },
            },
        },
    });
    const outputs = (Array.isArray(result) ? result : [result]);
    const items = [];
    for (const output of outputs) {
        if (output && Array.isArray(output.output)) {
            items.push(...output.output);
        }
    }
    return items;
}
async function buildEntryOutputs(args) {
    const { entry, buildOptions, plugins } = args;
    try {
        return await runBuild({
            cwd: buildOptions.cwd,
            plugins,
            input: { index: entry.entryPath },
            preserveEntrySignatures: 'exports-only',
            minify: buildOptions.minify,
            prefix: `assets/plugins/${entry.id}/`,
        });
    }
    catch (err) {
        const message = errorMessage(err);
        if (message.includes(`plugin "${entry.id}"`)) {
            throw new Error(message);
        }
        throw new Error(`plugin "${entry.id}": Vite build failed for entry ${JSON.stringify(entry.rawEntry)} (${entry.entryPath}): ${message}`);
    }
}
function assertSafeAssetKey(prefix, fileName, context) {
    if (!fileName.startsWith(prefix)) {
        throw new Error(`${context}: output file ${JSON.stringify(fileName)} is outside expected prefix ${JSON.stringify(prefix)}`);
    }
    const segments = fileName.split('/');
    for (const segment of segments) {
        if (segment === '' ||
            segment === '.' ||
            segment === '..' ||
            !SAFE_SEGMENT_RE.test(segment)) {
            throw new Error(`${context}: output file ${JSON.stringify(fileName)} has an invalid path segment ${JSON.stringify(segment)}`);
        }
    }
}
const MIME_BY_EXTENSION = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.cjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.json': 'application/json',
    '.map': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.xml': 'application/xml',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.eot': 'application/vnd.ms-fontobject',
    '.wasm': 'application/wasm',
};
function contentTypeFor(key) {
    const ext = path.posix.extname(key).toLowerCase();
    return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream';
}
function isTextContentType(contentType) {
    return (contentType.startsWith('text/') ||
        contentType.startsWith('application/json') ||
        contentType.startsWith('application/xml') ||
        contentType.startsWith('application/manifest+json') ||
        contentType === 'image/svg+xml');
}
function toUint8Array(source) {
    if (typeof source === 'string')
        return new TextEncoder().encode(source);
    return new Uint8Array(source);
}
function makeAssetRecord(key, source, context) {
    if (source === undefined) {
        throw new Error(`${context}: emitted asset ${JSON.stringify(key)} has no content`);
    }
    const contentType = contentTypeFor(key);
    const bytes = toUint8Array(source);
    if (isTextContentType(contentType)) {
        try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            return { key, body: text, contentType };
        }
        catch {
            return { key, body: bytes, contentType: 'application/octet-stream' };
        }
    }
    return { key, body: bytes, contentType };
}
function tokenizeForImports(code) {
    const tokens = [];
    const n = code.length;
    let i = 0;
    while (i < n) {
        const ch = code[i];
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
            i++;
            continue;
        }
        if (ch === '/' && code[i + 1] === '/') {
            i += 2;
            while (i < n && code[i] !== '\n' && code[i] !== '\r')
                i++;
            continue;
        }
        if (ch === '/' && code[i + 1] === '*') {
            i += 2;
            while (i < n && !(code[i] === '*' && code[i + 1] === '/'))
                i++;
            i += 2;
            continue;
        }
        if (ch === '"' || ch === "'") {
            const quote = ch;
            i++;
            let value = '';
            while (i < n) {
                const c = code[i];
                if (c === '\\') {
                    if (i + 1 < n) {
                        value += code[i + 1];
                        i += 2;
                    }
                    else {
                        i++;
                    }
                    continue;
                }
                if (c === quote) {
                    i++;
                    break;
                }
                value += c;
                i++;
            }
            tokens.push({ type: 'string', value });
            continue;
        }
        if (ch === '`') {
            i++;
            let value = '';
            let interpolated = false;
            while (i < n) {
                const c = code[i];
                if (c === '\\') {
                    if (i + 1 < n) {
                        value += code[i + 1];
                        i += 2;
                    }
                    else {
                        i++;
                    }
                    continue;
                }
                if (c === '$' && code[i + 1] === '{') {
                    interpolated = true;
                    value += '${';
                    i += 2;
                    continue;
                }
                if (c === '`') {
                    i++;
                    break;
                }
                value += c;
                i++;
            }
            tokens.push({ type: interpolated ? 'template' : 'string', value });
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            let j = i + 1;
            while (j < n && /[A-Za-z0-9_$]/.test(code[j]))
                j++;
            tokens.push({ type: 'ident', value: code.slice(i, j) });
            i = j;
            continue;
        }
        tokens.push({ type: 'punct', value: ch });
        i++;
    }
    return tokens;
}
function parseImportUsage(code) {
    const tokens = tokenizeForImports(code);
    const usages = new Map();
    const getUsage = (specifier) => {
        let usage = usages.get(specifier);
        if (usage === undefined) {
            usage = emptyBindingUsage();
            usages.set(specifier, usage);
        }
        return usage;
    };
    const isPunct = (token, value) => token !== undefined && token.type === 'punct' && token.value === value;
    const isIdent = (token, value) => token !== undefined &&
        token.type === 'ident' &&
        (value === undefined || token.value === value);
    const isNameToken = (token) => token !== undefined && (token.type === 'ident' || token.type === 'string');
    const addNamed = (usage, name) => {
        if (name === 'default')
            usage.defaultBinding = true;
        else
            usage.named.add(name);
    };
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.type !== 'ident')
            continue;
        const prev = tokens[i - 1];
        if (isPunct(prev, '.') &&
            (token.value === 'import' || token.value === 'export' || token.value === 'require')) {
            continue;
        }
        if (token.value === 'import') {
            const next = tokens[i + 1];
            if (next === undefined)
                continue;
            if (isPunct(next, '.'))
                continue; // import.meta
            if (isPunct(next, '(')) {
                const arg = tokens[i + 2];
                if (arg && arg.type === 'string') {
                    const usage = getUsage(arg.value);
                    usage.sideEffect = true;
                    usage.wildcard = true;
                }
                continue;
            }
            if (next.type === 'string') {
                const before = tokens[i - 1];
                if (before === undefined ||
                    (before.type === 'punct' &&
                        (before.value === ';' || before.value === '}' || before.value === '{'))) {
                    const usage = getUsage(next.value);
                    usage.sideEffect = true;
                }
                continue;
            }
            let defaultBinding = false;
            let wildcard = false;
            const named = [];
            let j = i + 1;
            if (isIdent(tokens[j], 'type')) {
                const follow = tokens[j + 1];
                if (follow !== undefined &&
                    !isPunct(follow, ',') &&
                    !isIdent(follow, 'from') &&
                    (isPunct(follow, '{') || isPunct(follow, '*') || isNameToken(follow))) {
                    // TypeScript type-only import (`import type { X }`, `import type X`,
                    // `import type * as ns`): no runtime binding requirement.
                    continue;
                }
            }
            while (j < tokens.length) {
                const current = tokens[j];
                if (isPunct(current, ';'))
                    break;
                if (isIdent(current, 'from')) {
                    const spec = tokens[j + 1];
                    if (spec && spec.type === 'string') {
                        const usage = getUsage(spec.value);
                        usage.sideEffect = true;
                        if (defaultBinding)
                            usage.defaultBinding = true;
                        if (wildcard)
                            usage.wildcard = true;
                        for (const name of named)
                            addNamed(usage, name);
                    }
                    break;
                }
                if (isPunct(current, '*')) {
                    wildcard = true;
                    j++;
                    if (isIdent(tokens[j], 'as'))
                        j += 2;
                    continue;
                }
                if (isPunct(current, '{')) {
                    j++;
                    while (j < tokens.length && !isPunct(tokens[j], '}')) {
                        const item = tokens[j];
                        if (isPunct(item, ',')) {
                            j++;
                            continue;
                        }
                        if (isIdent(item, 'type') && isNameToken(tokens[j + 1])) {
                            let k = j + 2;
                            if (isIdent(tokens[k], 'as') && isNameToken(tokens[k + 1]))
                                k += 2;
                            if (isPunct(tokens[k], ',') || isPunct(tokens[k], '}')) {
                                j = k;
                                if (isPunct(tokens[j], ','))
                                    j++;
                                continue;
                            }
                        }
                        if (isNameToken(item)) {
                            const imported = item.value;
                            j++;
                            if (isIdent(tokens[j], 'as')) {
                                j++;
                                if (isNameToken(tokens[j]))
                                    j++;
                            }
                            named.push(imported);
                            if (isPunct(tokens[j], ','))
                                j++;
                            continue;
                        }
                        j++;
                    }
                    if (isPunct(tokens[j], '}'))
                        j++;
                    continue;
                }
                if (isIdent(current)) {
                    if (!defaultBinding) {
                        defaultBinding = true;
                        j++;
                        if (isPunct(tokens[j], ','))
                            j++;
                        continue;
                    }
                    j++;
                    continue;
                }
                j++;
            }
            continue;
        }
        if (token.value === 'export') {
            const next = tokens[i + 1];
            if (next === undefined)
                continue;
            if (isPunct(next, '*')) {
                let j = i + 2;
                while (j < tokens.length) {
                    const current = tokens[j];
                    if (isPunct(current, ';'))
                        break;
                    if (isIdent(current, 'import') || isIdent(current, 'export'))
                        break;
                    if (isIdent(current, 'from')) {
                        const spec = tokens[j + 1];
                        if (spec && spec.type === 'string') {
                            const usage = getUsage(spec.value);
                            usage.sideEffect = true;
                            usage.wildcard = true;
                        }
                        break;
                    }
                    j++;
                }
                continue;
            }
            if (isPunct(next, '{')) {
                let j = i + 2;
                const names = [];
                while (j < tokens.length && !isPunct(tokens[j], '}')) {
                    const item = tokens[j];
                    if (isPunct(item, ',')) {
                        j++;
                        continue;
                    }
                    if (isIdent(item, 'type') && isNameToken(tokens[j + 1])) {
                        let k = j + 2;
                        if (isIdent(tokens[k], 'as') && isNameToken(tokens[k + 1]))
                            k += 2;
                        if (isPunct(tokens[k], ',') || isPunct(tokens[k], '}')) {
                            j = k;
                            if (isPunct(tokens[j], ','))
                                j++;
                            continue;
                        }
                    }
                    if (isNameToken(item)) {
                        const imported = item.value;
                        j++;
                        if (isIdent(tokens[j], 'as')) {
                            j++;
                            if (isNameToken(tokens[j]))
                                j++;
                        }
                        names.push(imported);
                        if (isPunct(tokens[j], ','))
                            j++;
                        continue;
                    }
                    j++;
                }
                if (!isPunct(tokens[j], '}'))
                    continue;
                j++;
                if (isIdent(tokens[j], 'from')) {
                    const spec = tokens[j + 1];
                    if (spec && spec.type === 'string') {
                        const usage = getUsage(spec.value);
                        usage.sideEffect = true;
                        for (const name of names)
                            addNamed(usage, name);
                    }
                }
                continue;
            }
            continue;
        }
        if (token.value === 'require' && isPunct(tokens[i + 1], '(')) {
            const arg = tokens[i + 2];
            if (arg && arg.type === 'string') {
                const usage = getUsage(arg.value);
                usage.sideEffect = true;
                usage.wildcard = true;
            }
        }
    }
    return usages;
}
function scanImportSpecifiers(code) {
    const tokens = tokenizeForImports(code);
    const specifiers = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.type !== 'ident')
            continue;
        if (token.value === 'import') {
            const next = tokens[i + 1];
            if (next === undefined)
                continue;
            if (next.type === 'punct' && next.value === '.')
                continue; // import.meta
            if (next.type === 'punct' && next.value === '(') {
                const arg = tokens[i + 2];
                if (arg && (arg.type === 'string' || arg.type === 'template')) {
                    specifiers.push({
                        specifier: arg.value,
                        templateDynamic: arg.type === 'template',
                    });
                }
                continue;
            }
            if (next.type === 'string') {
                const prev = tokens[i - 1];
                if (prev === undefined ||
                    (prev.type === 'punct' && (prev.value === ';' || prev.value === '}' || prev.value === '{'))) {
                    specifiers.push({ specifier: next.value, templateDynamic: false });
                }
                continue;
            }
            for (let j = i + 1; j < tokens.length && j < i + 256; j++) {
                const current = tokens[j];
                if (current.type === 'punct' && current.value === ';')
                    break;
                if (current.type === 'ident' && current.value === 'from') {
                    const arg = tokens[j + 1];
                    if (arg && arg.type === 'string') {
                        specifiers.push({ specifier: arg.value, templateDynamic: false });
                    }
                    break;
                }
            }
            continue;
        }
        if (token.value === 'export') {
            const next = tokens[i + 1];
            if (next === undefined)
                continue;
            if (next.type === 'ident' &&
                (next.value === 'const' ||
                    next.value === 'let' ||
                    next.value === 'var' ||
                    next.value === 'function' ||
                    next.value === 'class' ||
                    next.value === 'default' ||
                    next.value === 'async')) {
                continue;
            }
            for (let j = i + 1; j < tokens.length && j < i + 256; j++) {
                const current = tokens[j];
                if (current.type === 'punct' && current.value === ';')
                    break;
                if (current.type === 'ident' && (current.value === 'import' || current.value === 'export'))
                    break;
                if (current.type === 'ident' && current.value === 'from') {
                    const arg = tokens[j + 1];
                    if (arg && arg.type === 'string') {
                        specifiers.push({ specifier: arg.value, templateDynamic: false });
                    }
                    break;
                }
            }
        }
    }
    return specifiers;
}
function resolveRelativeSpecifier(fromFile, specifier, context) {
    const baseDir = path.posix.dirname(fromFile);
    const resolved = path.posix.normalize(path.posix.join(baseDir, specifier));
    if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) {
        throw new Error(`${context}: emitted file ${JSON.stringify(fromFile)} contains relative import ${JSON.stringify(specifier)} that escapes the asset root`);
    }
    return resolved;
}
function validateSpecifier(specifier, fromFile, validation, allowMetadataAlias) {
    if (specifier.startsWith('/') ||
        specifier.startsWith('\\') ||
        /^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) {
        throw new Error(`${validation.context}: emitted file ${JSON.stringify(fromFile)} contains absolute/protocol import ${JSON.stringify(specifier)}`);
    }
    if (isRelativeSpecifier(specifier)) {
        const resolved = resolveRelativeSpecifier(fromFile, specifier, validation.context);
        if (!validation.emittedKeys.has(resolved) && !validation.sharedKeys.has(resolved)) {
            throw new Error(`${validation.context}: emitted file ${JSON.stringify(fromFile)} imports ${JSON.stringify(specifier)}, which does not resolve to an emitted asset`);
        }
        return;
    }
    if (specifier.startsWith('\0'))
        return;
    if (allowMetadataAlias &&
        (validation.emittedKeys.has(specifier) || validation.sharedKeys.has(specifier))) {
        // Rollup metadata reports emitted file names for dynamic imports.
        return;
    }
    if (isBareSpecifier(specifier) && validation.allowedBare.has(specifier))
        return;
    if (isBareSpecifier(specifier)) {
        throw new Error(`${validation.context}: emitted file ${JSON.stringify(fromFile)} contains disallowed bare import ${JSON.stringify(specifier)}`);
    }
    throw new Error(`${validation.context}: emitted file ${JSON.stringify(fromFile)} contains unsupported import ${JSON.stringify(specifier)}`);
}
function validateChunkImports(chunk, validation) {
    const metadataSpecifiers = [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])];
    for (const specifier of metadataSpecifiers) {
        validateSpecifier(specifier, chunk.fileName, validation, true);
    }
    for (const scanned of scanImportSpecifiers(chunk.code)) {
        if (scanned.templateDynamic) {
            const prefix = scanned.specifier.split('${')[0] ?? '';
            if (prefix.startsWith('./') || prefix.startsWith('../')) {
                // Relative template-literal dynamic imports with interpolation are
                // allowed conservatively; the runtime value stays inside plugin assets.
                continue;
            }
        }
        validateSpecifier(scanned.specifier, chunk.fileName, validation, false);
    }
}
function sortKeys(record) {
    return Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
function renderGeneratedModule(assets, clients, packageName) {
    const lines = [];
    lines.push('// AUTO-GENERATED by @ikan/cms/build. Do not edit by hand.');
    if (!isValidPackageName(packageName)) {
        throw new Error(`buildPluginAssets: invalid package name ${JSON.stringify(packageName)}`);
    }
    lines.push(`import type { AssetManifest, PluginClientRef } from '${packageName}';`);
    lines.push('');
    lines.push('export const pluginAssets: AssetManifest = {');
    for (const key of sortKeys(assets)) {
        const entry = assets[key];
        lines.push(`  ${JSON.stringify(key)}: {`);
        if (typeof entry.body === 'string') {
            lines.push(`    body: ${JSON.stringify(entry.body)},`);
        }
        else {
            const base64 = Buffer.from(entry.body).toString('base64');
            lines.push(`    body: Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0)),`);
        }
        lines.push(`    contentType: ${JSON.stringify(entry.contentType)},`);
        lines.push('  },');
    }
    lines.push('};');
    lines.push('');
    lines.push('export const pluginClients: Record<string, PluginClientRef> = {');
    for (const id of sortKeys(clients)) {
        const client = clients[id];
        const props = [`entry: ${JSON.stringify(client.entry)}`];
        if (client.css !== undefined)
            props.push(`css: ${JSON.stringify(client.css)}`);
        lines.push(`  ${JSON.stringify(id)}: { ${props.join(', ')} },`);
    }
    lines.push('};');
    lines.push('');
    return lines.join('\n');
}
async function writeFileAtomic(outFile, contents) {
    const dir = path.dirname(outFile);
    await mkdir(dir, { recursive: true });
    const tmpFile = path.join(dir, `.${path.basename(outFile)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
        await writeFile(tmpFile, contents, 'utf8');
        await rename(tmpFile, outFile);
    }
    catch (err) {
        try {
            await rm(tmpFile, { force: true });
        }
        catch {
            // Ignore cleanup failures.
        }
        throw new Error(`buildPluginAssets: failed to write generated module ${outFile}: ${errorMessage(err)}`);
    }
}
function sanitizeSpecifierForFile(specifier) {
    return specifier
        .replace(/^@/, '')
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '');
}
function sanitizeVersionForFile(version) {
    const cleaned = version.replace(/[^A-Za-z0-9._-]+/g, '_');
    return cleaned === '' ? 'unknown' : cleaned;
}
function relativeSharedImport(group, assetKey) {
    const fromDir = `assets/shared/${group}`;
    let rel = path.posix.relative(fromDir, assetKey);
    if (!rel.startsWith('.'))
        rel = `./${rel}`;
    return rel;
}
function findEntryChunk(items) {
    const chunks = items.filter((item) => item.type === 'chunk' && item.isEntry);
    return chunks.length === 1 ? chunks[0] : undefined;
}
function chunkHasRequiredExports(chunk, requiredDefault, requiredNamed) {
    const exports = new Set(chunk.exports ?? []);
    if (requiredDefault && !exports.has('default'))
        return false;
    for (const name of requiredNamed) {
        if (!exports.has(name))
            return false;
    }
    return true;
}
function makeWildcardFacade(specifier, includeDefault, explicitNames) {
    let code = `import ${JSON.stringify(specifier)};\n`;
    code += `export * from ${JSON.stringify(specifier)};\n`;
    if (includeDefault) {
        code += `export { default } from ${JSON.stringify(specifier)};\n`;
    }
    if (explicitNames.length > 0) {
        code += `export { ${explicitNames.join(', ')} } from ${JSON.stringify(specifier)};\n`;
    }
    return code;
}
function sharedCapturedExplicitNames(plan) {
    return [...plan.capturedExports]
        .filter((name) => name !== 'default' && name !== '*' && IDENTIFIER_RE.test(name))
        .sort();
}
function makeSharedFacadeSpec(plan, index, inputKey = `shared_${index}`, facadeId = path.join(path.dirname(plan.contextEntry), `__ikan_shared_facade_${index}.js`), baseName = `${sanitizeSpecifierForFile(plan.specifier)}-${sanitizeVersionForFile(plan.version)}`) {
    const usage = plan.usage;
    const namedValid = [...usage.named].every((name) => IDENTIFIER_RE.test(name));
    if (!plan.identity.isCjs && !usage.wildcard && namedValid) {
        const requiredNamed = [...usage.named].sort();
        const lines = [`import ${JSON.stringify(plan.specifier)};`];
        if (requiredNamed.length > 0) {
            lines.push(`export { ${requiredNamed.join(', ')} } from ${JSON.stringify(plan.specifier)};`);
        }
        if (usage.defaultBinding) {
            lines.push(`export { default } from ${JSON.stringify(plan.specifier)};`);
        }
        return {
            plan,
            inputKey,
            facadeId,
            baseName,
            code: `${lines.join('\n')}\n`,
            mode: 'narrow',
            requiredDefault: usage.defaultBinding,
            requiredNamed,
            includeDefault: false,
            canDropDefault: false,
        };
    }
    return makeSharedWildcardFacadeSpec(plan, index, inputKey, facadeId, baseName);
}
function makeSharedWildcardFacadeSpec(plan, _index, inputKey, facadeId, baseName, forceIncludeDefault) {
    const capturedExplicit = sharedCapturedExplicitNames(plan);
    const hasCapturedDefault = plan.capturedExports.has('default');
    const includeDefault = forceIncludeDefault ?? (plan.identity.isCjs || hasCapturedDefault || plan.capturedExports.size === 0);
    const explicitNames = plan.identity.isCjs ? capturedExplicit : [];
    const canDropDefault = includeDefault && !plan.identity.isCjs && !hasCapturedDefault && forceIncludeDefault === undefined;
    return {
        plan,
        inputKey,
        facadeId,
        baseName,
        code: makeWildcardFacade(plan.specifier, includeDefault, explicitNames),
        mode: 'wildcard',
        requiredDefault: plan.usage.defaultBinding,
        requiredNamed: [...plan.usage.named].sort(),
        includeDefault,
        canDropDefault,
    };
}
async function runSharedFacadeBuild(args) {
    const { specs, buildOptions, identityCache, svelteExternalization } = args;
    const prefix = `assets/shared/${AUTO_SHARED_GROUP}/`;
    const specByFacadeId = new Map(specs.map((spec) => [spec.facadeId, spec]));
    const specByInputKey = new Map(specs.map((spec) => [spec.inputKey, spec]));
    const facadePlugin = {
        name: 'ikan-shared-facades',
        enforce: 'pre',
        async resolveId(source, importer) {
            if (specByFacadeId.has(source))
                return source;
            if (importer === undefined)
                return null;
            const facadeSpec = specByFacadeId.get(importer);
            if (svelteExternalization !== null &&
                svelteExternalization.specifiers.has(source) &&
                !(facadeSpec !== undefined && facadeSpec.plan.specifier === source) &&
                !importer.startsWith('\0')) {
                try {
                    const importerIdentity = await resolvePackageIdentityForResolvedId(importer.split('?')[0], undefined, identityCache);
                    if (importerIdentity !== undefined &&
                        svelteExternalization.packageDirs.has(importerIdentity.dir)) {
                        return { id: source, external: true };
                    }
                }
                catch {
                    // Fall through to normal resolution/bundling.
                }
            }
            if (facadeSpec !== undefined) {
                try {
                    const resolved = await this.resolve(source, facadeSpec.plan.resolutionContext, {
                        skipSelf: true,
                    });
                    if (resolved !== null)
                        return resolved;
                }
                catch {
                    return null;
                }
                return null;
            }
            return null;
        },
        load(id) {
            const spec = specByFacadeId.get(id);
            return spec === undefined ? null : spec.code;
        },
    };
    const result = await viteBuild({
        configFile: false,
        root: buildOptions.cwd,
        base: './',
        mode: 'production',
        logLevel: 'silent',
        plugins: [facadePlugin, ...buildOptions.userPlugins],
        build: {
            write: false,
            minify: buildOptions.minify,
            target: 'es2022',
            cssCodeSplit: true,
            cssMinify: buildOptions.minify,
            assetsInlineLimit: 0,
            sourcemap: false,
            emptyOutDir: false,
            rollupOptions: {
                input: Object.fromEntries(specs.map((spec) => [spec.inputKey, spec.facadeId])),
                preserveEntrySignatures: 'strict',
                output: {
                    format: 'es',
                    entryFileNames: (chunkInfo) => {
                        const spec = (chunkInfo.facadeModuleId !== undefined && chunkInfo.facadeModuleId !== null
                            ? specByFacadeId.get(chunkInfo.facadeModuleId)
                            : undefined) ??
                            (chunkInfo.name !== undefined ? specByInputKey.get(chunkInfo.name) : undefined);
                        const base = spec?.baseName ?? sanitizeFileBaseName(chunkInfo.name ?? 'entry', 'entry');
                        return `${prefix}${base}-[hash].js`;
                    },
                    chunkFileNames: (chunkInfo) => `${prefix}shared-${sanitizeFileBaseName(chunkInfo.name ?? 'chunk', 'chunk')}-[hash].js`,
                    assetFileNames: (assetInfo) => {
                        const name = (Array.isArray(assetInfo.names) && assetInfo.names.length > 0
                            ? assetInfo.names[0]
                            : undefined) ??
                            assetInfo.name ??
                            'asset';
                        const cssSpec = specs.find((spec) => name.startsWith(`${spec.inputKey}.css`));
                        if (cssSpec !== undefined) {
                            return `${prefix}${cssSpec.baseName}-[hash].css`;
                        }
                        return `${prefix}${sanitizedAssetFilePattern(assetInfo)}`;
                    },
                },
            },
        },
    });
    const outputs = (Array.isArray(result) ? result : [result]);
    const items = [];
    for (const output of outputs) {
        if (output && Array.isArray(output.output))
            items.push(...output.output);
    }
    return items;
}
function processSharedFacadeItems(args) {
    const { items, specs, allowedBare } = args;
    const prefix = `assets/shared/${AUTO_SHARED_GROUP}/`;
    const context = 'buildPluginAssets: shared facades';
    const keys = new Set();
    for (const item of items) {
        assertSafeAssetKey(prefix, item.fileName, context);
        keys.add(item.fileName);
    }
    const validation = {
        context,
        emittedKeys: keys,
        sharedKeys: new Set(),
        allowedBare: allowedBare ?? new Set(),
    };
    for (const item of items) {
        if (item.type === 'chunk')
            validateChunkImports(item, validation);
    }
    const entryKeyBySpecifier = new Map();
    const missingBySpecifier = new Map();
    const itemByKey = new Map();
    for (const item of items)
        itemByKey.set(item.fileName, item);
    const chunkByKey = new Map();
    for (const item of items) {
        if (item.type === 'chunk')
            chunkByKey.set(item.fileName, item);
    }
    const resolveChunkTarget = (fromKey, specifier) => {
        if (specifier.startsWith('.')) {
            return path.posix.normalize(path.posix.join(path.posix.dirname(fromKey), specifier));
        }
        return itemByKey.has(specifier) ? specifier : undefined;
    };
    const cssKeysBySpecifier = new Map();
    const reachableCssKeys = new Set();
    for (const spec of specs) {
        const chunk = items.find((item) => item.type === 'chunk' &&
            item.isEntry &&
            ((item.facadeModuleId !== undefined &&
                item.facadeModuleId !== null &&
                item.facadeModuleId === spec.facadeId) ||
                item.name === spec.inputKey));
        if (chunk === undefined) {
            throw new Error(`${context}: missing entry output for shared specifier ${JSON.stringify(spec.plan.specifier)}`);
        }
        entryKeyBySpecifier.set(spec.plan.specifier, chunk.fileName);
        const exports = new Set(chunk.exports ?? []);
        const missing = [];
        if (spec.requiredDefault && !exports.has('default'))
            missing.push('default');
        for (const name of spec.requiredNamed) {
            if (!exports.has(name))
                missing.push(name);
        }
        if (missing.length > 0)
            missingBySpecifier.set(spec.plan.specifier, missing);
        // Walk static + dynamic import graph and Vite importedCss/importedAssets
        // metadata to associate ALL reachable shared CSS with this facade.
        const specCss = new Set();
        const visitedChunks = new Set();
        const queue = [chunk.fileName];
        while (queue.length > 0) {
            const key = queue.shift();
            if (visitedChunks.has(key))
                continue;
            visitedChunks.add(key);
            const current = chunkByKey.get(key);
            if (current === undefined)
                continue;
            for (const cssKey of current.viteMetadata?.importedCss ?? []) {
                if (itemByKey.has(cssKey) && cssKey.endsWith('.css')) {
                    specCss.add(cssKey);
                    reachableCssKeys.add(cssKey);
                }
            }
            for (const assetKey of current.viteMetadata?.importedAssets ?? []) {
                if (itemByKey.has(assetKey) && assetKey.endsWith('.css')) {
                    specCss.add(assetKey);
                    reachableCssKeys.add(assetKey);
                }
            }
            for (const importSpecifier of [...(current.imports ?? []), ...(current.dynamicImports ?? [])]) {
                const target = resolveChunkTarget(key, importSpecifier);
                if (target !== undefined && chunkByKey.has(target) && !visitedChunks.has(target)) {
                    queue.push(target);
                }
            }
        }
        if (specCss.size > 0) {
            cssKeysBySpecifier.set(spec.plan.specifier, [...specCss].sort());
        }
    }
    const records = [];
    for (const item of items) {
        if (item.type === 'chunk') {
            records.push({
                key: item.fileName,
                body: item.code,
                contentType: contentTypeFor(item.fileName),
            });
        }
        else {
            if (item.fileName.endsWith('.css')) {
                if (!reachableCssKeys.has(item.fileName)) {
                    continue;
                }
                const text = typeof item.source === 'string' ? item.source : undefined;
                if (text !== undefined && text.trim() === '') {
                    throw new Error(`${context}: CSS output ${JSON.stringify(item.fileName)} has no content`);
                }
            }
            records.push(makeAssetRecord(item.fileName, item.source, context));
        }
    }
    const outputKeys = new Set(records.map((record) => record.key));
    return { records, keys: outputKeys, entryKeyBySpecifier, cssKeysBySpecifier, missingBySpecifier };
}
async function buildSharedFacades(args) {
    const { plans, buildOptions, identityCache, svelteExternalization } = args;
    const sortedPlans = [...plans].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    let specs = sortedPlans.map((plan, index) => makeSharedFacadeSpec(plan, index));
    for (let attempt = 0; attempt < 6; attempt++) {
        const unsafeCjsWildcard = specs.filter((spec) => spec.plan.identity.isCjs &&
            spec.plan.usage.wildcard &&
            spec.plan.capturedExports.size === 0);
        if (unsafeCjsWildcard.length > 0) {
            const names = unsafeCjsWildcard.map((spec) => spec.plan.specifier).sort();
            throw new SharedFacadeFallbackError(names, `buildPluginAssets: CJS package(s) ${names.map((name) => JSON.stringify(name)).join(', ')} have no statically detectable exports for namespace/dynamic imports`);
        }
        let items;
        try {
            items = await runSharedFacadeBuild({
                specs,
                buildOptions,
                identityCache,
                svelteExternalization,
            });
        }
        catch (err) {
            const message = errorMessage(err);
            const droppable = specs.filter((spec) => spec.mode === 'wildcard' && spec.canDropDefault && spec.includeDefault);
            if (/default/i.test(message) && droppable.length > 0) {
                specs = specs.map((spec) => {
                    if (!droppable.includes(spec))
                        return spec;
                    return makeSharedWildcardFacadeSpec(spec.plan, Number(spec.inputKey.slice('shared_'.length)), spec.inputKey, spec.facadeId, spec.baseName, false);
                });
                continue;
            }
            if (specs.some((spec) => spec.mode === 'narrow')) {
                specs = specs.map((spec) => spec.mode === 'narrow'
                    ? makeSharedWildcardFacadeSpec(spec.plan, Number(spec.inputKey.slice('shared_'.length)), spec.inputKey, spec.facadeId, spec.baseName)
                    : spec);
                continue;
            }
            throw new Error(`buildPluginAssets: shared facade build failed: ${message}`);
        }
        const processed = processSharedFacadeItems({
            items,
            specs,
            allowedBare: svelteExternalization?.specifiers ?? null,
        });
        if (processed.missingBySpecifier.size > 0) {
            let changed = false;
            specs = specs.map((spec) => {
                const missing = processed.missingBySpecifier.get(spec.plan.specifier);
                if (missing === undefined)
                    return spec;
                if (spec.mode === 'narrow') {
                    changed = true;
                    return makeSharedWildcardFacadeSpec(spec.plan, Number(spec.inputKey.slice('shared_'.length)), spec.inputKey, spec.facadeId, spec.baseName);
                }
                if (spec.mode === 'wildcard' &&
                    !spec.includeDefault &&
                    missing.includes('default')) {
                    changed = true;
                    return makeSharedWildcardFacadeSpec(spec.plan, Number(spec.inputKey.slice('shared_'.length)), spec.inputKey, spec.facadeId, spec.baseName, true);
                }
                return spec;
            });
            if (changed)
                continue;
            const missingSpecifiers = [...processed.missingBySpecifier.keys()].sort();
            const [specifier, missing] = [...processed.missingBySpecifier.entries()][0];
            throw new SharedFacadeFallbackError(missingSpecifiers, `buildPluginAssets: shared facade for ${JSON.stringify(specifier)} is missing required export(s): ${missing.map((name) => JSON.stringify(name)).join(', ')}`);
        }
        return {
            records: processed.records,
            keys: processed.keys,
            entryKeyBySpecifier: processed.entryKeyBySpecifier,
            cssKeysBySpecifier: processed.cssKeysBySpecifier,
        };
    }
    throw new Error('buildPluginAssets: shared facade build did not converge');
}
function relativeImportFromPlugin(pluginId, assetKey) {
    const fromDir = `assets/plugins/${pluginId}`;
    let rel = path.posix.relative(fromDir, assetKey);
    if (!rel.startsWith('.'))
        rel = `./${rel}`;
    return rel;
}
function collectPluginOutputs(args) {
    const { entry, items, sharedKeys, allowedBare } = args;
    const prefix = `assets/plugins/${entry.id}/`;
    const context = `plugin "${entry.id}" (${entry.entryPath})`;
    const keys = new Set();
    for (const item of items) {
        assertSafeAssetKey(prefix, item.fileName, context);
        keys.add(item.fileName);
    }
    const entryChunks = items.filter((item) => item.type === 'chunk' && item.isEntry);
    if (entryChunks.length === 0) {
        throw new Error(`${context}: missing JS output`);
    }
    if (entryChunks.length > 1) {
        throw new Error(`${context}: expected one JS entry output, found ${entryChunks.length}`);
    }
    const entryChunk = entryChunks[0];
    if (entryChunk.code.trim() === '') {
        throw new Error(`${context}: JS output ${JSON.stringify(entryChunk.fileName)} has no content`);
    }
    const cssItems = items.filter((item) => item.type === 'asset' && item.fileName.endsWith('.css'));
    if (cssItems.length > 1) {
        const names = cssItems.map((item) => item.fileName).join(', ');
        throw new Error(`${context}: multiple CSS outputs are not allowed: ${names}`);
    }
    const cssItem = cssItems[0];
    if (cssItem !== undefined) {
        const source = cssItem.source;
        const empty = source === undefined ||
            (typeof source === 'string' ? source.trim() === '' : source.byteLength === 0);
        if (empty) {
            throw new Error(`${context}: CSS output ${JSON.stringify(cssItem.fileName)} has no content`);
        }
    }
    const validation = {
        context,
        emittedKeys: keys,
        sharedKeys,
        allowedBare,
    };
    for (const item of items) {
        if (item.type === 'chunk')
            validateChunkImports(item, validation);
    }
    const records = [];
    for (const item of items) {
        if (item.type === 'chunk') {
            records.push({ key: item.fileName, body: item.code, contentType: contentTypeFor(item.fileName) });
        }
        else {
            records.push(makeAssetRecord(item.fileName, item.source, context));
        }
    }
    return {
        records,
        entryKey: entryChunk.fileName,
        cssKey: cssItem?.fileName,
    };
}
function assertSafeClientRefKey(id, field, key) {
    const segments = key.split('/');
    for (const segment of segments) {
        if (segment === '' || segment === '.' || segment === '..' || !SAFE_SEGMENT_RE.test(segment)) {
            throw new Error(`plugin "${id}": ${field} key ${JSON.stringify(key)} contains characters unsupported by the plugin asset validator`);
        }
    }
}
function relativeCssImport(fromPluginId, sharedCssKey) {
    let rel = path.posix.relative(`assets/plugins/${fromPluginId}`, sharedCssKey);
    if (!rel.startsWith('.'))
        rel = `./${rel}`;
    return rel;
}
function packageGraphUsesSvelte(startDir, edges, svelteImportingDirs) {
    const stack = [startDir];
    const visited = new Set();
    while (stack.length > 0) {
        const dir = stack.pop();
        if (visited.has(dir))
            continue;
        visited.add(dir);
        if (svelteImportingDirs.has(dir))
            return true;
        for (const target of edges.get(dir) ?? []) {
            if (!visited.has(target))
                stack.push(target);
        }
    }
    return false;
}
function resolveRelativeAssetReference(fromKey, rawSpecifier) {
    const specifier = rawSpecifier.trim().split(/[?#]/)[0] ?? '';
    if (specifier === '' || !specifier.startsWith('.'))
        return undefined;
    return path.posix.normalize(path.posix.join(path.posix.dirname(fromKey), specifier));
}
function pruneUnreferencedSharedAssets(assets, clients) {
    const sharedPrefix = `assets/shared/${AUTO_SHARED_GROUP}/`;
    const keys = Object.keys(assets);
    if (!keys.some((key) => key.startsWith(sharedPrefix)))
        return assets;
    const basenameToKeys = new Map();
    for (const key of keys) {
        const basename = path.posix.basename(key);
        const list = basenameToKeys.get(basename) ?? [];
        list.push(key);
        basenameToKeys.set(basename, list);
    }
    const queue = [];
    for (const client of Object.values(clients)) {
        queue.push(client.entry);
        if (client.css !== undefined)
            queue.push(client.css);
    }
    const visited = new Set();
    const enqueueBasenameMatches = (body) => {
        for (const [basename, matchedKeys] of basenameToKeys) {
            if (!body.includes(basename))
                continue;
            for (const key of matchedKeys) {
                if (!visited.has(key))
                    queue.push(key);
            }
        }
    };
    while (queue.length > 0) {
        const key = queue.shift();
        if (visited.has(key))
            continue;
        const asset = assets[key];
        if (asset === undefined)
            continue;
        visited.add(key);
        if (typeof asset.body !== 'string')
            continue;
        const body = asset.body;
        if (key.endsWith('.js') || key.endsWith('.mjs')) {
            for (const scanned of scanImportSpecifiers(body)) {
                if (scanned.templateDynamic)
                    continue;
                const target = resolveRelativeAssetReference(key, scanned.specifier);
                if (target !== undefined && assets[target] !== undefined && !visited.has(target)) {
                    queue.push(target);
                }
            }
            enqueueBasenameMatches(body);
        }
        else if (key.endsWith('.css')) {
            const importRe = /@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?/g;
            const urlRe = /url\(\s*(?:["']([^"']+)["']|([^"')"\s]+))\s*\)/g;
            let match;
            while ((match = importRe.exec(body)) !== null) {
                const target = resolveRelativeAssetReference(key, match[1] ?? '');
                if (target !== undefined && assets[target] !== undefined && !visited.has(target)) {
                    queue.push(target);
                }
            }
            while ((match = urlRe.exec(body)) !== null) {
                const target = resolveRelativeAssetReference(key, match[1] ?? match[2] ?? '');
                if (target !== undefined && assets[target] !== undefined && !visited.has(target)) {
                    queue.push(target);
                }
            }
        }
    }
    const pruned = {};
    for (const key of keys) {
        if (key.startsWith(sharedPrefix) && !visited.has(key))
            continue;
        pruned[key] = assets[key];
    }
    return pruned;
}
function cssWrapperHash(content) {
    return createHash('sha256').update(content).digest('hex').slice(0, 8);
}
export async function buildPluginAssets(opts) {
    validateOptions(opts);
    const panelRuntimeOverride = opts.panelRuntime !== undefined ? validatePanelRuntime(opts.panelRuntime) : undefined;
    const cwd = process.cwd();
    const buildOptions = {
        minify: opts.minify ?? true,
        userPlugins: (opts.vitePlugins ?? []),
        cwd,
    };
    const entryInputs = [];
    for (const id of Object.keys(opts.entries).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        if (!PLUGIN_ID_RE.test(id)) {
            throw new Error(`buildPluginAssets: plugin id ${JSON.stringify(id)} must match ^[a-z][a-z0-9-]{0,31}$`);
        }
        const rawEntry = opts.entries[id];
        if (typeof rawEntry !== 'string' || rawEntry.trim() === '') {
            throw new Error(`plugin "${id}": client entry path must be a non-empty string`);
        }
        const entryPath = path.resolve(cwd, rawEntry);
        let info;
        try {
            info = await stat(entryPath);
        }
        catch {
            throw new Error(`plugin "${id}": client entry file not found: ${JSON.stringify(rawEntry)} (${entryPath})`);
        }
        if (!info.isFile()) {
            throw new Error(`plugin "${id}": client entry path is not a file: ${JSON.stringify(rawEntry)} (${entryPath})`);
        }
        entryInputs.push({ id, rawEntry, entryPath });
    }
    const identityCache = new Map();
    const capturedModuleExports = new Map();
    const trackedPackageModuleIds = new Set();
    const dynamicCjsPackageDirs = new Set();
    const hostPackageDirs = new Set();
    for (const entry of entryInputs) {
        const dir = await findNearestPackageDir(entry.entryPath);
        if (dir !== undefined)
            hostPackageDirs.add(dir);
    }
    const cwdPackageDir = await findNearestPackageDir(path.join(cwd, 'package.json'));
    if (cwdPackageDir !== undefined)
        hostPackageDirs.add(cwdPackageDir);
    const svelteImportingPackageDirs = new Set();
    const packageImportEdges = new Map();
    const importerDirCache = new Map();
    const sharedBuildBySpecifier = new Map();
    const sharedCssKeysBySpecifier = new Map();
    const sharedAssets = new Map();
    const sharedKeys = new Set();
    const warningKeys = new Set();
    const warnOnce = (key, message) => {
        if (warningKeys.has(key))
            return;
        warningKeys.add(key);
        console.warn(message);
    };
    // Pass 1: build each entry normally while recording transitive bare package
    // imports, resolved package identities, exported bindings, and static CJS
    // export limitations.
    const states = [];
    for (const entry of entryInputs) {
        const analysis = {
            usedSvelte: new Set(),
            packages: new Map(),
            cjsRequires: [],
        };
        const moduleBindings = new Map();
        const analysisPlugins = makeAnalysisPlugins(analysis, moduleBindings, identityCache, capturedModuleExports, trackedPackageModuleIds, dynamicCjsPackageDirs, hostPackageDirs, svelteImportingPackageDirs, packageImportEdges, importerDirCache);
        const outputs = await buildEntryOutputs({
            entry,
            buildOptions,
            plugins: [...analysisPlugins, ...buildOptions.userPlugins],
        });
        states.push({
            input: entry,
            analysis,
            outputs,
            panelSvelteShare: false,
        });
    }
    // Automatic panel Svelte runtime reuse: only when every Svelte package
    // identity reachable from that entry matches panelRuntime.svelte.version
    // and every used Svelte runtime specifier is mapped.
    const anySvelteImports = states.some((state) => state.analysis.usedSvelte.size > 0);
    const svelteEntryIds = states
        .filter((state) => state.analysis.usedSvelte.size > 0)
        .map((state) => state.input.id);
    let panelRuntime = panelRuntimeOverride;
    if (anySvelteImports && panelRuntime === undefined) {
        panelRuntime = await tryLoadPanelRuntime();
        if (panelRuntime === undefined) {
            warnOnce('panel-runtime-unavailable', `buildPluginAssets: panelRuntime metadata is unavailable; bundling Svelte runtime for plugins ${svelteEntryIds.map((id) => JSON.stringify(id)).join(', ')} instead of reusing the panel import map`);
        }
    }
    if (anySvelteImports && panelRuntime !== undefined) {
        for (const state of states) {
            if (state.analysis.usedSvelte.size === 0)
                continue;
            const { input, analysis } = state;
            const missingIdentities = [];
            const mismatchedIdentities = new Map();
            for (const specifier of [...analysis.usedSvelte].sort()) {
                const record = analysis.packages.get(specifier);
                if (record === undefined || record.identities.size === 0) {
                    missingIdentities.push(specifier);
                    continue;
                }
                for (const identity of record.identities.values()) {
                    if (identity.name !== 'svelte' ||
                        identity.version !== panelRuntime.svelte.version) {
                        mismatchedIdentities.set(identity.key, `${identity.name}@${identity.version} (${identity.dir})`);
                    }
                }
            }
            const unmapped = [...analysis.usedSvelte]
                .filter((specifier) => !Object.prototype.hasOwnProperty.call(panelRuntime.svelte.specifiers, specifier))
                .sort();
            let eligible = true;
            const cjsSvelteRequires = [
                ...new Set(analysis.cjsRequires
                    .map((record) => record.specifier)
                    .filter((specifier) => isSvelteRuntimeSpecifier(specifier))),
            ].sort();
            if (cjsSvelteRequires.length > 0) {
                eligible = false;
                warnOnce(`svelte-cjs-require-${input.id}`, `buildPluginAssets: plugin "${input.id}" (${input.entryPath}): CJS require() of Svelte runtime specifier(s) ${cjsSvelteRequires.map((specifier) => JSON.stringify(specifier)).join(', ')} cannot be externalized to the panel import map; bundling Svelte runtime instead`);
            }
            if (missingIdentities.length > 0) {
                eligible = false;
                warnOnce(`svelte-identity-${input.id}`, `buildPluginAssets: plugin "${input.id}" (${input.entryPath}): unable to resolve Svelte package identity for ${missingIdentities.map((specifier) => JSON.stringify(specifier)).join(', ')}; bundling Svelte runtime instead of reusing the panel import map`);
            }
            if (mismatchedIdentities.size > 0) {
                eligible = false;
                warnOnce(`svelte-mismatch-${input.id}`, `buildPluginAssets: plugin "${input.id}" (${input.entryPath}): resolved Svelte package(s) ${[...mismatchedIdentities.values()].sort().join(', ')} do not match panelRuntime.svelte.version ${JSON.stringify(panelRuntime.svelte.version)}; bundling Svelte runtime instead of reusing the panel import map`);
            }
            if (unmapped.length > 0) {
                eligible = false;
                warnOnce(`svelte-unmapped-${input.id}`, `buildPluginAssets: plugin "${input.id}" (${input.entryPath}): Svelte runtime specifier(s) ${unmapped.map((specifier) => JSON.stringify(specifier)).join(', ')} are not mapped by panelRuntime.svelte.specifiers; bundling Svelte runtime instead of reusing the panel import map`);
            }
            state.panelSvelteShare = eligible;
        }
    }
    // Auto-detect shared package specifiers. Group by resolved package identity
    // so subpath facades of one package share internal modules; promote a package
    // identity only when >=2 distinct entries use it, and only promote specifiers
    // whose every using entry resolves to the same identity.
    const usersBySpecifier = new Map();
    for (const state of states) {
        for (const specifier of state.analysis.packages.keys()) {
            if (state.panelSvelteShare && isSvelteRuntimeSpecifier(specifier))
                continue;
            let users = usersBySpecifier.get(specifier);
            if (users === undefined) {
                users = [];
                usersBySpecifier.set(specifier, users);
            }
            users.push(state);
        }
    }
    const eligibleSpecifiers = new Map();
    const dynamicCjsSkipped = new Map();
    const sortedSpecifiers = [...usersBySpecifier.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    for (const specifier of sortedSpecifiers) {
        const users = [...usersBySpecifier.get(specifier)].sort((a, b) => a.input.id < b.input.id ? -1 : a.input.id > b.input.id ? 1 : 0);
        let identity;
        let eligible = true;
        const usage = emptyBindingUsage();
        for (const state of users) {
            const record = state.analysis.packages.get(specifier);
            if (record === undefined || record.identities.size !== 1) {
                eligible = false;
                break;
            }
            const recordIdentity = [...record.identities.values()][0];
            if (identity === undefined) {
                identity = recordIdentity;
            }
            else if (recordIdentity.key !== identity.key) {
                eligible = false;
                break;
            }
            mergeBindingUsage(usage, record.usage);
        }
        if (!eligible || identity === undefined)
            continue;
        if (dynamicCjsPackageDirs.has(identity.dir)) {
            let skipped = dynamicCjsSkipped.get(identity.key);
            if (skipped === undefined) {
                skipped = {
                    identity,
                    specifiers: new Set(),
                    entries: new Map(),
                };
                dynamicCjsSkipped.set(identity.key, skipped);
            }
            skipped.specifiers.add(specifier);
            for (const state of users)
                skipped.entries.set(state.input.id, state);
            continue;
        }
        const capturedExports = new Set();
        let resolutionContext = users[0].input.entryPath;
        let foundResolutionContext = false;
        for (const state of users) {
            const record = state.analysis.packages.get(specifier);
            if (record === undefined)
                continue;
            if (!foundResolutionContext) {
                const context = record.resolutionContexts.get(identity.key);
                if (context !== undefined) {
                    resolutionContext = context;
                    foundResolutionContext = true;
                }
            }
            for (const moduleId of record.moduleIds) {
                const exports = capturedModuleExports.get(moduleId);
                if (exports !== undefined) {
                    for (const name of exports)
                        capturedExports.add(name);
                }
            }
        }
        eligibleSpecifiers.set(specifier, {
            specifier,
            identity,
            users,
            usage,
            capturedExports,
            resolutionContext,
        });
    }
    for (const skipped of [...dynamicCjsSkipped.values()].sort((a, b) => a.identity.key < b.identity.key ? -1 : a.identity.key > b.identity.key ? 1 : 0)) {
        if (skipped.entries.size < 2)
            continue;
        const specifiers = [...skipped.specifiers].sort();
        const pluginIds = [...skipped.entries.keys()].sort();
        warnOnce(`cjs-dynamic-${skipped.identity.key}`, `buildPluginAssets: package ${JSON.stringify(skipped.identity.name)} (${skipped.identity.dir}) uses non-static CJS getter exports for ${specifiers.map((specifier) => JSON.stringify(specifier)).join(', ')}; not auto-sharing for plugin(s) ${pluginIds.map((id) => JSON.stringify(id)).join(', ')}; bundling privately`);
    }
    const identityGroups = new Map();
    for (const candidate of eligibleSpecifiers.values()) {
        let group = identityGroups.get(candidate.identity.key);
        if (group === undefined) {
            group = { identity: candidate.identity, entries: new Set(), candidates: [] };
            identityGroups.set(candidate.identity.key, group);
        }
        group.candidates.push(candidate);
        for (const state of candidate.users)
            group.entries.add(state);
    }
    let plannedPlans = [];
    const sortedGroups = [...identityGroups.values()].sort((a, b) => a.identity.key < b.identity.key ? -1 : a.identity.key > b.identity.key ? 1 : 0);
    for (const group of sortedGroups) {
        if (group.entries.size < 2)
            continue; // Single-entry package identity: private.
        const entryList = [...group.entries].sort((a, b) => a.input.id < b.input.id ? -1 : a.input.id > b.input.id ? 1 : 0);
        const panelFlags = new Set(entryList.map((state) => state.panelSvelteShare));
        if (panelFlags.size > 1 &&
            packageGraphUsesSvelte(group.identity.dir, packageImportEdges, svelteImportingPackageDirs)) {
            const statusText = entryList
                .map((state) => `${JSON.stringify(state.input.id)} (${state.panelSvelteShare ? 'panel' : 'bundled'})`)
                .join(', ');
            warnOnce(`mixed-svelte-share-${group.identity.key}`, `buildPluginAssets: package ${JSON.stringify(group.identity.name)} imports Svelte runtime but plugins disagree on panel Svelte reuse: ${statusText}; keeping it private per plugin`);
            continue;
        }
        for (const candidate of [...group.candidates].sort((a, b) => a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0)) {
            const key = `${candidate.specifier}\0${candidate.identity.version}`;
            plannedPlans.push({
                key,
                specifier: candidate.specifier,
                version: candidate.identity.version,
                identity: candidate.identity,
                usage: candidate.usage,
                contextEntry: candidate.users[0].input.entryPath,
                resolutionContext: candidate.resolutionContext,
                states: candidate.users,
                groupStates: entryList,
                capturedExports: candidate.capturedExports,
            });
        }
    }
    // Exclude auto-shared specifiers that are require()d by CJS code that will
    // remain in plugin entry output (i.e. outside any auto-shared package graph).
    // Fixed point handles chains where excluding one plan makes another unsafe.
    let cjsFilterChanged = true;
    while (cjsFilterChanged && plannedPlans.length > 0) {
        cjsFilterChanged = false;
        const planPackageDirs = new Set(plannedPlans.map((plan) => plan.identity.dir));
        const excludedSpecifiers = new Set();
        for (const plan of plannedPlans) {
            let unsafe = false;
            for (const state of states) {
                for (const req of state.analysis.cjsRequires) {
                    if (req.specifier !== plan.specifier)
                        continue;
                    const importerDir = await packageDirForFile(req.importerId, identityCache, importerDirCache);
                    if (importerDir === undefined || !planPackageDirs.has(importerDir)) {
                        unsafe = true;
                        break;
                    }
                }
                if (unsafe)
                    break;
            }
            if (unsafe)
                excludedSpecifiers.add(plan.specifier);
        }
        if (excludedSpecifiers.size > 0) {
            for (const specifier of [...excludedSpecifiers].sort()) {
                const pluginIds = new Set();
                for (const state of states) {
                    if (state.analysis.cjsRequires.some((req) => req.specifier === specifier)) {
                        pluginIds.add(state.input.id);
                    }
                }
                warnOnce(`cjs-require-exclude-${specifier}`, `buildPluginAssets: specifier ${JSON.stringify(specifier)} is require()d by CJS code outside auto-shared package code; not auto-sharing for plugin(s) ${[...pluginIds].sort().map((id) => JSON.stringify(id)).join(', ')}; bundling privately`);
            }
            plannedPlans = plannedPlans.filter((plan) => !excludedSpecifiers.has(plan.specifier));
            cjsFilterChanged = true;
        }
    }
    if (plannedPlans.length > 0) {
        let activePlans = plannedPlans;
        let sharedBuildOutcome;
        while (activePlans.length > 0) {
            let svelteExternalization = null;
            if (panelRuntime !== undefined) {
                const packageDirs = new Set();
                for (const plan of activePlans) {
                    if (plan.groupStates.every((state) => state.panelSvelteShare)) {
                        packageDirs.add(plan.identity.dir);
                    }
                }
                if (packageDirs.size > 0) {
                    svelteExternalization = {
                        specifiers: new Set(Object.keys(panelRuntime.svelte.specifiers)),
                        packageDirs,
                    };
                }
            }
            try {
                const built = await buildSharedFacades({
                    plans: activePlans,
                    buildOptions,
                    identityCache,
                    svelteExternalization,
                });
                sharedBuildOutcome = { plans: activePlans, built };
                break;
            }
            catch (err) {
                let removedPlans;
                const isFacadeFallback = err instanceof SharedFacadeFallbackError;
                if (isFacadeFallback) {
                    const offending = new Set(err.specifiers);
                    const offendingIdentities = new Set(activePlans
                        .filter((plan) => offending.has(plan.specifier))
                        .map((plan) => plan.identity.key));
                    removedPlans = activePlans.filter((plan) => offendingIdentities.has(plan.identity.key) ||
                        offending.has(plan.specifier));
                }
                else {
                    removedPlans = activePlans;
                }
                if (removedPlans.length === 0)
                    throw err;
                const removedKeys = new Set(removedPlans.map((plan) => plan.key));
                const pluginIds = new Set();
                for (const plan of removedPlans) {
                    for (const state of plan.groupStates)
                        pluginIds.add(state.input.id);
                }
                const names = [...new Set(removedPlans.map((plan) => plan.specifier))].sort();
                warnOnce(`shared-private-fallback-${names.join(',')}`, `buildPluginAssets: auto-shared facade build ${isFacadeFallback ? 'could not expose required exports for' : 'failed for'} ${names.map((name) => JSON.stringify(name)).join(', ')} (${errorMessage(err)}); bundling privately for plugin(s) ${[...pluginIds].sort().map((id) => JSON.stringify(id)).join(', ')}`);
                activePlans = activePlans.filter((plan) => !removedKeys.has(plan.key));
            }
        }
        if (sharedBuildOutcome !== undefined) {
            const { plans: builtPlans, built } = sharedBuildOutcome;
            for (const record of built.records) {
                if (sharedAssets.has(record.key)) {
                    throw new Error(`buildPluginAssets: duplicate shared asset key ${JSON.stringify(record.key)}`);
                }
                sharedAssets.set(record.key, record);
            }
            for (const key of built.keys)
                sharedKeys.add(key);
            for (const plan of builtPlans) {
                const primaryKey = built.entryKeyBySpecifier.get(plan.specifier);
                if (primaryKey === undefined) {
                    throw new Error(`buildPluginAssets: missing emitted shared facade chunk for ${JSON.stringify(plan.specifier)}`);
                }
                sharedBuildBySpecifier.set(plan.specifier, {
                    group: AUTO_SHARED_GROUP,
                    specifier: plan.specifier,
                    version: plan.version,
                    primaryKey,
                    keys: built.keys,
                });
                sharedCssKeysBySpecifier.set(plan.specifier, built.cssKeysBySpecifier.get(plan.specifier) ?? []);
            }
        }
    }
    // Pass 2: rebuild entries that need shared relative imports and/or automatic
    // panel Svelte externalization, wrap shared CSS into client.css, validate and
    // collect final outputs.
    const finalAssets = new Map();
    const clients = {};
    const metadataSvelteSpecifiers = panelRuntime !== undefined
        ? new Set(Object.keys(panelRuntime.svelte.specifiers))
        : new Set();
    for (const state of states) {
        const { input, analysis } = state;
        const externalMap = new Map();
        for (const specifier of analysis.packages.keys()) {
            if (state.panelSvelteShare && isSvelteRuntimeSpecifier(specifier))
                continue;
            const shared = sharedBuildBySpecifier.get(specifier);
            if (shared !== undefined) {
                externalMap.set(specifier, relativeImportFromPlugin(input.id, shared.primaryKey));
            }
        }
        let allowedBare = new Set();
        if (state.panelSvelteShare) {
            for (const specifier of metadataSvelteSpecifiers) {
                externalMap.set(specifier, specifier);
            }
            allowedBare = metadataSvelteSpecifiers;
        }
        let items = state.outputs;
        if (externalMap.size > 0) {
            const externalPlugin = makeExternalPlugin({ externalMap });
            items = await buildEntryOutputs({
                entry: input,
                buildOptions,
                plugins: [externalPlugin, ...buildOptions.userPlugins],
            });
        }
        const collected = collectPluginOutputs({
            entry: input,
            items,
            sharedKeys,
            allowedBare,
        });
        const sharedCssKeys = new Set();
        for (const specifier of analysis.packages.keys()) {
            if (state.panelSvelteShare && isSvelteRuntimeSpecifier(specifier))
                continue;
            if (!sharedBuildBySpecifier.has(specifier))
                continue;
            for (const cssKey of sharedCssKeysBySpecifier.get(specifier) ?? []) {
                sharedCssKeys.add(cssKey);
            }
        }
        let outputRecords = collected.records;
        let outputCssKey = collected.cssKey;
        if (sharedCssKeys.size > 0) {
            const sharedCssSorted = [...sharedCssKeys].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
            const oldCssRecord = collected.cssKey !== undefined
                ? collected.records.find((record) => record.key === collected.cssKey)
                : undefined;
            const ownCss = oldCssRecord !== undefined && typeof oldCssRecord.body === 'string'
                ? oldCssRecord.body
                : '';
            const importLines = sharedCssSorted
                .map((cssKey) => `@import ${JSON.stringify(relativeCssImport(input.id, cssKey))};\n`)
                .join('');
            const wrapperBody = `${importLines}${ownCss}`;
            let hash = cssWrapperHash(wrapperBody);
            let wrapperKey = `assets/plugins/${input.id}/style-${hash}.css`;
            let collisionAttempt = 0;
            while ((finalAssets.has(wrapperKey) || sharedAssets.has(wrapperKey)) &&
                collisionAttempt < 4) {
                collisionAttempt++;
                hash = createHash('sha256')
                    .update(`${wrapperBody}\0${collisionAttempt}`)
                    .digest('hex')
                    .slice(0, 8 + collisionAttempt * 4);
                wrapperKey = `assets/plugins/${input.id}/style-${hash}.css`;
            }
            outputRecords = collected.records.filter((record) => record.key !== collected.cssKey);
            outputRecords.push({
                key: wrapperKey,
                body: wrapperBody,
                contentType: 'text/css; charset=utf-8',
            });
            outputCssKey = wrapperKey;
        }
        for (const record of outputRecords) {
            if (finalAssets.has(record.key) || sharedAssets.has(record.key)) {
                throw new Error(`plugin "${input.id}": duplicate emitted asset key ${JSON.stringify(record.key)}`);
            }
            finalAssets.set(record.key, record);
        }
        assertSafeClientRefKey(input.id, 'client.entry', collected.entryKey);
        if (outputCssKey !== undefined) {
            assertSafeClientRefKey(input.id, 'client.css', outputCssKey);
        }
        const clientRef = outputCssKey !== undefined
            ? { entry: collected.entryKey, css: outputCssKey }
            : { entry: collected.entryKey };
        clients[input.id] = clientRef;
    }
    const assets = {};
    const allAssetRecords = new Map([...sharedAssets, ...finalAssets]);
    for (const key of [...allAssetRecords.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        const record = allAssetRecords.get(key);
        assets[key] = { body: record.body, contentType: record.contentType };
    }
    const prunedAssets = pruneUnreferencedSharedAssets(assets, clients);
    const generated = renderGeneratedModule(prunedAssets, clients, await resolveImportablePackageRoot());
    const outFile = path.resolve(cwd, opts.outFile);
    await writeFileAtomic(outFile, generated);
    return { assets: prunedAssets, clients };
}
