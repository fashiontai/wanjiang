import { PGlite } from '@electric-sql/pglite';
import type { WorkEvent } from '../../shared/model.ts';

/** 事件日志：只追加。全部状态都能从它重新算出来。 */
export class EventStore {
  private readonly db: PGlite;
  private tail: Promise<void> = Promise.resolve();

  private constructor(db: PGlite) {
    this.db = db;
  }

  static async open(dir: string): Promise<EventStore> {
    const db = new PGlite(dir);
    await db.exec(`
      create table if not exists events (
        seq bigint primary key,
        at bigint not null,
        type text not null,
        task_id text,
        agent_id text,
        body jsonb not null
      );
      create index if not exists events_task on events (task_id, seq);
    `);
    return new EventStore(db);
  }

  async load(): Promise<WorkEvent[]> {
    const { rows } = await this.db.query<{
      seq: string;
      at: string;
      task_id: string | null;
      agent_id: string | null;
      body: object;
    }>('select seq, at, task_id, agent_id, body from events order by seq');
    return rows.map(
      (r) =>
        ({
          ...r.body,
          seq: Number(r.seq),
          at: Number(r.at),
          taskId: r.task_id,
          agentId: r.agent_id,
        }) as WorkEvent,
    );
  }

  /** 按调用顺序写入，写完才返回 */
  append(event: WorkEvent): Promise<void> {
    const { seq, at, taskId, agentId, ...body } = event;
    const done = this.tail.then(async () => {
      await this.db.query(
        'insert into events (seq, at, type, task_id, agent_id, body) values ($1, $2, $3, $4, $5, $6)',
        [seq, at, event.type, taskId, agentId, JSON.stringify(body)],
      );
    });
    this.tail = done.catch(() => {});
    return done;
  }

  async close(): Promise<void> {
    await this.tail;
    await this.db.close();
  }
}
