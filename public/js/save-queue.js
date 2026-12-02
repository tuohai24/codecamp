/* 单飞保存：旧响应不能覆盖更新后的编辑状态，发布可等待到最新版本。 */
export class SaveQueue {
  constructor(writer, onState = () => {}) {
    this.writer = writer;
    this.onState = onState;
    this.revision = 0;
    this.savedRevision = 0;
    this.inFlight = null;
  }

  get dirty() { return this.revision !== this.savedRevision; }

  touch() {
    this.revision += 1;
    this.onState('dirty', this.revision);
  }

  /**
   * @param snapshot 传给 writer 的快照（约定传函数，保证写的时候取最新值）
   * @param {{force?: boolean}} opts force=true 时即使没有标记 dirty 也真正写一次
   *   （Scratch 的「保存」必须强制向编辑器取一次工程，不能只看 dirty）
   */
  async save(snapshot, { force = false } = {}) {
    let need = force;
    while (this.inFlight || this.dirty || need) {
      if (!this.inFlight && (this.dirty || need)) {
        need = false;
        const revision = this.revision;
        this.onState('saving', revision);
        const tracked = Promise.resolve()
          .then(() => this.writer(snapshot, revision))
          .then((result) => {
            this.savedRevision = revision;
            this.onState(this.savedRevision === this.revision ? 'saved' : 'dirty', this.revision);
            return result;
          })
          .catch((error) => {
            this.onState('error', this.revision);
            throw error;
          })
          .finally(() => {
            if (this.inFlight === tracked) this.inFlight = null;
          });
        this.inFlight = tracked;
      }
      await this.inFlight;
    }
    return true;
  }
}
