import { appendFile, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const catalogUrl = 'https://switch.cdn.fortheusers.org/repo.json';
const aliases = new Map([
  ['retronx', 'retroarch'],
  ['plenx', 'gmca'],
]);

const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const normalize = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const packageId = value => aliases.get(normalize(value)) ?? normalize(value);
const normalizedVersion = value => String(value).trim().replace(/^v(?=\d)/i, '');
const ordered = rows => rows.sort((a, b) => a.title.localeCompare(b.title, 'de') || a.id.localeCompare(b.id));
const cell = value => String(value ?? '–').replace(/\r?\n/g, ' ').replace(/[&<>"|`*_\[\]\\]/g, char => `&#${char.charCodeAt(0)};`);

async function localPackages() {
  const states = await readdir('state');
  const packages = [];
  for (const dir of await readdir('packages', { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const path = join('packages', dir.name);
    const [meta, updater] = await Promise.all([
      readJson(join(path, 'pkgbuild.json')),
      readJson(join(path, 'updater.json')),
    ]);
    const stateFile = `${meta.id}.json`;
    const state = states.includes(stateFile) ? await readJson(join('state', stateFile)) : undefined;
    packages.push({
      id: meta.id,
      title: meta.title,
      channels: (meta.channels ?? ['stable']).join(', '),
      source: updater.source.type,
      version: state?.version,
    });
  }
  for (const file of await readdir('web-packages')) {
    if (!file.endsWith('.json')) continue;
    const meta = await readJson(join('web-packages', file));
    packages.push({ id: meta.id, title: meta.title, channels: 'Web', source: 'web' });
  }
  return packages;
}

function section(title, columns, rows) {
  if (!rows.length) return `## ${title} (0)\n\nKeine Unterschiede.\n`;
  const row = values => `| ${values.map(cell).join(' | ')} |`;
  return [
    `## ${title} (${rows.length})`, '',
    row(columns), row(columns.map(() => '---')),
    ...rows.map(row), '',
  ].join('\n');
}

async function compare() {
  const [response, local] = await Promise.all([
    fetch(catalogUrl, { signal: AbortSignal.timeout(30000) }),
    localPackages(),
  ]);
  if (!response.ok) throw new Error(`4TU-Katalog: HTTP ${response.status}`);
  const { packages } = await response.json();
  if (!Array.isArray(packages) || packages.length === 0 || packages.some(
    entry => !entry || !normalize(entry.name) || typeof entry.title !== 'string',
  )) throw new Error('Der 4TU-Katalog enthält keine gültige Paketliste.');

  const upstream = packages.map(entry => ({ id: entry.name, title: entry.title, version: entry.version }));
  const matches = (a, b) => packageId(a.id) === packageId(b.id) ||
    (normalize(a.title) && normalize(a.title) === normalize(b.title));
  const onlyUpstream = ordered(upstream.filter(remote => !local.some(pkg => matches(pkg, remote))));
  const onlyLocal = ordered(local.filter(pkg => !upstream.some(remote => matches(pkg, remote))));
  const differentVersions = ordered(local.filter(pkg => pkg.version && pkg.source !== '4tu')).flatMap(pkg => {
    const candidates = upstream.filter(remote => matches(pkg, remote));
    const remote = candidates.find(entry => entry.id === pkg.id) ?? candidates[0];
    if (!remote?.version || normalizedVersion(pkg.version) === normalizedVersion(remote.version)) return [];
    return [[pkg.title, pkg.id, pkg.channels, pkg.version, remote.version]];
  });
  return [
    '# 4TU-Katalogvergleich', '',
    `${upstream.length} Einträge im veröffentlichten 4TU-Katalog · ${local.length} Paketdefinitionen im ausgecheckten Repo einschließlich Web-Paketen.`,
    '',
    section('Nur im 4TU-Katalog', ['App', '4TU-ID', 'Version'], onlyUpstream.map(pkg => [pkg.title, pkg.id, pkg.version])),
    section('Nur in unserem Repo', ['App', 'Paket-ID', 'Kanäle', 'Build-Version'], onlyLocal.map(pkg => [pkg.title, pkg.id, pkg.channels, pkg.version])),
    section('Abweichende Build-Versionen', ['App', 'Paket-ID', 'Kanäle', 'Unser Build', '4TU'], differentVersions),
    'Die Build-Version stammt aus dem eingecheckten Paketstatus. Direkt aus dem 4TU-Katalog bezogene Pakete verwenden dessen Version.',
    '',
  ].join('\n');
}

try {
  const report = await compare();
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report);
} catch (error) {
  console.error(`Vergleich fehlgeschlagen: ${error.message}`);
  process.exitCode = 1;
}
