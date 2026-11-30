// Local notes tools: ListNotes, ReadNote, WriteNote, SearchNotes.
// Operates strictly inside `<dataDir>/notes` (or ROKBOT_NOTES_DIR) with extension
// allowlists, symlink/path-traversal checks, and bounded file sizes.
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { makeLocalHarnessTool } from './local-state-tools.mjs';

export const LOCAL_NOTES_TOOL_NAMES = ['ListNotes', 'ReadNote', 'WriteNote', 'SearchNotes'];

const MAX_NOTE_BYTES = 256 * 1024;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const ALLOWED_EXTENSIONS = new Set(['.md', '.txt', '.json', '.yaml', '.yml']);

function isPathInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function normalizeRelativeInput(raw, label = 'path') {
  const value = String(raw ?? '').trim().replaceAll('\\', '/');
  if (!value) throw new Error(`${label} is required.`);
  if (value.includes('\0')) throw new Error(`Invalid ${label}: null byte is not allowed.`);
  if (value.startsWith('/') || isAbsolute(value)) {
    throw new Error(`Invalid ${label}: absolute paths are not allowed.`);
  }
  const parts = value.split('/').filter((part) => part.length > 0);
  if (parts.length === 0) throw new Error(`${label} is required.`);
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new Error(`Invalid ${label}: "." and ".." segments are not allowed.`);
    }
    if (/^\.[^.]/.test(part)) {
      throw new Error(`Invalid ${label}: hidden files and directories are not allowed.`);
    }
  }
  return parts.join('/');
}

function assertRealContainment(rootDir, targetPath, { createRoot = false } = {}) {
  if (createRoot && !existsSync(rootDir)) {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  }
  if (!existsSync(rootDir)) return;
  const realRoot = realpathSync(rootDir);
  let cursor = targetPath;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (existsSync(cursor)) {
    const realCursor = realpathSync(cursor);
    if (!isPathInside(realRoot, realCursor)) {
      throw new Error('Access denied: path escapes the notes directory via symlink.');
    }
  }
  try {
    const lst = lstatSync(targetPath);
    if (lst.isSymbolicLink() && (!existsSync(targetPath) || !isPathInside(realRoot, realpathSync(targetPath)))) {
      throw new Error('Access denied: symlink points outside the notes directory.');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

/** Resolve and validate a relative note file path inside `rootDir`. */
export function resolveSafeNotePath(rootDir, rawPath, { defaultMd = false, createRoot = false } = {}) {
  let rel = normalizeRelativeInput(rawPath, 'path');
  if (defaultMd && !extname(rel)) rel = `${rel}.md`;
  const ext = extname(rel).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported note extension "${ext || '(none)'}". Allowed: ${[...ALLOWED_EXTENSIONS].join(', ')}.`);
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(resolvedRoot, rel);
  if (!isPathInside(resolvedRoot, resolvedTarget)) {
    throw new Error('Access denied: path must remain inside the notes directory.');
  }
  assertRealContainment(resolvedRoot, resolvedTarget, { createRoot });
  return { rel, abs: resolvedTarget, ext };
}

function resolveSafeFolder(rootDir, rawFolder) {
  const resolvedRoot = resolve(rootDir);
  if (rawFolder === undefined || String(rawFolder).trim() === '') {
    return { rel: '', abs: resolvedRoot };
  }
  const rel = normalizeRelativeInput(rawFolder, 'folder');
  const resolvedTarget = resolve(resolvedRoot, rel);
  if (!isPathInside(resolvedRoot, resolvedTarget)) {
    throw new Error('Access denied: folder must remain inside the notes directory.');
  }
  assertRealContainment(resolvedRoot, resolvedTarget, { createRoot: false });
  return { rel, abs: resolvedTarget };
}

function collectNoteFiles(rootDir, startDir) {
  if (!existsSync(startDir)) return [];
  const realRoot = realpathSync(rootDir);
  const results = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (/^\.[^.]/.test(entry.name) || entry.name === '.' || entry.name === '..') continue;
      const full = join(dir, entry.name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (isPathInside(realRoot, realpathSync(full))) walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!ALLOWED_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
      results.push({
        abs: full,
        rel: relative(realRoot, realpathSync(full)).split(sep).join('/'),
      });
    }
  };
  walk(startDir);
  return results;
}

function extractTitleAndTags(content, fallbackName) {
  const tags = new Set();
  const lines = content.split(/\r?\n/);
  let title = '';
  let idx = 0;
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < Math.min(lines.length, 40); i += 1) {
      const line = lines[i];
      if (line.trim() === '---') {
        idx = i + 1;
        break;
      }
      const inlineList = /^\s*tags\s*:\s*\[([^\]]*)\]\s*$/i.exec(line);
      if (inlineList) {
        for (const item of inlineList[1].split(',')) {
          const clean = item.trim().replace(/^['"]|['"]$/g, '');
          if (clean) tags.add(clean.toLowerCase());
        }
      }
      const dashItem = /^\s*-\s+([A-Za-z0-9_/-]+)\s*$/.exec(line);
      if (dashItem && /tags\s*:/i.test(lines.slice(1, i).join('\n'))) {
        tags.add(dashItem[1].toLowerCase());
      }
    }
  }
  for (let i = idx; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!title && line.startsWith('# ')) {
      title = line.slice(2).trim();
    }
    for (const match of line.matchAll(/(?:^|\s)#([A-Za-z0-9_/-]{1,40})\b/g)) {
      tags.add(match[1].toLowerCase());
    }
  }
  return { title: title || fallbackName, tags };
}

function buildFrontmatter(tags) {
  const clean = [...new Set(tags.map((item) => String(item ?? '').trim()).filter(Boolean))];
  if (clean.length === 0) return '';
  return `---\ntags: [${clean.map((tag) => JSON.stringify(tag)).join(', ')}]\n---\n\n`;
}

function atomicWriteFileSync(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, filePath);
  } finally {
    try { rmSync(temp, { force: true }); } catch {}
  }
}

/** Resolve the host notes directory from explicit options, env, or `<dataDir>/notes`. */
export function resolveNotesDir({ dataDir, notesDir, env = process.env }) {
  const configured = notesDir ?? env.ROKBOT_NOTES_DIR;
  if (configured && String(configured).trim()) return resolve(String(configured).trim());
  if (!dataDir) return '';
  return join(resolve(dataDir), 'notes');
}

/** Create local notes tools scoped to the host notes directory. */
export function createLocalNotesTools({ library, dataDir, notesDir, env = process.env }) {
  const rootDir = resolveNotesDir({ dataDir, notesDir, env });
  const ensureRootConfigured = () => {
    if (!rootDir) throw new Error('Notes storage directory is not configured on this Host.');
    return rootDir;
  };

  const listTool = makeLocalHarnessTool(library, {
    name: 'ListNotes',
    description:
      'List local notes stored in the Host notes directory (read-only). ' +
      'Supports optional subfolder filtering, tag filtering, and limit (1-200).',
    schema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Optional relative subfolder inside the notes directory.' },
        tag: { type: 'string', description: 'Optional tag filter (matches YAML frontmatter tags or inline #tag).' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT, description: `Max notes to return (default ${DEFAULT_LIST_LIMIT}).` },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const root = ensureRootConfigured();
      const folder = resolveSafeFolder(root, args.folder);
      if (!existsSync(folder.abs)) {
        return args.folder ? `No notes folder found at "${folder.rel}".` : 'No notes found yet.';
      }
      const stat = statSync(folder.abs);
      if (!stat.isDirectory()) throw new Error(`"${folder.rel}" is not a directory.`);
      const limit = Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), MAX_LIST_LIMIT)
        : DEFAULT_LIST_LIMIT;
      const wantedTag = typeof args.tag === 'string' ? args.tag.trim().replace(/^#/, '').toLowerCase() : '';
      const files = collectNoteFiles(root, folder.abs);
      const entries = [];
      for (const file of files) {
        const fileStat = statSync(file.abs);
        if (fileStat.size > MAX_NOTE_BYTES) continue;
        const text = readFileSync(file.abs, 'utf8');
        const { title, tags } = extractTitleAndTags(text, file.rel);
        if (wantedTag && !tags.has(wantedTag)) continue;
        entries.push({
          rel: file.rel,
          title,
          size: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
          tags: [...tags],
        });
      }
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel));
      const picked = entries.slice(0, limit);
      if (picked.length === 0) return 'No notes matched the filter.';
      const lines = picked.map((entry) => {
        const tagText = entry.tags.length > 0 ? ` tags=[${entry.tags.join(', ')}]` : '';
        return `- ${entry.rel} ("${entry.title}", ${entry.size} B, updated ${new Date(entry.mtimeMs).toISOString()})${tagText}`;
      });
      return `Notes (${picked.length}/${entries.length}):\n${lines.join('\n')}`;
    },
  });

  const readTool = makeLocalHarnessTool(library, {
    name: 'ReadNote',
    description:
      'Read a local note from the Host notes directory (read-only). ' +
      'Accepts a relative path (.md, .txt, .json, .yaml, .yml; defaults to .md if omitted).',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Relative note path inside the notes directory.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    run: async (args) => {
      const root = ensureRootConfigured();
      const target = resolveSafeNotePath(root, args.path, { defaultMd: true, createRoot: false });
      if (!existsSync(target.abs)) {
        throw new Error(`Note not found: ${target.rel}`);
      }
      const st = statSync(target.abs);
      if (!st.isFile()) throw new Error(`Not a file: ${target.rel}`);
      if (st.size > MAX_NOTE_BYTES) {
        throw new Error(`Note "${target.rel}" exceeds the ${MAX_NOTE_BYTES} byte read limit (${st.size} bytes).`);
      }
      const content = readFileSync(target.abs, 'utf8');
      const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
      return [
        `Note: ${target.rel}`,
        `Size: ${st.size} bytes | Lines: ${lineCount} | Updated: ${new Date(st.mtimeMs).toISOString()}`,
        '---',
        content,
      ].join('\n');
    },
  });

  const writeTool = makeLocalHarnessTool(library, {
    name: 'WriteNote',
    description:
      'Create, overwrite, or append to a local note inside the Host notes directory (restricted write). ' +
      'Rejects paths escaping the notes root and enforces a 256 KiB per-file limit.',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Relative note path inside the notes directory.' },
        content: { type: 'string', description: 'UTF-8 text content to write or append.' },
        mode: {
          type: 'string',
          enum: ['overwrite', 'create', 'append'],
          description: 'Write mode: overwrite (default), create (fails if exists), or append.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags added as YAML frontmatter when creating/overwriting without existing frontmatter.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    run: async (args) => {
      const root = ensureRootConfigured();
      if (typeof args.content !== 'string') throw new Error('content must be a string.');
      const mode = args.mode ?? 'overwrite';
      if (!['overwrite', 'create', 'append'].includes(mode)) {
        throw new Error(`Unsupported write mode "${mode}".`);
      }
      const target = resolveSafeNotePath(root, args.path, { defaultMd: true, createRoot: true });
      const exists = existsSync(target.abs);
      if (mode === 'create' && exists) {
        throw new Error(`Note already exists: ${target.rel} (use mode="overwrite" or "append").`);
      }
      let nextContent = args.content;
      if (mode === 'append' && exists) {
        const existing = readFileSync(target.abs, 'utf8');
        const separator = existing.length > 0 && !existing.endsWith('\n') && !nextContent.startsWith('\n') ? '\n' : '';
        nextContent = `${existing}${separator}${nextContent}`;
      } else if (Array.isArray(args.tags) && args.tags.length > 0 && !nextContent.startsWith('---\n')) {
        nextContent = `${buildFrontmatter(args.tags)}${nextContent}`;
      }
      const byteLength = Buffer.byteLength(nextContent, 'utf8');
      if (byteLength > MAX_NOTE_BYTES) {
        throw new Error(`Note content exceeds the ${MAX_NOTE_BYTES} byte limit (${byteLength} bytes).`);
      }
      atomicWriteFileSync(target.abs, nextContent);
      return `Saved note ${target.rel} (mode=${mode}, ${byteLength} bytes).`;
    },
  });

  const searchTool = makeLocalHarnessTool(library, {
    name: 'SearchNotes',
    description:
      'Search text or regex patterns across local notes in the Host notes directory (read-only).',
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, description: 'Search string or regular expression.' },
        folder: { type: 'string', description: 'Optional relative subfolder inside the notes directory.' },
        regex: { type: 'boolean', description: 'Interpret query as a case-insensitive regular expression (default false).' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_SEARCH_LIMIT, description: `Max matching lines (default ${DEFAULT_SEARCH_LIMIT}).` },
      },
      required: ['query'],
      additionalProperties: false,
    },
    run: async (args) => {
      const root = ensureRootConfigured();
      const query = String(args.query ?? '');
      if (!query.trim()) throw new Error('Search query cannot be empty.');
      const folder = resolveSafeFolder(root, args.folder);
      if (!existsSync(folder.abs)) return 'No notes found to search.';
      let matcher;
      if (args.regex) {
        try {
          const re = new RegExp(query, 'i');
          matcher = (line) => re.test(line);
        } catch (err) {
          throw new Error(`Invalid search regex: ${err.message}`);
        }
      } else {
        const needle = query.toLowerCase();
        matcher = (line) => line.toLowerCase().includes(needle);
      }
      const limit = Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), MAX_SEARCH_LIMIT)
        : DEFAULT_SEARCH_LIMIT;
      const files = collectNoteFiles(root, folder.abs);
      const hits = [];
      for (const file of files) {
        const st = statSync(file.abs);
        if (st.size > MAX_NOTE_BYTES) continue;
        const lines = readFileSync(file.abs, 'utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (!matcher(lines[i])) continue;
          hits.push(`${file.rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          if (hits.length >= limit) break;
        }
        if (hits.length >= limit) break;
      }
      if (hits.length === 0) return `No matches for "${query}".`;
      return `Matches (${hits.length}):\n${hits.join('\n')}`;
    },
  });

  return { rootDir, tools: [listTool, readTool, writeTool, searchTool] };
}
