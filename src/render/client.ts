// RenderClient: the main-thread side of the render protocol. It is the engine's CommitSink and owns the
// pending-until-ack list, so a committed shape stays visible on the active layer until the committed canvas shows it (2.5).
import type { ActiveArena } from '../core/arena';
import type { CommitSink } from '../engine/engine';
import type { AffectParams } from './affects';
import { packBatch, unpackBatch, type Shape } from './batch';
import type { FromWorker, ToWorker } from './protocol';

const HOVER_MAX = 64;
export const EXPORT_TIMEOUT_MS = 60_000;

export class RenderClient implements CommitSink {
  private nextBatch = 1;
  private readonly inflight = new Map<number, Shape[]>();
  /** Shapes handed off but not yet acked; the active renderer draws them. Rebuilt only when it changes. */
  pending: Shape[] = [];
  ready = false;
  /** Repeat: a stamp arrived from the worker, or it asks for the held stamps to be committed. */
  onRepeatClone: ((shape: Shape) => void) | null = null;
  onRepeatCommit: (() => void) | null = null;
  /** What undo and redo can do, whenever it changes. */
  /** Autosave status of the open page. */
  onSave: ((state: 'saving' | 'saved' | 'error', message?: string) => void) | null = null;
  onHistory: ((canUndo: boolean, canRedo: boolean) => void) | null = null;

  private hover_ = new Float32Array(HOVER_MAX * 3);
  private hoverN = 0;
  private affectsOn = new Set<string>();
  private nextExport = 1;
  private nextFlush = 1;
  private readonly flushes = new Map<number, { resolve(r: { revision: number }): void; reject(e: Error): void }>();
  private readonly opens = new Map<string, { resolve(r: { empty: boolean }): void; reject(e: Error): void }>();
  private readonly exports = new Map<number, { resolve(b: Blob): void; reject(e: Error): void }>();

  /**
   * @param send transport (worker.postMessage, or a direct call into a local RenderHost)
   * @param transfer true across a real worker: buffers are detached on send, so a copy is kept for the pending draw
   * @param onChange called when pending shrinks, so the active layer can erase it
   */
  constructor(
    private readonly send: (m: ToWorker, transfer?: Transferable[]) => void,
    /** Mutable: the bootstrap clears it when it falls back to the local host, which never detaches buffers. */
    public transfer: boolean,
    private readonly onChange: () => void,
  ) {}

  onMessage(m: FromWorker): void {
    if (m.type === 'ready') this.ready = true;
    else if (m.type === 'alive') return; // handled by the bootstrap, before the canvas is transferred
    else if (m.type === 'error') console.error(`render worker: ${m.message}`);
    else if (m.type === 'repeatClone') for (const s of unpackBatch(m.buffer)) this.onRepeatClone?.(s);
    else if (m.type === 'repeatCommit') this.onRepeatCommit?.();
    else if (m.type === 'pageState') {
      const open = m.pageId ? this.opens.get(m.pageId) : undefined;
      if (open && m.pageId) this.opens.delete(m.pageId);
      if (m.state === 'opened') open?.resolve({ empty: m.empty ?? true });
      else if (m.state === 'error' && open) open.reject(new Error(m.message ?? 'could not open the page'));
      else this.onSave?.(m.state, m.message);
    } else if (m.type === 'pageFlushed') {
      const f = this.flushes.get(m.id);
      this.flushes.delete(m.id);
      if (m.error) f?.reject(new Error(m.error));
      else f?.resolve({ revision: m.revision });
    } else if (m.type === 'historyState') this.onHistory?.(m.canUndo, m.canRedo);
    else if (m.type === 'exportResult' || m.type === 'exportError') {
      const p = this.exports.get(m.id);
      this.exports.delete(m.id);
      if (m.type === 'exportResult') p?.resolve(m.blob);
      else p?.reject(new Error(m.message));
    }
    else if (m.type === 'commitAck' && this.inflight.delete(m.batchId)) {
      this.pending = [...this.inflight.values()].flat();
      this.onChange();
    }
  }

  commit(a: ActiveArena, recs: Int32Array, n: number): void {
    const buffer = packBatch(a, recs, n);
    const batchId = this.nextBatch++;
    const shapes = unpackBatch(this.transfer ? buffer.slice(0) : buffer);
    this.inflight.set(batchId, shapes);
    this.pending = [...this.inflight.values()].flat();
    this.send({ type: 'commit', batchId, buffer }, this.transfer ? [buffer] : undefined);
  }

  hover(x: number, y: number, t: number): void {
    if (this.hoverN === HOVER_MAX) this.flush();
    const o = 3 * this.hoverN++;
    this.hover_[o] = x;
    this.hover_[o + 1] = y;
    this.hover_[o + 2] = t;
  }

  /** Sends the coalesced hover batch (at most one message per tick, 7.2). */
  flush(): void {
    if (this.hoverN === 0) return;
    const samples = this.hover_.slice(0, 3 * this.hoverN);
    this.hoverN = 0;
    this.send({ type: 'hover', samples }, this.transfer ? [samples.buffer] : undefined);
  }

  /** Once per frame, after input is drained. Affects such as Limit need the in-flight count every frame. */
  tick(activeCount: number): void {
    this.flush();
    if (this.affectsOn.size > 0) this.send({ type: 'tick', activeCount });
  }

  setAffect(id: string, on: boolean, params?: AffectParams): void {
    if (on) this.affectsOn.add(id);
    else this.affectsOn.delete(id);
    this.send({ type: 'affect', id, on, params });
  }

  get hasAffects(): boolean {
    return this.affectsOn.size > 0;
  }

  isAffectOn(id: string): boolean {
    return this.affectsOn.has(id);
  }

  /** Pointer or key event for the committed affects that react to it. */
  event(name: 'down' | 'key', code?: string): void {
    if (this.affectsOn.size > 0) this.send({ type: 'event', name, code });
  }

  /**
   * Serializes the committed log in the render thread. Call it synchronously from the user gesture when the result feeds the
   * clipboard: the promise form of ClipboardItem keeps Safari's user activation (3.4.4).
   */
  export(format: 'png' | 'svg' | 'pdf' | 'thumb', { scale = 1, transparent = false } = {}): Promise<Blob> {
    const id = this.nextExport++;
    return new Promise((resolve, reject) => {
      // a worker that dies or never answers must not leave the caller (the dialog's busy state) waiting for ever
      const timer = setTimeout(() => {
        if (this.exports.delete(id)) reject(new Error('The export took too long. Try again.'));
      }, EXPORT_TIMEOUT_MS);
      this.exports.set(id, {
        resolve: (b) => { clearTimeout(timer); resolve(b); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send({ type: 'export', id, format, scale, transparent });
    });
  }

  /**
   * Opens a page: the render side saves the page it was showing, loads this one and answers. Resolves with whether the page was
   * empty. Commits sent meanwhile are held until the page is loaded, so they land on the right page.
   */
  openPage(page: { pageId: string; width: number; height: number; background: number }): Promise<{ empty: boolean }> {
    this.dropPending(); // shapes in flight belonged to the page being left
    return new Promise((resolve, reject) => {
      this.opens.set(page.pageId, { resolve, reject });
      this.send({ type: 'page', op: 'open', ...page });
    });
  }

  /** Writes pending changes now. Resolves once they are stored, with the page's change counter; rejects if the write failed (the data stays queued for retry). */
  flushPage(): Promise<{ revision: number }> {
    const id = this.nextFlush++;
    return new Promise((resolve, reject) => {
      this.flushes.set(id, { resolve, reject });
      this.send({ type: 'page', op: 'flush', id });
    });
  }

  /** Pointer gesture boundaries for the undo history. Ordered with commits: send begin before the stroke, end after its commit. */
  historyBegin(): void {
    this.send({ type: 'history', op: 'begin' });
  }
  historyEnd(): void {
    this.send({ type: 'history', op: 'end' });
  }
  undo(): void {
    this.send({ type: 'history', op: 'undo' });
  }
  redo(): void {
    this.send({ type: 'history', op: 'redo' });
  }

  resize(w: number, h: number, dpr: number): void {
    this.send({ type: 'resize', w, h, dpr });
  }

  /** Forgets batches that were handed off but not acked, and tells the active layer to erase them. Late acks are ignored. */
  /** The render side was replaced: what was in flight there will never be answered. */
  backendLost(): void {
    this.dropPending();
    for (const waiting of [this.exports, this.flushes, this.opens]) {
      for (const p of waiting.values()) p.reject(new Error('The renderer restarted. Try again.'));
      waiting.clear();
    }
  }

  dropPending(): void {
    this.inflight.clear();
    this.pending = [];
    this.onChange();
  }

  clear(): void {
    this.dropPending(); // cleared strokes must not stay visible on the active layer until the worker acks them
    this.send({ type: 'clear' });
  }
}
