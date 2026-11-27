
import { validateManifest } from './contract.js';

export function normalizeLegacyManifest(input) {
  const source = input && typeof input === 'object' ? input : {};
  const legacyRequires = Array.isArray(source.requires) ? [...source.requires] : null;
  const requires = legacyRequires
    ? Object.fromEntries(legacyRequires.map(id => [String(id), '*']))
    : (source.requires && typeof source.requires === 'object' ? { ...source.requires } : {});
  const contributions = source.contributions && typeof source.contributions === 'object'
    ? source.contributions
    : {};
  const manifest = {
    ...source,
    apiVersion: source.apiVersion || '2.0',
    requires,
    contributions,
    legacy: true,
    legacyRequires,
  };
  
  if (source.permissions === null || source.permissions === undefined) delete manifest.permissions;
  return manifest;
}


export function validateLegacyManifest(input, options = {}) {
  const manifest = normalizeLegacyManifest(input);
  const report = validateManifest(manifest, { strict: false, ...options });
  return {
    ...report,
    manifest: report.manifest ? { ...report.manifest, legacy: true, legacyRequires: manifest.legacyRequires } : null,
    legacy: true,
  };
}
