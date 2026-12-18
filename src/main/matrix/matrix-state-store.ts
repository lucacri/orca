// Which Matrix events were already handled, kept on disk so a restart or a repeated sync never runs one twice.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const KEEP_MS = 48 * 60 * 60 * 1000
const MAX_PER_ACCOUNT = 5000

type StateFile = { version: 1; claimed: Record<string, Record<string, number>> }

export class MatrixStateStore {
  private state: StateFile = { version: 1, claimed: {} }
  private loaded: Promise<void> | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(readonly path: string) {}

  load(): Promise<void> {
    this.loaded ??= readFile(this.path, 'utf8')
      .then((text) => {
        const parsed: StateFile = JSON.parse(text)
        if (parsed?.version === 1 && parsed.claimed && typeof parsed.claimed === 'object') {
          this.state = parsed
        }
      })
      // A missing or damaged file only forgets claims; the age limit still bounds replays.
      .catch(() => undefined)
    return this.loaded
  }

  /** True the first time an event is seen. The claim is on disk before the caller acts on it. */
  async claim(accountId: string, eventId: string, now: number): Promise<boolean> {
    await this.load()
    const claimed = (this.state.claimed[accountId] ??= {})
    if (Object.hasOwn(claimed, eventId)) {
      return false
    }
    // Insertion order is age order, so the oldest go first when over the cap.
    let over = Object.keys(claimed).length + 1 - MAX_PER_ACCOUNT
    for (const id of Object.keys(claimed)) {
      if (now - claimed[id] > KEEP_MS || over > 0) {
        delete claimed[id]
        over -= 1
      }
    }
    claimed[eventId] = now
    await this.flush()
    return true
  }

  /** Undoes a claim whose delivery failed before anything ran. */
  async release(accountId: string, eventId: string): Promise<void> {
    delete this.state.claimed[accountId]?.[eventId]
    await this.flush()
  }

  async purge(accountId: string): Promise<void> {
    await this.load()
    delete this.state.claimed[accountId]
    await this.flush()
  }

  private flush(): Promise<void> {
    const run = this.writing.then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      const tmp = `${this.path}.tmp`
      await writeFile(tmp, JSON.stringify(this.state), { mode: 0o600 })
      await rename(tmp, this.path)
    })
    this.writing = run.catch(() => undefined)
    return run
  }
}
