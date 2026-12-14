import { expect, test } from '@playwright/test';
import type { InterviewSession } from '../../src/domain';
import type { SemanticInterviewSession } from '../../src/semantic-session';
import { migrateSemantic13ToKnownFact14 } from '../../src/known-fact-session';
import { revisionHistoryKey } from '../../src/storage';
import { syntheticPinned12Session, syntheticSemanticSession } from './synthetic-session';
import {
  clearLocalState,
  installIdbFaultInjection,
  listLegacyArchiveKeys,
  listRevisionHistoryKeys,
  listStoredSessionIds,
  openPrivateReview,
  openSeededInterviewOnLastQuestion,
  overwriteLegacyArchive,
  overwriteRevisionHistory,
  overwriteStoredSession,
  putRawSession,
  readLegacyArchive,
  readRevisionHistory,
  readStoredAnswer,
  readStoredSession,
  setIdbFault,
  startFreshInterview,
} from './fault-injection.mjs';

function syntheticSession(sessionId = 'synthetic-valid-session', clientLabel = 'Synthetic Browser Test'): Promise<SemanticInterviewSession> {
  return syntheticSemanticSession({ sessionId, clientLabel, currentQuestionId: 'must-have' });
}

async function importSessionFile(page: import('@playwright/test').Page, session: unknown): Promise<void> {
  await page.locator('#import-file').waitFor({ state: 'attached' });
  await page.evaluate(({ json }) => {
    const input = document.querySelector('#import-file');
    if (!(input instanceof HTMLInputElement)) throw new Error('Import input not found.');
    const file = new File([json], 'synthetic-import.json', { type: 'application/json' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, { json: JSON.stringify(session) });
}

test.beforeEach(async ({ page }) => {
  await installIdbFaultInjection(page);
  await clearLocalState(page);
});

test('forced IndexedDB open failure shows storage recovery and retry succeeds', async ({ page }) => {
  await putRawSession(page, await syntheticSession('seed-session'));
  await setIdbFault(page, { blockOpen: true, blockRead: false });
  await page.reload();

  await expect(page.getByText('Storage unavailable')).toBeVisible();
  await expect(page.getByText('Local interviews could not be read.')).toBeVisible();
  await expect(page.getByText('No saved interviews yet.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New interview' })).toBeDisabled();

  await setIdbFault(page, { blockOpen: false, blockRead: false });
  await page.getByRole('button', { name: 'Retry local storage' }).click();
  await expect(page.getByRole('button', { name: /Synthetic Browser Test/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New interview' })).toBeEnabled();
});

test('outgoing flush failure blocks leaving the interview and keeps active session recoverable', async ({ page }) => {
  await openSeededInterviewOnLastQuestion(page, 'Active Session', await syntheticSession('seed-active-session', 'Active Session'));
  await setIdbFault(page, { blockWrite: true });
  await page.locator('#answer').fill('Dirty active edit');
  const home = page.getByRole('button', { name: 'Home', exact: true });

  await home.click();
  await expect(home).toBeEnabled();
  await expect(home).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#answer')).toHaveValue('Dirty active edit');
  await expect(page.locator('[data-save-alert]')).toContainText('Local save failed');
  await expect(page.getByRole('button', { name: 'New interview' })).toHaveCount(0);

  await setIdbFault(page, { blockWrite: false });
  await home.click();
  await expect(page.getByRole('button', { name: /Active Session/ })).toBeVisible();
  const recovered = await readStoredSession(page, 'seed-active-session');
  expect(recovered?.answers['must-have']?.value).toBe('Dirty active edit');
});

test('repeated failed Home attempts do not silently drop the active interview', async ({ page }) => {
  await putRawSession(page, await syntheticSession('session-a', 'Active Session'));
  await putRawSession(page, await syntheticSession('session-b', 'Other Session'));
  await page.reload();
  await page.getByRole('button', { name: /Active Session/ }).click();
  await setIdbFault(page, { blockWrite: true });
  await page.locator('#answer').fill('Still mine');
  const home = page.getByRole('button', { name: 'Home', exact: true });
  const idsBefore = (await listStoredSessionIds(page)).sort();
  const activeBefore = await readStoredSession(page, 'session-a');
  const otherBefore = await readStoredSession(page, 'session-b');

  await home.click();
  await expect(home).toBeEnabled();
  await expect(home).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#answer')).toHaveValue('Still mine');
  await expect(page.getByRole('button', { name: 'New interview' })).toHaveCount(0);

  await home.click();
  await expect(home).toBeEnabled();
  await expect(home).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#answer')).toHaveValue('Still mine');
  await expect(page.getByRole('button', { name: 'New interview' })).toHaveCount(0);
  await expect(page.locator('[data-save-alert]')).toContainText('Local save failed');

  expect((await listStoredSessionIds(page)).sort()).toEqual(idsBefore);
  expect(await readStoredSession(page, 'session-a')).toEqual(activeBefore);
  expect(await readStoredSession(page, 'session-b')).toEqual(otherBefore);
});

test('failed Home save keeps the dirty interview open and recoverable', async ({ page }) => {
  await openSeededInterviewOnLastQuestion(page, 'Active Session', await syntheticSession('seed-active-session', 'Active Session'));
  await setIdbFault(page, { blockWrite: true });
  await page.locator('#answer').fill('Dirty active edit');
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.locator('#answer')).toHaveValue('Dirty active edit');
  await expect(page.locator('[data-save-alert]')).toContainText('Local save failed');
  expect(await readStoredAnswer(page, 'seed-active-session')).not.toBe('Dirty active edit');
});

test('Presentation interview Home requires consent and keeps private Home closed on cancel or failed save', async ({ page }) => {
  await putRawSession(page, await syntheticSession('presentation-home-other', 'OTHER PRIVATE HOME LABEL'));
  await startFreshInterview(page, 'Presentation Home Origin');
  await page.locator('#answer').fill('PRIVATE PRESENTATION HOME EDIT');
  await setIdbFault(page, { blockWrite: true });
  await page.getByRole('button', { name: 'Presentation view', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Exit presentation' })).toBeVisible();

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  const stay = page.getByRole('button', { name: 'Stay in presentation view' });
  await expect(stay).toBeEnabled();
  await expect(stay).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Return to private Home?' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New interview' })).toHaveCount(0);
  await expect(page.getByText('OTHER PRIVATE HOME LABEL')).toHaveCount(0);
  await stay.click();
  await expect(page.getByRole('heading', { name: 'Return to private Home?' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Exit presentation' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New interview' })).toHaveCount(0);
  const interviewHome = page.getByRole('button', { name: 'Home', exact: true });
  await expect(interviewHome).toBeEnabled();
  await expect(interviewHome).toBeFocused();

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Exit to private Home' }).click();
  await expect(page.getByRole('button', { name: 'New interview' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Exit presentation' })).toBeVisible();
  await expect(page.locator('[data-save-alert]')).toContainText('Local save failed');
  await expect(interviewHome).toBeEnabled();
  await expect(interviewHome).toBeFocused();

  await setIdbFault(page, { blockWrite: false });
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Exit to private Home' }).click();
  await expect(page.getByRole('button', { name: 'New interview' })).toBeVisible();
});

test('Presentation review Home requires consent and keeps private review closed on cancel or failed save', async ({ page }) => {
  const origin = await syntheticSession('presentation-review-origin', 'Presentation Review Origin');
  await putRawSession(page, await syntheticSession('presentation-review-other', 'OTHER PRIVATE REVIEW LABEL'));
  await openSeededInterviewOnLastQuestion(page, 'Presentation Review Origin', origin);
  await setIdbFault(page, { blockWrite: true });
  await page.locator('#answer').fill('PRIVATE REVIEW HOME EDIT');
  await page.getByRole('button', { name: 'Review interview' }).click();
  await expect(page.getByText('Presentation read-back')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete local session' })).toHaveCount(0);
  await expect(page.getByText('OTHER PRIVATE REVIEW LABEL')).toHaveCount(0);

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  const stay = page.getByRole('button', { name: 'Stay in presentation view' });
  await expect(stay).toBeEnabled();
  await expect(stay).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Return to private Home?' })).toBeVisible();
  await stay.click();
  await expect(page.getByRole('heading', { name: 'Return to private Home?' })).toHaveCount(0);
  await expect(page.getByText('Presentation read-back')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete local session' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New interview' })).toHaveCount(0);
  const reviewHome = page.getByRole('button', { name: 'Home', exact: true });
  await expect(reviewHome).toBeEnabled();
  await expect(reviewHome).toBeFocused();

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Exit to private Home' }).click();
  await expect(page.getByText('Presentation read-back')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete local session' })).toHaveCount(0);
  await expect(page.locator('[data-save-alert]')).toContainText('Local save failed');
  await expect(page.getByText('OTHER PRIVATE REVIEW LABEL')).toHaveCount(0);
  await expect(reviewHome).toBeEnabled();
  await expect(reviewHome).toBeFocused();

  await setIdbFault(page, { blockWrite: false });
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Exit to private Home' }).click();
  await expect(page.getByRole('button', { name: 'New interview' })).toBeVisible();
});

test('same-ID identical import is a no-op with no revision or history churn', async ({ page }) => {
  const sessionId = 'import-identical-session';
  const current = await syntheticSession(sessionId, 'Identical Import Test');
  await putRawSession(page, current);
  await page.reload();

  const imported = structuredClone(current);
  imported.revisionId = crypto.randomUUID();
  imported.parentRevisionId = crypto.randomUUID();
  imported.updatedAt = '2026-11-02T01:45:00.000Z';
  await importSessionFile(page, imported);
  await expect(page.locator('#answer')).toBeVisible();

  const stored = await readStoredSession(page, sessionId);
  expect(stored.revisionId).toBe(current.revisionId);
  expect(stored.parentRevisionId).toBe(current.parentRevisionId);
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
});


for (const sameRevision of [false, true]) {
  test('real two-tab 1.3→1.4 downgrade guard ' + (sameRevision ? 'same revision' : 'changed revision'), async ({ page }) => {
    const current13 = await syntheticSession('synthetic-cross-tab-14', 'Cross-tab Schema Test');
    await openSeededInterviewOnLastQuestion(page, 'Cross-tab Schema Test', current13);
    const upgraded14 = await migrateSemantic13ToKnownFact14(current13);
    if (sameRevision) {
      // Deliberately defeat the independent revision CAS guard.
      upgraded14.revisionId = current13.revisionId;
      upgraded14.parentRevisionId = current13.parentRevisionId;
    }
    const tabB = await page.context().newPage();
    try {
      await tabB.goto('/');
      await overwriteStoredSession(tabB, upgraded14);
      expect(await readStoredSession(tabB, current13.sessionId)).toEqual(upgraded14);
      await page.locator('#answer').fill('Stale overwrite attempt');
      await expect(page.locator('[data-save-indicator]')).toContainText('Local save failed');
      expect(await readStoredSession(tabB, current13.sessionId)).toEqual(upgraded14);
      expect(await listRevisionHistoryKeys(page)).toEqual([]);
      expect(await listLegacyArchiveKeys(page)).toEqual([]);
    } finally { await tabB.close(); }
  });
}

test('normal 1.3 import cannot overwrite a local 1.4 row with the same session ID', async ({ page }) => {
  const source13 = await syntheticSession('synthetic-import-collision-14', 'Existing 1.4 Row');
  const upgraded14 = await migrateSemantic13ToKnownFact14(source13);
  await putRawSession(page, upgraded14);
  await page.reload();
  const archive = { sessionId: source13.sessionId, marker: 'pre-existing synthetic archive' };
  await overwriteLegacyArchive(page, 'pre-existing-archive', archive);
  const import13 = structuredClone(source13);
  import13.runningNotes = 'Imported 1.3 content must not downgrade stored 1.4';
  await importSessionFile(page, import13);
  await expect(page.getByText('The local interview could not be read, so the imported file was not saved.', { exact: false })).toBeVisible();
  expect(await readStoredSession(page, source13.sessionId)).toEqual(upgraded14);
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
  expect(await listLegacyArchiveKeys(page)).toEqual(['pre-existing-archive']);
  expect(await readLegacyArchive(page, 'pre-existing-archive')).toEqual(archive);
});

test('normal import rejects canonical 1.4 JSON before changing existing mixed rows or archives', async ({ page }) => {
  const existing13 = await syntheticSession('synthetic-import-format-14', 'Keep existing 1.3');
  existing13.knownFacts.push({
    id: 'synthetic-fact', label: 'Existing site', value: 'Yes',
    provenance: 'Synthetic briefing', questionId: 'existing-presence',
  });
  const imported14 = await migrateSemantic13ToKnownFact14(existing13);
  const other14 = await migrateSemantic13ToKnownFact14(await syntheticSession('synthetic-other-14', 'Keep existing 1.4'));
  await putRawSession(page, existing13);
  await putRawSession(page, other14);
  await page.reload();
  const archive = { sessionId: existing13.sessionId, marker: 'pre-existing synthetic archive' };
  await overwriteLegacyArchive(page, 'pre-existing-archive', archive);
  const dialogPromise = page.waitForEvent('dialog');
  await importSessionFile(page, imported14);
  const dialog = await dialogPromise;
  expect(dialog.type()).toBe('alert');
  expect(dialog.message()).toBe('Semantic session contains an unsupported field.');
  await dialog.dismiss();
  expect((await listStoredSessionIds(page)).sort()).toEqual([existing13.sessionId, other14.sessionId].sort());
  expect(await readStoredSession(page, existing13.sessionId)).toEqual(existing13);
  expect(await readStoredSession(page, other14.sessionId)).toEqual(other14);
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
  expect(await listLegacyArchiveKeys(page)).toEqual(['pre-existing-archive']);
  expect(await readLegacyArchive(page, 'pre-existing-archive')).toEqual(archive);
  await expect(page.getByRole('button', { name: /Keep existing 1.3/ })).toBeVisible();
  await expect(page.getByText('Keep existing 1.4 — 1.4 interview (read-only)')).toBeVisible();
});

test('normal import rejects historical pinned 1.2 JSON instead of silently migrating it', async ({ page }) => {
  const historical = await syntheticPinned12Session({ sessionId: 'historical-import-rejected', clientLabel: 'Historical Import' });
  await page.reload();

  const dialogPromise = page.waitForEvent('dialog');
  await importSessionFile(page, historical);
  const dialog = await dialogPromise;
  expect(dialog.type()).toBe('alert');
  expect(dialog.message()).toMatch(/session schema/i);
  await dialog.dismiss();

  expect(await listStoredSessionIds(page)).toEqual([]);
  await expect(page.getByText('No saved interviews yet.')).toBeVisible();
});

test('invalid import is fully rejected before collision handling or storage mutation', async ({ page }) => {
  const sessionId = 'import-invalid-session';
  const current = await syntheticSession(sessionId, 'Invalid Import Test');
  await putRawSession(page, current);
  await page.reload();
  const invalid = structuredClone(current);
  invalid.runningNotes = 'Invalid replacement attempt';
  invalid.packIdentity.digest = '0'.repeat(64);

  const dialogPromise = page.waitForEvent('dialog');
  await importSessionFile(page, invalid);
  const dialog = await dialogPromise;
  expect(dialog.type()).toBe('alert');
  await dialog.dismiss();

  expect(await readStoredSession(page, sessionId)).toEqual(current);
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
  await expect(page.getByRole('button', { name: /Invalid Import Test/ })).toBeVisible();
});

test('different same-ID import defaults to copy and preserves both independent lineages', async ({ page }) => {
  const sessionId = 'import-copy-session';
  const current = await syntheticSession(sessionId, 'Import Copy Test');
  await putRawSession(page, current);
  await page.reload();

  const imported = structuredClone(current);
  imported.runningNotes = 'Imported copy content';
  imported.revisionId = 'imported-foreign-revision';
  imported.parentRevisionId = 'imported-foreign-parent';
  imported.updatedAt = '2026-11-02T01:46:00.000Z';
  await importSessionFile(page, imported);
  await expect(page.getByRole('button', { name: 'Import as copy' })).toBeVisible();
  await expect(page.locator('#import-copy-name-help')).toContainText('displayed interview/client label');
  await expect(page.locator('#import-copy-name-help')).toContainText('#34/#35');
  await expect(page.locator('#import-copy-name-help')).not.toContainText('client/project association');
  const copyName = page.getByRole('textbox', { name: 'Name this copy' });
  const copyButton = page.getByRole('button', { name: 'Import as copy' });
  await expect(copyName).toBeFocused();
  await copyName.fill('temporary distinct name');
  await copyName.fill('');
  await expect(copyButton).toBeDisabled();
  await expect(page.getByText('Enter a distinct interview name.')).toBeVisible();
  await copyName.fill('../unsafe-copy-name');
  await expect(copyButton).toBeDisabled();
  await expect(page.getByText(/cannot contain control characters, path separators/)).toBeVisible();
  // Deterministic shared key: NFKC + collapsed whitespace + locale-independent case.
  await copyName.fill('  IMPORT   copy test  ');
  await expect(copyButton).toBeDisabled();
  await expect(page.getByText('That name is already in use. Choose a different interview name.')).toBeVisible();
  await copyName.fill('Imported copy distinct');
  await expect(copyButton).toBeEnabled();
  // A late validation result from the previous value must not re-enable copy.
  await copyName.fill('');
  await expect(copyButton).toBeDisabled();
  await copyName.fill('Imported copy distinct');
  await expect(copyButton).toBeEnabled();
  await page.keyboard.press('Tab');
  await expect(copyButton).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#answer')).toBeVisible();

  const ids = await listStoredSessionIds(page);
  expect(ids).toHaveLength(2);
  expect(ids).toContain(sessionId);
  const copyId = ids.find((id: string) => id !== sessionId);
  expect(copyId).toBeTruthy();
  const kept = await readStoredSession(page, sessionId);
  const copied = await readStoredSession(page, copyId!);
  expect(kept.revisionId).toBe(current.revisionId);
  expect(copied.sessionId).toBe(copyId);
  expect(copied.sessionId).not.toBe(imported.sessionId);
  expect(copied.revisionId).not.toBe(imported.revisionId);
  expect(copied.parentRevisionId).toBeNull();
  expect(copied.clientLabel).toBe('Imported copy distinct');
  expect(copied.runningNotes).toBe('Imported copy content');
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
});

test('named import copy rejects a name claimed by another tab after preflight', async ({ page }) => {
  const source = await syntheticSession('import-copy-race-session', 'Race Source');
  await putRawSession(page, source);
  await page.reload();
  const imported = structuredClone(source);
  imported.runningNotes = 'Distinct copied content';
  await importSessionFile(page, imported);
  const name = page.getByRole('textbox', { name: 'Name this copy' });
  await name.fill('Race Winner Name');
  const copy = page.getByRole('button', { name: 'Import as copy' });
  await expect(copy).toBeEnabled();

  const concurrent = await syntheticSession('other-tab-session', 'Race Winner Name');
  await page.evaluate(async (row) => {
    const request = indexedDB.open('ldw-interview-facilitator');
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('sessions', 'readwrite');
      transaction.objectStore('sessions').add(row);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
    db.close();
  }, concurrent);
  await copy.click();
  await expect(page.getByText('That interview name was taken in another tab while the copy was being saved. Choose a different name; no interviews were changed.')).toBeVisible();
  expect(await listStoredSessionIds(page)).toHaveLength(2);
  expect(await readStoredSession(page, source.sessionId)).toEqual(source);
});

test('named import copy fails closed when any stored row is malformed', async ({ page }) => {
  const source = await syntheticSession('import-malformed-row-source', 'Malformed Row Source');
  await putRawSession(page, source);
  await page.evaluate(async ({ dbName, store }) => {
    const request = indexedDB.open(dbName);
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(store, 'readwrite');
      transaction.objectStore(store).add({ sessionId: 'malformed-row', marker: 'not a valid session' });
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
    db.close();
  }, { dbName: 'ldw-interview-facilitator', store: 'sessions' });
  await page.reload();

  const imported = structuredClone(source);
  imported.runningNotes = 'Copy that must not be saved';
  await importSessionFile(page, imported);
  const name = page.getByRole('textbox', { name: 'Name this copy' });
  await name.fill('Distinct Malformed Safe Name');
  const copy = page.getByRole('button', { name: 'Import as copy' });
  await expect(copy).toBeEnabled();
  await copy.click();

  await expect(page.getByText('The imported file could not be saved. Existing local interviews and retained revision history were left unchanged.')).toBeVisible();
  expect(await readStoredSession(page, source.sessionId)).toEqual(source);
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
});

test('explicit replace retains the exact prior revision and writes a fresh parent-linked current revision', async ({ page }) => {
  const sessionId = 'import-replace-session';
  const current = await syntheticSession(sessionId, 'Import Replace Test');
  await putRawSession(page, current);
  await page.reload();

  const imported = structuredClone(current);
  imported.runningNotes = 'Replacement content';
  imported.revisionId = 'foreign-revision';
  imported.parentRevisionId = 'foreign-parent';
  imported.updatedAt = '2026-11-02T01:47:00.000Z';
  await importSessionFile(page, imported);
  await expect(page.getByRole('button', { name: 'Replace existing' })).toBeVisible();
  await page.getByRole('button', { name: 'Replace existing' }).click();
  await expect(page.locator('#answer')).toBeVisible();

  const stored = await readStoredSession(page, sessionId);
  expect(stored.revisionId).not.toBe(current.revisionId);
  expect(stored.revisionId).not.toBe(imported.revisionId);
  expect(stored.parentRevisionId).toBe(current.revisionId);
  expect(stored.runningNotes).toBe('Replacement content');
  const historyKey = revisionHistoryKey(sessionId, current.revisionId);
  expect(await listRevisionHistoryKeys(page)).toEqual([historyKey]);
  expect(await readRevisionHistory(page, historyKey)).toEqual(current);
});

test('explicit replace preserves an identical pre-existing history record', async ({ page }) => {
  const sessionId = 'import-existing-history-session';
  const current = await syntheticSession(sessionId, 'Import Existing History Test');
  await putRawSession(page, current);
  await page.reload();
  const historyKey = revisionHistoryKey(sessionId, current.revisionId);
  await overwriteRevisionHistory(page, historyKey, current);
  const imported = structuredClone(current);
  imported.runningNotes = 'Replacement after existing history';

  await importSessionFile(page, imported);
  await page.getByRole('button', { name: 'Replace existing' }).click();
  await expect(page.locator('#answer')).toBeVisible();

  const stored = await readStoredSession(page, sessionId);
  expect(stored.parentRevisionId).toBe(current.revisionId);
  expect(stored.runningNotes).toBe('Replacement after existing history');
  expect(await listRevisionHistoryKeys(page)).toEqual([historyKey]);
  expect(await readRevisionHistory(page, historyKey)).toEqual(current);
});

test('conflicting pre-existing history fails closed without changing current or history', async ({ page }) => {
  const sessionId = 'import-conflicting-history-session';
  const current = await syntheticSession(sessionId, 'Import Conflicting History Test');
  await putRawSession(page, current);
  await page.reload();
  const historyKey = revisionHistoryKey(sessionId, current.revisionId);
  const conflictingHistory = structuredClone(current);
  conflictingHistory.runningNotes = 'Conflicting retained data';
  await overwriteRevisionHistory(page, historyKey, conflictingHistory);
  const imported = structuredClone(current);
  imported.runningNotes = 'Replacement must not commit';

  await importSessionFile(page, imported);
  await page.getByRole('button', { name: 'Replace existing' }).click();
  await expect(page.getByText('Existing local interviews and retained revision history were left unchanged.')).toBeVisible();

  expect(await readStoredSession(page, sessionId)).toEqual(current);
  expect(await listRevisionHistoryKeys(page)).toEqual([historyKey]);
  expect(await readRevisionHistory(page, historyKey)).toEqual(conflictingHistory);
});

test('cancelled same-ID collision keeps the current row and history unchanged', async ({ page }) => {
  const sessionId = 'import-cancel-session';
  const current = await syntheticSession(sessionId, 'Import Cancel Test');
  await putRawSession(page, current);
  await page.reload();
  const imported = structuredClone(current);
  imported.runningNotes = 'Do not import me';

  await importSessionFile(page, imported);
  await expect(page.getByRole('button', { name: 'Cancel — keep current' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel — keep current' }).click();
  await expect(page.getByRole('button', { name: /Import Cancel Test/ })).toBeVisible();
  expect(await readStoredSession(page, sessionId)).toEqual(current);
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
});

test('Home flushes dirty interview edits before leaving the interview', async ({ page }) => {
  await startFreshInterview(page, 'Synthetic Home Flush');
  await page.locator('#answer').fill('Synthetic edit saved before Home');
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('button', { name: /Synthetic Home Flush/ })).toBeVisible();
  const stored = await page.evaluate(async () => {
    const request = indexedDB.open('ldw-interview-facilitator');
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    const rows = await new Promise<unknown[]>((resolve, reject) => { const read = db.transaction('sessions', 'readonly').objectStore('sessions').getAll(); read.onsuccess = () => resolve(read.result); read.onerror = () => reject(read.error); });
    db.close();
    return rows.find((row) => typeof row === 'object' && row !== null && (row as { clientLabel?: string }).clientLabel === 'Synthetic Home Flush');
  });
  expect(stored).toMatchObject({ answers: { 'existing-presence': { value: 'Synthetic edit saved before Home' } } });
});

test('Home stays on the active interview when the flush fails', async ({ page }) => {
  await startFreshInterview(page, 'Synthetic Home Save Failure');
  await page.locator('#answer').fill('Unsaved synthetic edit');
  await setIdbFault(page, { blockWrite: true });
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.locator('#answer')).toHaveValue('Unsaved synthetic edit');
  await expect(page.locator('[data-save-alert]')).toContainText('Local save failed');
});

test('stale explicit replace decision is rejected with zero history mutation', async ({ page }) => {
  const sessionId = 'import-stale-replace-session';
  const current = await syntheticSession(sessionId, 'Import Stale Replace Test');
  await putRawSession(page, current);
  await page.reload();
  const imported = structuredClone(current);
  imported.runningNotes = 'Stale replacement content';

  await importSessionFile(page, imported);
  await expect(page.getByRole('button', { name: 'Replace existing' })).toBeVisible();
  const newer = structuredClone(current);
  newer.parentRevisionId = current.revisionId;
  newer.revisionId = crypto.randomUUID();
  newer.runningNotes = 'Newer local content';
  newer.updatedAt = '2026-11-02T01:48:00.000Z';
  await overwriteStoredSession(page, newer);
  await page.getByRole('button', { name: 'Replace existing' }).click();

  await expect(page.getByText('Another tab changed this interview after the import decision.')).toBeVisible();
  expect(await readStoredSession(page, sessionId)).toEqual(newer);
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
});

test('history write failure rolls back both retained history and replacement current', async ({ page }) => {
  const sessionId = 'import-history-failure-session';
  const current = await syntheticSession(sessionId, 'Import History Failure Test');
  await putRawSession(page, current);
  await page.reload();
  const imported = structuredClone(current);
  imported.runningNotes = 'Replacement that must roll back';

  await importSessionFile(page, imported);
  await expect(page.getByRole('button', { name: 'Replace existing' })).toBeVisible();
  await setIdbFault(page, { blockHistoryWrite: true });
  await page.getByRole('button', { name: 'Replace existing' }).click();

  await expect(page.getByText('Existing local interviews and retained revision history were left unchanged.')).toBeVisible();
  expect(await readStoredSession(page, sessionId)).toEqual(current);
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
});

test('failed same-ID import flush keeps dirty active session authoritative', async ({ page }) => {
  const sessionId = 'import-active-session';
  const active = await syntheticSession(sessionId, 'Active Import Test');
  await putRawSession(page, active);
  await page.reload();
  await page.getByRole('button', { name: /Active Import Test/ }).click();
  await setIdbFault(page, { blockWrite: true });
  await page.locator('#answer').fill('Keep this authoritative answer');
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.locator('#answer')).toHaveValue('Keep this authoritative answer');
  await expect(await readStoredAnswer(page, sessionId)).not.toBe('Imported overwrite attempt');
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
  await expect(page.locator('[data-save-alert]')).toContainText('Local save failed');
});

test('delete clears current and all app-owned retained copies even when autosave was recently scheduled', async ({ page }) => {
  const sessionId = 'seed-delete-resurrection-test';
  const otherSessionId = `${sessionId}|nested`;
  const seeded = await syntheticSession(sessionId, 'Delete Resurrection Test');
  const targetArchiveKey = 'archive-target';
  const otherArchiveKey = 'archive-other';
  const otherArchive = { sessionId: otherSessionId, marker: 'must remain' };
  await openSeededInterviewOnLastQuestion(page, 'Delete Resurrection Test', seeded);
  await overwriteRevisionHistory(page, revisionHistoryKey(sessionId, 'retained-old-revision'), { ...seeded, revisionId: 'retained-old-revision' });
  await overwriteLegacyArchive(page, targetArchiveKey, { sessionId, marker: 'must purge' });
  await overwriteLegacyArchive(page, otherArchiveKey, otherArchive);
  await page.locator('#answer').fill('Pending delete proof');
  await page.waitForTimeout(50);
  await openPrivateReview(page);

  page.once('dialog', (dialog) => dialog.accept());
  const deleteButton = page.getByRole('button', { name: 'Delete local session' });
  await deleteButton.scrollIntoViewIfNeeded();
  await deleteButton.click();
  await expect(page.getByText('No saved interviews yet.')).toBeVisible();
  expect(await listStoredSessionIds(page)).toEqual([]);
  expect(await listRevisionHistoryKeys(page)).toEqual([]);
  expect(await readLegacyArchive(page, targetArchiveKey)).toBeNull();
  expect(await listLegacyArchiveKeys(page)).toEqual([otherArchiveKey]);
  expect(await readLegacyArchive(page, otherArchiveKey)).toEqual(otherArchive);
});

test('delete history range cannot consume another session whose imported ID shares a delimiter prefix', async ({ page }) => {
  const sessionId = 'delete-prefix';
  const otherSessionId = 'delete-prefix|nested';
  const current = await syntheticSession(sessionId, 'Delete Prefix Isolation Test');
  const otherHistory = await syntheticSession(otherSessionId, 'Other Retained History');
  otherHistory.revisionId = 'other-retained-revision';
  await openSeededInterviewOnLastQuestion(page, 'Delete Prefix Isolation Test', current);
  const otherHistoryKey = revisionHistoryKey(otherSessionId, otherHistory.revisionId);
  await overwriteRevisionHistory(page, otherHistoryKey, otherHistory);
  await openPrivateReview(page);

  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete local session' }).click();
  await expect(page.getByText('No saved interviews yet.')).toBeVisible();
  expect(await listStoredSessionIds(page)).toEqual([]);
  expect(await listRevisionHistoryKeys(page)).toEqual([otherHistoryKey]);
  expect(await readRevisionHistory(page, otherHistoryKey)).toEqual(otherHistory);
});

test('stale delete decision cannot remove a newer local revision or its retained history', async ({ page }) => {
  const sessionId = 'stale-delete-session';
  const current = await syntheticSession(sessionId, 'Stale Delete Test');
  await openSeededInterviewOnLastQuestion(page, 'Stale Delete Test', current);
  await page.getByRole('button', { name: 'Review interview' }).click();
  await page.getByRole('button', { name: 'Exit presentation' }).click();
  await page.getByRole('button', { name: 'Delete local session' }).waitFor({ state: 'visible', timeout: 10_000 });

  const historyKey = revisionHistoryKey(sessionId, current.revisionId);
  await overwriteRevisionHistory(page, historyKey, current);
  const newer = structuredClone(current);
  newer.parentRevisionId = current.revisionId;
  newer.revisionId = crypto.randomUUID();
  newer.runningNotes = 'Newer local state';
  newer.updatedAt = '2026-11-02T01:55:00.000Z';
  await overwriteStoredSession(page, newer);

  let alertText = '';
  page.on('dialog', async (dialog) => {
    if (dialog.type() === 'confirm') await dialog.accept();
    else {
      alertText = dialog.message();
      await dialog.dismiss();
    }
  });
  await page.getByRole('button', { name: 'Delete local session' }).click();
  await expect.poll(() => alertText).toContain('changed in another tab');
  expect(await readStoredSession(page, sessionId)).toEqual(newer);
  expect(await listRevisionHistoryKeys(page)).toEqual([historyKey]);
  expect(await readRevisionHistory(page, historyKey)).toEqual(current);
});

test('pagehide best-effort flush persists a dirty edit before debounce when async completion is allowed', async ({ page }) => {
  await startFreshInterview(page, 'Pagehide Flush Test');
  await page.locator('#answer').fill('Pagehide persisted edit');
  await page.waitForTimeout(40);

  const [sessionId] = await listStoredSessionIds(page);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
  });
  await page.waitForTimeout(400);

  await expect.poll(async () => readStoredAnswer(page, sessionId)).toBe('Pagehide persisted edit');
});

test('retry after save failure clears stale error UI once the current generation saves', async ({ page }) => {
  await startFreshInterview(page, 'Retry Save Test');
  await setIdbFault(page, { blockWrite: true });
  await page.locator('#answer').fill('First failing generation');
  await expect(page.locator('[data-save-indicator]')).toContainText(/Local save failed/, { timeout: 10_000 });

  await setIdbFault(page, { blockWrite: false });
  await page.locator('#answer').fill('Second successful generation');
  await page.waitForTimeout(320);
  await expect(page.locator('[data-save-indicator]')).not.toContainText(/Local save failed/);
  await expect(page.locator('[data-save-alert]')).toHaveText('');
});

test('two tabs reject a stale revision after the first tab commits', async ({ page }) => {
  const sessionId = 'synthetic-two-tab-revision-guard';
  const r1 = await syntheticSession(sessionId, 'Two Tab Revision Proof');
  r1.currentQuestionId = 'existing-presence';
  await putRawSession(page, r1);
  await page.reload();
  const tabB = await page.context().newPage();
  try {
    await tabB.goto('/');
    const cardA = page.getByRole('button', { name: /Two Tab Revision Proof/ });
    const cardB = tabB.getByRole('button', { name: /Two Tab Revision Proof/ });
    await expect(cardA).toBeVisible();
    await expect(cardB).toBeVisible();
    await cardA.click();
    await cardB.click();

    const revisionA = await page.evaluate(async (id) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('ldw-interview-facilitator', 4);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const row = await new Promise<{ revisionId: string }>((resolve, reject) => {
        const request = db.transaction('sessions').objectStore('sessions').get(id);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return row.revisionId;
    }, sessionId);
    expect(revisionA).toBe(r1.revisionId);

    await page.locator('#answer').fill('Committed by tab A');
    await expect.poll(async () => readStoredAnswer(page, sessionId)).toBe('Committed by tab A');
    const revisionBPage = tabB.locator('#answer');
    await revisionBPage.fill('Stale overwrite from tab B');
    await expect(tabB.locator('[data-save-indicator]')).toContainText('Local save failed');
    await expect(tabB.locator('[data-save-alert]')).toContainText('Another tab saved a newer revision');

    const current = await page.evaluate(async (id) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('ldw-interview-facilitator', 4);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const row = await new Promise<{ revisionId: string; parentRevisionId: string | null; answers: Record<string, { value: string | null }> }>((resolve, reject) => {
        const request = db.transaction('sessions').objectStore('sessions').get(id);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return row;
    }, sessionId);
    expect(current.revisionId).not.toBe(revisionA);
    expect(current.parentRevisionId).toBe(revisionA);
    expect(Object.values(current.answers).some((answer) => answer.value === 'Committed by tab A')).toBe(true);
    expect(Object.values(current.answers).some((answer) => answer.value === 'Stale overwrite from tab B')).toBe(false);
  } finally {
    await tabB.close();
  }
});

test('database layout upgrade assigns revision metadata to existing pinned 1.2 sessions', async ({ page }) => {
  const legacy = await syntheticPinned12Session({ sessionId: 'synthetic-revision-layout-upgrade', clientLabel: 'Revision Layout Upgrade' });
  delete (legacy as Partial<InterviewSession>).revisionId;
  delete (legacy as Partial<InterviewSession>).parentRevisionId;
  await page.evaluate(async ({ row }) => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase('ldw-interview-facilitator');
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Database deletion was blocked.'));
    });
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('ldw-interview-facilitator', 2);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('sessions', { keyPath: 'sessionId' });
        request.result.createObjectStore('legacy-session-archive');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('sessions', 'readwrite');
      transaction.objectStore('sessions').put(row);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    db.close();
  }, { row: legacy });

  await page.reload();
  await expect(page.getByText('Older interview format')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upgrade' })).toBeVisible();
  const migrated = await page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('ldw-interview-facilitator', 4);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const row = await new Promise<{ revisionId: string; parentRevisionId: string | null }>((resolve, reject) => {
      const request = db.transaction('sessions').objectStore('sessions').get(id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return row;
  }, legacy.sessionId);
  expect(migrated.revisionId).toMatch(/^[-\w:]+$/);
  expect(migrated.parentRevisionId).toBeNull();
});

/** Hold the application's first save completion callback, not the native
 * transaction itself. The native transaction still commits normally. */
async function holdNextHomeSaveCompletion(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(() => {
    type HoldWindow = Window & { __ldwReleaseHomeCompletion?: () => void };
    const target = window as HoldWindow;
    const prior = IDBDatabase.prototype.transaction;
    const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
    if (!descriptor?.set) throw new Error('Native transaction completion setter missing.');
    const nativeSet = descriptor.set;
    let armed = true;
    IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      const tx = prior.apply(this, args);
      const names = typeof args[0] === 'string' ? [args[0]] : Array.from(args[0]);
      if (!armed || this.name !== 'ldw-interview-facilitator' || args[1] !== 'readwrite' || !names.includes('sessions')) return tx;
      armed = false;
      Object.defineProperty(tx, 'oncomplete', {
        configurable: true,
        set(handler: ((this: IDBTransaction, event: Event) => void) | null) {
          nativeSet.call(tx, handler ? (event: Event) => {
            target.__ldwReleaseHomeCompletion = () => {
              delete target.__ldwReleaseHomeCompletion;
              handler.call(tx, event);
            };
          } : null);
        },
      });
      return tx;
    };
  });
}

async function releaseHomeSaveCompletion(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(() => {
    const target = window as Window & { __ldwReleaseHomeCompletion?: () => void };
    if (!target.__ldwReleaseHomeCompletion) throw new Error('No held save completion.');
    target.__ldwReleaseHomeCompletion();
  });
}

for (const failLateWrite of [false, true]) {
  test(`Home drains queued edits under a delayed native save acknowledgement (${failLateWrite ? 'failure and retry' : 'success'})`, async ({ page }) => {
    const id = `synthetic-home-late-${failLateWrite ? 'fail' : 'ok'}`;
    const label = 'Synthetic Home Late Edit';
    await openSeededInterviewOnLastQuestion(page, label, await syntheticSession(id, label));
    await expect(page.locator('[data-save-indicator]')).toContainText(/^Saved/);
    await holdNextHomeSaveCompletion(page);
    await page.locator('#answer').fill('Synthetic first edit');
    const homeEntry = page.getByRole('button', { name: 'Home', exact: true });
    await homeEntry.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => typeof (window as Window & { __ldwReleaseHomeCompletion?: () => void }).__ldwReleaseHomeCompletion === 'function');
    await expect(page.locator('#app')).toHaveAttribute('inert', '');
    await expect(page.getByRole('button', { name: 'New interview' })).toHaveCount(0);
    // Inert blocks physical interaction. Dispatch an already queued synthetic
    // input event to exercise the coordinator's late-generation drain.
    await page.evaluate(() => {
      const answer = document.querySelector<HTMLInputElement | HTMLTextAreaElement>('#answer');
      if (!answer) throw new Error('Answer control missing.');
      answer.focus();
      if (document.activeElement === answer) throw new Error('Inert answer accepted focus.');
      answer.value = 'Synthetic late edit';
      answer.dispatchEvent(new Event('input', { bubbles: true }));
    });
    if (failLateWrite) await setIdbFault(page, { blockWrite: true });
    await releaseHomeSaveCompletion(page);
    if (failLateWrite) {
      await expect(page.locator('#app')).not.toHaveAttribute('inert', '');
      await expect(page.locator('[data-save-alert]')).toContainText('Local save failed');
      await expect(page.locator('#answer')).toHaveValue('Synthetic late edit');
      const home = page.getByRole('button', { name: 'Home', exact: true });
      await expect(home).toBeFocused();
      expect((await readStoredSession(page, id))?.answers['must-have']?.value).toBe('Synthetic first edit');
      await setIdbFault(page, { blockWrite: false });
      await home.click();
    }
    await expect(page.getByRole('button', { name: new RegExp(label) })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Keep the conversation natural. Keep the coverage visible.' })).toBeFocused();
    await expect(page.locator('#app')).not.toHaveAttribute('inert', '');
    expect((await readStoredSession(page, id))?.answers['must-have']?.value).toBe('Synthetic late edit');
  });
}
