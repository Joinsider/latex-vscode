/**
 * Minimal ustar writer/reader – enough to stream project files into the
 * container (`tar -xf -`) and read build results back (`tar -cf -`).
 */

export interface TarEntry {
  path: string;
  data: Buffer;
  mtime?: number; // seconds
  mode?: number;
}

const BLOCK = 512;

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0') + '\0';
}

function header(name: string, size: number, mtime: number, mode: number, type: string, prefix = ''): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name, 0, 100, 'utf8');
  h.write(octal(mode, 8), 100, 8, 'ascii');
  h.write(octal(0, 8), 108, 8, 'ascii');
  h.write(octal(0, 8), 116, 8, 'ascii');
  h.write(octal(size, 12), 124, 12, 'ascii');
  h.write(octal(Math.floor(mtime), 12), 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii'); // checksum placeholder
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) {
    sum += h[i];
  }
  h.write(octal(sum, 7) + ' ', 148, 8, 'ascii');
  return h;
}

function pad(size: number): Buffer {
  const rest = size % BLOCK;
  return rest === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rest, 0);
}

/** Split a path into ustar prefix/name; returns undefined if it does not fit. */
function splitPath(p: string): [string, string] | undefined {
  if (Buffer.byteLength(p) <= 100) {
    return ['', p];
  }
  for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) {
    const prefix = p.slice(0, i);
    const name = p.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) {
      return [prefix, name];
    }
  }
  return undefined;
}

function entryHeaders(path: string, size: number, mtime: number, mode: number, type: string): Buffer[] {
  const split = splitPath(path);
  if (split) {
    return [header(split[1], size, mtime, mode, type, split[0])];
  }
  // GNU long name extension
  const nameBuf = Buffer.from(path + '\0', 'utf8');
  return [
    header('././@LongLink', nameBuf.length, 0, 0o644, 'L'),
    nameBuf,
    pad(nameBuf.length),
    header(path.slice(0, 100), size, mtime, mode, type),
  ];
}

export function createTar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  const dirs = new Set<string>();
  const now = Date.now() / 1000;
  for (const e of entries) {
    const segments = e.path.split('/');
    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join('/') + '/';
      if (!dirs.has(dir)) {
        dirs.add(dir);
        parts.push(...entryHeaders(dir, 0, now, 0o755, '5'));
      }
    }
    parts.push(...entryHeaders(e.path, e.data.length, e.mtime ?? now, e.mode ?? 0o644, '0'));
    parts.push(e.data, pad(e.data.length));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

export function readTar(buf: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  let longName: string | undefined;
  while (offset + BLOCK <= buf.length) {
    const h = buf.subarray(offset, offset + BLOCK);
    if (h.every((b) => b === 0)) {
      break;
    }
    const cstr = (start: number, len: number) => {
      const s = h.subarray(start, start + len);
      const end = s.indexOf(0);
      return s.subarray(0, end === -1 ? len : end).toString('utf8');
    };
    const size = parseInt(cstr(124, 12).trim() || '0', 8);
    const type = cstr(156, 1) || '0';
    const prefix = cstr(345, 155);
    let name = cstr(0, 100);
    if (prefix) {
      name = `${prefix}/${name}`;
    }
    offset += BLOCK;
    const data = buf.subarray(offset, offset + size);
    offset += Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (longName) {
      name = longName;
      longName = undefined;
    }
    if (type === '0' || type === '\0') {
      files.set(name.replace(/^\.\//, ''), Buffer.from(data));
    }
  }
  return files;
}
