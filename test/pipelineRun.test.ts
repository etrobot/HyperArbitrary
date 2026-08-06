import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseClient } from '../backend/src/db/client.js';
import { PipelineRunRepository } from '../backend/src/repositories/pipelineRuns.js';

test('pipeline repository can restore the latest run', () => {
  const database = new DatabaseClient(':memory:');
  try {
    const repository = new PipelineRunRepository(database);
    assert.equal(repository.latest(), null);

    const first = repository.create({ symbols: ['BTC'] }, 100);
    repository.update(first, { status: 'completed', stage: 'completed', progress: 1 });
    const second = repository.create({ symbols: ['ETH'] }, 200);
    repository.update(second, { status: 'completed', stage: 'completed', progress: 1 });

    database.db.prepare('UPDATE pipeline_runs SET updated_at = ? WHERE id = ?').run(100, first);
    database.db.prepare('UPDATE pipeline_runs SET updated_at = ? WHERE id = ?').run(200, second);

    const latest = repository.latest();
    assert.equal(latest?.id, second);
    assert.equal(latest?.status, 'completed');
    assert.deepEqual(latest?.symbols, ['ETH']);
  } finally {
    database.close();
  }
});
