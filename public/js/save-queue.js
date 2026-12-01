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

  async save(snapshot) {
    while (this.inFlight || this.dirty) {
      if (!this.inFlight && this.dirty) {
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
