import path from 'node:path'
import { test, expect } from './helpers/orca-app'

// Only the prefix is contract: the checkpoint error appends the swallowed persist
// cause (STA-5505), whose wording belongs to whatever threw.
const CHECKPOINT_ERROR_PREFIX = 'Renderer shutdown checkpoint was not completed: '

// The null url is injected, never hydrated: the desktop session schema drops such a row, and
// no other arrival path carries browserUrlHistory at all (paired web reads it unvalidated but
// has no producer — STA-5668 follow-up). It is just a deterministic snapshot-build failure.
const CORRUPT_HISTORY_ENTRY = { url: null, title: 'corrupt persisted history', lastVisitedAt: 0 }

// Why the restart path rather than an update install: this fork has no app updater, and
// `app.restart` is the surviving caller of the same renderer checkpoint. A snapshot-build
// failure must still block the restart and name its cause instead of tearing the window down.
test('blocks an app restart on a corrupt clean session but preserves dirty drafts', async ({
  orcaPage,
  testRepoPath
}) => {
  const dirtyResult = await orcaPage.evaluate(
    async ({ filePath, worktreeId, corruptEntry }) => {
      const store = window.__store
      if (!store) {
        throw new Error('window.__store is not available')
      }
      const state = store.getState()
      const originalHistory = state.browserUrlHistory
      state.browserUrlHistory = [corruptEntry] as unknown as typeof state.browserUrlHistory
      const fileId = state.openFile({
        filePath,
        relativePath: 'checkpoint-draft.txt',
        worktreeId,
        language: 'plaintext',
        mode: 'edit'
      })
      state.setEditorDraft(fileId, 'unsaved draft')
      state.markFileDirty(fileId, true)

      try {
        await window.api.app.restart()
        return null
      } catch (error) {
        return String((error as Error)?.message ?? error)
      } finally {
        state.markFileDirty(fileId, false)
        state.closeFile(fileId)
        state.browserUrlHistory = originalHistory
      }
    },
    {
      filePath: path.join(testRepoPath, 'checkpoint-draft.txt'),
      worktreeId: await orcaPage.evaluate(() => window.__store?.getState().activeWorktreeId ?? ''),
      corruptEntry: CORRUPT_HISTORY_ENTRY
    }
  )

  expect(dirtyResult).toContain(CHECKPOINT_ERROR_PREFIX)
  // Pin the cause to the corrupt row, not just any named failure; only the member name
  // survives V8 rewording of "Cannot read properties of null".
  expect(dirtyResult).toContain('toLowerCase')
})
