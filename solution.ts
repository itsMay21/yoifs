import * as crypto from 'crypto';
import * as zlib from 'zlib';
import { Disk } from './index';

interface FileSystemResult<T> {
  success: boolean;
  data?: T;
  error?: string;
}

type FileEntry = {
  size: number;
  offset: number;
  checksums: string[];
};

type Metadata = {
  generation: number;
  nextOffset: number;
  files: Record<string, FileEntry>;
};

type MetadataCopy = {
  metadata: Metadata;
  checksum: string;
};

const CHUNK_SIZE = 32;
const PARITY_BYTES = 32;
const STORED_CHUNK_SIZE = CHUNK_SIZE + PARITY_BYTES;
const REPLICA_COUNT = 3;

const FRAME_MAGIC = 'YMS1';
const FRAME_HEADER_SIZE = 24;
const FRAME_SIZE = 16 * 1024;
const FRAME_COUNT = 12;
const DATA_START = FRAME_COUNT * FRAME_SIZE;

const CHECKSUM_LENGTH = 16;
const FIELD_EXP = new Uint8Array(512);
const FIELD_LOG = new Uint8Array(256);

let fieldValue = 1;
for (let i = 0; i < 255; i++) {
  FIELD_EXP[i] = fieldValue;
  FIELD_LOG[fieldValue] = i;
  fieldValue <<= 1;
  if (fieldValue & 0x100) {
    fieldValue ^= 0x11d;
  }
}
for (let i = 255; i < FIELD_EXP.length; i++) {
  FIELD_EXP[i] = FIELD_EXP[i - 255];
}

const PARITY_GENERATOR = buildGenerator();

export class FileSystem {
  private readonly disk: Disk;
  private readonly poolOffsets: number[];
  private readonly poolSize: number;

  constructor(disk: Disk) {
    this.disk = disk;
    this.poolSize = alignDown(Math.floor((disk.size() - DATA_START) / REPLICA_COUNT), STORED_CHUNK_SIZE);
    this.poolOffsets = Array.from({ length: REPLICA_COUNT }, (_, i) => DATA_START + i * this.poolSize);
  }

  async writeFile(filename: string, content: Buffer): Promise<FileSystemResult<void>> {
    try {
      if (filename.length === 0) {
        return { success: false, error: 'Invalid filename' };
      }

      const metadata = await this.loadMetadata();
      const chunks = this.splitContent(content);
      const bytesNeeded = chunks.length * STORED_CHUNK_SIZE;

      if (metadata.nextOffset + bytesNeeded > this.poolSize) {
        return { success: false, error: 'Not enough disk space' };
      }

      const entry: FileEntry = {
        size: content.length,
        offset: metadata.nextOffset,
        checksums: chunks.map((chunk) => checksum(chunk)),
      };

      const nextMetadata: Metadata = {
        generation: metadata.generation + 1,
        nextOffset: metadata.nextOffset + bytesNeeded,
        files: { ...metadata.files, [filename]: entry },
      };

      const nextFrame = this.createFrame(nextMetadata);

      for (let i = 0; i < chunks.length; i++) {
        const encoded = encodeBlock(chunks[i]);
        await Promise.all(this.chunkOffsets(entry, i).map((offset) => this.disk.write(offset, encoded)));
      }

      await this.writeFrames(nextFrame);
      return { success: true };
    } catch (error) {
      return { success: false, error: `Write error: ${message(error)}` };
    }
  }

  async readFile(filename: string): Promise<FileSystemResult<Buffer>> {
    try {
      const metadata = await this.loadMetadata();
      const entry = metadata.files[filename];

      if (!entry) {
        return { success: false, error: 'File not found' };
      }

      const chunks: Buffer[] = [];
      for (let i = 0; i < entry.checksums.length; i++) {
        const chunk = await this.readChunk(entry, i);
        if (!chunk) {
          return { success: false, error: 'Corruption detected' };
        }
        chunks.push(chunk);
      }

      return { success: true, data: Buffer.concat(chunks, entry.size) };
    } catch (error) {
      return { success: false, error: `Read error: ${message(error)}` };
    }
  }

  async listFiles(): Promise<FileSystemResult<string[]>> {
    try {
      const metadata = await this.loadMetadata();
      return { success: true, data: Object.keys(metadata.files) };
    } catch (error) {
      return { success: false, error: `List error: ${message(error)}` };
    }
  }

  async checkSystemHealth(): Promise<FileSystemResult<{ healthy: number, corrupted: number }>> {
    try {
      const metadata = await this.loadMetadata();
      let healthy = 0;
      let corrupted = 0;

      for (const entry of Object.values(metadata.files)) {
        const reads = await Promise.all(entry.checksums.map((_, i) => this.readChunk(entry, i)));
        if (reads.every((chunk) => chunk !== null)) {
          healthy++;
        } else {
          corrupted++;
        }
      }

      return { success: true, data: { healthy, corrupted } };
    } catch (error) {
      return { success: false, error: `Health check error: ${message(error)}` };
    }
  }

  private splitContent(content: Buffer): Buffer[] {
    const count = Math.ceil(content.length / CHUNK_SIZE);
    return Array.from({ length: count }, (_, i) => content.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE));
  }

  private async loadMetadata(): Promise<Metadata> {
    const frames = await Promise.all(this.frameOffsets().map((offset) => this.disk.read(offset, FRAME_SIZE)));
    const validCopies = frames
      .map((frame) => this.parseFrame(frame))
      .filter((copy): copy is MetadataCopy => copy !== null);

    if (validCopies.length > 0) {
      const winner = this.pickMetadata(validCopies);
      if (!winner) {
        throw new Error('File table corrupted beyond recovery');
      }

      if (validCopies.length < frames.length) {
        await this.saveMetadata(winner.metadata);
      }
      return winner.metadata;
    }

    if (frames.every((frame) => frame.every((byte) => byte === 0))) {
      return { generation: 0, nextOffset: 0, files: {} };
    }

    const recovered = this.parseFrame(voteBytes(frames.map((frame) => Buffer.from(frame))));
    if (!recovered) {
      throw new Error('File table corrupted beyond recovery');
    }

    await this.saveMetadata(recovered.metadata);
    return recovered.metadata;
  }

  private pickMetadata(copies: MetadataCopy[]): MetadataCopy | null {
    const newestGeneration = Math.max(...copies.map((copy) => copy.metadata.generation));
    const newest = copies.filter((copy) => copy.metadata.generation === newestGeneration);
    const groups = new Map<string, MetadataCopy[]>();

    for (const copy of newest) {
      groups.set(copy.checksum, [...(groups.get(copy.checksum) ?? []), copy]);
    }

    const [winner] = Array.from(groups.values()).sort((a, b) => b.length - a.length);
    if (!winner || (groups.size > 1 && winner.length <= newest.length / 2)) {
      return null;
    }

    return winner[0];
  }

  private parseFrame(frame: Buffer): MetadataCopy | null {
    if (frame.toString('ascii', 0, 4) !== FRAME_MAGIC) {
      return null;
    }

    const length = frame.readUInt32LE(4);
    if (length === 0 || FRAME_HEADER_SIZE + length > FRAME_SIZE) {
      return null;
    }

    const expected = frame.toString('ascii', 8, FRAME_HEADER_SIZE);
    const payload = frame.subarray(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + length);
    if (!/^[0-9a-f]{16}$/.test(expected) || checksum(payload) !== expected) {
      return null;
    }

    try {
      const metadata = JSON.parse(zlib.brotliDecompressSync(payload).toString('utf8'));
      return this.isMetadata(metadata) ? { metadata, checksum: expected } : null;
    } catch {
      return null;
    }
  }

  private createFrame(metadata: Metadata): Buffer {
    const payload = zlib.brotliCompressSync(Buffer.from(JSON.stringify(metadata), 'utf8'));
    if (FRAME_HEADER_SIZE + payload.length > FRAME_SIZE) {
      throw new Error('File table too large');
    }

    const frame = Buffer.alloc(FRAME_SIZE);
    frame.write(FRAME_MAGIC, 0, 4, 'ascii');
    frame.writeUInt32LE(payload.length, 4);
    frame.write(checksum(payload), 8, CHECKSUM_LENGTH, 'ascii');
    payload.copy(frame, FRAME_HEADER_SIZE);
    return frame;
  }

  private async saveMetadata(metadata: Metadata): Promise<void> {
    await this.writeFrames(this.createFrame(metadata));
  }

  private async writeFrames(frame: Buffer): Promise<void> {
    await Promise.all(this.frameOffsets().map((offset) => this.disk.write(offset, frame)));
  }

  private frameOffsets(): number[] {
    return Array.from({ length: FRAME_COUNT }, (_, i) => i * FRAME_SIZE);
  }

  private async readChunk(entry: FileEntry, index: number): Promise<Buffer | null> {
    const expected = entry.checksums[index];
    const length = Math.min(CHUNK_SIZE, entry.size - index * CHUNK_SIZE);
    const copies = await Promise.all(
      this.chunkOffsets(entry, index).map(async (offset) =>
        Buffer.from(await this.disk.read(offset, length + PARITY_BYTES)),
      ),
    );

    for (const storedBlock of copies) {
      const chunk = this.decodeChunk(storedBlock, length, expected);
      if (chunk) {
        await this.repairChunk(entry, index, chunk);
        return chunk;
      }
    }

    const votedBlock = voteBytes(copies);
    const votedChunk = this.decodeChunk(votedBlock, length, expected);
    if (votedChunk) {
      await this.repairChunk(entry, index, votedChunk);
      return votedChunk;
    }

    const votedData = voteBytes(copies.map((copy) => copy.subarray(0, length)));
    if (checksum(votedData) === expected) {
      await this.repairChunk(entry, index, votedData);
      return votedData;
    }

    return null;
  }

  private decodeChunk(storedBlock: Buffer, length: number, expected: string): Buffer | null {
    const repaired = correctBlock(storedBlock);
    if (!repaired) {
      return null;
    }

    const data = repaired.subarray(0, length);
    return checksum(data) === expected ? Buffer.from(data) : null;
  }

  private async repairChunk(entry: FileEntry, index: number, chunk: Buffer): Promise<void> {
    const encoded = encodeBlock(chunk);
    await Promise.all(this.chunkOffsets(entry, index).map((offset) => this.disk.write(offset, encoded)));
  }

  private chunkOffsets(entry: FileEntry, index: number): number[] {
    return this.poolOffsets.map((poolOffset) => poolOffset + entry.offset + index * STORED_CHUNK_SIZE);
  }

  private isMetadata(value: unknown): value is Metadata {
    if (
      !isRecord(value) ||
      !isNonNegativeInteger(value.generation) ||
      !isNonNegativeInteger(value.nextOffset) ||
      !isRecord(value.files)
    ) {
      return false;
    }

    return Object.values(value.files).every((entry) => this.isFileEntry(entry));
  }

  private isFileEntry(value: unknown): value is FileEntry {
    if (
      !isRecord(value) ||
      !isNonNegativeInteger(value.size) ||
      !isNonNegativeInteger(value.offset) ||
      !Array.isArray(value.checksums)
    ) {
      return false;
    }

    const chunkCount = Math.ceil(value.size / CHUNK_SIZE);
    return (
      value.checksums.length === chunkCount &&
      value.checksums.every((item) => typeof item === 'string' && /^[0-9a-f]{16}$/.test(item)) &&
      value.offset + chunkCount * STORED_CHUNK_SIZE <= this.poolSize
    );
  }
}

function encodeBlock(data: Buffer): Buffer {
  const work = [...data, ...new Array(PARITY_BYTES).fill(0)];

  for (let i = 0; i < data.length; i++) {
    const coefficient = work[i];
    if (coefficient === 0) {
      continue;
    }

    for (let j = 1; j < PARITY_GENERATOR.length; j++) {
      work[i + j] ^= multiply(PARITY_GENERATOR[j], coefficient);
    }
  }

  return Buffer.from([...data, ...work.slice(data.length)]);
}

function correctBlock(storedBlock: Buffer): Buffer | null {
  const parityChecks = getParityChecks(storedBlock);
  if (parityChecks.every((value) => value === 0)) {
    return Buffer.from(storedBlock);
  }

  const positions = findErrorPositions(parityChecks, storedBlock.length);
  if (positions.length === 0) {
    return null;
  }

  const values = findErrorValues(parityChecks, positions, storedBlock.length);
  if (!values) {
    return null;
  }

  const fixed = Buffer.from(storedBlock);
  for (let i = 0; i < positions.length; i++) {
    fixed[positions[i]] ^= values[i];
  }

  return getParityChecks(fixed).every((value) => value === 0) ? fixed : null;
}

function getParityChecks(storedBlock: Buffer): number[] {
  const polynomial = Array.from(storedBlock);
  return Array.from({ length: PARITY_BYTES }, (_, i) => evaluatePolynomial(polynomial, power(2, i)));
}

function findErrorPositions(parityChecks: number[], length: number): number[] {
  for (let count = PARITY_BYTES / 2; count >= 1; count--) {
    const locator = solveLocator(parityChecks, count);
    if (!locator) {
      continue;
    }

    const positions: number[] = [];
    for (let position = 0; position < length; position++) {
      if (evaluatePolynomial(locator, power(2, length - 1 - position)) === 0) {
        positions.push(position);
      }
    }

    if (positions.length === count) {
      return positions;
    }
  }

  return [];
}

function solveLocator(parityChecks: number[], count: number): number[] | null {
  const matrix = Array.from({ length: count }, (_, row) =>
    Array.from({ length: count }, (_, column) => parityChecks[row + count - 1 - column]),
  );
  const values = parityChecks.slice(count, count * 2);
  const coefficients = solveLinear(matrix, values);
  return coefficients ? [1, ...coefficients] : null;
}

function findErrorValues(parityChecks: number[], positions: number[], length: number): number[] | null {
  const matrix = positions.map((_, row) =>
    positions.map((position) => power(2, row * (length - 1 - position))),
  );
  return solveLinear(matrix, parityChecks.slice(0, positions.length));
}

function solveLinear(matrix: number[][], values: number[]): number[] | null {
  const size = values.length;
  const rows = matrix.map((row, i) => [...row, values[i]]);

  for (let column = 0; column < size; column++) {
    let pivot = column;
    while (pivot < size && rows[pivot][column] === 0) {
      pivot++;
    }
    if (pivot === size) {
      return null;
    }

    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
    const inverse = invert(rows[column][column]);
    for (let cell = column; cell <= size; cell++) {
      rows[column][cell] = multiply(rows[column][cell], inverse);
    }

    for (let row = 0; row < size; row++) {
      if (row === column || rows[row][column] === 0) {
        continue;
      }

      const factor = rows[row][column];
      for (let cell = column; cell <= size; cell++) {
        rows[row][cell] ^= multiply(factor, rows[column][cell]);
      }
    }
  }

  return rows.map((row) => row[size]);
}

function buildGenerator(): number[] {
  let generator = [1];
  for (let i = 0; i < PARITY_BYTES; i++) {
    generator = multiplyPolynomials(generator, [1, power(2, i)]);
  }
  return generator;
}

function multiplyPolynomials(left: number[], right: number[]): number[] {
  const product = new Array(left.length + right.length - 1).fill(0);
  for (let i = 0; i < left.length; i++) {
    for (let j = 0; j < right.length; j++) {
      product[i + j] ^= multiply(left[i], right[j]);
    }
  }
  return product;
}

function evaluatePolynomial(polynomial: number[], value: number): number {
  let result = polynomial[0];
  for (let i = 1; i < polynomial.length; i++) {
    result = multiply(result, value) ^ polynomial[i];
  }
  return result;
}

function multiply(left: number, right: number): number {
  return left === 0 || right === 0 ? 0 : FIELD_EXP[FIELD_LOG[left] + FIELD_LOG[right]];
}

function power(value: number, exponent: number): number {
  return exponent === 0 ? 1 : FIELD_EXP[(FIELD_LOG[value] * exponent) % 255];
}

function invert(value: number): number {
  return FIELD_EXP[255 - FIELD_LOG[value]];
}

function voteBytes(copies: Buffer[]): Buffer {
  const voted = Buffer.alloc(copies[0].length);
  for (let i = 0; i < voted.length; i++) {
    const counts = new Map<number, number>();
    let bestCount = 0;

    for (const copy of copies) {
      const count = (counts.get(copy[i]) ?? 0) + 1;
      counts.set(copy[i], count);
      if (count > bestCount) {
        bestCount = count;
        voted[i] = copy[i];
      }
    }
  }
  return voted;
}

function checksum(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex').slice(0, CHECKSUM_LENGTH);
}

function alignDown(value: number, alignment: number): number {
  return Math.floor(value / alignment) * alignment;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
