import { type Job, UnrecoverableError } from 'bullmq';
import { RequestContext } from '../../shared/context/request-context.js';
import type { UnverifiedAccountsCleanupService } from '../auth/unverified-accounts-cleanup.service.js';
import type { ExpiredHoldsService } from '../bookings/expired-holds.service.js';
import { MaintenanceJob } from './maintenance.constants.js';
import { MaintenanceProcessor } from './maintenance.processor.js';

describe('MaintenanceProcessor', () => {
  const result = {
    cutoff: '2026-11-17T10:00:00.000Z',
    deleted: 3,
    batches: 1,
    truncated: false,
  };

  function setup() {
    const purge = vi.fn(() => {
      // Runs inside a context opened for the job.
      expect(RequestContext.requestId()).toBe('job-42');
      return Promise.resolve(result);
    });
    const sweep = vi.fn(() => {
      expect(RequestContext.requestId()).toBe('job-42');
      return Promise.resolve({ expired: 2 });
    });
    const processor = new MaintenanceProcessor(
      { purge } as unknown as UnverifiedAccountsCleanupService,
      { sweep } as unknown as ExpiredHoldsService,
    );
    return { processor, purge, sweep };
  }

  const job = (name: string) =>
    ({ id: '42', name, attemptsMade: 0, data: {} }) as unknown as Job;

  it('runs the purge and returns its result (stored on the job)', async () => {
    const { processor, purge } = setup();

    await expect(
      processor.process(job(MaintenanceJob.PURGE_UNVERIFIED_CUSTOMERS)),
    ).resolves.toEqual(result);
    expect(purge).toHaveBeenCalledOnce();
  });

  it('runs the hold sweep (F07)', async () => {
    const { processor, sweep } = setup();

    await expect(
      processor.process(job(MaintenanceJob.EXPIRE_HOLDS)),
    ).resolves.toEqual({ expired: 2 });
    expect(sweep).toHaveBeenCalledOnce();
  });

  it('fails an unknown job without retries', async () => {
    const { processor } = setup();

    await expect(processor.process(job('mystery'))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
  });
});
