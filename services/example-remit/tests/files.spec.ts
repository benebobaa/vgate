import { FileRefused } from '@vgate/framework/batch/file.ts';
import { expect, test, transferIdFor } from '../support/fixtures.ts';

test.describe.configure({ mode: 'parallel' });

// The inbound folder, from the test's side: a test cannot drop a file the clearing house would never send. (The outbound
// folder is the service's: a test only checks what it wrote, and the settlement tests do.)
test.describe('drop folder formats', () => {
  test('[FILES-CONTRACT] the inbound folder refuses a CSV its format rejects', async ({ files, unique }) => {
    const id = transferIdFor(unique('files'));
    const row = { transferId: id, valueDate: '2030-01-15', amount: '10.00', fee: '0.50', status: 'SETTLED' };
    const name = `${unique('recon')}.csv`;
    for (const bad of [
      { ...row, status: 'PENDING' },
      { ...row, amount: '10' },
      { ...row, fee: 'free' },
      { ...row, valueDate: '15/01/2030' },
      { ...row, transferId: 'TR-1' },
    ])
      await expect(files.drop('inbound', name, [bad])).rejects.toThrow(FileRefused);
    expect(await files.list('inbound')).not.toContain(name);
  });
});
