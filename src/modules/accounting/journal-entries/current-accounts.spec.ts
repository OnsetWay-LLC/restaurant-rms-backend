/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import { JournalEntriesService } from './journal-entries.service';

/*
 * Owner setting `protect_current_accounts` (1108 / 2105 in manual
 * entries). Unit test of the guard only: no database.
 */
function service(protect: boolean, currentIds: string[]): any {
  const instance: any = Object.create(JournalEntriesService.prototype);

  instance.fiscalService = {
    getSettingsRow: () =>
      Promise.resolve({ protect_current_accounts: protect }),
  };
  instance.journalEntriesRepository = {
    findCurrentAccountIds: (_trx: unknown, ids: string[]) =>
      Promise.resolve(ids.filter((id) => currentIds.includes(id))),
  };

  return instance;
}

describe('JournalEntriesService.assertCurrentAccountsAllowed', () => {
  it('allows current accounts while the setting is off', async () => {
    await expect(
      service(false, ['cur']).assertCurrentAccountsAllowed({}, ['cur'], false),
    ).resolves.toBeUndefined();
  });

  it('refuses a manual entry on a current account when on', async () => {
    await expect(
      service(true, ['cur']).assertCurrentAccountsAllowed(
        {},
        ['cur', 'x'],
        false,
      ),
    ).rejects.toMatchObject({
      response: { code: 'CURRENT_ACCOUNT_PROTECTED' },
    });
  });

  it('allows other accounts when on', async () => {
    await expect(
      service(true, ['cur']).assertCurrentAccountsAllowed({}, ['x'], false),
    ).resolves.toBeUndefined();
  });

  it('exempts opening entries', async () => {
    await expect(
      service(true, ['cur']).assertCurrentAccountsAllowed({}, ['cur'], true),
    ).resolves.toBeUndefined();
  });
});
