import * as crypto from 'crypto';
import { Disk } from './index';

interface FileSystemResult<T> {
  success: boolean;
  data?: T;
  error?: string;
}

type FileEntry = {
  s: number;
  b: number;
  c: string[];
};

type Metadata = {
  m: 'YMF';
  g: number;
  n: number;
  f: Record<string, FileEntry>;
};

type Layout = {
  m: 'YSL';
  ds: number;
  mo: number[];
  ms: number;
  ps: number[];
  pl: number;
};

type ValidMetadata = {
  metadata: Metadata;
  checksum: string;
};

type ValidLayout = {
  layout: Layout;
  checksum: string;
};

const CHUNK_SIZE = 32;
const REPLICA_COUNT = 3;
const CHECKSUM_LENGTH = 16;
const SLOT_HEADER_SIZE = 24;
const SUPERBLOCK_MAGIC = 'YSB1';
const METADATA_MAGIC = 'YMS1';
const LAYOUT_MAGIC = 'YSL';
const METADATA_PAYLOAD_MAGIC = 'YMF';
const SUPERBLOCK_SLOT_SIZE = 4 * 1024;
const METADATA_SLOT_SIZE = 64 * 1024;
const DATA_START = 200 * 1024;

export class FileSystem {
  private disk: Disk;

  constructor(disk: Disk) {
    this.disk = disk;
  }

  async writeFile(filename: string, content: Buffer): Promise<FileSystemResult<void>> {
    try {
      if (filename.length === 0) {
        return { success: false, error: 'Invalid filename' };
      }

      const { layout, metadata } = await this.loadState();
      const chunkCount = Math.ceil(content.length / CHUNK_SIZE);
      const bytesNeeded = chunkCount * CHUNK_SIZE;
      if (metadata.n + bytesNeeded > layout.pl) {
        return { success: false, error: 'Not enough disk space' };
      }

      const entry: FileEntry = { s: content.length, b: metadata.n, c: [] };
      for (let index = 0; index < chunkCount; index++) {
        entry.c.push(this.checksum(this.contentChunk(content, index)));
      }

      const nextMetadata: Metadata = {
        m: METADATA_PAYLOAD_MAGIC,
        g: metadata.g + 1,
        n: metadata.n + bytesNeeded,
        f: { ...metadata.f, [filename]: entry },
      };

      this.serializeSlot(METADATA_MAGIC, nextMetadata, layout.ms);

      for (let index = 0; index < chunkCount; index++) {
        const chunk = this.contentChunk(content, index);
        for (let replica = 0; replica < REPLICA_COUNT; replica++) {
          await this.disk.write(this.chunkOffset(layout, replica, entry.b, index), chunk);
        }
      }

      await this.saveMetadata(layout, nextMetadata);
      return { success: true };
    } catch (error) {
      return { success: false, error: `Write error: ${this.message(error)}` };
    }
  }

  async readFile(filename: string): Promise<FileSystemResult<Buffer>> {
    try {
      const { layout, metadata } = await this.loadState();
      const entry = metadata.f[filename];
      if (!entry) {
        return { success: false, error: 'File not found' };
      }

      const chunks: Buffer[] = [];
      for (let index = 0; index < entry.c.length; index++) {
        const chunk = await this.readChunk(layout, entry, index);
        if (!chunk) {
          return { success: false, error: 'Corruption detected' };
        }
        chunks.push(chunk);
      }

      return { success: true, data: Buffer.concat(chunks, entry.s) };
    } catch (error) {
      return { success: false, error: `Read error: ${this.message(error)}` };
    }
  }

  async listFiles(): Promise<FileSystemResult<string[]>> {
    try {
      const { metadata } = await this.loadState();
      return { success: true, data: Object.keys(metadata.f) };
    } catch (error) {
      return { success: false, error: `List error: ${this.message(error)}` };
    }
  }

  async checkSystemHealth(): Promise<FileSystemResult<{ healthy: number, corrupted: number; }>> {
    try {
      const { layout, metadata } = await this.loadState();
      let healthy = 0;
      let corrupted = 0;

      for (const entry of Object.values(metadata.f)) {
        let ok = true;
        for (let index = 0; index < entry.c.length; index++) {
          if (!(await this.readChunk(layout, entry, index))) {
            ok = false;
            break;
          }
        }
        if (ok) {
          healthy++;
        } else {
          corrupted++;
        }
      }

      return { success: true, data: { healthy, corrupted } };
    } catch (error) {
      return { success: false, error: `Health check error: ${this.message(error)}` };
    }
  }

  private async loadState(): Promise<{ layout: Layout; metadata: Metadata }> {
    const layout = await this.loadLayout();
    const metadata = await this.loadMetadata(layout);
    return { layout, metadata };
  }

  private async loadLayout(): Promise<Layout> {
    const slots = await Promise.all(
      this.superblockOffsets().map((offset) => this.disk.read(offset, SUPERBLOCK_SLOT_SIZE)),
    );
    const valid = slots
      .map((slot) => this.parseLayout(slot))
      .filter((slot): slot is ValidLayout => slot !== null);

    if (valid.length === 0) {
      if (slots.every((slot) => this.isZeroed(slot))) {
        const layout = this.defaultLayout();
        await this.saveLayout(layout);
        return layout;
      }

      const recovered = this.parseLayout(this.majorityBuffer(slots, SUPERBLOCK_SLOT_SIZE));
      if (!recovered) {
        throw new Error('Filesystem layout corrupted');
      }
      await this.saveLayout(recovered.layout);
      return recovered.layout;
    }

    const winner = this.majorityGroup(valid);
    if (!winner) {
      throw new Error('Filesystem layout corrupted');
    }

    await this.saveLayout(winner[0].layout);
    return winner[0].layout;
  }

  private async loadMetadata(layout: Layout): Promise<Metadata> {
    const slots = await Promise.all(layout.mo.map((offset) => this.disk.read(offset, layout.ms)));
    const valid = slots
      .map((slot) => this.parseMetadata(slot, layout))
      .filter((slot): slot is ValidMetadata => slot !== null);

    if (valid.length === 0) {
      if (slots.every((slot) => this.isZeroed(slot))) {
        const metadata = this.emptyMetadata();
        await this.saveMetadata(layout, metadata);
        return metadata;
      }

      const recovered = this.parseMetadata(this.majorityBuffer(slots, layout.ms), layout);
      if (!recovered) {
        throw new Error('Filesystem metadata corrupted');
      }
      await this.saveMetadata(layout, recovered.metadata);
      return recovered.metadata;
    }

    const generation = Math.max(...valid.map((slot) => slot.metadata.g));
    const newest = valid.filter((slot) => slot.metadata.g === generation);
    const winner = this.majorityGroup(newest);
    if (!winner) {
      throw new Error('Filesystem metadata corrupted');
    }

    await this.saveMetadata(layout, winner[0].metadata);
    return winner[0].metadata;
  }

  private majorityGroup<T extends { checksum: string }>(slots: T[]): T[] | null {
    const groups = new Map<string, T[]>();
    for (const slot of slots) {
      groups.set(slot.checksum, [...(groups.get(slot.checksum) ?? []), slot]);
    }

    const [winner] = Array.from(groups.values()).sort((a, b) => b.length - a.length);
    if (!winner || (groups.size > 1 && winner.length <= slots.length / 2)) {
      return null;
    }
    return winner;
  }

  private async saveLayout(layout: Layout): Promise<void> {
    const slot = this.serializeSlot(SUPERBLOCK_MAGIC, layout, SUPERBLOCK_SLOT_SIZE);
    await Promise.all(this.superblockOffsets().map((offset) => this.disk.write(offset, slot)));
  }

  private async saveMetadata(layout: Layout, metadata: Metadata): Promise<void> {
    const slot = this.serializeSlot(METADATA_MAGIC, metadata, layout.ms);
    await Promise.all(layout.mo.map((offset) => this.disk.write(offset, slot)));
  }

  private serializeSlot(magic: string, payload: unknown, slotSize: number): Buffer {
    const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
    if (SLOT_HEADER_SIZE + payloadBytes.length > slotSize) {
      throw new Error('Metadata too large');
    }

    const slot = Buffer.alloc(slotSize);
    slot.write(magic, 0, 4, 'ascii');
    slot.writeUInt32LE(payloadBytes.length, 4);
    slot.write(this.checksum(payloadBytes), 8, CHECKSUM_LENGTH, 'ascii');
    payloadBytes.copy(slot, SLOT_HEADER_SIZE);
    return slot;
  }

  private parseLayout(slot: Buffer): ValidLayout | null {
    const parsed = this.parseSlot(slot, SUPERBLOCK_MAGIC);
    if (!parsed) {
      return null;
    }

    const layout = this.parseLayoutPayload(parsed.payload);
    return layout ? { layout, checksum: parsed.checksum } : null;
  }

  private parseMetadata(slot: Buffer, layout: Layout): ValidMetadata | null {
    const parsed = this.parseSlot(slot, METADATA_MAGIC);
    if (!parsed) {
      return null;
    }

    const metadata = this.parseMetadataPayload(parsed.payload, layout);
    return metadata ? { metadata, checksum: parsed.checksum } : null;
  }

  private parseSlot(slot: Buffer, magic: string): { payload: unknown; checksum: string } | null {
    try {
      if (slot.toString('ascii', 0, 4) !== magic) {
        return null;
      }

      const length = slot.readUInt32LE(4);
      if (length === 0 || SLOT_HEADER_SIZE + length > slot.length) {
        return null;
      }

      const expected = slot.toString('ascii', 8, SLOT_HEADER_SIZE);
      if (!/^[0-9a-f]{16}$/.test(expected)) {
        return null;
      }

      const payloadBytes = slot.subarray(SLOT_HEADER_SIZE, SLOT_HEADER_SIZE + length);
      if (this.checksum(payloadBytes) !== expected) {
        return null;
      }

      return { payload: JSON.parse(payloadBytes.toString('utf8')), checksum: expected };
    } catch {
      return null;
    }
  }

  private parseLayoutPayload(value: unknown): Layout | null {
    if (!this.isRecord(value) || value.m !== LAYOUT_MAGIC) {
      return null;
    }
    if (!this.isPositiveInteger(value.ds) || !Array.isArray(value.mo) || !this.isPositiveInteger(value.ms)) {
      return null;
    }
    if (!Array.isArray(value.ps) || !this.isPositiveInteger(value.pl)) {
      return null;
    }
    if (value.ds !== this.disk.size() || value.mo.length !== REPLICA_COUNT || value.ps.length !== REPLICA_COUNT) {
      return null;
    }
    if (!value.mo.every((offset) => this.isNonNegativeInteger(offset)) || !value.ps.every((offset) => this.isNonNegativeInteger(offset))) {
      return null;
    }

    return {
      m: LAYOUT_MAGIC,
      ds: value.ds,
      mo: value.mo,
      ms: value.ms,
      ps: value.ps,
      pl: value.pl,
    };
  }

  private parseMetadataPayload(value: unknown, layout: Layout): Metadata | null {
    if (!this.isRecord(value) || value.m !== METADATA_PAYLOAD_MAGIC) {
      return null;
    }
    if (!this.isNonNegativeInteger(value.g) || !this.isNonNegativeInteger(value.n) || !this.isRecord(value.f)) {
      return null;
    }
    if (value.n > layout.pl) {
      return null;
    }

    const files: Record<string, FileEntry> = {};
    for (const [filename, rawEntry] of Object.entries(value.f)) {
      if (filename.length === 0) {
        return null;
      }

      const entry = this.parseFileEntry(rawEntry, layout);
      if (!entry) {
        return null;
      }
      files[filename] = entry;
    }

    return { m: METADATA_PAYLOAD_MAGIC, g: value.g, n: value.n, f: files };
  }

  private parseFileEntry(value: unknown, layout: Layout): FileEntry | null {
    if (!this.isRecord(value) || !this.isNonNegativeInteger(value.s) || !this.isNonNegativeInteger(value.b)) {
      return null;
    }
    if (!Array.isArray(value.c) || value.c.some((checksum) => typeof checksum !== 'string' || !/^[0-9a-f]{16}$/.test(checksum))) {
      return null;
    }

    const chunks = Math.ceil(value.s / CHUNK_SIZE);
    if (value.c.length !== chunks || value.b + chunks * CHUNK_SIZE > layout.pl) {
      return null;
    }

    return { s: value.s, b: value.b, c: value.c };
  }

  private async readChunk(layout: Layout, entry: FileEntry, index: number): Promise<Buffer | null> {
    const expected = entry.c[index];
    const length = this.chunkLength(entry.s, index);
    const badOffsets: number[] = [];
    let valid: Buffer | null = null;

    for (let replica = 0; replica < REPLICA_COUNT; replica++) {
      const offset = this.chunkOffset(layout, replica, entry.b, index);
      try {
        const data = await this.disk.read(offset, length);
        if (this.checksum(data) === expected) {
          valid = Buffer.from(data);
        } else {
          badOffsets.push(offset);
        }
      } catch {
        badOffsets.push(offset);
      }
    }

    if (!valid) {
      return null;
    }

    await Promise.all(badOffsets.map((offset) => this.disk.write(offset, valid as Buffer)));
    return valid;
  }

  private contentChunk(content: Buffer, index: number): Buffer {
    const start = index * CHUNK_SIZE;
    return content.subarray(start, Math.min(start + CHUNK_SIZE, content.length));
  }

  private chunkOffset(layout: Layout, replica: number, baseOffset: number, chunkIndex: number): number {
    return layout.ps[replica] + baseOffset + chunkIndex * CHUNK_SIZE;
  }

  private chunkLength(fileSize: number, chunkIndex: number): number {
    return Math.min(CHUNK_SIZE, fileSize - chunkIndex * CHUNK_SIZE);
  }

  private defaultLayout(): Layout {
    const dataEnd = this.disk.size() - SUPERBLOCK_SLOT_SIZE;
    const poolSize = this.alignDown(Math.floor((dataEnd - DATA_START) / REPLICA_COUNT), CHUNK_SIZE);

    return {
      m: LAYOUT_MAGIC,
      ds: this.disk.size(),
      mo: [8 * 1024, 72 * 1024, 136 * 1024],
      ms: METADATA_SLOT_SIZE,
      ps: [DATA_START, DATA_START + poolSize, DATA_START + poolSize * 2],
      pl: poolSize,
    };
  }

  private superblockOffsets(): number[] {
    return [0, 4 * 1024, this.disk.size() - SUPERBLOCK_SLOT_SIZE];
  }

  private majorityBuffer(slots: Buffer[], size: number): Buffer {
    const recovered = Buffer.alloc(size);
    const counts = new Uint8Array(256);

    for (let index = 0; index < size; index++) {
      counts.fill(0);
      let bestByte = 0;
      let bestCount = 0;

      for (const slot of slots) {
        const byte = slot[index];
        const count = ++counts[byte];
        if (count > bestCount) {
          bestByte = byte;
          bestCount = count;
        }
      }
      recovered[index] = bestByte;
    }

    return recovered;
  }

  private alignDown(value: number, alignment: number): number {
    return Math.floor(value / alignment) * alignment;
  }

  private checksum(data: Buffer): string {
    return crypto.createHash('sha256').update(data).digest('hex').slice(0, CHECKSUM_LENGTH);
  }

  private emptyMetadata(): Metadata {
    return { m: METADATA_PAYLOAD_MAGIC, g: 0, n: 0, f: {} };
  }

  private isZeroed(data: Buffer): boolean {
    return data.every((byte) => byte === 0);
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private isNonNegativeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
  }

  private isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value > 0;
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
